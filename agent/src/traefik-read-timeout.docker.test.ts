import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  ensureTraefikState,
  getTraefikRuntimePaths,
  renderTraefikStaticConfig,
  TRAEFIK_IMAGE,
} from "./traefik-runtime.js";

/**
 * Proves Traefik reads the rendered read timeout the way the YAML says, instead of asserting the
 * YAML alone: a static config Traefik rejects stops the proxy and every route on the server, and
 * one it silently ignores leaves uploads cut at 60 seconds.
 *
 * Gated because it needs a Docker daemon and an image pull:
 *   RUN_DOCKER_INTEGRATION_TESTS=true bun test agent/src/traefik-read-timeout.docker.test.ts
 */
const dockerDescribe =
  process.env.RUN_DOCKER_INTEGRATION_TESTS === "true" ? describe : describe.skip;

interface EntrypointTimeouts {
  web: string | undefined;
  websecure: string | undefined;
}

async function docker(...args: string[]): Promise<string> {
  const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode !== 0) {
    throw new Error(`docker ${args.join(" ")} failed (${exitCode}): ${stderr || stdout}`);
  }

  return stdout.trim();
}

async function readEntrypointTimeouts(apiPort: string): Promise<EntrypointTimeouts> {
  const deadline = Date.now() + 60_000;
  let lastError: unknown = null;

  while (Date.now() < deadline) {
    try {
      const read = async (name: string) => {
        const response = await fetch(`http://127.0.0.1:${apiPort}/api/entrypoints/${name}`);
        if (!response.ok) {
          throw new Error(`entrypoint ${name} answered ${response.status}`);
        }
        const body = (await response.json()) as {
          transport?: { respondingTimeouts?: { readTimeout?: string } };
        };
        return body.transport?.respondingTimeouts?.readTimeout;
      };
      return { web: await read("web"), websecure: await read("websecure") };
    } catch (error) {
      lastError = error;
      await Bun.sleep(500);
    }
  }

  throw new Error(`Traefik API never answered: ${String(lastError)}`);
}

async function withTraefik(
  proxyReadTimeoutSeconds: number | undefined,
  assertions: (timeouts: EntrypointTimeouts) => void
): Promise<void> {
  const container = `nouva-read-timeout-${Math.random().toString(36).slice(2, 10)}`;
  const stateDir = await mkdtemp(path.join(tmpdir(), "nouva-read-timeout-"));

  try {
    const hostPaths = getTraefikRuntimePaths(stateDir);
    const containerPaths = getTraefikRuntimePaths("/var/lib/nouva-agent");
    await ensureTraefikState(hostPaths);
    await writeFile(
      hostPaths.staticConfigPath,
      renderTraefikStaticConfig(containerPaths, ["40.160.2.8/32"], proxyReadTimeoutSeconds),
      "utf8"
    );

    await docker(
      "run",
      "--detach",
      "--name",
      container,
      "--publish",
      "127.0.0.1::8082",
      "--volume",
      `${stateDir}:/var/lib/nouva-agent`,
      TRAEFIK_IMAGE,
      `--configFile=${containerPaths.staticConfigPath}`
    );
    const mapping = await docker("port", container, "8082");
    const apiPort = mapping.split("\n")[0]?.split(":").at(-1);
    if (!apiPort) {
      throw new Error(`No published API port for ${container}`);
    }

    assertions(await readEntrypointTimeouts(apiPort));
  } finally {
    await docker("rm", "--force", "--volumes", container).catch(() => "");
    await rm(stateDir, { recursive: true, force: true });
  }
}

dockerDescribe("proxy read timeout on a real Traefik", () => {
  test("keeps Traefik's 60 second default when the server has no setting", async () => {
    await withTraefik(undefined, (timeouts) => {
      expect(timeouts).toEqual({ web: "1m0s", websecure: "1m0s" });
    });
  }, 120_000);

  test("applies the owner's timeout to both public entrypoints", async () => {
    await withTraefik(300, (timeouts) => {
      expect(timeouts).toEqual({ web: "5m0s", websecure: "5m0s" });
    });
  }, 120_000);
});
