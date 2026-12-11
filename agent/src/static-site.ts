import {
  classifyStaticResponseHeaderPath,
  STATIC_RESPONSE_HEADER_LITERAL_DOLLAR_VARIABLE,
  type StaticResponseHeader,
} from "@repo/runtime/static-response-headers";

/**
 * How a Static-mode site is served (#531): the nginx server config baked into its image.
 *
 * Every response header is chosen by a `map` on `$uri` and added once, at server level. nginx drops
 * every inherited `add_header` in a location that adds one of its own, so a header added per
 * location would silently cancel the defaults for that path; with maps, no location adds any. A map
 * whose value is empty for a path sends nothing there, because nginx skips an empty `add_header`.
 */
export interface StaticSiteServing {
  spaFallback: boolean;
  /** Already accepted by `readStaticResponseHeaders`; rendering escapes them regardless. */
  responseHeaders: readonly StaticResponseHeader[];
}

export const STATIC_SITE_ROOT = "/usr/share/nginx/html";

const REVALIDATE_CACHE_CONTROL = "no-cache";
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

/*
 * Which files a bundler fingerprinted, and so can be cached for a year. Marking a file immutable
 * that is not fingerprinted serves a stale copy for a year after it changes, while missing one
 * only costs a revalidation, so every doubt falls on the side of not matching. Every shape and
 * directory below was checked against real build output.
 *
 * A name alone cannot tell an 8-character hash from a human name (`logo-DESIGN23.svg`,
 * `hero-iPhone15.jpg`, `theme-cafe1234.css`), so a short hash also needs the file to sit in a
 * directory bundlers write hashed output to. A hand-named file placed in one of those directories
 * with a hash-shaped name, such as `/assets/logo-Retina2x.png`, is still pinned; a `Cache-Control`
 * response header for its path overrides that.
 */

/**
 * 16 or more lowercase hex with a digit and a letter, after `.`, `-` or `/`, counts anywhere: no
 * one names a file like that by hand. webpack's default (`main.ec7b521832027eef59d3.js`, written
 * at the root), Next.js chunks and CSS (`framework-28b60818f5cffd83.js`, `e0c7b70c5c2e95b7.css`).
 */
const LONG_HEX_HASH = "[./-](?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{16,}(?:\\.chunk)?";

/**
 * 8 base64url characters, the short hash every bundler seen writes whatever its alphabet: Vite 5+
 * (`index-Cg9zlmqh.js`, `index-B-eW9yNn.js`, and the single-case `index-BX1UIV6E.js`), Vite 4 hex
 * (`index-0c1791a2.js`), CRA hex (`main.13d2e765.js`, `899.8940a197.chunk.js`), Astro, SvelteKit
 * and Nuxt (`lazy.CwVxiui5.js`, `start.XW_s1Q77.js`, `error-404.DL_4WIao.css`), and esbuild's
 * base32 (`chunk-UIRDQFR7.js`).
 *
 * Letters and digits alone need a digit and a letter. A run with `-` or `_` in it also needs both
 * letter cases, as every such real hash has (`DpUe1_70`, `l1P-YQT8`), because otherwise the run
 * is the tail of an ordinary name: `logo-white-2x.png`, `icon-arrow-24.svg`.
 */
const SHORT_HASH_TOKEN =
  "(?:(?=[A-Za-z0-9]{0,7}[0-9])(?=[A-Za-z0-9]{0,7}[A-Za-z])[A-Za-z0-9]{8}" +
  "|(?=[\\w-]{0,7}[0-9])(?=[\\w-]{0,7}[a-z])(?=[\\w-]{0,7}[A-Z])[\\w-]{8})";

/** A short hash after `.` or `-`, with CRA's optional `.chunk`. */
const SHORT_HASH = `[.-]${SHORT_HASH_TOKEN}(?:\\.chunk)?`;

/** A file named by its 8-character hash alone, as SvelteKit and Nuxt name chunks (`BNudDBe4.js`). */
const HASH_ONLY_NAME = `/${SHORT_HASH_TOKEN}`;

/**
 * Where a short hash is trusted, at any depth so a site under a base path works. Each holds
 * bundler output: Vite's `assets/`, CRA's `static/js|css|media/`, and the framework-owned
 * `_next/static/` (Next.js), `_astro/` (Astro), `_app/immutable/` (SvelteKit) and `_nuxt/`
 * (Nuxt). Parcel, Angular and webpack write short hashes to the root, which is not trusted: their
 * files are revalidated.
 */
const SHORT_HASH_DIRECTORIES =
  "(?:assets|static/(?:js|css|media)|_next/static|_astro|_app/immutable|_nuxt)";

/** Hash-only names are trusted only where nothing but bundler output is written. */
const HASH_ONLY_DIRECTORIES = "(?:_app/immutable|_nuxt)";

const ASSET_EXTENSION =
  "\\.(?:css|js|mjs|wasm|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|webp|avif|ico)(?:\\.map)?$";
/** Any subdirectories below a trusted one, as in `_next/static/chunks/app/`. */
const SUBDIRECTORIES = "(?:/[^/]+)*";

/**
 * A fingerprinted script, stylesheet, font or image, or its source map, matched against `$uri`
 * case-sensitively, because the trusted directory names are. HTML is never matched.
 */
export const FINGERPRINTED_ASSET_PATTERN =
  "(?:" +
  [
    LONG_HEX_HASH,
    `/${SHORT_HASH_DIRECTORIES}${SUBDIRECTORIES}/[^/]*${SHORT_HASH}`,
    `/${HASH_ONLY_DIRECTORIES}${SUBDIRECTORIES}${HASH_ONLY_NAME}`,
  ].join("|") +
  `)${ASSET_EXTENSION}`;

/**
 * Text types worth compressing. `text/html` is not listed because nginx always compresses it once
 * gzip is on. Images other than SVG and fonts other than the uncompressed formats are already
 * compressed, and spending CPU on them saves nothing.
 */
const GZIP_TYPES = [
  "text/css",
  "text/plain",
  "text/xml",
  "text/javascript",
  "application/javascript",
  "application/json",
  "application/manifest+json",
  "application/xml",
  "application/rss+xml",
  "application/atom+xml",
  "application/wasm",
  "image/svg+xml",
  "image/x-icon",
  "font/ttf",
  "font/otf",
  "application/vnd.ms-fontobject",
];

/**
 * Defined by `geo` because its values are literal: a `$` written anywhere else starts a variable.
 * The contract counts its length when it caps how long a value may be.
 */
const LITERAL_DOLLAR_VARIABLE = STATIC_RESPONSE_HEADER_LITERAL_DOLLAR_VARIABLE;

/**
 * A double-quoted nginx string. Within one, only a backslash and a double quote are special to the
 * config parser; `;`, `{`, `}`, `#` and whitespace are ordinary characters.
 */
function quoteNginxLiteral(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/** As `quoteNginxLiteral`, for a value nginx expands variables in: every `$` is kept literal. */
function quoteNginxValue(value: string): string {
  return quoteNginxLiteral(value).replaceAll("$", `\${${LITERAL_DOLLAR_VARIABLE}}`);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface HeaderMapEntry {
  /** A PCRE matched against `$uri`. */
  pattern: string;
  value: string;
}

interface HeaderMap {
  name: string;
  variable: string;
  entries: HeaderMapEntry[];
  isCacheControl: boolean;
}

/** Files first, then directories deepest first: the order nginx tries a map's regexes in. */
function bySpecificity(left: StaticResponseHeader, right: StaticResponseHeader): number {
  const leftPath = classifyStaticResponseHeaderPath(left.path);
  const rightPath = classifyStaticResponseHeaderPath(right.path);
  if (leftPath.kind !== rightPath.kind) {
    return leftPath.kind === "file" ? -1 : 1;
  }
  return rightPath.kind === "directory" && leftPath.kind === "directory"
    ? rightPath.prefix.length - leftPath.prefix.length
    : 0;
}

function toMapEntry(header: StaticResponseHeader): HeaderMapEntry {
  const path = classifyStaticResponseHeaderPath(header.path);
  return {
    pattern: path.kind === "file" ? `^${escapeRegex(path.path)}$` : `^${escapeRegex(path.prefix)}`,
    value: header.value,
  };
}

function buildHeaderMaps(responseHeaders: readonly StaticResponseHeader[]): HeaderMap[] {
  const groups = new Map<string, { name: string; headers: StaticResponseHeader[] }>([
    ["cache-control", { name: "Cache-Control", headers: [] }],
  ]);
  for (const header of responseHeaders) {
    const key = header.name.toLowerCase();
    const group = groups.get(key) ?? { name: header.name, headers: [] };
    group.headers.push(header);
    groups.set(key, group);
  }

  return [...groups.entries()].map(([key, group], index) => ({
    name: group.name,
    variable: key === "cache-control" ? "nouva_cache_control" : `nouva_response_header_${index}`,
    entries: [...group.headers].sort(bySpecificity).map(toMapEntry),
    isCacheControl: key === "cache-control",
  }));
}

function renderHeaderMap(map: HeaderMap): string[] {
  const defaults = map.isCacheControl
    ? [
        `  ${quoteNginxLiteral(`~${FINGERPRINTED_ASSET_PATTERN}`)} ${quoteNginxValue(IMMUTABLE_CACHE_CONTROL)};`,
        `  default ${quoteNginxValue(REVALIDATE_CACHE_CONTROL)};`,
      ]
    : ['  default "";'];

  return [
    `map $uri $${map.variable} {`,
    ...map.entries.map(
      (entry) => `  ${quoteNginxLiteral(`~${entry.pattern}`)} ${quoteNginxValue(entry.value)};`
    ),
    ...defaults,
    "}",
  ];
}

/**
 * Cache-Control is added without `always`, so it never reaches an error response: a 404 for a
 * fingerprinted file that a newer release has not finished rolling out must not be cached for a
 * year. The site's own headers are added to every response, error pages included.
 */
function renderAddHeader(map: HeaderMap): string {
  return `  add_header ${quoteNginxLiteral(map.name)} $${map.variable}${map.isCacheControl ? "" : " always"};`;
}

export function renderStaticSiteNginxConfig(serving: StaticSiteServing): string {
  const headerMaps = buildHeaderMaps(serving.responseHeaders);
  const fallback = serving.spaFallback ? "/index.html" : "=404";

  return [
    `geo $${LITERAL_DOLLAR_VARIABLE} {`,
    '  default "$";',
    "}",
    "",
    ...headerMaps.flatMap((map) => [...renderHeaderMap(map), ""]),
    "server {",
    "  listen 80;",
    "  server_name _;",
    `  root ${STATIC_SITE_ROOT};`,
    // The image's own config tried `index.htm` too, and sites deployed before #531 relied on it.
    "  index index.html index.htm;",
    "",
    "  gzip on;",
    "  gzip_vary on;",
    // Requests reach the site through Traefik, and nginx compresses nothing proxied by default.
    "  gzip_proxied any;",
    "  gzip_comp_level 5;",
    "  gzip_min_length 256;",
    `  gzip_types ${GZIP_TYPES.join(" ")};`,
    "",
    ...headerMaps.map(renderAddHeader),
    "",
    "  location / {",
    `    try_files $uri $uri/ ${fallback};`,
    "  }",
    "",
    // A dotfile in the publish directory is build residue (`.env`, `.git`), not content, and the SPA
    // fallback must not answer for one either. `/.well-known/` is the exception the web relies on.
    `  location ~ ${quoteNginxLiteral("/\\.(?!well-known(?:/|$))")} {`,
    "    return 404;",
    "  }",
    "}",
    "",
  ].join("\n");
}
