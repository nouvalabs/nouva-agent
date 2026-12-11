/**
 * Path routes: a path prefix on one of a service's hostnames that is served by another service in
 * the same project and environment (#528).
 *
 * This module is the agent wire contract for those routes and the one definition of what a valid
 * prefix is, shared by the control plane (which refuses bad input) and the agent (which refuses a
 * bad payload before rendering it into Traefik configuration). It imports nothing so the public
 * agent mirror can ship it as is.
 */

/**
 * Which edge a hostname arrives through on the customer server. A provided hostname reaches the
 * server as plain HTTP from the hosted edge; a custom hostname is served over HTTPS by the server's
 * own Traefik, which also redirects its plain HTTP.
 */
export const PATH_ROUTE_HOSTNAME_KINDS = ["provided", "custom"] as const;
export type PathRouteHostnameKind = (typeof PATH_ROUTE_HOSTNAME_KINDS)[number];

/** One path route as the agent receives it in a hydrated `sync_routing` payload. */
export interface DomainPathRoute {
  id: string;
  hostname: string;
  hostnameKind: PathRouteHostnameKind;
  /** Normalized by `parsePathPrefix`: starts with `/`, no trailing `/`, never `/` itself. */
  pathPrefix: string;
  targetServiceId: string;
  /** Whether the target sees the path with the prefix removed; by default it sees it unchanged. */
  stripPrefix: boolean;
}

export const MAX_PATH_PREFIX_LENGTH = 200;

// Unreserved URL characters only: a prefix is written into a Traefik rule between backticks and
// into YAML, and percent-encoding would make two spellings of one prefix compare as different.
const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9._~-]+$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

export type PathPrefixParseResult =
  | { ok: true; pathPrefix: string }
  | { ok: false; message: string };

/**
 * Normalizes a path prefix as a user typed it, or says why it cannot be one. A single trailing
 * slash is dropped, so `/api/` and `/api` are the same rule. Matching is by whole path segment:
 * `/api` serves `/api` and `/api/...`, never `/apiary`.
 */
export function parsePathPrefix(raw: string): PathPrefixParseResult {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) {
    return { ok: false, message: "A path prefix must start with /, for example /api." };
  }

  const pathPrefix = trimmed.length > 1 && trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  if (pathPrefix === "/") {
    return {
      ok: false,
      message:
        "The path / is already served by the domain's own service; choose a longer prefix such as /api.",
    };
  }
  if (pathPrefix.length > MAX_PATH_PREFIX_LENGTH) {
    return {
      ok: false,
      message: `A path prefix can be at most ${MAX_PATH_PREFIX_LENGTH} characters long.`,
    };
  }

  const segments = pathPrefix.slice(1).split("/");
  if (segments.some((segment) => segment.length === 0)) {
    return { ok: false, message: "A path prefix cannot contain empty segments (//)." };
  }
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return { ok: false, message: "A path prefix cannot contain . or .. segments." };
  }
  if (!segments.every((segment) => PATH_SEGMENT_PATTERN.test(segment))) {
    return {
      ok: false,
      message: "A path prefix can contain only letters, digits, and the characters - . _ ~ and /.",
    };
  }

  return { ok: true, pathPrefix };
}

/**
 * Reads the `pathRoutes` of a `sync_routing` payload. Everything here ends up inside Traefik
 * rules and YAML, so anything that is not exactly the documented shape is refused as a whole
 * rather than rendered: a partial rule set could route a prefix to the wrong service.
 */
export function parseDomainPathRoutes(value: unknown): DomainPathRoute[] {
  if (!Array.isArray(value)) {
    throw new Error("Path routes must be an array");
  }

  const seen = new Set<string>();
  return value.map((entry, index) => {
    const route = parseDomainPathRoute(entry, index);
    const key = `${route.hostname} ${route.pathPrefix}`;
    if (seen.has(key)) {
      throw new Error(`Path route ${index} repeats ${route.pathPrefix} on ${route.hostname}`);
    }
    seen.add(key);
    return route;
  });
}

function parseDomainPathRoute(entry: unknown, index: number): DomainPathRoute {
  if (typeof entry !== "object" || entry === null) {
    throw new Error(`Path route ${index} is not an object`);
  }
  const record = entry as Record<string, unknown>;
  const { id, hostname, hostnameKind, pathPrefix, targetServiceId, stripPrefix } = record;

  if (typeof id !== "string" || !IDENTIFIER_PATTERN.test(id)) {
    throw new Error(`Path route ${index} has an invalid id`);
  }
  if (typeof hostname !== "string" || !HOSTNAME_PATTERN.test(hostname)) {
    throw new Error(`Path route ${id} has an invalid hostname`);
  }
  if (
    typeof hostnameKind !== "string" ||
    !(PATH_ROUTE_HOSTNAME_KINDS as readonly string[]).includes(hostnameKind)
  ) {
    throw new Error(`Path route ${id} has an invalid hostname kind`);
  }
  if (typeof pathPrefix !== "string") {
    throw new Error(`Path route ${id} has no path prefix`);
  }
  const parsedPrefix = parsePathPrefix(pathPrefix);
  if (!parsedPrefix.ok || parsedPrefix.pathPrefix !== pathPrefix) {
    throw new Error(`Path route ${id} has an invalid path prefix`);
  }
  if (typeof targetServiceId !== "string" || !IDENTIFIER_PATTERN.test(targetServiceId)) {
    throw new Error(`Path route ${id} has an invalid target service`);
  }
  if (typeof stripPrefix !== "boolean") {
    throw new Error(`Path route ${id} does not say whether to strip its prefix`);
  }

  return {
    id,
    hostname,
    hostnameKind: hostnameKind as PathRouteHostnameKind,
    pathPrefix,
    targetServiceId,
    stripPrefix,
  };
}
