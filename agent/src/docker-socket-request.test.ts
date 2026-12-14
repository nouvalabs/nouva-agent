import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { sendDockerSocketRequest } from "./docker-api.js";

const servers: http.Server[] = [];
const sockets: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  await Promise.all(sockets.splice(0).map((socket) => rm(socket, { force: true })));
});

/** A stand-in for the Docker socket, so the limits are exercised on a real response stream. */
async function listen(handler: http.RequestListener): Promise<string> {
  const socketPath = path.join(
    tmpdir(),
    `nouva-docker-${process.pid}-${Math.random().toString(36).slice(2)}.sock`
  );
  sockets.push(socketPath);
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return socketPath;
}

/** Fails the test instead of hanging it when a request never settles. */
function settlesWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`request did not settle within ${ms}ms`)), ms);
    }),
  ]);
}

describe("sendDockerSocketRequest", () => {
  test("returns the body of a completed response", async () => {
    const socketPath = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"Version":"29.1.3"}');
    });

    const body = await sendDockerSocketRequest(socketPath, "GET", "/version");

    expect(body.toString("utf8")).toBe('{"Version":"29.1.3"}');
  });

  test("ends a response that is still streaming once the deadline passes, as a pull in progress is", async () => {
    const socketPath = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const progress = setInterval(() => res.write('{"status":"Downloading"}\n'), 10);
      res.on("close", () => clearInterval(progress));
    });

    const request = sendDockerSocketRequest(
      socketPath,
      "POST",
      "/images/create?fromImage=moby%2Fbuildkit%3Av0.17.0",
      null,
      5 * 60_000,
      { deadlineMs: 100 }
    );

    await expect(settlesWithin(request, 2_000)).rejects.toThrow("exceeded its 100ms deadline");
  });

  test("ends a response that sent its headers and then went silent once the idle limit passes", async () => {
    const socketPath = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"status":"Pulling from moby/buildkit"}\n');
    });

    const request = sendDockerSocketRequest(socketPath, "POST", "/images/create", null, 100);

    await expect(settlesWithin(request, 2_000)).rejects.toThrow("Docker API timed out (100ms)");
  });

  test("ends a request the daemon never answers once the deadline passes", async () => {
    const socketPath = await listen(() => {});

    const request = sendDockerSocketRequest(socketPath, "GET", "/version", null, undefined, {
      deadlineMs: 100,
    });

    await expect(settlesWithin(request, 2_000)).rejects.toThrow("exceeded its 100ms deadline");
  });

  test("a response that finishes before its deadline is not disturbed by it", async () => {
    const socketPath = await listen((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });

    const body = await sendDockerSocketRequest(socketPath, "GET", "/_ping", null, undefined, {
      deadlineMs: 50,
    });
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(body.toString("utf8")).toBe("ok");
  });
});
