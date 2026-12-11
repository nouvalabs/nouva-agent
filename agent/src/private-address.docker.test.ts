import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { DockerApiClient } from "./docker-api.js";
import { attachPrivateAddress } from "./private-address.js";

/**
 * Attaches a private address the way a rollout does, through the agent's own Docker client, and
 * checks what only a real daemon can show: that peers resolve the alias, that the container name
 * keeps resolving, and that the reconnected container can still be started after another container
 * took addresses on the network while it was stopped. Asking Docker for the container's old address
 * on the reconnect made that start fail with "Address already in use".
 *
 * Gated because it needs a Docker daemon and `alpine:3`:
 *   RUN_DOCKER_INTEGRATION_TESTS=true bun test agent/src/private-address.docker.test.ts
 *
 * The network and every container are named `nouva527-agent-<run id>-…` (the issue that introduced
 * the address), publish no ports, and are removed after the run whether tests pass or fail.
 */
const dockerDescribe =
  process.env.RUN_DOCKER_INTEGRATION_TESTS === "true" ? describe : describe.skip;

const PREFIX = `nouva527-agent-${randomBytes(3).toString("hex")}-`;
const NETWORK = `${PREFIX}net`;
const RELEASE = `${PREFIX}release`;
const PEER = `${PREFIX}peer`;
const HOSTNAME = "api.k3j4h5g6.internal";
const IMAGE = "alpine:3";
const TEST_TIMEOUT_MS = 120_000;

function docker(args: string[], options: { allowFailure?: boolean } = {}) {
  const result = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const output = `${result.stdout.toString()}${result.stderr.toString()}`.trim();
  if (result.exitCode !== 0 && !options.allowFailure) {
    throw new Error(`docker ${args.slice(0, 3).join(" ")} exited ${result.exitCode}: ${output}`);
  }
  return { output, exitCode: result.exitCode };
}

function removeRunResources(): void {
  const containers = docker(["ps", "-aq", "--filter", `name=^${PREFIX}`]).output;
  if (containers) {
    docker(["rm", "-f", ...containers.split(/\s+/)]);
  }
  docker(["network", "rm", NETWORK], { allowFailure: true });
}

function runOnNetwork(name: string): void {
  docker(["run", "-d", "--name", name, "--network", NETWORK, IMAGE, "sleep", "3600"]);
}

function addressOf(container: string): string {
  return docker([
    "inspect",
    "-f",
    `{{(index .NetworkSettings.Networks "${NETWORK}").IPAddress}}`,
    container,
  ]).output;
}

/** What `name` resolves to from inside `from`, or `null` when it does not resolve. */
function resolveFrom(from: string, name: string): string | null {
  const result = docker(["exec", from, "getent", "hosts", name], { allowFailure: true });
  return result.exitCode === 0 ? (result.output.split(/\s+/)[0] ?? null) : null;
}

dockerDescribe("private address on a real Docker network (#527)", () => {
  let client: DockerApiClient;

  beforeAll(async () => {
    removeRunResources();
    docker(["pull", "-q", IMAGE]);
    docker(["network", "create", NETWORK]);
    runOnNetwork(RELEASE);
    runOnNetwork(PEER);
    client = await DockerApiClient.create();
  }, TEST_TIMEOUT_MS);

  afterAll(() => {
    removeRunResources();
  });

  test(
    "a peer resolves the alias, and the container name still resolves",
    async () => {
      expect(resolveFrom(PEER, HOSTNAME)).toBeNull();

      const outcome = await attachPrivateAddress(client, {
        networkName: NETWORK,
        containerName: RELEASE,
        hostname: HOSTNAME,
      });

      expect(outcome).toBe("reconnected");
      const address = addressOf(RELEASE);
      expect(resolveFrom(PEER, HOSTNAME)).toBe(address);
      expect(resolveFrom(PEER, RELEASE)).toBe(address);
      // Docker never stored a fixed address for the container, so nothing ties it to this one.
      expect(
        docker([
          "inspect",
          "-f",
          `{{json (index .NetworkSettings.Networks "${NETWORK}").IPAMConfig}}`,
          RELEASE,
        ]).output
      ).toBe("null");
      expect(
        await attachPrivateAddress(client, {
          networkName: NETWORK,
          containerName: RELEASE,
          hostname: HOSTNAME,
        })
      ).toBe("already_attached");
    },
    TEST_TIMEOUT_MS
  );

  test(
    "the release starts again after another container took its address while it was stopped",
    async () => {
      await attachPrivateAddress(client, {
        networkName: NETWORK,
        containerName: RELEASE,
        hostname: HOSTNAME,
      });
      const addressBeforeStop = addressOf(RELEASE);
      docker(["stop", "-t", "0", RELEASE]);
      expect(resolveFrom(PEER, HOSTNAME)).toBeNull();

      // Docker hands the lowest free address to the next container, which is the one just freed.
      const takers = [1, 2, 3].map((index) => `${PREFIX}taker-${index}`);
      for (const taker of takers) runOnNetwork(taker);
      expect(takers.map(addressOf)).toContain(addressBeforeStop);

      docker(["start", RELEASE]);

      const addressAfterStart = addressOf(RELEASE);
      expect(addressAfterStart).not.toBe(addressBeforeStop);
      expect(resolveFrom(PEER, HOSTNAME)).toBe(addressAfterStart);
      expect(resolveFrom(PEER, RELEASE)).toBe(addressAfterStart);
    },
    TEST_TIMEOUT_MS
  );
});
