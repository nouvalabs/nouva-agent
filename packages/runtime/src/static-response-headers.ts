/**
 * Response headers a Static-mode site sends, by path (#531).
 *
 * This module is the wire contract between the control plane and the agent: the control plane
 * refuses settings that break these rules, and the agent refuses a payload that does before it
 * renders a single line of web server config. Every path, name and value here ends up inside a
 * generated nginx config, so the rules are deliberately narrower than HTTP allows: anything that
 * could end a token, start a variable or break a line is refused, and the agent still escapes what
 * it renders. It is shipped to the public agent mirror, so it must stay self-contained.
 *
 * A path names one served file (`/index.html`) or, ending in `/*`, everything under a directory
 * (`/assets/*`, and `/*` for the whole site). Paths are matched against the file that is served, so
 * a response the SPA fallback answers is matched as `/index.html`. When several entries set the same
 * header for a file, the most specific path wins: a file beats a directory, and a deeper directory
 * beats a shallower one. Entries that set different headers all apply.
 */

export interface StaticResponseHeader {
  path: string;
  name: string;
  value: string;
}

export const MAX_STATIC_RESPONSE_HEADERS = 50;
export const MAX_STATIC_RESPONSE_HEADER_PATH_LENGTH = 256;
export const MAX_STATIC_RESPONSE_HEADER_NAME_LENGTH = 100;
/**
 * The variable the agent writes in place of each `$` of a value, so nginx outputs a literal `$`
 * instead of expanding one: `${nouva_literal_dollar}`.
 */
export const STATIC_RESPONSE_HEADER_LITERAL_DOLLAR_VARIABLE = "nouva_literal_dollar";

/**
 * How long a value may be once it is written into the web server config. nginx reads each config
 * token into a 4096-byte buffer, quotes included, and refuses a longer one ("too long parameter"),
 * which would only surface when the container starts. Each value is one quoted token, in which a
 * `\` or `"` is escaped to two bytes and a `$` becomes the variable above. The margin keeps clear of
 * the exact ceiling. Long enough for a real Content-Security-Policy.
 */
export const MAX_STATIC_RESPONSE_HEADER_VALUE_CONFIG_BYTES = 4000;

const LITERAL_DOLLAR_CONFIG_BYTES = `\${${STATIC_RESPONSE_HEADER_LITERAL_DOLLAR_VARIABLE}}`.length;

/** The bytes a value takes inside its quoted config token: `$` and the escapes count extra. */
export function staticResponseHeaderValueConfigBytes(value: string): number {
  let bytes = 0;
  for (const character of value) {
    bytes +=
      character === "$"
        ? LITERAL_DOLLAR_CONFIG_BYTES
        : character === "\\" || character === '"'
          ? 2
          : 1;
  }
  return bytes;
}

/**
 * Headers the web server writes itself for a static response. A second copy would contradict the
 * first (two `Content-Length`s, a `Content-Encoding` for a body that is not encoded), and a
 * `Location` is a redirect, which Static mode does not offer.
 */
export const RESERVED_STATIC_RESPONSE_HEADER_NAMES = [
  "accept-ranges",
  "connection",
  "content-encoding",
  "content-length",
  "content-range",
  "content-type",
  "date",
  "etag",
  "keep-alive",
  "last-modified",
  "location",
  "proxy-connection",
  "server",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;

export type StaticResponseHeaderPath =
  | { kind: "file"; path: string }
  /** `prefix` keeps its trailing slash: `/assets/*` covers `/assets/`, never `/assets-old/`. */
  | { kind: "directory"; prefix: string };

const PATH_SEGMENT_CHARACTERS = "A-Za-z0-9._~@+-";
const PATH_PATTERN = new RegExp(
  `^/(?:[${PATH_SEGMENT_CHARACTERS}]+/)*(?:[${PATH_SEGMENT_CHARACTERS}]+|\\*)$`
);
const HEADER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
/** Visible ASCII and the space: no control characters, no line breaks, nothing outside ASCII. */
const HEADER_VALUE_PATTERN = /^[\x20-\x7E]*$/;

export function describeStaticResponseHeaderPathProblem(path: string): string | null {
  if (path.length === 0) {
    return "Path is required";
  }
  if (path.length > MAX_STATIC_RESPONSE_HEADER_PATH_LENGTH) {
    return `Path must be ${MAX_STATIC_RESPONSE_HEADER_PATH_LENGTH} characters or less`;
  }
  if (!path.startsWith("/")) {
    return "Path must start with /";
  }
  if (!PATH_PATTERN.test(path)) {
    return "Path must name a file such as /index.html or end in /* such as /assets/*, using letters, digits and . _ ~ @ + - only";
  }
  if (path.split("/").some((segment) => segment === "." || segment === "..")) {
    return "Path cannot contain . or .. segments";
  }
  return null;
}

export function describeStaticResponseHeaderNameProblem(name: string): string | null {
  if (name.length === 0) {
    return "Header name is required";
  }
  if (name.length > MAX_STATIC_RESPONSE_HEADER_NAME_LENGTH) {
    return `Header name must be ${MAX_STATIC_RESPONSE_HEADER_NAME_LENGTH} characters or less`;
  }
  if (!HEADER_NAME_PATTERN.test(name)) {
    return "Header name may contain letters, digits and hyphens only";
  }
  if ((RESERVED_STATIC_RESPONSE_HEADER_NAMES as readonly string[]).includes(name.toLowerCase())) {
    return `${name} is set by the web server and cannot be overridden`;
  }
  return null;
}

export function describeStaticResponseHeaderValueProblem(value: string): string | null {
  if (value.length === 0) {
    return "Header value is required";
  }
  if (!HEADER_VALUE_PATTERN.test(value)) {
    return "Header value may contain printable ASCII characters only, with no line breaks or tabs";
  }
  if (staticResponseHeaderValueConfigBytes(value) > MAX_STATIC_RESPONSE_HEADER_VALUE_CONFIG_BYTES) {
    return `Header value is too long: it may take up to ${MAX_STATIC_RESPONSE_HEADER_VALUE_CONFIG_BYTES} characters, counting each $ as ${LITERAL_DOLLAR_CONFIG_BYTES} and each \\ or " as 2`;
  }
  if (value.trim() !== value) {
    return "Header value cannot start or end with a space";
  }
  return null;
}

/** The first problem with a complete list of entries, or `null` when the list is valid. */
export function describeStaticResponseHeadersProblem(
  headers: readonly StaticResponseHeader[]
): string | null {
  if (headers.length > MAX_STATIC_RESPONSE_HEADERS) {
    return `Set at most ${MAX_STATIC_RESPONSE_HEADERS} response headers`;
  }

  const seen = new Set<string>();
  for (const [index, header] of headers.entries()) {
    const problem =
      describeStaticResponseHeaderPathProblem(header.path) ??
      describeStaticResponseHeaderNameProblem(header.name) ??
      describeStaticResponseHeaderValueProblem(header.value);
    if (problem) {
      return `Response header ${index + 1}: ${problem}`;
    }

    // Header names are case-insensitive, so `x-frame-options` and `X-Frame-Options` on the same
    // path would be two answers to one question.
    const key = `${header.path}\n${header.name.toLowerCase()}`;
    if (seen.has(key)) {
      return `Response header ${index + 1}: ${header.name} is already set for ${header.path}`;
    }
    seen.add(key);
  }
  return null;
}

/** Only meaningful for a path `describeStaticResponseHeaderPathProblem` accepts. */
export function classifyStaticResponseHeaderPath(path: string): StaticResponseHeaderPath {
  return path.endsWith("/*")
    ? { kind: "directory", prefix: path.slice(0, -1) }
    : { kind: "file", path };
}

/**
 * Reads the entries from an untyped payload: absent means none, anything malformed or breaking a
 * rule above throws with the reason.
 */
export function readStaticResponseHeaders(value: unknown): StaticResponseHeader[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("Response headers must be a list");
  }

  const headers = value.map((entry, index): StaticResponseHeader => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof entry.path !== "string" ||
      typeof entry.name !== "string" ||
      typeof entry.value !== "string"
    ) {
      throw new Error(`Response header ${index + 1} must have a path, a name and a value`);
    }
    return { path: entry.path, name: entry.name, value: entry.value };
  });

  const problem = describeStaticResponseHeadersProblem(headers);
  if (problem) {
    throw new Error(problem);
  }
  return headers;
}
