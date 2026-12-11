import { isServicePrivateHostname } from "@repo/runtime/service-private-address";
import type { DockerApiClient, DockerContainerInspection } from "./docker-api.js";

/**
 * A service's stable private address (#527) is a network alias on the project network, held only by
 * the release that is live. Docker cannot add an alias to an endpoint that already exists, and
 * giving every container the alias when it is created would send traffic to a candidate that has
 * not passed its readiness check. So a rollout attaches the alias at the moment the release becomes
 * the live one, by reconnecting that container to the network under it.
 *
 * The reconnect lets Docker assign the address. Asking for the one the container had would keep its
 * open connections, but Docker stores a requested address on the container for good: once another
 * container took it while this one was stopped (a reboot, a crash, a rollback starting it again),
 * this one could not start at all. So the reconnect resets the release's open connections once, and
 * the rollout checks the release is still ready afterwards, before any traffic reaches it.
 *
 * If Docker refuses the aliased connect, the container is put back on the network without the alias
 * before the error propagates, so a release that was already serving is never left unreachable.
 *
 * Where the alias goes once a release stops being live needs no code here: a stopped container is
 * no longer resolvable, and a removed one is gone. A container keeps its alias across a stop and a
 * start, so a previous release that a rollback starts again answers at the address again.
 */

export type PrivateAddressDocker = Pick<
  DockerApiClient,
  "connectNetwork" | "connectNetworkWithAliases" | "disconnectNetwork" | "inspectContainer"
>;

export type PrivateAddressAttachment =
  | { kind: "already_attached" }
  | {
      kind: "reconnect";
      /** Whether the container has an endpoint on the network that has to go first. */
      connected: boolean;
      /** Aliases the endpoint has now, which the reconnected endpoint keeps. */
      aliases: string[];
    };

/**
 * The outcome of `attachPrivateAddress`. After `reconnected` the container's open connections were
 * reset and it holds a new address, so its readiness has to be checked again.
 */
export type PrivateAddressOutcome = "already_attached" | "reconnected";

/**
 * The hostname a payload asks for, or `null` when it asks for none. A value that is present but not
 * a private hostname is refused before the rollout touches anything: the agent never gives a
 * container an alias that could shadow another name on the project network.
 */
export function readPrivateHostname(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isServicePrivateHostname(value)) {
    throw new Error("The deployment's private hostname is not a valid private hostname");
  }
  return value;
}

/** What it takes to give `container` the alias `hostname` on `networkName`. */
export function planPrivateAddressAttachment(
  container: Pick<DockerContainerInspection, "NetworkSettings">,
  networkName: string,
  hostname: string
): PrivateAddressAttachment {
  const endpoint = container.NetworkSettings?.Networks?.[networkName];
  const aliases = endpoint?.Aliases ?? [];
  if (aliases.includes(hostname)) {
    return { kind: "already_attached" };
  }
  return {
    kind: "reconnect",
    connected: endpoint !== undefined,
    aliases: [...aliases, hostname],
  };
}

/**
 * Gives a running release the service's private hostname on the project network. Idempotent: a
 * retried rollout finds the alias already there. Throws when the alias cannot be confirmed, so the
 * rollout treats it like any other failed cutover step.
 */
export async function attachPrivateAddress(
  docker: PrivateAddressDocker,
  input: { networkName: string; containerName: string; hostname: string }
): Promise<PrivateAddressOutcome> {
  const container = await docker.inspectContainer(input.containerName);
  if (!container) {
    throw new Error(`Container ${input.containerName} is missing`);
  }
  const plan = planPrivateAddressAttachment(container, input.networkName, input.hostname);
  if (plan.kind === "already_attached") {
    return "already_attached";
  }

  if (plan.connected) {
    await docker.disconnectNetwork(input.networkName, input.containerName, true);
  }
  try {
    await docker.connectNetworkWithAliases(input.networkName, input.containerName, plan.aliases);
  } catch (error) {
    await restoreNetworkWithoutAlias(docker, input, error);
    throw error;
  }

  const confirmed = await docker.inspectContainer(input.containerName);
  if (
    !confirmed ||
    planPrivateAddressAttachment(confirmed, input.networkName, input.hostname).kind !==
      "already_attached"
  ) {
    throw new Error(
      `Container ${input.containerName} did not take its private address on ${input.networkName}`
    );
  }
  return "reconnected";
}

/**
 * Puts a container whose aliased connect failed back on the network as it was before, without the
 * alias. The rollout still fails with the original error; this only keeps a release that was
 * serving (an adopted candidate, a live worker replica) reachable by its container name.
 */
async function restoreNetworkWithoutAlias(
  docker: Pick<DockerApiClient, "connectNetwork">,
  input: { networkName: string; containerName: string },
  aliasError: unknown
): Promise<void> {
  try {
    await docker.connectNetwork(input.networkName, input.containerName);
  } catch (restoreError) {
    // The aliased connect's error is the one the rollout reports; this one says the container is
    // now off its network, which only the log can carry.
    console.error(
      `[nouva-agent] ${input.containerName} is off ${input.networkName}: the connect with its ` +
        "private address and the plain connect after it both failed",
      {
        aliasError: aliasError instanceof Error ? aliasError.message : aliasError,
        restoreError: restoreError instanceof Error ? restoreError.message : restoreError,
      }
    );
  }
}
