/**
 * How long the proxy on a customer's server waits for a whole request to arrive (#530).
 *
 * This module is the shared contract for the per-server setting: the control plane validates and
 * stores it, the dashboard bounds its input with it, and the agent renders it into Traefik's
 * static config. It imports nothing so the public agent mirror can ship it as is.
 */

/**
 * Traefik v3's own `respondingTimeouts.readTimeout`. It bounds the whole request read, body
 * included, so an upload still arriving after it is cut with a 499 or 502. Every server keeps it
 * until its owner chooses otherwise.
 */
export const DEFAULT_PROXY_READ_TIMEOUT_SECONDS = 60;

/**
 * The same timeout also bounds the TLS handshake and the request headers, before any router
 * matches, so every second added is a second an unauthenticated client can hold a connection open
 * for nothing. Ten minutes still carries a 100 MB form upload over a ~1.3 Mbit/s uplink while
 * keeping that cost within 10× the default; anything larger belongs in chunked or direct-to-bucket
 * uploads.
 */
export const MAX_PROXY_READ_TIMEOUT_SECONDS = 600;

/**
 * The setting can only raise the timeout. Lowering it below Traefik's default would cut ordinary
 * requests on slow connections, which is not what the setting is for.
 */
export const MIN_PROXY_READ_TIMEOUT_SECONDS = DEFAULT_PROXY_READ_TIMEOUT_SECONDS;
