import { afterEach, describe, expect, jest, test } from "bun:test";
import { rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_WORKER_SHUTDOWN_GRACE_PERIOD_SECONDS } from "@repo/runtime/worker-shutdown";
import { sendDockerSocketRequest } from "./docker-api.js";

const servers: http.Server[] = [];
const sockets: string[] = [];

afterEach(async () => {
  jest.useRealTimers();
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

  /**
   * A stand-in engine that sends a whole JSON body and never ends the response, which is what a
   * call looks like when the runtime loses the end of a response Docker did finish. Resolves
   * `answered` once the body is on the wire.
   */
  async function listenWithoutEnding(): Promise<{ answered: Promise<void>; socketPath: string }> {
    let markAnswered: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      markAnswered = resolve;
    });
    const socketPath = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"ID":"engine"}', () => markAnswered());
    });
    return { answered, socketPath };
  }

  /** Reports whether `promise` has settled yet, without waiting for it. */
  function watchSettlement(promise: Promise<unknown>): () => Promise<boolean> {
    let settled = false;
    const mark = () => {
      settled = true;
    };
    promise.then(mark, mark);
    return async () => {
      // A limit that fired rejects the request a few microtasks later.
      for (let turn = 0; turn < 5; turn++) {
        await Promise.resolve();
      }
      return settled;
    };
  }

  test("gives up on a read that names no limit thirty seconds after the response went silent", async () => {
    const { answered, socketPath } = await listenWithoutEnding();
    jest.useFakeTimers();

    const request = sendDockerSocketRequest(socketPath, "GET", "/info");
    const hasSettled = watchSettlement(request);
    await answered;
    jest.advanceTimersByTime(29_000);
    const settledEarly = await hasSettled();
    jest.advanceTimersByTime(1_000);
    jest.useRealTimers();

    expect(settledEarly).toBe(false);
    await expect(settlesWithin(request, 2_000)).rejects.toThrow(
      "Docker API timed out (30000ms): GET /info"
    );
  });

  test("lets a change that names no limit stay silent for the longest stop grace, and gives up ten minutes past it", async () => {
    const { answered, socketPath } = await listenWithoutEnding();
    jest.useFakeTimers();

    const request = sendDockerSocketRequest(socketPath, "POST", "/containers/worker/restart");
    const hasSettled = watchSettlement(request);
    await answered;
    jest.advanceTimersByTime(MAX_WORKER_SHUTDOWN_GRACE_PERIOD_SECONDS * 1000);
    const settledDuringStopGrace = await hasSettled();
    jest.advanceTimersByTime(10 * 60_000);
    jest.useRealTimers();

    expect(settledDuringStopGrace).toBe(false);
    await expect(settlesWithin(request, 2_000)).rejects.toThrow(
      "Docker API timed out (4200000ms): POST /containers/worker/restart"
    );
  });

  test("keeps a limit its caller named in place of the default", async () => {
    const { answered, socketPath } = await listenWithoutEnding();
    jest.useFakeTimers();

    const request = sendDockerSocketRequest(socketPath, "GET", "/system/df", null, 5 * 60_000);
    const hasSettled = watchSettlement(request);
    await answered;
    jest.advanceTimersByTime(4 * 60_000);
    const settledEarly = await hasSettled();
    jest.advanceTimersByTime(60_000);
    jest.useRealTimers();

    expect(settledEarly).toBe(false);
    await expect(settlesWithin(request, 2_000)).rejects.toThrow(
      "Docker API timed out (300000ms): GET /system/df"
    );
  });
});
