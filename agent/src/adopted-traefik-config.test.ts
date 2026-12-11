import { describe, expect, test } from "bun:test";
import { createAdoptedTraefikConfig } from "./adopted-traefik-config.js";
import { getAgentRuntimeConfig } from "./protocol.js";

describe("adopted Traefik config", () => {
  const leased = {
    ...getAgentRuntimeConfig(),
    trustedForwardedPeers: ["192.0.2.10/32"],
    proxyReadTimeoutSeconds: 60,
    leaseTtlSeconds: 45,
  };

  test("uses the lease's own config until a heartbeat has been adopted", () => {
    expect(createAdoptedTraefikConfig().forWork(leased)).toBe(leased);
  });

  test("takes the static settings from the latest heartbeat and everything else from the lease", () => {
    const adopted = createAdoptedTraefikConfig();
    adopted.adopt({ ...leased, proxyReadTimeoutSeconds: 120, leaseTtlSeconds: 999 });
    adopted.adopt({
      ...leased,
      trustedForwardedPeers: ["192.0.2.20/32"],
      proxyReadTimeoutSeconds: 300,
      leaseTtlSeconds: 999,
    });

    expect(adopted.forWork(leased)).toEqual({
      ...leased,
      trustedForwardedPeers: ["192.0.2.20/32"],
      proxyReadTimeoutSeconds: 300,
    });
  });
});
