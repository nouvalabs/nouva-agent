import type { AgentRuntimeConfig } from "./protocol.js";

type TraefikStaticSettings = Pick<
  AgentRuntimeConfig,
  "trustedForwardedPeers" | "proxyReadTimeoutSeconds"
>;

export interface AdoptedTraefikConfig {
  /**
   * Records the runtime config a heartbeat just delivered. Only heartbeats count: a lease response
   * can be computed before a heartbeat yet arrive after it, so it is never treated as newer.
   */
  adopt: (config: AgentRuntimeConfig) => void;
  /**
   * The config a work item or a validation snapshot should reconcile Traefik with. A work item
   * keeps the config from its own lease for its whole run, and the agent's current config is
   * replaced by each lease response, which for a long build can be older than what a later
   * heartbeat applied. Reconciling with that older copy would put Traefik back on the old static config,
   * recreating it and dropping its connections, only for the next heartbeat to recreate it again.
   * So the static settings always come from the latest adopted config.
   */
  forWork: (leasedConfig: AgentRuntimeConfig) => AgentRuntimeConfig;
}

export function createAdoptedTraefikConfig(): AdoptedTraefikConfig {
  let latest: TraefikStaticSettings | null = null;

  return {
    adopt(config) {
      latest = {
        trustedForwardedPeers: config.trustedForwardedPeers,
        proxyReadTimeoutSeconds: config.proxyReadTimeoutSeconds,
      };
    },
    forWork(leasedConfig) {
      if (latest === null) {
        return leasedConfig;
      }
      return { ...leasedConfig, ...latest };
    },
  };
}
