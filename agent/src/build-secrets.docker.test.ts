import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { buildDockerfileBuildctlArgs } from "./build.js";

/**
 * Builds a Dockerfile with the buildctl arguments the agent produces, against the BuildKit release
 * the agent runs, instead of asserting the arguments' text: whether a step can read a service
 * variable as a secret, and whether its value stays out of the image, only show up in a real build.
 *
 * Gated because it needs a Docker daemon, runs a privileged `moby/buildkit` container and pulls
 * `alpine`:
 *   RUN_DOCKER_INTEGRATION_TESTS=true bun test agent/src/build-secrets.docker.test.ts
 *
 * The container is named `nouva532-agent-<run id>-buildkitd` (the issue that introduced build
 * secrets for Dockerfile builds), publishes no ports, and is removed after the run.
 */
const dockerDescribe =
  process.env.RUN_DOCKER_INTEGRATION_TESTS === "true" ? describe : describe.skip;

const BUILDKIT_IMAGE = "moby/buildkit:v0.17.0";
const CONTAINER = `nouva532-agent-${randomBytes(3).toString("hex")}-buildkitd`;
const SECRET = `nouva532-${randomBytes(12).toString("hex")}`;
const VISIBLE_MARKER = "nouva532-visible-marker";
const TEST_TIMEOUT_MS = 300_000;

// The secret is read during the build but only its digest is written into the image, so the image
// can prove the step saw the right value without holding it.
const DOCKERFILE = `FROM alpine:3.20
RUN --mount=type=secret,id=NPM_TOKEN echo "file:$(sha256sum /run/secrets/NPM_TOKEN | cut -d' ' -f1)" > /from-file
RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN echo "env:$(printf %s "$NPM_TOKEN" | sha256sum | cut -d' ' -f1)" > /from-env
RUN printf 'nouva532-%s\\n' visible-marker > /marker
`;

function run(
  args: string[],
  env: Record<string, string | undefined> = process.env
): { output: string; exitCode: number } {
  const result = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe", env });
  return {
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
    exitCode: result.exitCode,
  };
}

function docker(args: string[], env?: Record<string, string | undefined>): string {
  const result = run(args, env);
  if (result.exitCode !== 0) {
    throw new Error(
      `docker ${args.slice(0, 3).join(" ")} exited ${result.exitCode}: ${result.output}`
    );
  }
  return result.output;
}

dockerDescribe("Dockerfile build secrets against BuildKit", () => {
  let workDir = "";
  let args: string[] = [];
  let buildLog = "";
  let image: Buffer = Buffer.alloc(0);

  beforeAll(async () => {
    // Under the home directory so Docker Desktop can bind-mount it as well as a Linux daemon can.
    workDir = await mkdtemp(path.join(os.homedir(), ".nouva532-build-secrets-"));
    await mkdir(path.join(workDir, "context"));
    await mkdir(path.join(workDir, "out"));
    await writeFile(path.join(workDir, "context", "Dockerfile"), DOCKERFILE, "utf8");

    run(["rm", "-f", CONTAINER]);
    docker([
      "run",
      "-d",
      "--privileged",
      "--name",
      CONTAINER,
      "-v",
      `${workDir}:/work`,
      BUILDKIT_IMAGE,
    ]);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (run(["exec", CONTAINER, "buildctl", "debug", "workers"]).exitCode === 0) {
        break;
      }
      Bun.spawnSync(["sleep", "0.5"]);
    }

    args = buildDockerfileBuildctlArgs({
      buildkitAddress: "unix:///run/buildkit/buildkitd.sock",
      // The agent still passes every variable as a build argument too; a Dockerfile that does not
      // declare the ARG never records it.
      buildArgs: { NPM_TOKEN: SECRET },
      secretEnvKeys: ["NPM_TOKEN"],
      contextDir: "/work/context",
      dockerfileDir: "/work/context",
      dockerfileName: "Dockerfile",
      // Uncompressed layers, so a scan of the archive's bytes sees every file the image holds.
      output:
        "type=docker,name=nouva532-build-secrets:test,dest=/work/out/image.tar,compression=uncompressed",
    });
    // `-e NPM_TOKEN` copies the value from this process's environment, as buildctl reads it from
    // the agent's.
    buildLog = docker(["exec", "-e", "NPM_TOKEN", CONTAINER, "buildctl", ...args], {
      ...process.env,
      NPM_TOKEN: SECRET,
    });
    image = await readFile(path.join(workDir, "out", "image.tar"));
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    run(["rm", "-f", CONTAINER]);
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("names the secret in argv without its value", () => {
    expect(args).toContain("id=NPM_TOKEN,env=NPM_TOKEN");
    const secretSpecs = args.filter((_, index) => args[index - 1] === "--secret");
    expect(secretSpecs.join(" ")).not.toContain(SECRET);
  });

  test("lets a RUN step read the secret as a file and as an environment variable", () => {
    const digest = createHash("sha256").update(SECRET).digest("hex");
    expect(image.includes(`file:${digest}`)).toBe(true);
    expect(image.includes(`env:${digest}`)).toBe(true);
  });

  test("keeps the secret out of the image's layers, config and history", () => {
    // The scan sees what a layer holds: the marker is only spelled out in a file, never in the
    // Dockerfile or history.
    expect(image.includes(VISIBLE_MARKER)).toBe(true);
    expect(image.includes(SECRET)).toBe(false);
  });

  // This is buildctl's raw output, never passed through the agent's redactor: it proves BuildKit
  // itself does not print a mounted secret, not that the redactor ran.
  test("keeps the secret out of the build log", () => {
    expect(buildLog).toContain("DONE");
    expect(buildLog).not.toContain(SECRET);
  });
});
