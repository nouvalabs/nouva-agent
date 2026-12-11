import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import type { DomainPathRoute } from "@repo/runtime/path-routes";
import {
  countDeclaredTraefikRouters,
  ensureTraefikState,
  getTraefikRuntimePaths,
  renderTraefikStaticConfig,
  TRAEFIK_IMAGE,
  type TraefikRuntimePaths,
  writeTraefikPathRouteFile,
  writeTraefikRouteFile,
} from "./traefik-runtime.js";

/**
 * Proves path routes against the Traefik image production runs instead of asserting the YAML:
 * that a prefix beats a host router whatever its rule length, that the longest prefix wins, that a
 * route follows its target's route file through a rollout, that a missing target falls back to the
 * domain's own service, and that a WebSocket upgrade passes through.
 *
 * Gated because it needs a Docker daemon and two image pulls:
 *   RUN_DOCKER_INTEGRATION_TESTS=true bun test agent/src/traefik-path-routes.docker.test.ts
 */
const dockerDescribe =
  process.env.RUN_DOCKER_INTEGRATION_TESTS === "true" ? describe : describe.skip;

const BACKEND_IMAGE = "traefik/whoami:v1.11";
const PROVIDED_HOSTNAME = "web-abc.up.nouva.cloud";
const CUSTOM_HOSTNAME = "shop.example.test";
// Long enough that the web service's host rule outgrows any length-derived priority a path rule
// would get by default.
const PADDING_HOSTNAMES = Array.from(
  { length: 12 },
  (_, index) => `padding-${index}-${"x".repeat(40)}.example.test`
);

interface Proxy {
  httpPort: string;
  httpsPort: string;
  adminPort: string;
  paths: TraefikRuntimePaths;
  backends: Record<"web" | "api" | "apiNext", string>;
}

async function docker(...args: string[]): Promise<string> {
  const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode !== 0) {
    throw new Error(`docker ${args.join(" ")} failed (${exitCode}): ${stderr || stdout}`);
  }

  return stdout.trim();
}

async function publishedPort(container: string, containerPort: string): Promise<string> {
  const mapping = await docker("port", container, containerPort);
  const port = mapping.split("\n")[0]?.split(":").at(-1);
  if (!port) {
    throw new Error(`No published port for ${container}:${containerPort}`);
  }

  return port;
}

async function curl(...args: string[]): Promise<string> {
  const proc = Bun.spawn(["curl", "--silent", "--show-error", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, , exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return exitCode === 0 ? stdout : "";
}

function requestProvided(proxy: Proxy, requestPath: string): Promise<string> {
  return curl(
    "--header",
    `Host: ${PROVIDED_HOSTNAME}`,
    `http://127.0.0.1:${proxy.httpPort}${requestPath}`
  );
}

function requestCustom(proxy: Proxy, requestPath: string): Promise<string> {
  return curl(
    "--insecure",
    "--resolve",
    `${CUSTOM_HOSTNAME}:${proxy.httpsPort}:127.0.0.1`,
    `https://${CUSTOM_HOSTNAME}:${proxy.httpsPort}${requestPath}`
  );
}

/**
 * whoami answers with its container hostname and the request line it received, except on its own
 * `/api` endpoint, which answers the same as JSON.
 */
function servedBy(body: string): { backend: string | undefined; requestLine: string | undefined } {
  return {
    backend: /^Hostname: (\S+)/m.exec(body)?.[1] ?? /"hostname":"([^"]+)"/.exec(body)?.[1],
    requestLine: /^(GET \S+ HTTP\/1\.1)/m.exec(body)?.[1],
  };
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 90_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await Bun.sleep(500);
    value = await read();
  }
  return value;
}

/**
 * Opens a WebSocket through the proxy by hand, so the Host header can name the routed hostname,
 * and returns what the backend echoes for one text frame.
 */
function echoOverWebSocket(port: string, requestPath: string, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), "127.0.0.1");
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`No WebSocket echo. Received: ${buffer.toString("utf8")}`));
    }, 10_000);

    socket.on("connect", () => {
      socket.write(
        [
          `GET ${requestPath} HTTP/1.1`,
          `Host: ${PROVIDED_HOSTNAME}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n")
      );
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const head = buffer.subarray(0, headerEnd).toString("utf8");
        if (!head.startsWith("HTTP/1.1 101")) {
          clearTimeout(timer);
          socket.destroy();
          reject(new Error(`WebSocket upgrade refused: ${head}`));
          return;
        }
        upgraded = true;
        buffer = buffer.subarray(headerEnd + 4);
        const payload = Buffer.from(message, "utf8");
        const mask = Buffer.from([1, 2, 3, 4]);
        const masked = payload.map((byte, index) => byte ^ (mask[index % 4] ?? 0));
        socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
      }
      const length = buffer[1];
      if (buffer.length >= 2 && length !== undefined && buffer.length >= 2 + length) {
        clearTimeout(timer);
        socket.destroy();
        resolve(buffer.subarray(2, 2 + length).toString("utf8"));
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function writeWebRoutes(paths: TraefikRuntimePaths, routes: DomainPathRoute[]) {
  await writeTraefikPathRouteFile(paths, "svc_web", routes);
}

const pathRoutes: DomainPathRoute[] = [
  {
    id: "route_api",
    hostname: PROVIDED_HOSTNAME,
    hostnameKind: "provided",
    pathPrefix: "/api",
    targetServiceId: "svc_api",
    stripPrefix: false,
  },
  {
    // Back to the domain's own service, under a prefix that is itself inside /api.
    id: "route_api_internal",
    hostname: PROVIDED_HOSTNAME,
    hostnameKind: "provided",
    pathPrefix: "/api/internal",
    targetServiceId: "svc_web",
    stripPrefix: false,
  },
  {
    id: "route_ws",
    hostname: PROVIDED_HOSTNAME,
    hostnameKind: "provided",
    pathPrefix: "/ws",
    targetServiceId: "svc_api",
    stripPrefix: true,
  },
  {
    id: "route_gone",
    hostname: PROVIDED_HOSTNAME,
    hostnameKind: "provided",
    pathPrefix: "/gone",
    targetServiceId: "svc_deleted",
    stripPrefix: false,
  },
  {
    id: "route_custom_api",
    hostname: CUSTOM_HOSTNAME,
    hostnameKind: "custom",
    pathPrefix: "/api",
    targetServiceId: "svc_api",
    stripPrefix: false,
  },
];

async function withProxy(assertions: (proxy: Proxy) => Promise<void>): Promise<void> {
  const suffix = Math.random().toString(36).slice(2, 10);
  const network = `nouva-paths-${suffix}`;
  const backends = {
    web: `nouva-paths-web-${suffix}`,
    api: `nouva-paths-api-${suffix}`,
    apiNext: `nouva-paths-api-next-${suffix}`,
  };
  const proxy = `nouva-paths-proxy-${suffix}`;
  const stateDir = await mkdtemp(path.join(tmpdir(), "nouva-paths-"));

  try {
    const hostPaths = getTraefikRuntimePaths(stateDir);
    const containerPaths = getTraefikRuntimePaths("/var/lib/nouva-agent");
    await ensureTraefikState(hostPaths);
    // The production static config without its ACME resolver: the test must not reach Let's
    // Encrypt, and Traefik answers HTTPS with its default certificate instead.
    const staticConfig = renderTraefikStaticConfig(containerPaths);
    await writeFile(
      hostPaths.staticConfigPath,
      staticConfig.slice(0, staticConfig.indexOf("certificatesResolvers:")),
      "utf8"
    );
    await writeTraefikRouteFile(
      hostPaths,
      "svc_web",
      {
        providedHostname: PROVIDED_HOSTNAME,
        customHostnames: [CUSTOM_HOSTNAME, ...PADDING_HOSTNAMES],
      },
      `http://${backends.web}:80`
    );
    await writeTraefikRouteFile(
      hostPaths,
      "svc_api",
      { providedHostname: "api-abc.up.nouva.cloud" },
      `http://${backends.api}:80`
    );
    await writeWebRoutes(hostPaths, pathRoutes);

    await docker("network", "create", network);
    for (const backend of Object.values(backends)) {
      await docker(
        "run",
        "--detach",
        "--name",
        backend,
        "--hostname",
        backend,
        "--network",
        network,
        BACKEND_IMAGE
      );
    }
    await docker(
      "run",
      "--detach",
      "--name",
      proxy,
      "--network",
      network,
      "--publish",
      "127.0.0.1::80",
      "--publish",
      "127.0.0.1::443",
      "--publish",
      "127.0.0.1::8082",
      "--volume",
      `${stateDir}:/var/lib/nouva-agent`,
      TRAEFIK_IMAGE,
      `--configFile=${containerPaths.staticConfigPath}`
    );

    await assertions({
      httpPort: await publishedPort(proxy, "80"),
      httpsPort: await publishedPort(proxy, "443"),
      adminPort: await publishedPort(proxy, "8082"),
      paths: hostPaths,
      backends,
    });
  } finally {
    for (const container of [proxy, ...Object.values(backends)]) {
      await docker("rm", "--force", "--volumes", container).catch(() => "");
    }
    await docker("network", "rm", network).catch(() => "");
    await rm(stateDir, { recursive: true, force: true });
  }
}

dockerDescribe("path routes on the customer server's Traefik", () => {
  test("route prefixes by longest match, fall back when the target has no route, and pass WebSockets", async () => {
    await withProxy(async (proxy) => {
      const ready = await waitFor(
        () => requestProvided(proxy, "/api/users"),
        (body) => servedBy(body).backend === proxy.backends.api
      );
      expect(servedBy(ready)).toEqual({
        backend: proxy.backends.api,
        requestLine: "GET /api/users HTTP/1.1",
      });

      expect(servedBy(await requestProvided(proxy, "/"))).toMatchObject({
        backend: proxy.backends.web,
      });
      expect(servedBy(await requestProvided(proxy, "/api"))).toMatchObject({
        backend: proxy.backends.api,
      });
      // Whole segments only.
      expect(servedBy(await requestProvided(proxy, "/apiary"))).toMatchObject({
        backend: proxy.backends.web,
      });
      // The longest prefix wins, whichever service it names.
      expect(servedBy(await requestProvided(proxy, "/api/internal/health"))).toMatchObject({
        backend: proxy.backends.web,
      });
      // A target without a route file leaves the domain's own service serving the prefix.
      expect(servedBy(await requestProvided(proxy, "/gone/page"))).toMatchObject({
        backend: proxy.backends.web,
      });
      expect(servedBy(await requestProvided(proxy, "/ws/plain"))).toEqual({
        backend: proxy.backends.api,
        requestLine: "GET /plain HTTP/1.1",
      });
      expect(servedBy(await requestCustom(proxy, "/api/orders"))).toEqual({
        backend: proxy.backends.api,
        requestLine: "GET /api/orders HTTP/1.1",
      });
      expect(servedBy(await requestCustom(proxy, "/"))).toMatchObject({
        backend: proxy.backends.web,
      });

      expect(await echoOverWebSocket(proxy.httpPort, "/ws/echo", "hello through a path")).toBe(
        "hello through a path"
      );

      // Every declared router, the one without a service included, is loaded: the agent's routes
      // health check compares exactly these two numbers.
      const routers = (await (
        await fetch(`http://127.0.0.1:${proxy.adminPort}/api/http/routers`)
      ).json()) as Array<{ name: string; provider: string; rule: string }>;
      let declared = 0;
      for (const file of await readdir(proxy.paths.dynamicDir)) {
        declared += countDeclaredTraefikRouters(
          await readFile(path.join(proxy.paths.dynamicDir, file), "utf8")
        );
      }
      expect(
        routers.filter((router) => router.provider === "file" && router.rule.includes("Host(`"))
          .length
      ).toBe(declared);
    });
  }, 240_000);

  test("follow the target's release, fall back while it only has the placeholder, and stop when removed", async () => {
    await withProxy(async (proxy) => {
      await waitFor(
        () => requestProvided(proxy, "/api/users"),
        (body) => servedBy(body).backend === proxy.backends.api
      );

      // What a rollout of the target does: only the target's own route file changes.
      await writeTraefikRouteFile(
        proxy.paths,
        "svc_api",
        { providedHostname: "api-abc.up.nouva.cloud" },
        `http://${proxy.backends.apiNext}:80`
      );
      const rolledOut = await waitFor(
        () => requestProvided(proxy, "/api/users"),
        (body) => servedBy(body).backend === proxy.backends.apiNext
      );
      expect(servedBy(rolledOut).backend).toBe(proxy.backends.apiNext);

      // What a target with custom domains and no runtime gets: the placeholder route, here aimed
      // at a stand-in origin. The prefix must fall back to the domain's own service rather than
      // carry end users' requests to the placeholder origin.
      await writeTraefikRouteFile(
        proxy.paths,
        "svc_api",
        { customHostnames: ["api.example.test"] },
        `http://${proxy.backends.api}:80`,
        { passHostHeader: false, replacePath: "/_nouva/domain-pending" }
      );
      const placeholder = await waitFor(
        () => requestProvided(proxy, "/api/users"),
        (body) => servedBy(body).backend === proxy.backends.web
      );
      expect(servedBy(placeholder)).toEqual({
        backend: proxy.backends.web,
        requestLine: "GET /api/users HTTP/1.1",
      });

      await writeWebRoutes(proxy.paths, []);
      const removed = await waitFor(
        () => requestProvided(proxy, "/api/users"),
        (body) => servedBy(body).backend === proxy.backends.web
      );
      expect(servedBy(removed).backend).toBe(proxy.backends.web);
    });
  }, 240_000);
});
