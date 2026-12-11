import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BuildctlExecutionError,
  buildDockerfileBuildctlArgs,
  buildRailpackBuildctlArgs,
  buildRailpackPrepareArgs,
  buildStaticRuntimeDockerfile,
  classifyBuildFailure,
  createBuildLogEmitter,
  detectDockerfileExposedPort,
  normalizeAppBuildSettings,
  resolveDetectedFramework,
  stripRepositoryGitMetadata,
  toSafeBuildctlExecutionError,
  withBuildMemoryBudget,
} from "./build.js";
import type { BuildLogMessage } from "./protocol.js";

describe("createBuildLogEmitter", () => {
  // The agent redacts a build log before it leaves the customer's server, so this is the last
  // chance to get the rule right: nothing downstream can put back a word the agent masked. Before
  // this emitter existed each producer redacted its own lines against names *and* values by plain
  // substring, which is what shipped `pip install -r [REDACTED]ments.txt` to the dashboard (#245).
  const envVars = { PGSSLMODE: "require", PROBE_SECRET: "zzsecretvaluezz" };

  function collect(platformGeneratedValues: readonly string[]) {
    const entries: BuildLogMessage[] = [];
    const emit = createBuildLogEmitter(
      (entry) => entries.push(entry),
      envVars,
      platformGeneratedValues
    );
    return { emit: emit!, entries };
  }

  test("redacts the lines a build streams through it", () => {
    const { emit, entries } = collect(["require"]);

    emit({
      type: "stdout",
      line: "reading PGSSLMODE; pip install -r requirements.txt; prefixzzsecretvaluezzsuffix",
      timestamp: 1,
      stage: "building",
    });

    expect(entries[0]?.line).toBe(
      "reading PGSSLMODE; pip install -r requirements.txt; prefix[REDACTED]suffix"
    );
  });

  test("redacts a progress entry's message as well as a line", () => {
    const { emit, entries } = collect([]);

    emit({ type: "progress", message: "using zzsecretvaluezz", percent: 40, timestamp: 1 });

    expect(entries[0]?.message).toBe("using [REDACTED]");
  });

  test("leaves entries that carry no text alone", () => {
    const { emit, entries } = collect([]);

    emit({ type: "exit", exitCode: 0, success: true, timestamp: 1 });

    expect(entries[0]).toEqual({ type: "exit", exitCode: 0, success: true, timestamp: 1 });
  });

  test("has nothing to wrap when the build publishes no logs", () => {
    expect(createBuildLogEmitter(undefined, envVars, ["require"])).toBeUndefined();
  });
});

describe("build helpers", () => {
  test("defaults missing build settings to railpack at repo root", () => {
    expect(normalizeAppBuildSettings(null, null)).toEqual({
      appBuildType: "railpack",
      appBuildConfig: {
        buildRoot: ".",
      },
    });
  });

  test("normalizes dockerfile settings for nested build roots", () => {
    expect(
      normalizeAppBuildSettings("dockerfile", {
        buildRoot: "./apps/web/",
        dockerfilePath: "./deploy/Dockerfile",
        dockerContextPath: "./",
        dockerBuildStage: " runner ",
      })
    ).toEqual({
      appBuildType: "dockerfile",
      appBuildConfig: {
        buildRoot: "apps/web",
        dockerfilePath: "deploy/Dockerfile",
        dockerContextPath: ".",
        dockerBuildStage: "runner",
      },
    });
  });

  test("carries a static site's response headers and defaults a config without any to none", () => {
    const headers = [{ path: "/*", name: "X-Frame-Options", value: "DENY" }];

    expect(
      normalizeAppBuildSettings("static", {
        buildRoot: ".",
        publishDirectory: "dist",
        spaFallback: true,
        responseHeaders: headers,
      }).appBuildConfig
    ).toEqual({
      buildRoot: ".",
      publishDirectory: "dist",
      spaFallback: true,
      responseHeaders: headers,
    });
    expect(
      normalizeAppBuildSettings("static", {
        buildRoot: ".",
        publishDirectory: "dist",
        spaFallback: false,
      }).appBuildConfig
    ).toEqual({
      buildRoot: ".",
      publishDirectory: "dist",
      spaFallback: false,
      responseHeaders: [],
    });
  });

  test("refuses a static build whose response headers would break out of the server config", () => {
    expect(() =>
      normalizeAppBuildSettings("static", {
        buildRoot: ".",
        publishDirectory: "dist",
        spaFallback: false,
        responseHeaders: [{ path: "/*", name: "X-Test", value: "a\n}\nserver {" }],
      })
    ).toThrow("Response header 1: Header value may contain printable ASCII characters only");
  });

  test("builds dockerfile buildctl args with target stage", () => {
    expect(
      buildDockerfileBuildctlArgs({
        buildkitAddress: "tcp://127.0.0.1:1234",
        buildArgs: {
          NEXT_PUBLIC_API_URL: "https://api.example.com",
          VITE_TITLE: "Nouva Cloud",
        },
        contextDir: "/tmp/repo/apps/web",
        dockerfileDir: "/tmp/repo/apps/web/deploy",
        dockerfileName: "Dockerfile",
        output:
          "type=image,name=127.0.0.1:5000/nouva-app:dep-1,push=true,registry.insecure=true,registry.http=true",
        targetStage: "runner",
      })
    ).toEqual(
      expect.arrayContaining([
        "--frontend",
        "dockerfile.v0",
        "--local",
        "context=/tmp/repo/apps/web",
        "--local",
        "dockerfile=/tmp/repo/apps/web/deploy",
        "--opt",
        "filename=Dockerfile",
        "--opt",
        "build-arg:NEXT_PUBLIC_API_URL=https://api.example.com",
        "--opt",
        "build-arg:VITE_TITLE=Nouva Cloud",
        "--opt",
        "target=runner",
      ])
    );
  });

  test("exposes service variables to dockerfile builds as secrets named after them", () => {
    const args = buildDockerfileBuildctlArgs({
      buildkitAddress: "tcp://127.0.0.1:1234",
      buildArgs: { SENTRY_AUTH_TOKEN: "sntrys_value", NPM_TOKEN: "npm_value" },
      secretEnvKeys: ["SENTRY_AUTH_TOKEN", "NPM_TOKEN", "npm-token"],
      contextDir: "/tmp/repo",
      dockerfileDir: "/tmp/repo",
      dockerfileName: "Dockerfile",
      output: "type=oci,dest=/tmp/out.tar",
    });

    const secrets = args.flatMap((arg, index) => (args[index - 1] === "--secret" ? [arg] : []));
    expect(secrets).toEqual([
      "id=NPM_TOKEN,env=NPM_TOKEN",
      "id=SENTRY_AUTH_TOKEN,env=SENTRY_AUTH_TOKEN",
      "id=npm-token,env=npm-token",
    ]);
    // Only names travel in a secret spec: buildctl reads each value from its own environment.
    expect(secrets.join(" ")).not.toMatch(/sntrys_value|npm_value/);
    // Existing Dockerfiles that read these as ARGs keep working.
    expect(args).toContain("build-arg:NPM_TOKEN=npm_value");
    expect(args).toContain("build-arg:SENTRY_AUTH_TOKEN=sntrys_value");
  });

  test("lists dockerfile build secrets in the same order whatever order the variables come in", () => {
    const argsFor = (secretEnvKeys: string[]) =>
      buildDockerfileBuildctlArgs({
        buildkitAddress: "tcp://127.0.0.1:1234",
        secretEnvKeys,
        contextDir: "/tmp/repo",
        dockerfileDir: "/tmp/repo",
        dockerfileName: "Dockerfile",
        output: "type=oci,dest=/tmp/out.tar",
      });

    expect(argsFor(["B", "A", "C"])).toEqual(argsFor(["C", "B", "A"]));
  });

  test("skips variables whose names would add fields to buildctl's secret spec", () => {
    const args = buildDockerfileBuildctlArgs({
      buildkitAddress: "tcp://127.0.0.1:1234",
      secretEnvKeys: ["A,src=/etc/hostname,env=", "OK_TOKEN"],
      contextDir: "/tmp/repo",
      dockerfileDir: "/tmp/repo",
      dockerfileName: "Dockerfile",
      output: "type=oci,dest=/tmp/out.tar",
    });

    expect(args.filter((arg) => arg === "--secret")).toHaveLength(1);
    expect(args).toContain("id=OK_TOKEN,env=OK_TOKEN");
    expect(args.some((arg) => arg.includes("/etc/hostname"))).toBe(false);
  });

  test("adds no secrets to a dockerfile build without variables", () => {
    const args = buildDockerfileBuildctlArgs({
      buildkitAddress: "tcp://127.0.0.1:1234",
      contextDir: "/tmp/repo",
      dockerfileDir: "/tmp/repo",
      dockerfileName: "Dockerfile",
      output: "type=oci,dest=/tmp/out.tar",
    });

    expect(args).not.toContain("--secret");
  });

  test("replaces buildctl command failures without retaining argv or build arguments", () => {
    const unsafeError = new Error(
      "Command failed: buildctl --opt build-arg:Q=x --opt build-arg:UV=yz"
    );

    const safeError = toSafeBuildctlExecutionError(unsafeError);

    expect(safeError).toBeInstanceOf(BuildctlExecutionError);
    expect(safeError.message).toBe("BuildKit build failed");
    expect(safeError.message).not.toContain("buildctl");
    expect(safeError.message).not.toContain("build-arg");
    expect(safeError.message).not.toContain("Q=x");
    expect(safeError.cause).toBeUndefined();
  });

  test("generates the static runtime from a registry image with the generated server config", () => {
    const dockerfile = buildStaticRuntimeDockerfile({
      intermediateImageUrl: "127.0.0.1:5000/nouva-app:dep-1-static-build",
      publishDirectoryInImage: "/app/dist",
    });

    expect(dockerfile).toContain(
      "COPY --from=127.0.0.1:5000/nouva-app:dep-1-static-build /app/dist/ /usr/share/nginx/html/"
    );
    expect(dockerfile).toContain("COPY nginx.conf /etc/nginx/conf.d/default.conf\nRUN nginx -t\n");
  });

  test("generates the static runtime from a local build context with the generated server config", () => {
    const dockerfile = buildStaticRuntimeDockerfile({
      publishDirectoryInContext: "static-export/app/dist",
    });

    expect(dockerfile).toContain("COPY static-export/app/dist/ /usr/share/nginx/html/");
    expect(dockerfile).toContain("COPY nginx.conf /etc/nginx/conf.d/default.conf\nRUN nginx -t\n");
  });

  test("passes env var keys as buildctl secrets for railpack builds", () => {
    const args = buildRailpackBuildctlArgs({
      buildkitAddress: "tcp://127.0.0.1:1234",
      buildRootDir: "/tmp/repo/backend",
      planDir: "/tmp/nouva-railpack-plan-abc",
      planFileName: "railpack-plan.json",
      output:
        "type=image,name=127.0.0.1:5000/nouva-app:dep-1,push=true,registry.insecure=true,registry.http=true",
      envVarKeys: ["DATABASE_URL", "ACCESS_KEY_ID"],
    });

    expect(args).toContain("--secret");
    expect(args).toContain("id=DATABASE_URL,env=DATABASE_URL");
    expect(args).toContain("id=ACCESS_KEY_ID,env=ACCESS_KEY_ID");
  });

  test("skips variables whose names would add fields to buildctl's secret spec in railpack builds", () => {
    const args = buildRailpackBuildctlArgs({
      buildkitAddress: "tcp://127.0.0.1:1234",
      buildRootDir: "/tmp/repo",
      planDir: "/tmp/nouva-railpack-plan-abc",
      planFileName: "railpack-plan.json",
      output: "type=oci,dest=/tmp/out.tar",
      envVarKeys: ["A,src=/etc/hostname,env=", "OK_TOKEN"],
    });

    expect(args.filter((arg) => arg === "--secret")).toHaveLength(1);
    expect(args).toContain("id=OK_TOKEN,env=OK_TOKEN");
    expect(args.some((arg) => arg.includes("/etc/hostname"))).toBe(false);
  });

  test("plans railpack secrets only for the variables buildctl supplies", () => {
    const envVarKeys = ["A,src=/etc/hostname,env=", "OK_TOKEN"];
    const prepareArgs = buildRailpackPrepareArgs({
      planFile: "/tmp/plan/railpack-plan.json",
      infoFile: "/tmp/plan/railpack-info.json",
      envVarKeys,
      buildRootDir: "/tmp/repo",
    });

    expect(prepareArgs).toEqual([
      "prepare",
      "--plan-out",
      "/tmp/plan/railpack-plan.json",
      "--info-out",
      "/tmp/plan/railpack-info.json",
      "--env",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: railpack expands it from its env.
      "OK_TOKEN=${OK_TOKEN}",
      "/tmp/repo",
    ]);
  });

  test("omits secrets when no env var keys provided", () => {
    const args = buildRailpackBuildctlArgs({
      buildkitAddress: "tcp://127.0.0.1:1234",
      buildRootDir: "/tmp/repo",
      planDir: "/tmp/nouva-railpack-plan-abc",
      planFileName: "railpack-plan.json",
      output:
        "type=image,name=127.0.0.1:5000/nouva-app:dep-1,push=true,registry.insecure=true,registry.http=true",
    });

    expect(args).not.toContain("--secret");
  });

  test("reads the railpack plan from its own local instead of the build context", () => {
    // The plan lists every env var name as a build secret and railpack copies the context into
    // the image, so the plan must never be inside the context.
    const args = buildRailpackBuildctlArgs({
      buildkitAddress: "tcp://127.0.0.1:1234",
      buildRootDir: "/tmp/repo/backend",
      planDir: "/tmp/nouva-railpack-plan-abc",
      planFileName: "railpack-plan.json",
      output: "type=oci,dest=/tmp/out.tar",
    });

    expect(args).toContain("context=/tmp/repo/backend");
    expect(args).toContain("dockerfile=/tmp/nouva-railpack-plan-abc");
    expect(args).not.toContain("dockerfile=/tmp/repo/backend");
    expect(args).toContain("filename=railpack-plan.json");
  });

  test("refuses a railpack plan directory that is the build context", () => {
    expect(() =>
      buildRailpackBuildctlArgs({
        buildkitAddress: "tcp://127.0.0.1:1234",
        buildRootDir: "/tmp/repo/backend",
        planDir: "/tmp/repo/backend/",
        planFileName: "railpack-plan.json",
        output: "type=oci,dest=/tmp/out.tar",
      })
    ).toThrow("railpack plan directory must not be the build context");
  });

  test("detects exposed ports from Dockerfiles", () => {
    expect(
      detectDockerfileExposedPort(`
        FROM node:20-alpine
        EXPOSE 3000
      `)
    ).toBe(3000);
  });
});

// #215: on a 4 GB server the build reserve gives the scoped builder ~571 MiB, which a default
// Next.js build goes over. The deployment only ever said "BuildKit build failed", so nothing told
// the user they had run out of build memory or what they could do about it.
describe("build failure classification", () => {
  // 15% of a 3,900,644 KiB host: the reserve the agent applied to the builder in the report.
  const builderMemoryBytes = 599_138_919;

  test("classifies the memory kill BuildKit reported on a constrained server", () => {
    expect(
      classifyBuildFailure({
        exitCode: 1,
        signal: null,
        output: [
          '#18 102.4 error: script "build" was terminated by signal SIGKILL (Forced quit)',
          'process "bun run build" did not complete successfully: cannot allocate memory',
          "ResourceExhausted",
        ].join("\n"),
      })
    ).toBe("out-of-memory");
  });

  test("classifies the other shapes a memory kill reaches the agent in", () => {
    const outputs = [
      'process "/bin/sh -c npm run build" did not complete successfully: exit code: 137',
      "runc run failed: unable to start container process: cannot allocate memory",
      "container for step exited: OOMKilled",
      "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory",
      "Memory cgroup out of memory: Killed process 14026 (node)",
    ];

    for (const output of outputs) {
      expect(classifyBuildFailure({ exitCode: 1, signal: null, output })).toBe("out-of-memory");
    }
  });

  // #255: buildctl runs on the host against the scoped daemon over TCP, so the builder's cgroup
  // cannot reach it. A SIGKILL on the client came from the host, not from this build's budget.
  test("classifies a build client the host killed as a host-level kill", () => {
    expect(classifyBuildFailure({ exitCode: -1, signal: "SIGKILL", output: "" })).toBe(
      "host-process-killed"
    );
  });

  // `ResourceExhausted` is a plain gRPC status name, so a build step that calls a cloud API and
  // logs a quota refusal must not be sent off to buy a bigger server.
  test("leaves a build that merely logs a resource-exhausted status unclassified", () => {
    expect(
      classifyBuildFailure({
        exitCode: 1,
        signal: null,
        output: [
          "uploading assets: rpc error: code = ResourceExhausted desc = quota exceeded",
          'process "npm run build" did not complete successfully: exit code: 1',
        ].join("\n"),
      })
    ).toBe("unknown");
  });

  // A nested runner reporting its own timeout kill is not the builder running out of memory.
  test("leaves a build that merely reports killing a process unclassified", () => {
    expect(
      classifyBuildFailure({
        exitCode: 1,
        signal: null,
        output: [
          "test timed out after 30s, sending SIGKILL to the worker",
          "  teardown: child exited with signal: killed",
          'process "npm test" did not complete successfully: exit code: 1',
        ].join("\n"),
      })
    ).toBe("unknown");
  });

  // Two unrelated lines must not vouch for each other: this build failed on a registry quota and
  // separately killed a hung test, and neither has anything to do with the builder's memory.
  test("leaves a quota refusal and an unrelated kill in one build unclassified", () => {
    expect(
      classifyBuildFailure({
        exitCode: 1,
        signal: null,
        output: [
          "#7 [3/8] RUN npm test",
          "#7 41.2 test timed out after 30s, sending SIGKILL to the worker",
          "#7 DONE 41.4s",
          "#9 [5/8] RUN npm publish --registry https://registry.example.com",
          "#9 12.7 npm ERR! 429 rpc error: code = ResourceExhausted desc = quota exceeded",
          'error: failed to solve: process "/bin/sh -c npm publish" did not complete successfully: exit code: 1',
        ].join("\n"),
      })
    ).toBe("unknown");
  });

  // Measured on BuildKit v0.17.0 against a daemon capped at 256 MiB, for both an allocation the
  // kernel refused (`dd bs=1G`) and a step it OOM-killed (`tail /dev/zero`, confirmed by
  // `oom-kill:constraint=CONSTRAINT_MEMCG` in dmesg). Both report this, and buildctl exits 1.
  test("classifies the output a memory-capped BuildKit daemon actually produces", () => {
    expect(
      classifyBuildFailure({
        exitCode: 1,
        signal: null,
        output: [
          "#5 [2/2] RUN tail /dev/zero",
          '#5 ERROR: process "/bin/sh -c tail /dev/zero" did not complete successfully: cannot allocate memory',
          "------",
          " > [2/2] RUN tail /dev/zero:",
          "------",
          'error: failed to solve: ResourceExhausted: process "/bin/sh -c tail /dev/zero" did not complete successfully: cannot allocate memory',
        ].join("\n"),
      })
    ).toBe("out-of-memory");
  });

  test("classifies a build client that exited on a kill as a host-level kill", () => {
    expect(
      classifyBuildFailure({
        exitCode: 137,
        signal: null,
        output: "npm ERR! 429 ResourceExhausted desc = quota exceeded",
      })
    ).toBe("host-process-killed");
  });

  // The builder's own OOM is decided by the output, so it outranks the shape of the client's exit:
  // a host that kills the client mid-build must not erase evidence the build itself ran out.
  test("still classifies a builder memory kill when the client was killed too", () => {
    expect(
      classifyBuildFailure({
        exitCode: -1,
        signal: "SIGKILL",
        output: 'process "bun run build" did not complete successfully: cannot allocate memory',
      })
    ).toBe("out-of-memory");
  });

  test("leaves a compile error that merely mentions memory unclassified", () => {
    expect(
      classifyBuildFailure({
        exitCode: 1,
        signal: null,
        output: [
          "app/page.tsx(12,7): error TS2322: Type 'MemoryUsage' is not assignable to type 'string'.",
          "  The memory report is out of date and out of scope.",
          'process "npm run build" did not complete successfully: exit code: 1',
        ].join("\n"),
      })
    ).toBe("unknown");
  });

  test("reports an out-of-memory build with the builder's budget and a way out", () => {
    const error = withBuildMemoryBudget(
      new BuildctlExecutionError("out-of-memory"),
      builderMemoryBytes
    );

    expect(error).toBeInstanceOf(BuildctlExecutionError);
    const message = (error as BuildctlExecutionError).message;
    expect(message).toContain("ran out of memory");
    expect(message).toContain("571 MiB");
    // Raising the service's memory cannot raise the builder's, so the message must not imply it.
    expect(message).toContain("service's own memory limit");
    expect(message).toContain("server with more memory");
  });

  // The whole path a real builder OOM takes, from the line BuildKit prints to what the deployment
  // ends up saying: the budget sentence belongs here, and only here.
  test("reports the builder's budget for a builder memory kill end to end", () => {
    const error = withBuildMemoryBudget(
      new BuildctlExecutionError(
        classifyBuildFailure({
          exitCode: 1,
          signal: null,
          output:
            'error: failed to solve: ResourceExhausted: process "/bin/sh -c npm run build" did not complete successfully: cannot allocate memory',
        })
      ),
      builderMemoryBytes
    ) as BuildctlExecutionError;

    expect(error.kind).toBe("out-of-memory");
    expect(error.message).toContain("ran out of memory");
    expect(error.message).toContain("571 MiB");
  });

  // #255: the host killing the build client is not the service's builder running out. Telling the
  // customer to shrink a build that never hit its own cap is the misattribution #215 removed.
  test("never blames the builder's budget for a host-level kill", () => {
    for (const outcome of [
      { exitCode: -1, signal: "SIGKILL" as const, output: "" },
      { exitCode: 137, signal: null, output: "#12 [4/8] RUN npm run build" },
    ]) {
      const killed = new BuildctlExecutionError(classifyBuildFailure(outcome));
      const reported = withBuildMemoryBudget(killed, builderMemoryBytes);

      // Nothing restates a host kill, so the budget can never reach its message.
      expect(reported).toBe(killed);
      expect(killed.kind).toBe("host-process-killed");
      expect(killed.message).not.toContain("MiB");
      expect(killed.message).not.toContain("ran out of memory");
      expect(killed.message).not.toContain("Lower what the build needs");
      expect(killed.message).toContain("stopped by the server");
    }
  });

  test("never quotes the build output in the failure it reports", () => {
    const output = [
      "#18 12.0 DATABASE_URL=postgres://app:hunter2@db:5432/app",
      'process "bun run build" did not complete successfully: cannot allocate memory',
    ].join("\n");

    const error = withBuildMemoryBudget(
      new BuildctlExecutionError(classifyBuildFailure({ exitCode: 1, signal: null, output })),
      builderMemoryBytes
    ) as BuildctlExecutionError;

    expect(error.kind).toBe("out-of-memory");
    expect(error.message).not.toContain("hunter2");
    expect(error.message).not.toContain("DATABASE_URL");
  });

  // The kind a plain compile error lands in, and what the deployment says about it, are exactly
  // what they were before host kills were split out.
  test("still reports an unclassified build failure as it always did", () => {
    const error = new BuildctlExecutionError(
      classifyBuildFailure({
        exitCode: 1,
        signal: null,
        output: 'process "npm run build" did not complete successfully: exit code: 1',
      })
    );

    expect(error.kind).toBe("unknown");
    expect(error.message).toBe("BuildKit build failed");
  });

  test("leaves an unrelated failure exactly as it was", () => {
    const buildFailure = new BuildctlExecutionError();
    const cloneFailure = new Error("Failed to clone the repository");

    expect(withBuildMemoryBudget(buildFailure, builderMemoryBytes)).toBe(buildFailure);
    expect(buildFailure.message).toBe("BuildKit build failed");
    expect(withBuildMemoryBudget(cloneFailure, builderMemoryBytes)).toBe(cloneFailure);
  });

  test("still names the failure when the builder's budget is unknown", () => {
    const error = new BuildctlExecutionError("out-of-memory");

    expect(error.message).toContain("ran out of memory");
    expect(error.message).not.toContain("MiB");
  });
});

// #163: railpack hands the checkout to buildctl as `--local context=`, so anything left in the
// working tree lands in `/app`. The image used to ship the full history and the remote URL with it.
describe("stripRepositoryGitMetadata", () => {
  async function withTempRepo(run: (repoDir: string) => Promise<void>) {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "nouva-strip-git-"));
    try {
      await run(repoDir);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  }

  test("removes a .git directory and leaves the rest of the tree", async () => {
    await withTempRepo(async (repoDir) => {
      await mkdir(path.join(repoDir, ".git", "refs"), { recursive: true });
      await writeFile(path.join(repoDir, ".git", "config"), '[remote "origin"]\n');
      await mkdir(path.join(repoDir, "src"), { recursive: true });
      await writeFile(path.join(repoDir, "src", "index.ts"), "export {};\n");
      await writeFile(path.join(repoDir, ".gitignore"), "node_modules\n");

      await stripRepositoryGitMetadata(repoDir);

      expect((await readdir(repoDir)).sort()).toEqual([".gitignore", "src"]);
    });
  });

  // A worktree or submodule checkout has `.git` as a file holding a `gitdir:` pointer, not a
  // directory, and that pointer is just as unwanted in the image.
  test("removes a .git file", async () => {
    await withTempRepo(async (repoDir) => {
      await writeFile(path.join(repoDir, ".git"), "gitdir: /var/lib/git/worktrees/app\n");

      await stripRepositoryGitMetadata(repoDir);

      expect(await readdir(repoDir)).toEqual([]);
    });
  });

  // The shallow-clone fallback in `cloneRepository` deletes and re-clones, so a repo can reach the
  // build with no `.git` at all. That must not fail the build.
  test("is a no-op when there is nothing to remove", async () => {
    await withTempRepo(async (repoDir) => {
      await writeFile(path.join(repoDir, "README.md"), "# app\n");

      await stripRepositoryGitMetadata(repoDir);

      expect(await readdir(repoDir)).toEqual(["README.md"]);
    });
  });

  // Removal must not follow a symlink out of the checkout: a repo can commit `.git` as a symlink,
  // and `rm -r` on the link itself must unlink it rather than delete the target's contents.
  test("unlinks a symlinked .git without touching the target", async () => {
    await withTempRepo(async (repoDir) => {
      const outside = path.join(repoDir, "outside");
      await mkdir(outside, { recursive: true });
      await writeFile(path.join(outside, "keep.txt"), "keep\n");
      await mkdir(path.join(repoDir, "checkout"), { recursive: true });
      await symlink(outside, path.join(repoDir, "checkout", ".git"), "dir");

      await stripRepositoryGitMetadata(path.join(repoDir, "checkout"));

      expect(await readdir(path.join(repoDir, "checkout"))).toEqual([]);
      expect(await readdir(outside)).toEqual(["keep.txt"]);
    });
  });
});

// The payloads below are the shape railpack 0.23.0 writes to `--info-out`: a single entry in
// `detectedProviders` plus flat string metadata, with boolean flags present only when true.
describe("resolveDetectedFramework", () => {
  test("uses the python runtime rather than repeating the provider", () => {
    expect(
      resolveDetectedFramework(["python"], {
        pythonRuntime: "fastapi",
        pythonPackageManager: "pip",
      })
    ).toBe("fastapi");
  });

  test("reports no framework for a plain python app", () => {
    expect(
      resolveDetectedFramework(["python"], {
        pythonRuntime: "python",
        pythonPackageManager: "pip",
      })
    ).toBeNull();
  });

  test("reports no framework when railpack supplies no framework signal", () => {
    expect(resolveDetectedFramework(["golang"], { goMod: "true", goRootFile: "true" })).toBeNull();
  });

  test("keeps node framework identity distinct from the provider", () => {
    expect(
      resolveDetectedFramework(["node"], {
        nodeRuntime: "next",
        nodePackageManager: "npm",
      })
    ).toBe("next");
  });

  test("does not treat a package manager runtime as a framework", () => {
    expect(
      resolveDetectedFramework(["node"], {
        nodeRuntime: "bun",
        nodePackageManager: "bun",
      })
    ).toBeNull();
  });

  test("does not treat an unattributed static build as a framework", () => {
    expect(
      resolveDetectedFramework(["node"], { nodeRuntime: "static", nodeIsSPA: "true" })
    ).toBeNull();
  });

  test("reads framework flags for providers that report booleans", () => {
    expect(resolveDetectedFramework(["golang"], { goMod: "true", goGin: "true" })).toBe("gin");
    expect(resolveDetectedFramework(["php"], { phpLaravel: "true" })).toBe("laravel");
    expect(resolveDetectedFramework(["ruby"], { rubyRails: "true" })).toBe("rails");
  });

  test("ignores metadata values that are not strings", () => {
    expect(resolveDetectedFramework(["python"], { pythonRuntime: 42, goGin: true })).toBeNull();
  });
});
