// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these assertions match literal nginx variable syntax.
import { describe, expect, test } from "bun:test";
import { staticResponseHeaderValueConfigBytes } from "@repo/runtime/static-response-headers";

import { FINGERPRINTED_ASSET_PATTERN, renderStaticSiteNginxConfig } from "./static-site.js";

/** The server block's own lines, without the nested location blocks. */
function serverLevelLines(config: string): string[] {
  const server = config.slice(config.indexOf("server {"));
  return server.split("\n").filter((line) => /^ {2}\S/.test(line));
}

function locationBlocks(config: string): string[] {
  return [...config.matchAll(/^ {2}location [^\n]*\{\n([\s\S]*?)^ {2}\}/gm)].map(
    (match) => match[0]
  );
}

function mapBlock(config: string, headerName: string): string {
  const variable = config.match(new RegExp(`add_header "${headerName}" \\$(\\w+)`))?.[1];
  if (!variable) {
    throw new Error(`No add_header for ${headerName}`);
  }
  const start = config.indexOf(`map $uri $${variable} {`);
  return config.slice(start, config.indexOf("\n}", start) + 2);
}

describe("renderStaticSiteNginxConfig", () => {
  test("answers unknown routes with the document only when the SPA fallback is on", () => {
    expect(renderStaticSiteNginxConfig({ spaFallback: true, responseHeaders: [] })).toContain(
      "try_files $uri $uri/ /index.html;"
    );
    expect(renderStaticSiteNginxConfig({ spaFallback: false, responseHeaders: [] })).toContain(
      "try_files $uri $uri/ =404;"
    );
  });

  test("keeps the directory index files the image's own config served", () => {
    expect(renderStaticSiteNginxConfig({ spaFallback: false, responseHeaders: [] })).toContain(
      "  index index.html index.htm;"
    );
  });

  // The contract caps a value by these bytes, because nginx refuses a config token over 4 KB.
  test("writes a value in exactly the bytes the contract counts for it", () => {
    const value = 'a\\b"c$d ${x} $$';
    const config = renderStaticSiteNginxConfig({
      spaFallback: false,
      responseHeaders: [{ path: "/*", name: "X-Test", value }],
    });
    const line = config.split("\n").find((entry) => entry.startsWith('  "~^/" "')) ?? "";
    const token = line.slice('  "~^/" "'.length, -'";'.length);

    expect(token.length).toBe(staticResponseHeaderValueConfigBytes(value));
  });

  test("compresses text and keeps dotfiles other than /.well-known/ out of reach", () => {
    const config = renderStaticSiteNginxConfig({ spaFallback: false, responseHeaders: [] });

    expect(config).toContain("gzip on;");
    expect(config).toContain("gzip_vary on;");
    expect(config).toMatch(/gzip_types [^;]*text\/css[^;]*application\/javascript/);
    expect(config).toContain('location ~ "/\\\\.(?!well-known(?:/|$))" {\n    return 404;');
  });

  // nginx drops every inherited add_header in a location that adds its own, so one added per
  // location would cancel the defaults there without a word.
  test("adds every header once at server level and none inside a location", () => {
    const config = renderStaticSiteNginxConfig({
      spaFallback: true,
      responseHeaders: [
        { path: "/*", name: "Content-Security-Policy", value: "default-src 'self'" },
        { path: "/assets/*", name: "Cache-Control", value: "public, max-age=600" },
        { path: "/index.html", name: "X-Frame-Options", value: "DENY" },
      ],
    });

    expect(serverLevelLines(config).filter((line) => line.includes("add_header"))).toEqual([
      '  add_header "Cache-Control" $nouva_cache_control;',
      '  add_header "Content-Security-Policy" $nouva_response_header_1 always;',
      '  add_header "X-Frame-Options" $nouva_response_header_2 always;',
    ]);
    for (const block of locationBlocks(config)) {
      expect(block).not.toContain("add_header");
    }
  });

  test("revalidates by default, caches fingerprinted files for a year, and lets a path override both", () => {
    const config = renderStaticSiteNginxConfig({
      spaFallback: false,
      responseHeaders: [{ path: "/downloads/*", name: "cache-control", value: "max-age=60" }],
    });

    expect(mapBlock(config, "Cache-Control")).toBe(
      [
        "map $uri $nouva_cache_control {",
        '  "~^/downloads/" "max-age=60";',
        `  "~${FINGERPRINTED_ASSET_PATTERN.replaceAll("\\", "\\\\")}" "public, max-age=31536000, immutable";`,
        '  default "no-cache";',
        "}",
      ].join("\n")
    );
  });

  test("tries files before directories and deeper directories first", () => {
    const config = renderStaticSiteNginxConfig({
      spaFallback: false,
      responseHeaders: [
        { path: "/*", name: "X-Robots-Tag", value: "all" },
        { path: "/docs/*", name: "X-Robots-Tag", value: "noarchive" },
        { path: "/docs/private/*", name: "x-robots-tag", value: "noindex" },
        { path: "/docs/private/keep.html", name: "X-Robots-Tag", value: "index" },
      ],
    });

    expect(mapBlock(config, "X-Robots-Tag")).toBe(
      [
        "map $uri $nouva_response_header_1 {",
        '  "~^/docs/private/keep\\\\.html$" "index";',
        '  "~^/docs/private/" "noindex";',
        '  "~^/docs/" "noarchive";',
        '  "~^/" "all";',
        '  default "";',
        "}",
      ].join("\n")
    );
  });

  test("keeps a hostile value inside one quoted string with nothing left to expand", () => {
    const config = renderStaticSiteNginxConfig({
      spaFallback: false,
      responseHeaders: [
        {
          path: "/*",
          name: "X-Test",
          value: `a"; } server { listen 81; } map $uri $x { default "\\ $host \${uri}`,
        },
      ],
    });

    expect(mapBlock(config, "X-Test")).toContain(
      '  "~^/" "a\\"; } server { listen 81; } map ${nouva_literal_dollar}uri ' +
        '${nouva_literal_dollar}x { default \\"\\\\ ${nouva_literal_dollar}host ' +
        '${nouva_literal_dollar}{uri}";'
    );
    expect(config.match(/^server \{/gm)).toHaveLength(1);
    expect(config).toContain('geo $nouva_literal_dollar {\n  default "$";\n}');
  });
});

describe("FINGERPRINTED_ASSET_PATTERN", () => {
  // nginx matches it with `~`, case-sensitive PCRE; this pattern means the same in JS.
  const fingerprinted = new RegExp(FINGERPRINTED_ASSET_PATTERN);

  // Names taken from real build output of each tool, where that tool writes them.
  test.each([
    // Vite 6 / Rollup 4.
    "/assets/index-Cg9zlmqh.js",
    "/assets/index-DpUe1_70.js",
    "/assets/index-B-eW9yNn.js",
    "/assets/index-BX1UIV6E.js",
    "/assets/index-W1erjkBN.css",
    "/assets/index-Cg9zlmqh.js.map",
    "/app/assets/index-Cg9zlmqh.js",
    // Vite 4.
    "/assets/index-0c1791a2.js",
    "/assets/index-74d94aed.css",
    // Create React App.
    "/static/js/main.13d2e765.js",
    "/static/js/899.8940a197.chunk.js",
    // webpack 5 default, at the root.
    "/main.ec7b521832027eef59d3.js",
    "/899.8940a1975deccbf9573b.js",
    // Next.js.
    "/_next/static/chunks/webpack-cc4b2cc6f6dbc4f0.js",
    "/_next/static/chunks/app/page-f871db1f22713424.js",
    "/_next/static/chunks/4bd1b696-c023c6e3521b1417.js",
    "/_next/static/css/e0c7b70c5c2e95b7.css",
    // Astro.
    "/_astro/lazy.CwVxiui5.js",
    // SvelteKit.
    "/_app/immutable/entry/start.XW_s1Q77.js",
    "/_app/immutable/nodes/0.l1P-YQT8.js",
    "/_app/immutable/assets/2.D0QUZK00.css",
    "/_app/immutable/chunks/BNudDBe4.js",
    "/_app/immutable/chunks/Dr1_v7pI.js",
    // Nuxt.
    "/_nuxt/DBm6zYF3.js",
    "/_nuxt/Cv6U-PKx.js",
    "/_nuxt/error-404.DL_4WIao.css",
    // esbuild, written into a Vite-style assets directory.
    "/assets/chunk-UIRDQFR7.js",
  ])("treats %s as fingerprinted", (pathname) => {
    expect(fingerprinted.test(pathname)).toBe(true);
  });

  test.each([
    // Hand-named files that earlier, name-only rules pinned for a year.
    "/my-component1.js",
    "/font-awesome6.css",
    "/icon-sprite2x.svg",
    "/intro-video1080p.png",
    "/logo-final2024.png",
    "/config-production1.js",
    "/ga-script2024.js",
    "/sw-v2workbox.js",
    "/x.abcdefg1.map",
    "/logo-ABCD2345.png",
    "/app-PAGE2345.js",
    "/hero-BANNER22.png",
    "/logo-DESIGN23.svg",
    "/icon-ARROW256.svg",
    "/report-Q4Final2.png",
    "/logo-Retina2x.png",
    "/hero-iPhone15.jpg",
    "/bg-Section1.png",
    "/theme-cafe1234.css",
    "/photo-2024abcd.png",
    "/photo.2024abcd.png",
    "/build.20240101a.js",
    // Real short hashes outside a trusted directory are revalidated: Parcel, Angular.
    "/index.cf418988.js",
    "/main-HWVCXTHZ.js",
    // Real hashes with no digit, which the shape cannot tell from a word.
    "/_nuxt/CCwcRGxB.js",
    "/_astro/index.astro_astro_type_script_index_0_lang.BCekFMKL.js",
    // Ordinary names whose last 8 characters, hyphen included, look like a hash.
    "/assets/logo-white-2x.png",
    "/assets/icon-arrow-24.svg",
    "/assets/img/bg-hero-v2x.png",
    "/_nuxt/logo-2x_v.png",
    // Hash-only names outside the directories that hold nothing but bundler output.
    "/assets/banner01.png",
    "/static/js/banner01.js",
    // Look-alike directories and names.
    "/my-assets/logo-ABCD2345.png",
    "/assets.a1b2c3d4/logo.png",
    "/static/img/photo-2024abcd.png",
    "/assets/index-A1B2C3D.js",
    "/assets/index-A1B2C3D4.JS",
    "/assets/index-ABCDEFGH.js",
    // Not an asset type, or not hashed at all.
    "/index.html",
    "/assets/index-a1b2c3d4.html",
    "/assets/logo.png",
    "/assets/my-component.js",
    "/photos/photo-20240101.jpg",
    "/vendor/jquery-3.7.1.min.js",
    "/a1b2c3d4e5.js",
    "/robots.txt",
  ])("does not treat %s as fingerprinted", (pathname) => {
    expect(fingerprinted.test(pathname)).toBe(false);
  });

  // The known risk, documented with its fix: a Cache-Control response header for the path.
  test("still pins a hand-named file with a hash-shaped name inside a bundler directory", () => {
    expect(fingerprinted.test("/assets/logo-Retina2x.png")).toBe(true);
  });
});
