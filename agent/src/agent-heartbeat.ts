import type {
  AgentHeartbeatRequest,
  AgentHeartbeatResponse,
  AgentRuntimeConfig,
} from "./protocol.js";

type HeartbeatSnapshot = Omit<AgentHeartbeatRequest, "serverId" | "agentVersion">;

export interface AgentHeartbeatDependencies {
  /**
   * Validation also retries reconciliation of the currently adopted runtime config. It names each
   * step as it starts, because the snapshot cannot be cancelled: when a tick overruns, the step it
   * was in is the only record of what held it.
   */
  collectSnapshot: (
    config: AgentRuntimeConfig,
    onStep: (step: string) => void
  ) => Promise<HeartbeatSnapshot>;
  request: (snapshot: HeartbeatSnapshot, signal?: AbortSignal) => Promise<Response>;
  /** Enforces the single-use registration token and adopts credentials in place. */
  reregister: (config: AgentRuntimeConfig, signal?: AbortSignal) => Promise<AgentRuntimeConfig>;
  reloadRedactionContext: (next: AgentRuntimeConfig, previous: AgentRuntimeConfig) => Promise<void>;
  /** Uses the same serialized runtime queue as validation, deploys and routing work. */
  reconcileTraefik: (config: AgentRuntimeConfig) => Promise<void>;
}

/**
 * Applies changed forwarding trust or proxy read timeout before returning a successful response's
 * config. Both live in Traefik's static config, so a change recreates the proxy. Runtime
 * failures are best effort: adopt the config and let validation retry on following heartbeats.
 * Transport/registration failures remain heartbeat failures.
 */
export async function sendAgentHeartbeat(
  dependencies: AgentHeartbeatDependencies,
  config: AgentRuntimeConfig,
  signal?: AbortSignal
): Promise<AgentRuntimeConfig> {
  let step = "starting";
  const reportOverrun = () => {
    console.error(`[nouva-agent] heartbeat overran its deadline during: ${step}`);
  };
  signal?.addEventListener("abort", reportOverrun, { once: true });

  try {
    return await runHeartbeat(dependencies, config, signal, (next) => {
      step = next;
    });
  } finally {
    signal?.removeEventListener("abort", reportOverrun);
  }
}

async function runHeartbeat(
  dependencies: AgentHeartbeatDependencies,
  config: AgentRuntimeConfig,
  signal: AbortSignal | undefined,
  onStep: (step: string) => void
): Promise<AgentRuntimeConfig> {
  const snapshot = await dependencies.collectSnapshot(config, onStep);
  onStep("heartbeat request");
  const response = await dependencies.request(snapshot, signal);

  let next: AgentRuntimeConfig;
  if (response.status === 401) {
    onStep("agent re-registration");
    next = await dependencies.reregister(config, signal);
  } else {
    if (!response.ok) {
      throw new Error(`Heartbeat failed with status ${response.status}`);
    }
    const body = (await response.json()) as AgentHeartbeatResponse;
    next = body.config;
    onStep("redaction context reload");
    await dependencies.reloadRedactionContext(next, config);
  }

  if (
    JSON.stringify(next.trustedForwardedPeers ?? []) !==
      JSON.stringify(config.trustedForwardedPeers ?? []) ||
    next.proxyReadTimeoutSeconds !== config.proxyReadTimeoutSeconds
  ) {
    onStep("Traefik reload for changed proxy settings");
    try {
      await dependencies.reconcileTraefik(next);
    } catch {
      // Adopt the response even on failure. Every subsequent validation retries the adopted
      // config, including updates delivered by work leasing, without another peer change.
      console.error("[nouva-agent] Traefik trust reload failed; validation will retry");
    }
  }
  return next;
}
