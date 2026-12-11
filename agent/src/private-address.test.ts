import { describe, expect, test } from "bun:test";
import type { DockerContainerInspection } from "./docker-api.js";
import {
  attachPrivateAddress,
  type PrivateAddressDocker,
  planPrivateAddressAttachment,
  readPrivateHostname,
} from "./private-address.js";

const NETWORK = "nouva-project-abc";
const HOSTNAME = "api.k3j4h5g6.internal";
const CONTAINER = "nouva-app-11111111-22222222";

type Endpoint = { IPAddress?: string; Aliases?: string[] | null };

/**
 * A Docker daemon holding one container's endpoints, enough to watch what a reconnect does to its
 * aliases. Like Docker's, it hands a connected container the next free address.
 */
function createDocker(
  endpoints: Record<string, Endpoint>,
  options: { refuseAliases?: boolean; refusePlainConnect?: boolean; ignoreConnect?: boolean } = {}
) {
  const calls: string[] = [];
  const networks = { ...endpoints };
  let nextAddress = 10;
  const docker: PrivateAddressDocker = {
    inspectContainer: async (name) =>
      name === CONTAINER
        ? ({
            Id: "container-id",
            Name: `/${CONTAINER}`,
            NetworkSettings: { Networks: structuredClone(networks) },
          } as DockerContainerInspection)
        : null,
    disconnectNetwork: async (network, container) => {
      calls.push(`disconnect ${network} ${container}`);
      delete networks[network];
    },
    connectNetworkWithAliases: async (network, container, aliases) => {
      calls.push(`connect ${network} ${container} ${aliases.join(",")}`);
      if (networks[network]) {
        throw new Error("endpoint already exists");
      }
      if (options.refuseAliases) {
        throw new Error("Docker refused the endpoint");
      }
      if (options.ignoreConnect) {
        return;
      }
      networks[network] = { IPAddress: `172.20.0.${nextAddress++}`, Aliases: [...aliases] };
    },
    connectNetwork: async (network, container) => {
      calls.push(`connect ${network} ${container} without alias`);
      if (options.refusePlainConnect) {
        throw new Error("Docker is unavailable");
      }
      networks[network] = { IPAddress: `172.20.0.${nextAddress++}`, Aliases: null };
    },
  };
  return { docker, calls, networks };
}

describe("readPrivateHostname", () => {
  test("reads no hostname from a payload that has none", () => {
    expect(readPrivateHostname(undefined)).toBeNull();
    expect(readPrivateHostname(null)).toBeNull();
  });

  test("reads a private hostname", () => {
    expect(readPrivateHostname(HOSTNAME)).toBe(HOSTNAME);
  });

  test.each([
    ["another service's container name", "nouva-postgres-abcd1234efgh"],
    ["a public hostname", "example.com"],
    ["a number", 42],
  ])("refuses %s before anything is touched", (_case, value) => {
    expect(() => readPrivateHostname(value)).toThrow("not a valid private hostname");
  });
});

describe("planPrivateAddressAttachment", () => {
  test("has nothing to do for a container that already answers at the address", () => {
    expect(
      planPrivateAddressAttachment(
        {
          NetworkSettings: {
            Networks: { [NETWORK]: { IPAddress: "172.20.0.4", Aliases: [HOSTNAME] } },
          },
        },
        NETWORK,
        HOSTNAME
      )
    ).toEqual({ kind: "already_attached" });
  });

  test("reconnects a container, keeping its other aliases", () => {
    expect(
      planPrivateAddressAttachment(
        {
          NetworkSettings: {
            Networks: { [NETWORK]: { IPAddress: "172.20.0.4", Aliases: ["abc123def456"] } },
          },
        },
        NETWORK,
        HOSTNAME
      )
    ).toEqual({ kind: "reconnect", connected: true, aliases: ["abc123def456", HOSTNAME] });
  });

  test("connects a container that is not on the network", () => {
    expect(
      planPrivateAddressAttachment({ NetworkSettings: { Networks: {} } }, NETWORK, HOSTNAME)
    ).toEqual({ kind: "reconnect", connected: false, aliases: [HOSTNAME] });
  });

  test("does not count the same alias on another network", () => {
    expect(
      planPrivateAddressAttachment(
        {
          NetworkSettings: { Networks: { other: { IPAddress: "10.0.0.2", Aliases: [HOSTNAME] } } },
        },
        NETWORK,
        HOSTNAME
      ).kind
    ).toBe("reconnect");
  });
});

describe("attachPrivateAddress", () => {
  test("reconnects the release under the private hostname, at an address Docker picks", async () => {
    const { docker, calls, networks } = createDocker({
      [NETWORK]: { IPAddress: "172.20.0.4", Aliases: null },
    });

    const outcome = await attachPrivateAddress(docker, {
      networkName: NETWORK,
      containerName: CONTAINER,
      hostname: HOSTNAME,
    });

    expect(outcome).toBe("reconnected");
    expect(networks[NETWORK]?.Aliases).toEqual([HOSTNAME]);
    // No fixed address is ever asked for: Docker would keep it on the container and refuse to
    // start it once another container had taken it.
    expect(calls).toEqual([
      `disconnect ${NETWORK} ${CONTAINER}`,
      `connect ${NETWORK} ${CONTAINER} ${HOSTNAME}`,
    ]);
  });

  test("leaves a release that already answers at the address untouched on a retry", async () => {
    const { docker, calls } = createDocker({
      [NETWORK]: { IPAddress: "172.20.0.4", Aliases: [HOSTNAME] },
    });

    expect(
      await attachPrivateAddress(docker, {
        networkName: NETWORK,
        containerName: CONTAINER,
        hostname: HOSTNAME,
      })
    ).toBe("already_attached");
    expect(calls).toEqual([]);
  });

  test("connects a release an interrupted attempt left off the network", async () => {
    const { docker, calls, networks } = createDocker({});

    await attachPrivateAddress(docker, {
      networkName: NETWORK,
      containerName: CONTAINER,
      hostname: HOSTNAME,
    });

    expect(calls).toEqual([`connect ${NETWORK} ${CONTAINER} ${HOSTNAME}`]);
    expect(networks[NETWORK]?.Aliases).toEqual([HOSTNAME]);
  });

  test("puts the release back on its network when Docker refuses the alias, and still fails", async () => {
    const { docker, calls, networks } = createDocker(
      { [NETWORK]: { IPAddress: "172.20.0.4" } },
      { refuseAliases: true }
    );

    await expect(
      attachPrivateAddress(docker, {
        networkName: NETWORK,
        containerName: CONTAINER,
        hostname: HOSTNAME,
      })
    ).rejects.toThrow("Docker refused the endpoint");

    expect(calls.at(-1)).toBe(`connect ${NETWORK} ${CONTAINER} without alias`);
    expect(networks[NETWORK]).toBeDefined();
  });

  test("reports the alias failure when putting the release back fails too", async () => {
    const { docker } = createDocker(
      { [NETWORK]: { IPAddress: "172.20.0.4" } },
      { refuseAliases: true, refusePlainConnect: true }
    );

    await expect(
      attachPrivateAddress(docker, {
        networkName: NETWORK,
        containerName: CONTAINER,
        hostname: HOSTNAME,
      })
    ).rejects.toThrow("Docker refused the endpoint");
  });

  test("fails when Docker reports success but the alias is not there", async () => {
    const { docker } = createDocker(
      { [NETWORK]: { IPAddress: "172.20.0.4" } },
      { ignoreConnect: true }
    );

    await expect(
      attachPrivateAddress(docker, {
        networkName: NETWORK,
        containerName: CONTAINER,
        hostname: HOSTNAME,
      })
    ).rejects.toThrow("did not take its private address");
  });

  test("fails for a container that is gone", async () => {
    const { docker } = createDocker({});

    await expect(
      attachPrivateAddress(docker, {
        networkName: NETWORK,
        containerName: "nouva-app-missing",
        hostname: HOSTNAME,
      })
    ).rejects.toThrow("is missing");
  });
});
