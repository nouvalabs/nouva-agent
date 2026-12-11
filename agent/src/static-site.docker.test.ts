import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  describeStaticResponseHeaderValueProblem,
  type StaticResponseHeader,
} from "@repo/runtime/static-response-headers";

import { buildStaticRuntimeDockerfile } from "./build.js";
import { renderStaticSiteNginxConfig } from "./static-site.js";

/**
 * Serves a fixture site from the image a Static-mode build produces — the generated Dockerfile and
 * server config on the real `nginx:1.27-alpine` — and asserts on what a browser receives, so a
 * directive nginx rejects or an `add_header` it silently drops fails here.
 *
 * Gated because it needs a Docker daemon and an image pull:
 *   RUN_DOCKER_INTEGRATION_TESTS=true bun test agent/src/static-site.docker.test.ts
 */
const dockerDescribe =
  process.env.RUN_DOCKER_INTEGRATION_TESTS === "true" ? describe : describe.skip;

const HASHED_SCRIPT = "/assets/index-BXkQ1z2v.js";
// Quotes, a backslash, braces, a semicolon and two would-be nginx variables, which must all reach
// the browser exactly as written.
const CONTENT_SECURITY_POLICY =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal nginx variable, not a template.
  "default-src 'self'; script-src 'self' 'sha256-AbC+/9=' ${x}; report-to \"csp\" \\ $uri";

async function run(command: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${exitCode}): ${stderr || stdout}`);
  }
  return stdout.trim();
}

interface ServedResponse {
  status: number;
  headers: Map<string, string>;
}

/** What curl received, headers lowercased, with the body left encoded as it came over the wire. */
async function get(port: string, pathname: string): Promise<ServedResponse> {
  const raw = await run(
    "curl",
    "--silent",
    "--show-error",
    "--output",
    "/dev/null",
    "--dump-header",
    "-",
    "--header",
    "Accept-Encoding: gzip",
    `http://127.0.0.1:${port}${pathname}`
  );
  const [statusLine = "", ...lines] = raw.split("\r\n");
  const headers = new Map<string, string>();
  for (const line of lines) {
    const separator = line.indexOf(":");
    if (separator > 0) {
      headers.set(line.slice(0, separator).toLowerCase(), line.slice(separator + 1).trim());
    }
  }
  return { status: Number(statusLine.split(" ")[1]), headers };
}

async function writeFixtureSite(siteDir: string): Promise<void> {
  const padding = "<p>Static mode fixture</p>".repeat(40);
  const files: Record<string, string> = {
    "index.html": `<!doctype html><html><head><script type="module" src="${HASHED_SCRIPT}"></script></head><body>home${padding}</body></html>`,
    [HASHED_SCRIPT.slice(1)]: 'console.log("fingerprinted bundle");\n'.repeat(200),
    "assets/logo.js": 'console.log("copied from public/ under its own name");\n'.repeat(200),
    "assets/logo-Retina2x.png": "not really a PNG\n",
    "assets/logo-white-2x.png": "not really a PNG\n",
    "assets/index-B-eW9yNn.js": 'console.log("hashed by Vite with a hyphen");\n',
    "downloads/report.txt": "report\n".repeat(200),
    ".env": "SECRET=do-not-serve\n",
    ".git/config": "[core]\n",
    ".well-known/security.txt": "Contact: mailto:security@example.com\n",
  };
  for (const [relativePath, contents] of Object.entries(files)) {
    const target = path.join(siteDir, relativePath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents, "utf8");
  }
}

interface ServedSite {
  port: string;
  stop: () => Promise<void>;
}

async function serveStaticSite(serving: {
  spaFallback: boolean;
  responseHeaders: StaticResponseHeader[];
}): Promise<ServedSite> {
  const suffix = Math.random().toString(36).slice(2, 10);
  const image = `nouva-static-site-test:${suffix}`;
  const container = `nouva-static-site-${suffix}`;
  const contextDir = await mkdtemp(path.join(tmpdir(), "nouva-static-site-"));

  try {
    await writeFixtureSite(path.join(contextDir, "site"));
    await writeFile(
      path.join(contextDir, "Dockerfile"),
      buildStaticRuntimeDockerfile({ publishDirectoryInContext: "site" }),
      "utf8"
    );
    await writeFile(
      path.join(contextDir, "nginx.conf"),
      renderStaticSiteNginxConfig(serving),
      "utf8"
    );
    await run("docker", "build", "--quiet", "--tag", image, contextDir);
    await run(
      "docker",
      "run",
      "--detach",
      "--name",
      container,
      "--publish",
      "127.0.0.1::80",
      image
    );
    const mapping = await run("docker", "port", container, "80");
    const port = mapping.split("\n")[0]?.split(":").at(-1) ?? "";

    const deadline = Date.now() + 30_000;
    while ((await get(port, "/").catch(() => null))?.status !== 200) {
      if (Date.now() > deadline) {
        throw new Error(`nginx never answered: ${await run("docker", "logs", container)}`);
      }
      await Bun.sleep(250);
    }

    return {
      port,
      stop: async () => {
        await run("docker", "rm", "--force", container).catch(() => "");
        await run("docker", "rmi", "--force", image).catch(() => "");
        await rm(contextDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await run("docker", "rm", "--force", container).catch(() => "");
    await rm(contextDir, { recursive: true, force: true });
    throw error;
  }
}

dockerDescribe("a Static-mode site served by its generated image", () => {
  describe("with the SPA fallback and response headers", () => {
    let site: ServedSite;

    beforeAll(async () => {
      site = await serveStaticSite({
        spaFallback: true,
        responseHeaders: [
          { path: "/*", name: "Content-Security-Policy", value: CONTENT_SECURITY_POLICY },
          { path: "/index.html", name: "X-Frame-Options", value: "DENY" },
          { path: "/downloads/*", name: "Cache-Control", value: "public, max-age=600" },
          { path: "/assets/logo-Retina2x.png", name: "Cache-Control", value: "no-cache" },
        ],
      });
    }, 180_000);

    afterAll(async () => {
      await site?.stop();
    });

    test("sends the document compressed, revalidated, and with its own headers", async () => {
      const response = await get(site.port, "/");

      expect(response.status).toBe(200);
      expect(response.headers.get("content-encoding")).toBe("gzip");
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    });

    test("answers an unknown route with the document under the document's headers", async () => {
      const response = await get(site.port, "/dashboard/settings");

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    });

    test("caches a fingerprinted asset for a year and an unfingerprinted one not at all", async () => {
      const hashed = await get(site.port, HASHED_SCRIPT);
      const unhashed = await get(site.port, "/assets/logo.js");

      expect(hashed.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(hashed.headers.get("content-encoding")).toBe("gzip");
      expect(hashed.headers.get("vary")).toBe("Accept-Encoding");
      expect(unhashed.headers.get("cache-control")).toBe("no-cache");
      // A header set for `/*` reaches assets as well; one set for `/index.html` does not.
      expect(hashed.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
      expect(hashed.headers.has("x-frame-options")).toBe(false);
    });

    test("lets a path override the cache default while other headers still apply", async () => {
      const response = await get(site.port, "/downloads/report.txt");

      expect(response.headers.get("cache-control")).toBe("public, max-age=600");
      expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    });

    // nginx runs the same pattern as PCRE; these hold it to what the JS tests expect.
    test("tells a Vite hash with a hyphen from an ordinary hyphenated name", async () => {
      const hashed = await get(site.port, "/assets/index-B-eW9yNn.js");
      const named = await get(site.port, "/assets/logo-white-2x.png");

      expect(hashed.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(named.status).toBe(200);
      expect(named.headers.get("cache-control")).toBe("no-cache");
    });

    // The remaining fingerprint risk: a hand-named file in `/assets/` whose name looks hashed.
    test("lets a Cache-Control header unpin a hand-named file that looks fingerprinted", async () => {
      const response = await get(site.port, "/assets/logo-Retina2x.png");

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-cache");
    });

    test("does not serve dotfiles, even through the SPA fallback, but serves /.well-known/", async () => {
      expect((await get(site.port, "/.env")).status).toBe(404);
      expect((await get(site.port, "/.git/config")).status).toBe(404);
      expect((await get(site.port, "/assets/.env")).status).toBe(404);
      expect((await get(site.port, "/.well-known/security.txt")).status).toBe(200);
    });
  });

  describe("without the SPA fallback or response headers", () => {
    let site: ServedSite;

    beforeAll(async () => {
      site = await serveStaticSite({ spaFallback: false, responseHeaders: [] });
    }, 180_000);

    afterAll(async () => {
      await site?.stop();
    });

    test("still compresses and applies the cache defaults", async () => {
      const document = await get(site.port, "/");
      const hashed = await get(site.port, HASHED_SCRIPT);

      expect(document.headers.get("cache-control")).toBe("no-cache");
      expect(document.headers.get("content-encoding")).toBe("gzip");
      expect(document.headers.has("content-security-policy")).toBe(false);
      expect(hashed.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    });

    test("never marks a missing fingerprinted file cacheable", async () => {
      const response = await get(site.port, "/assets/index-Zz9Yy8Xx.js");

      expect(response.status).toBe(404);
      expect(response.headers.has("cache-control")).toBe(false);
    });

    test("does not serve dotfiles", async () => {
      expect((await get(site.port, "/.env")).status).toBe(404);
      expect((await get(site.port, "/.well-known/security.txt")).status).toBe(200);
    });
  });

  // nginx refuses a config token over 4 KB, and every `$` is written as a 23-character variable.
  describe("with values at the length the contract allows", () => {
    const atTheCap = [
      { path: "/*", name: "X-Dollars", value: `${"$".repeat(173)}${"a".repeat(21)}` },
      { path: "/*", name: "X-Quotes", value: `${'"\\'.repeat(1000)}` },
      { path: "/*", name: "X-Plain", value: "a".repeat(4000) },
    ];
    let site: ServedSite;

    beforeAll(async () => {
      for (const header of atTheCap) {
        expect(describeStaticResponseHeaderValueProblem(header.value)).toBeNull();
      }
      site = await serveStaticSite({ spaFallback: false, responseHeaders: atTheCap });
    }, 180_000);

    afterAll(async () => {
      await site?.stop();
    });

    test("builds, serves, and sends every value as written", async () => {
      const response = await get(site.port, "/");

      expect(response.status).toBe(200);
      for (const header of atTheCap) {
        expect(response.headers.get(header.name.toLowerCase())).toBe(header.value);
      }
    });
  });

  test("fails the image build, not the container, when nginx refuses the config", async () => {
    // Past the contract's cap, which the renderer itself does not enforce.
    const refused = serveStaticSite({
      spaFallback: false,
      responseHeaders: [{ path: "/*", name: "X-Dollars", value: "$".repeat(180) }],
    });

    // `--quiet` keeps nginx's own "too long parameter" out of the error; the build log has it.
    await expect(refused).rejects.toThrow('process "/bin/sh -c nginx -t" did not complete');
  }, 180_000);
});
