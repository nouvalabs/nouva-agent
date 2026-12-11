import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isBuildSecretId } from "@repo/runtime/build-secrets";
import { readStaticResponseHeaders } from "@repo/runtime/static-response-headers";
import { type BuildLogEmitter, buildProgressEntry, streamCommand } from "./build-logs.js";
import type { DockerApiClient } from "./docker-api.js";
import type {
  AgentImageStoreMode,
  AppBuildConfig,
  AppBuildType,
  AppDockerfileBuildConfig,
  AppRailpackBuildConfig,
  AppStaticBuildConfig,
  BuildLogStage,
  ServiceResourceLimits,
} from "./protocol.js";
import { createBuildLogRedactor, redactSensitiveText } from "./security.js";
import {
  renderStaticSiteNginxConfig,
  STATIC_SITE_ROOT,
  type StaticSiteServing,
} from "./static-site.js";

const execFile = promisify(execFileCallback);

const RAILPACK_BIN = process.env.RAILPACK_PATH || "railpack";
const BUILDCTL_BIN = process.env.BUILDCTL_PATH || "buildctl";

const DEFAULT_APP_BUILD_ROOT = ".";
const DEFAULT_DOCKERFILE_PATH = "Dockerfile";
const DEFAULT_DOCKER_CONTEXT_PATH = ".";
const DEFAULT_STATIC_PUBLISH_DIRECTORY = "dist";

interface ResolvedAppBuildSettings {
  appBuildType: AppBuildType;
  appBuildConfig: AppBuildConfig;
}

export interface BuildAppOptions {
  docker: Pick<DockerApiClient, "inspectImage" | "loadImage">;
  repoUrl: string;
  commitHash: string;
  deploymentId: string;
  envVars: Record<string, string>;
  resourceLimits: ServiceResourceLimits | null;
  imageStoreMode: AgentImageStoreMode;
  localRegistryHost: string;
  localRegistryPort: number;
  buildkitAddress: string;
  /** Memory cap applied to this deployment's scoped BuildKit daemon, named when a build runs out. */
  builderMemoryBytes: number | null;
  appBuildType?: AppBuildType | null;
  appBuildConfig?: AppBuildConfig | null;
  /** Which of `envVars` the platform generated. See `createBuildLogRedactor`. */
  platformGeneratedValues?: readonly string[];
  /** Receives clone, analyze and BuildKit output as it is produced. */
  onBuildLog?: BuildLogEmitter;
}

export interface BuildAppResult {
  imageUrl: string;
  imageId: string | null;
  imageSha: string | null;
  buildDuration: number;
  detectedLanguage: string | null;
  detectedFramework: string | null;
  languageVersion: string | null;
  internalPort: number | null;
}

interface StrategyBuildResult {
  imageId: string | null;
  imageSha: string | null;
  detectedLanguage: string | null;
  detectedFramework: string | null;
  languageVersion: string | null;
  internalPort: number | null;
}

interface BuildctlImageBuildOptions {
  buildkitAddress: string;
  buildArgs?: Record<string, string>;
  /**
   * Variables in the buildctl process environment that the build may mount as secrets, each under
   * its own name. Only names travel in argv; buildctl reads the values from its environment.
   */
  secretEnvKeys?: readonly string[];
  contextDir: string;
  dockerfileDir: string;
  dockerfileName: string;
  output: string;
  targetStage?: string | null;
}

interface BuildImageOutput {
  archivePath: string | null;
  buildctlOutput: string;
  imageUrl: string;
}

const MEBIBYTE = 1024 * 1024;

export type BuildFailureKind = "out-of-memory" | "host-process-killed" | "unknown";

/** How a build step ended: everything the failure classification is allowed to look at. */
export interface BuildProcessOutcome {
  exitCode: number;
  signal: NodeJS.Signals | null;
  output: string;
}

/**
 * Output that only a memory kill produces: runc reports the refused allocation as `cannot allocate
 * memory`, a step killed by the cgroup surfaces as `exit code: 137` (128 + SIGKILL), Docker and the
 * kernel name the kill outright, and V8 reports the heap ceiling it derives from the same cgroup
 * limit as `JavaScript heap out of memory`. Matching these literals rather than the word "memory"
 * is what keeps a compile error that merely mentions memory out of this class.
 */
const OUT_OF_MEMORY_SIGNATURES: readonly RegExp[] = [
  /cannot allocate memory/i,
  /\bexit (?:code|status):? 137\b/i,
  /\bOOMKilled\b/i,
  /\boom-kill\b/i,
  /out of memory: killed process/i,
  /JavaScript heap out of memory/i,
];

/**
 * `ResourceExhausted` and a bare `SIGKILL` are deliberately absent above, and are not combined into
 * a weaker rule either. Both are ambiguous — the first is the gRPC status a registry or cloud API
 * returns for a quota refusal, the second is how a test runner reports its own timeout kill — and
 * an output-wide "both appear" rule lets two unrelated lines vouch for each other, turning a quota
 * failure into memory remediation. They also buy nothing: measured against BuildKit v0.17.0 on a
 * memory-capped daemon, both an allocation refused (`dd bs=1G`) and a step the kernel OOM-killed
 * (`tail /dev/zero`, `oom-kill:constraint=CONSTRAINT_MEMCG`) report the same decisive line —
 * `process "..." did not complete successfully: cannot allocate memory` — with `ResourceExhausted`
 * only ever appearing as a prefix on that same line, no `SIGKILL` anywhere, and buildctl itself
 * exiting 1. A real builder OOM is always caught by a signature above.
 */
export function classifyBuildFailure(outcome: BuildProcessOutcome): BuildFailureKind {
  if (OUT_OF_MEMORY_SIGNATURES.some((signature) => signature.test(outcome.output))) {
    return "out-of-memory";
  }

  // The process this outcome describes is `buildctl`, which runs on the agent host and drives the
  // scoped daemon over TCP — never inside the memory-capped builder, and streaming its output
  // rather than buffering it. So the builder's cgroup has no way to kill it, and a builder OOM
  // reaches it as the output matched above. Nothing in the agent kills a build process either
  // (`streamCommand` has no timeout, abort or kill path), so a SIGKILL on the client itself — exit
  // code 137 being that same kill seen through an exit status — came from outside the build:
  // host-wide memory pressure, or an operator. That is a real failure worth naming, but it is not
  // the service's builder budget and must never be reported as it (#255).
  if (outcome.signal === "SIGKILL" || outcome.exitCode === 137) {
    return "host-process-killed";
  }

  return "unknown";
}

/**
 * The message is derived from the classification alone and never quotes the build output, because
 * this string is the deployment's failure summary and the output can carry build secrets.
 */
function describeBuildFailure(kind: BuildFailureKind, builderMemoryBytes: number | null): string {
  switch (kind) {
    case "out-of-memory": {
      const budget =
        builderMemoryBytes !== null && builderMemoryBytes > 0
          ? ` Its builder is limited to ${Math.round(builderMemoryBytes / MEBIBYTE)} MiB, a fixed share of the server's memory that the service's own memory limit does not change.`
          : "";

      return `The build ran out of memory.${budget} Lower what the build needs (for example reduce build parallelism or disable source maps) or run it on a server with more memory.`;
    }
    // Says only what the kill proves: it came from the server, not from this build's own limits.
    // Naming a budget here would be the misattribution the kind exists to avoid.
    case "host-process-killed":
      return "The build was stopped by the server: something outside the build killed its process, most often the host reclaiming memory while other work ran alongside it. Retry the deployment, and if it keeps happening check what else the server is running while builds are in flight.";
    case "unknown":
      return "BuildKit build failed";
  }
}

export class BuildctlExecutionError extends Error {
  readonly kind: BuildFailureKind;

  constructor(kind: BuildFailureKind = "unknown", builderMemoryBytes: number | null = null) {
    super(describeBuildFailure(kind, builderMemoryBytes));
    this.name = "BuildctlExecutionError";
    this.kind = kind;
  }
}

export function toSafeBuildctlExecutionError(error: unknown): BuildctlExecutionError {
  if (error instanceof BuildctlExecutionError) {
    return error;
  }

  return new BuildctlExecutionError();
}

/**
 * Restates an out-of-memory build failure with the budget its builder was actually given. The step
 * that fails is several layers below the option carrying that budget, so the classification travels
 * up on the error and the number is filled in once, at the boundary that knows it.
 *
 * Only that one kind is restated. Every other failure — a host-level kill above all — is returned
 * untouched, because the builder's budget is not what it ran into.
 */
export function withBuildMemoryBudget(error: unknown, builderMemoryBytes: number | null): unknown {
  if (!(error instanceof BuildctlExecutionError) || error.kind !== "out-of-memory") {
    return error;
  }

  return new BuildctlExecutionError(error.kind, builderMemoryBytes);
}

interface StreamedBuildCommandOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stage: BuildLogStage;
  /**
   * Whether the step's work happens inside the deployment's scoped BuildKit daemon, and so under
   * its memory cap. Only those failures may be blamed on, and reported against, that budget.
   */
  runsInBuilder: boolean;
  onBuildLog?: BuildLogEmitter;
}

/**
 * Runs one step of a build, forwarding its output to the deployment's build log as it is produced.
 * The emitter `buildApp` hands down is already wrapped in this build's redactor, so every line —
 * including the ones this function writes itself — is redacted before it leaves the agent; the
 * control plane redacts again on ingest.
 */
async function runStreamedBuildCommand(
  options: StreamedBuildCommandOptions
): Promise<{ stdout: string; stderr: string }> {
  const onBuildLog = options.onBuildLog;
  const result = await streamCommand({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    onLine: onBuildLog
      ? (line, stream) => {
          onBuildLog({
            type: stream,
            line,
            timestamp: Date.now(),
            stage: options.stage,
          });
        }
      : undefined,
  });

  if (result.exitCode !== 0 || result.signal !== null) {
    onBuildLog?.({
      type: "stderr",
      line: result.signal
        ? `[nouva] ${options.stage} step terminated with signal ${result.signal}`
        : `[nouva] ${options.stage} step exited with code ${result.exitCode}`,
      timestamp: Date.now(),
      stage: options.stage,
    });
    throw new BuildctlExecutionError(
      options.runsInBuilder
        ? classifyBuildFailure({
            exitCode: result.exitCode,
            signal: result.signal,
            output: `${result.stdout}\n${result.stderr}`,
          })
        : "unknown"
    );
  }

  return { stdout: result.stdout, stderr: result.stderr };
}

function buildEnvVars(envVars: Record<string, string>): Record<string, string> {
  return {
    ...process.env,
    NODE_ENV: "production",
    ...envVars,
  };
}

function normalizeRepoRelativePath(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "/" || trimmed === "./" || trimmed === ".") {
    return fallback;
  }

  const normalized = trimmed.replace(/^\.\/+/, "").replace(/^\/+|\/+$/g, "");
  return normalized.length > 0 ? normalized : fallback;
}

export function normalizeAppBuildSettings(
  appBuildType: AppBuildType | null | undefined,
  appBuildConfig: AppBuildConfig | null | undefined
): ResolvedAppBuildSettings {
  const resolvedBuildType = appBuildType ?? "railpack";

  switch (resolvedBuildType) {
    case "dockerfile": {
      const config = (appBuildConfig ?? {}) as Partial<AppDockerfileBuildConfig>;
      const buildRoot = normalizeRepoRelativePath(config.buildRoot, DEFAULT_APP_BUILD_ROOT);

      return {
        appBuildType: resolvedBuildType,
        appBuildConfig: {
          buildRoot,
          dockerfilePath: normalizeRepoRelativePath(config.dockerfilePath, DEFAULT_DOCKERFILE_PATH),
          dockerContextPath: normalizeRepoRelativePath(
            config.dockerContextPath,
            DEFAULT_DOCKER_CONTEXT_PATH
          ),
          dockerBuildStage: config.dockerBuildStage?.trim() || null,
        },
      };
    }
    case "static": {
      const config = (appBuildConfig ?? {}) as Partial<AppStaticBuildConfig>;
      return {
        appBuildType: resolvedBuildType,
        appBuildConfig: {
          buildRoot: normalizeRepoRelativePath(config.buildRoot, DEFAULT_APP_BUILD_ROOT),
          publishDirectory: normalizeRepoRelativePath(
            config.publishDirectory,
            DEFAULT_STATIC_PUBLISH_DIRECTORY
          ),
          spaFallback: config.spaFallback ?? false,
          // Refused here, before anything is built, rather than rendered into the server config.
          responseHeaders: readStaticResponseHeaders(config.responseHeaders),
        },
      };
    }
    default: {
      const config = (appBuildConfig ?? {}) as Partial<AppRailpackBuildConfig>;
      return {
        appBuildType: "railpack",
        appBuildConfig: {
          buildRoot: normalizeRepoRelativePath(config.buildRoot, DEFAULT_APP_BUILD_ROOT),
        },
      };
    }
  }
}

function extractImageSha(output: string): string | null {
  const match = output.match(/sha256:[a-f0-9]{64}/);
  return match ? match[0] : null;
}

async function cloneRepository(
  repoUrl: string,
  commitHash: string,
  targetDir: string,
  onBuildLog?: BuildLogEmitter
): Promise<void> {
  try {
    await execFile("git", ["clone", "--depth", "1", repoUrl, targetDir]);
    await execFile("git", ["-C", targetDir, "fetch", "--depth", "1", "origin", commitHash]);
    await execFile("git", ["-C", targetDir, "checkout", commitHash]);
  } catch {
    await rm(targetDir, { recursive: true, force: true });
    try {
      await execFile("git", ["clone", repoUrl, targetDir]);
      await execFile("git", ["-C", targetDir, "checkout", commitHash]);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Repository clone failed";
      const safeMessage = redactSensitiveText(message);
      onBuildLog?.({
        type: "stderr",
        line: safeMessage,
        timestamp: Date.now(),
        stage: "cloning",
      });
      throw new Error(safeMessage);
    }
  }
}

/**
 * Delete the checkout's git metadata before anything reads the tree as a build context.
 *
 * Every strategy hands a directory under `repoDir` to buildctl as `--local context=`, and railpack's
 * generated plan copies that context wholesale into `/app`. Without this the shipped image carries
 * the full history, the remote URL (including any credentials baked into it), the reflog and any
 * hooks. Nothing downstream needs it: the commit being built is control-plane supplied via
 * `payload.commitHash`, never read back out of `.git`.
 *
 * `.git` is a file rather than a directory in a worktree checkout, so this removes either.
 */
export async function stripRepositoryGitMetadata(repoDir: string): Promise<void> {
  await rm(path.join(repoDir, ".git"), { recursive: true, force: true });
}

/**
 * Railpack metadata keys whose value names the framework, in provider order.
 *
 * Railpack plans with exactly one language provider per build, so at most one of these is ever
 * present in a single info payload; the order only settles a hypothetical tie.
 */
const RAILPACK_FRAMEWORK_RUNTIME_KEYS = ["pythonRuntime", "nodeRuntime", "javaFramework"] as const;

/**
 * Railpack framework flags, which are only emitted when true, mapped to the framework they mean.
 */
const RAILPACK_FRAMEWORK_FLAGS: ReadonlyArray<readonly [key: string, framework: string]> = [
  ["goGin", "gin"],
  ["phpLaravel", "laravel"],
  ["rubyRails", "rails"],
];

/**
 * Runtime values that name a packaging choice rather than a framework. Railpack falls back to the
 * provider name (`python`, `node`) when it recognizes no framework, reports `bun` when Bun is
 * merely the package manager, and reports `static` for a single-page app it could not attribute.
 */
const RAILPACK_NON_FRAMEWORK_RUNTIMES = new Set(["bun", "static"]);

/**
 * Resolve the framework Railpack detected, or null when it detected none.
 *
 * A provider is not a framework. Railpack reports exactly one entry in `detectedProviders` (its
 * `BuildResult` is built from a single detected provider name), so the previous
 * `providers[1] ?? providers[0]` fallback could never do anything but repeat the language — every
 * Railpack deployment rendered as `python / python`, `node / node` and so on. The framework is
 * carried separately in `metadata`, either as a runtime string or as a boolean flag.
 */
export function resolveDetectedFramework(
  providers: readonly string[],
  metadata: Record<string, unknown>
): string | null {
  for (const key of RAILPACK_FRAMEWORK_RUNTIME_KEYS) {
    const runtime = metadata[key];
    if (typeof runtime !== "string") {
      continue;
    }

    const framework = runtime.trim();
    const normalized = framework.toLowerCase();
    if (!framework || RAILPACK_NON_FRAMEWORK_RUNTIMES.has(normalized)) {
      continue;
    }

    if (providers.some((provider) => provider.toLowerCase() === normalized)) {
      continue;
    }

    return framework;
  }

  for (const [key, framework] of RAILPACK_FRAMEWORK_FLAGS) {
    if (metadata[key] === "true") {
      return framework;
    }
  }

  return null;
}

function inferBuildMetadata(info: Record<string, unknown>): {
  detectedLanguage: string | null;
  detectedFramework: string | null;
  languageVersion: string | null;
  internalPort: number | null;
} {
  const providers = Array.isArray(info.detectedProviders)
    ? info.detectedProviders.filter((value): value is string => typeof value === "string")
    : [];
  const metadata =
    typeof info.metadata === "object" && info.metadata !== null
      ? (info.metadata as Record<string, string>)
      : {};

  const portCandidate = metadata.PORT || metadata.port || metadata.APP_PORT || metadata.app_port;
  const parsedPort = portCandidate ? Number(portCandidate) : null;

  return {
    detectedLanguage: providers[0] ?? null,
    detectedFramework: resolveDetectedFramework(providers, metadata),
    languageVersion:
      metadata.NODE_VERSION ??
      metadata.PYTHON_VERSION ??
      metadata.GO_VERSION ??
      metadata.RUBY_VERSION ??
      null,
    internalPort:
      parsedPort && Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
        ? parsedPort
        : null,
  };
}

function resolveBuildRootDirectory(repoDir: string, buildRoot: string): string {
  return buildRoot === "." ? repoDir : path.join(repoDir, buildRoot);
}

function resolvePathWithinBuildRoot(buildRootDir: string, relativePath: string): string {
  return relativePath === "." ? buildRootDir : path.join(buildRootDir, relativePath);
}

function buildRegistryImageUrl(options: {
  deploymentId: string;
  localRegistryHost: string;
  localRegistryPort: number;
  suffix?: string;
}): string {
  const imageTag = options.suffix
    ? `nouva-app:${options.deploymentId}-${options.suffix}`
    : `nouva-app:${options.deploymentId}`;
  return `${options.localRegistryHost}:${options.localRegistryPort}/${imageTag}`;
}

function buildLocalImageUrl(options: { deploymentId: string; suffix?: string }): string {
  return options.suffix
    ? `nouva-app:${options.deploymentId}-${options.suffix}`
    : `nouva-app:${options.deploymentId}`;
}

function buildImageUrl(options: {
  deploymentId: string;
  imageStoreMode: AgentImageStoreMode;
  localRegistryHost: string;
  localRegistryPort: number;
  suffix?: string;
}): string {
  return options.imageStoreMode === "local-registry"
    ? buildRegistryImageUrl(options)
    : buildLocalImageUrl(options);
}

function createBuildImageOutput(options: {
  tempRoot: string;
  imageUrl: string;
  imageStoreMode: AgentImageStoreMode;
}): BuildImageOutput {
  if (options.imageStoreMode === "local-registry") {
    return {
      archivePath: null,
      buildctlOutput: `type=image,name=${options.imageUrl},push=true,registry.insecure=true,registry.http=true`,
      imageUrl: options.imageUrl,
    };
  }

  const sanitizedImageName = options.imageUrl.replace(/[^a-zA-Z0-9_.-]+/g, "-");
  const archivePath = path.join(options.tempRoot, `${sanitizedImageName}.tar`);
  return {
    archivePath,
    buildctlOutput: `type=docker,name=${options.imageUrl},dest=${archivePath}`,
    imageUrl: options.imageUrl,
  };
}

function buildLocalDirectoryOutput(destDir: string): string {
  return `type=local,dest=${destDir}`;
}

export function buildRailpackBuildctlArgs(options: {
  buildkitAddress: string;
  buildRootDir: string;
  planDir: string;
  planFileName: string;
  output: string;
  envVarKeys?: string[];
}): string[] {
  if (path.resolve(options.planDir) === path.resolve(options.buildRootDir)) {
    throw new Error("railpack plan directory must not be the build context");
  }
  const args = [
    "--addr",
    options.buildkitAddress,
    "build",
    // Plain progress is one line per step on stderr, which is what makes the build streamable.
    "--progress",
    "plain",
    "--frontend",
    "gateway.v0",
    "--opt",
    "source=ghcr.io/railwayapp/railpack-frontend:latest",
    "--opt",
    `filename=${options.planFileName}`,
    "--local",
    `context=${options.buildRootDir}`,
    // The plan lists every service env var name under `secrets`, and railpack copies the whole
    // context into the image, so the plan and info files live in their own local that only the
    // frontend reads. Otherwise they ship inside the app image at /app.
    "--local",
    `dockerfile=${options.planDir}`,
    "--output",
    options.output,
    "--opt",
    "platform=linux/amd64",
  ];

  for (const key of (options.envVarKeys ?? []).filter(isBuildSecretId)) {
    args.push("--secret", `id=${key},env=${key}`);
  }

  return args;
}

/**
 * The plan names each variable passed here as a build secret, so it takes the same names
 * `buildRailpackBuildctlArgs` supplies as secrets and never mounts one buildctl does not provide.
 */
export function buildRailpackPrepareArgs(options: {
  planFile: string;
  infoFile: string;
  envVarKeys: readonly string[];
  buildRootDir: string;
}): string[] {
  const args = ["prepare", "--plan-out", options.planFile, "--info-out", options.infoFile];
  for (const key of options.envVarKeys.filter(isBuildSecretId)) {
    args.push("--env", `${key}=\${${key}}`);
  }
  args.push(options.buildRootDir);
  return args;
}

export function buildDockerfileBuildctlArgs(options: BuildctlImageBuildOptions): string[] {
  const args = [
    "--addr",
    options.buildkitAddress,
    "build",
    // Plain progress is one line per step on stderr, which is what makes the build streamable.
    "--progress",
    "plain",
    "--frontend",
    "dockerfile.v0",
    "--local",
    `context=${options.contextDir}`,
    "--local",
    `dockerfile=${options.dockerfileDir}`,
    "--output",
    options.output,
    "--opt",
    `filename=${options.dockerfileName}`,
    "--opt",
    "platform=linux/amd64",
  ];

  for (const key of Object.keys(options.buildArgs ?? {}).sort()) {
    args.push("--opt", `build-arg:${key}=${options.buildArgs![key]}`);
  }

  for (const key of [...(options.secretEnvKeys ?? [])].filter(isBuildSecretId).sort()) {
    args.push("--secret", `id=${key},env=${key}`);
  }

  if (options.targetStage) {
    args.push("--opt", `target=${options.targetStage}`);
  }

  return args;
}

async function runBuildctlBuild(
  options: BuildctlImageBuildOptions,
  env: NodeJS.ProcessEnv = process.env,
  logging: { onBuildLog?: BuildLogEmitter } = {}
): Promise<string | null> {
  try {
    const { stdout, stderr } = await runStreamedBuildCommand({
      command: BUILDCTL_BIN,
      args: buildDockerfileBuildctlArgs(options),
      cwd: options.contextDir,
      env,
      stage: "building",
      runsInBuilder: true,
      ...(logging.onBuildLog ? { onBuildLog: logging.onBuildLog } : {}),
    });

    return extractImageSha(`${stdout}\n${stderr}`);
  } catch (error) {
    throw toSafeBuildctlExecutionError(error);
  }
}

async function loadBuiltImageIfNeeded(
  docker: Pick<DockerApiClient, "inspectImage" | "loadImage">,
  output: BuildImageOutput
): Promise<string | null> {
  if (!output.archivePath) {
    return null;
  }

  const archive = await readFile(output.archivePath);
  await docker.loadImage(archive);
  const inspection = await docker.inspectImage(output.imageUrl);
  return inspection?.Id ?? null;
}

async function prepareRailpackPlan(
  buildRootDir: string,
  planDir: string,
  envVars: Record<string, string>,
  onBuildLog?: BuildLogEmitter
): Promise<{
  childEnv: NodeJS.ProcessEnv;
  info: Record<string, unknown>;
  planFileName: string;
}> {
  const childEnv = buildEnvVars(envVars);
  const infoFileName = "railpack-info.json";
  const planFileName = "railpack-plan.json";
  const planFile = path.join(planDir, planFileName);
  const infoFile = path.join(planDir, infoFileName);

  // Both files are written outside the build context: the plan names every env var as a build
  // secret and railpack copies the context wholesale into the image.
  const prepareArgs = buildRailpackPrepareArgs({
    planFile,
    infoFile,
    envVarKeys: Object.keys(envVars),
    buildRootDir,
  });

  onBuildLog?.(buildProgressEntry("analyzing", "Analyzing the repository", 20));
  await runStreamedBuildCommand({
    command: RAILPACK_BIN,
    args: prepareArgs,
    cwd: buildRootDir,
    env: childEnv,
    stage: "analyzing",
    // railpack's analysis runs on the agent host, outside the builder's cgroup, so a failure here
    // is never the builder's budget.
    runsInBuilder: false,
    ...(onBuildLog ? { onBuildLog } : {}),
  });

  const infoRaw = await readFile(infoFile, "utf8");
  return {
    childEnv,
    info: JSON.parse(infoRaw) as Record<string, unknown>,
    planFileName,
  };
}

async function runRailpackBuildctl(options: {
  buildRootDir: string;
  planDir: string;
  buildkitAddress: string;
  childEnv: NodeJS.ProcessEnv;
  envVarKeys: string[];
  output: string;
  planFileName: string;
  onBuildLog?: BuildLogEmitter;
}): Promise<string | null> {
  try {
    const { stdout, stderr } = await runStreamedBuildCommand({
      command: BUILDCTL_BIN,
      args: buildRailpackBuildctlArgs({
        buildkitAddress: options.buildkitAddress,
        buildRootDir: options.buildRootDir,
        planDir: options.planDir,
        planFileName: options.planFileName,
        output: options.output,
        envVarKeys: options.envVarKeys,
      }),
      cwd: options.buildRootDir,
      env: options.childEnv,
      stage: "building",
      runsInBuilder: true,
      ...(options.onBuildLog ? { onBuildLog: options.onBuildLog } : {}),
    });

    return extractImageSha(`${stdout}\n${stderr}`);
  } catch (error) {
    throw toSafeBuildctlExecutionError(error);
  }
}

// Prepares the railpack plan in a private temporary directory, runs the build, and removes the
// plan afterwards. The plan directory is the frontend's `dockerfile` local, never the context.
async function runRailpackBuild(options: {
  buildRootDir: string;
  envVars: Record<string, string>;
  buildkitAddress: string;
  output: string;
  onBuildLog?: BuildLogEmitter;
}): Promise<{ imageSha: string | null; info: Record<string, unknown> }> {
  const planDir = await mkdtemp(path.join(os.tmpdir(), "nouva-railpack-plan-"));
  try {
    const prepared = await prepareRailpackPlan(
      options.buildRootDir,
      planDir,
      options.envVars,
      options.onBuildLog
    );
    options.onBuildLog?.(buildProgressEntry("building", "Building the image", 40));
    const imageSha = await runRailpackBuildctl({
      buildRootDir: options.buildRootDir,
      planDir,
      buildkitAddress: options.buildkitAddress,
      childEnv: prepared.childEnv,
      envVarKeys: Object.keys(options.envVars),
      output: options.output,
      planFileName: prepared.planFileName,
      ...(options.onBuildLog ? { onBuildLog: options.onBuildLog } : {}),
    });
    return { imageSha, info: prepared.info };
  } finally {
    await rm(planDir, { recursive: true, force: true });
  }
}

async function buildRailpackApplication(options: {
  docker: Pick<DockerApiClient, "inspectImage" | "loadImage">;
  buildRootDir: string;
  envVars: Record<string, string>;
  buildkitAddress: string;
  output: BuildImageOutput;
  onBuildLog?: BuildLogEmitter;
}): Promise<StrategyBuildResult> {
  const built = await runRailpackBuild({
    buildRootDir: options.buildRootDir,
    envVars: options.envVars,
    buildkitAddress: options.buildkitAddress,
    output: options.output.buildctlOutput,
    ...(options.onBuildLog ? { onBuildLog: options.onBuildLog } : {}),
  });
  const imageId = await loadBuiltImageIfNeeded(options.docker, options.output);

  return {
    imageId,
    imageSha: built.imageSha,
    ...inferBuildMetadata(built.info),
  };
}

export function detectDockerfileExposedPort(dockerfileSource: string): number | null {
  let detectedPort: number | null = null;

  for (const line of dockerfileSource.split(/\r?\n/)) {
    const sanitized = line.replace(/#.*/, "").trim();
    if (!sanitized.toUpperCase().startsWith("EXPOSE ")) {
      continue;
    }

    const values = sanitized.slice("EXPOSE ".length).trim().split(/\s+/);
    for (const value of values) {
      const match = value.match(/^(\d{1,5})(?:\/tcp)?$/i);
      if (!match) {
        continue;
      }

      const port = Number(match[1]);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        detectedPort = port;
        break;
      }
    }
  }

  return detectedPort;
}

async function buildDockerfileApplication(options: {
  docker: Pick<DockerApiClient, "inspectImage" | "loadImage">;
  buildRootDir: string;
  dockerfilePath: string;
  dockerContextPath: string;
  dockerBuildStage?: string | null;
  envVars: Record<string, string>;
  buildkitAddress: string;
  output: BuildImageOutput;
  onBuildLog?: BuildLogEmitter;
}): Promise<StrategyBuildResult> {
  const dockerfileAbsolutePath = resolvePathWithinBuildRoot(
    options.buildRootDir,
    options.dockerfilePath
  );
  const contextDir = resolvePathWithinBuildRoot(options.buildRootDir, options.dockerContextPath);
  const dockerfileSource = await readFile(dockerfileAbsolutePath, "utf8");

  options.onBuildLog?.(buildProgressEntry("building", "Building the image", 40));
  const imageSha = await runBuildctlBuild(
    {
      buildkitAddress: options.buildkitAddress,
      buildArgs: options.envVars,
      secretEnvKeys: Object.keys(options.envVars),
      contextDir,
      dockerfileDir: path.dirname(dockerfileAbsolutePath),
      dockerfileName: path.basename(dockerfileAbsolutePath),
      output: options.output.buildctlOutput,
      targetStage: options.dockerBuildStage ?? null,
    },
    buildEnvVars(options.envVars),
    options.onBuildLog ? { onBuildLog: options.onBuildLog } : {}
  );
  const imageId = await loadBuiltImageIfNeeded(options.docker, options.output);

  return {
    imageId,
    imageSha,
    detectedLanguage: null,
    detectedFramework: null,
    languageVersion: null,
    internalPort: detectDockerfileExposedPort(dockerfileSource),
  };
}

function resolveContainerPublishDirectory(publishDirectory: string): string {
  const normalized = normalizeRepoRelativePath(publishDirectory, ".");
  if (normalized === ".") {
    return "/app";
  }

  return path.posix.join("/app", normalized);
}

/** Expects `nginx.conf`, from `renderStaticSiteNginxConfig`, beside it in the build context. */
export function buildStaticRuntimeDockerfile(options: {
  intermediateImageUrl?: string;
  publishDirectoryInContext?: string;
  publishDirectoryInImage?: string;
}): string {
  const copyInstruction =
    options.intermediateImageUrl && options.publishDirectoryInImage
      ? `COPY --from=${options.intermediateImageUrl} ${options.publishDirectoryInImage}/ ${STATIC_SITE_ROOT}/`
      : options.publishDirectoryInContext
        ? `COPY ${options.publishDirectoryInContext}/ ${STATIC_SITE_ROOT}/`
        : null;

  if (!copyInstruction) {
    throw new Error("Static runtime Dockerfile requires an image source or build-context source");
  }

  // The generated config replaces the image's default one with or without the SPA fallback, so
  // compression, cache headers and the dotfile rule never depend on that setting. Testing it here
  // turns a config nginx refuses into a failed build, instead of a release that crash-loops.
  const lines = [
    "FROM nginx:1.27-alpine",
    copyInstruction,
    "COPY nginx.conf /etc/nginx/conf.d/default.conf",
    "RUN nginx -t",
    "EXPOSE 80",
  ];

  return `${lines.join("\n")}\n`;
}

async function buildStaticApplication(options: {
  docker: Pick<DockerApiClient, "inspectImage" | "loadImage">;
  tempRoot: string;
  buildRootDir: string;
  publishDirectory: string;
  serving: StaticSiteServing;
  envVars: Record<string, string>;
  buildkitAddress: string;
  deploymentId: string;
  imageStoreMode: AgentImageStoreMode;
  localRegistryHost: string;
  localRegistryPort: number;
  output: BuildImageOutput;
  onBuildLog?: BuildLogEmitter;
}): Promise<StrategyBuildResult> {
  const runtimeDir = path.join(options.tempRoot, "static-runtime");
  await mkdir(runtimeDir, { recursive: true });
  const publishDirectoryInImage = resolveContainerPublishDirectory(options.publishDirectory);

  let detectedLanguage: string | null = null;
  let detectedFramework: string | null = null;
  let languageVersion: string | null = null;

  if (options.imageStoreMode === "docker-local") {
    const staticExportDir = path.join(runtimeDir, "static-export");
    await mkdir(staticExportDir, { recursive: true });

    const built = await runRailpackBuild({
      buildRootDir: options.buildRootDir,
      envVars: options.envVars,
      buildkitAddress: options.buildkitAddress,
      output: buildLocalDirectoryOutput(staticExportDir),
      ...(options.onBuildLog ? { onBuildLog: options.onBuildLog } : {}),
    });

    const metadata = inferBuildMetadata(built.info);
    detectedLanguage = metadata.detectedLanguage;
    detectedFramework = metadata.detectedFramework;
    languageVersion = metadata.languageVersion;

    await writeFile(
      path.join(runtimeDir, "Dockerfile"),
      buildStaticRuntimeDockerfile({
        publishDirectoryInContext: path.posix.join(
          "static-export",
          publishDirectoryInImage.replace(/^\/+/, "")
        ),
      }),
      "utf8"
    );
  } else {
    const intermediateImageUrl = buildImageUrl({
      deploymentId: options.deploymentId,
      imageStoreMode: options.imageStoreMode,
      localRegistryHost: options.localRegistryHost,
      localRegistryPort: options.localRegistryPort,
      suffix: "static-build",
    });

    const railpackResult = await buildRailpackApplication({
      docker: options.docker,
      buildRootDir: options.buildRootDir,
      envVars: options.envVars,
      buildkitAddress: options.buildkitAddress,
      output: createBuildImageOutput({
        tempRoot: options.tempRoot,
        imageUrl: intermediateImageUrl,
        imageStoreMode: options.imageStoreMode,
      }),
      ...(options.onBuildLog ? { onBuildLog: options.onBuildLog } : {}),
    });

    detectedLanguage = railpackResult.detectedLanguage;
    detectedFramework = railpackResult.detectedFramework;
    languageVersion = railpackResult.languageVersion;

    await writeFile(
      path.join(runtimeDir, "Dockerfile"),
      buildStaticRuntimeDockerfile({
        intermediateImageUrl,
        publishDirectoryInImage,
      }),
      "utf8"
    );
  }

  await writeFile(
    path.join(runtimeDir, "nginx.conf"),
    renderStaticSiteNginxConfig(options.serving),
    "utf8"
  );

  const imageSha = await runBuildctlBuild(
    {
      buildkitAddress: options.buildkitAddress,
      contextDir: runtimeDir,
      dockerfileDir: runtimeDir,
      dockerfileName: "Dockerfile",
      output: options.output.buildctlOutput,
    },
    process.env,
    options.onBuildLog ? { onBuildLog: options.onBuildLog } : {}
  );
  const imageId = await loadBuiltImageIfNeeded(options.docker, options.output);

  return {
    imageId,
    imageSha,
    detectedLanguage,
    detectedFramework,
    languageVersion,
    internalPort: 80,
  };
}

/**
 * The emitter a build writes every line through, redacted.
 *
 * Redaction sits here, at the one boundary the lines leave by, rather than at each of the places
 * that produce one: `[nouva]` notices and progress messages are written by the agent itself and
 * used to bypass it entirely. The matcher is compiled once because a source build emits tens of
 * thousands of lines through it.
 */
export function createBuildLogEmitter(
  onBuildLog: BuildLogEmitter | undefined,
  envVars: Record<string, string>,
  platformGeneratedValues: readonly string[] = []
): BuildLogEmitter | undefined {
  if (!onBuildLog) {
    return undefined;
  }
  const redact = createBuildLogRedactor(envVars, platformGeneratedValues);
  return (entry) => {
    onBuildLog({
      ...entry,
      ...(typeof entry.line === "string" ? { line: redact(entry.line) } : {}),
      ...(typeof entry.message === "string" ? { message: redact(entry.message) } : {}),
    });
  };
}

export async function buildApp(options: BuildAppOptions): Promise<BuildAppResult> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), `nouva-agent-${options.deploymentId}-`));
  const repoDir = path.join(tempRoot, "repo");
  const buildStart = Date.now();
  const onBuildLog = createBuildLogEmitter(
    options.onBuildLog,
    options.envVars,
    options.platformGeneratedValues ?? []
  );

  try {
    onBuildLog?.(buildProgressEntry("cloning", "Cloning the repository", 5));
    await cloneRepository(options.repoUrl, options.commitHash, repoDir, onBuildLog);
    // After the last git command and before any directory under `repoDir` becomes a build context.
    await stripRepositoryGitMetadata(repoDir);
    onBuildLog?.({
      type: "stdout",
      line: `[nouva] checked out ${options.commitHash}`,
      timestamp: Date.now(),
      stage: "cloning",
    });

    const buildSettings = normalizeAppBuildSettings(options.appBuildType, options.appBuildConfig);
    const imageUrl = buildImageUrl({
      deploymentId: options.deploymentId,
      imageStoreMode: options.imageStoreMode,
      localRegistryHost: options.localRegistryHost,
      localRegistryPort: options.localRegistryPort,
    });
    const output = createBuildImageOutput({
      tempRoot,
      imageUrl,
      imageStoreMode: options.imageStoreMode,
    });
    const buildRootDir = resolveBuildRootDirectory(repoDir, buildSettings.appBuildConfig.buildRoot);

    let result: StrategyBuildResult;

    switch (buildSettings.appBuildType) {
      case "dockerfile": {
        const config = buildSettings.appBuildConfig as AppDockerfileBuildConfig;
        result = await buildDockerfileApplication({
          docker: options.docker,
          buildRootDir,
          dockerfilePath: config.dockerfilePath,
          dockerContextPath: config.dockerContextPath,
          dockerBuildStage: config.dockerBuildStage ?? null,
          envVars: options.envVars,
          buildkitAddress: options.buildkitAddress,
          output,
          ...(onBuildLog ? { onBuildLog } : {}),
        });
        break;
      }
      case "static": {
        const config = buildSettings.appBuildConfig as AppStaticBuildConfig;
        result = await buildStaticApplication({
          docker: options.docker,
          tempRoot,
          buildRootDir,
          publishDirectory: config.publishDirectory,
          serving: {
            spaFallback: config.spaFallback,
            responseHeaders: config.responseHeaders ?? [],
          },
          envVars: options.envVars,
          buildkitAddress: options.buildkitAddress,
          deploymentId: options.deploymentId,
          imageStoreMode: options.imageStoreMode,
          localRegistryHost: options.localRegistryHost,
          localRegistryPort: options.localRegistryPort,
          output,
          ...(onBuildLog ? { onBuildLog } : {}),
        });
        break;
      }
      default:
        result = await buildRailpackApplication({
          docker: options.docker,
          buildRootDir,
          envVars: options.envVars,
          buildkitAddress: options.buildkitAddress,
          output,
          ...(onBuildLog ? { onBuildLog } : {}),
        });
        break;
    }

    onBuildLog?.(buildProgressEntry("pushing", "Publishing the image", 80));

    return {
      imageUrl,
      buildDuration: Date.now() - buildStart,
      ...result,
    };
  } catch (error) {
    throw withBuildMemoryBudget(error, options.builderMemoryBytes);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

export function hashProjectNetwork(projectId: string): string {
  return createHash("sha256").update(projectId).digest("hex").slice(0, 12);
}
