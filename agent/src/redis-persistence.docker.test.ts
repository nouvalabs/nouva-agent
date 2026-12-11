import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { buildRedisBackupCaptureScript, buildRedisRestoreVerifyScript } from "./index.js";
import {
  prepareRedisVolumeForMode,
  type RedisPersistenceMode,
  type RedisVolumeTask,
} from "./redis-persistence.js";

/**
 * Runs the persistence conversion and the backup and restore verification scripts against the
 * Redis images Nouva offers, instead of asserting their text. Redis 8 loads bundled modules through
 * its entrypoint, and file timestamps decide whether an unmarked append-only file is newer than
 * dump.rdb, so both only show up against a real server.
 *
 * Gated because it needs a Docker daemon and pulls `redis:7.4` and `redis:8`:
 *   RUN_DOCKER_INTEGRATION_TESTS=true bun test agent/src/redis-persistence.docker.test.ts
 *
 * Every container and volume is named `nouva529-agent-<run id>-…` (the issue that introduced the
 * conversion), publishes no ports, and is removed after the run whether tests pass or fail.
 */
const dockerDescribe =
  process.env.RUN_DOCKER_INTEGRATION_TESTS === "true" ? describe : describe.skip;

const PREFIX = `nouva529-agent-${randomBytes(3).toString("hex")}-`;
const PASSWORD = "redis-docker-test";
const TEST_TIMEOUT_MS = 240_000;
const BEFORE_APPEND_ONLY_COMMIT = 'printf "append_only\\n" > "$marker.tmp"';

function docker(args: string[], options: { allowFailure?: boolean } = {}) {
  const result = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;
  if (result.exitCode !== 0 && !options.allowFailure) {
    throw new Error(`docker ${args.slice(0, 3).join(" ")} exited ${result.exitCode}: ${output}`);
  }
  return { output, exitCode: result.exitCode };
}

function removeRunResources(): void {
  const containers = docker(["ps", "-aq", "--filter", `name=^${PREFIX}`]).output.trim();
  if (containers) {
    docker(["rm", "-f", ...containers.split(/\s+/)]);
  }
  const volumes = docker(["volume", "ls", "-q", "--filter", `name=^${PREFIX}`]).output.trim();
  if (volumes) {
    docker(["volume", "rm", "-f", ...volumes.split(/\s+/)]);
  }
}

function sleep(seconds: number): void {
  Bun.spawnSync(["sleep", String(seconds)]);
}

function cli(container: string, ...args: string[]): string {
  return docker([
    "exec",
    container,
    "redis-cli",
    "--no-auth-warning",
    "-a",
    PASSWORD,
    ...args,
  ]).output.trim();
}

function startService(image: string, name: string, volume: string, mode: RedisPersistenceMode) {
  docker(["rm", "-f", name], { allowFailure: true });
  docker([
    "run",
    "-d",
    "--name",
    name,
    "--memory",
    "256m",
    "-v",
    `${volume}:/data`,
    image,
    "redis-server",
    "--requirepass",
    PASSWORD,
    ...(mode === "append_only" ? ["--appendonly", "yes", "--appendfsync", "everysec"] : []),
  ]);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const ping = docker(["exec", name, "redis-cli", "--no-auth-warning", "-a", PASSWORD, "PING"], {
      allowFailure: true,
    });
    if (ping.output.trim() === "PONG") {
      return;
    }
    sleep(0.5);
  }
  throw new Error(
    `${name} did not start: ${docker(["logs", name], { allowFailure: true }).output}`
  );
}

/** Runs a shell script as root in a throwaway container with the volume at /data. */
function shellOnVolume(image: string, volume: string, script: string): string {
  return docker([
    "run",
    "--rm",
    "--name",
    `${PREFIX}shell`,
    "--network",
    "none",
    "-v",
    `${volume}:/data`,
    "--entrypoint",
    "sh",
    image,
    "-c",
    script,
  ]).output;
}

function listVolume(image: string, volume: string): string[] {
  return shellOnVolume(image, volume, "cd /data && find . -mindepth 1 | sort")
    .trim()
    .split("\n")
    .filter(Boolean);
}

function seed(container: string, withJson: boolean): void {
  docker([
    "exec",
    container,
    "sh",
    "-c",
    `for i in $(seq 1 200); do echo "SET key:$i value:$i"; done > /tmp/commands; for i in $(seq 1 10); do echo "SET ttl:$i value EX 3600"; done >> /tmp/commands; redis-cli --no-auth-warning -a ${PASSWORD} < /tmp/commands > /dev/null`,
  ]);
  if (withJson) {
    expect(cli(container, "JSON.SET", "doc", "$", '{"name":"nouva","n":529}')).toBe("OK");
  }
}

function prepare(input: {
  image: string;
  volume: string;
  container: string;
  targetMode: RedisPersistenceMode;
  taskMemory?: string;
  afterTask?: (task: RedisVolumeTask) => void;
  /**
   * Ends the conversion script just before this line, without running its exit trap, the way a
   * SIGKILL would; the agent then "dies" too, so recovery is left to the next run.
   */
  killConversionBefore?: string;
}) {
  let agentDead = false;
  const alive = () => {
    if (agentDead) {
      throw new Error("the agent died");
    }
  };
  return prepareRedisVolumeForMode(
    {
      docker: {
        inspectContainer: async (name: string) => {
          alive();
          const inspected = docker(["container", "inspect", name], { allowFailure: true });
          return inspected.exitCode === 0 ? JSON.parse(inspected.output)[0] : null;
        },
        stopContainer: async (id: string, timeoutSeconds?: number) => {
          docker(["stop", "-t", String(timeoutSeconds ?? 10), id]);
        },
        startContainer: async (id: string) => {
          alive();
          docker(["start", id]);
        },
      },
      discardVolumeTask: async (role) => {
        docker(["rm", "-f", `${PREFIX}${role}`], { allowFailure: true });
      },
      runVolumeTask: async (task) => {
        alive();
        let script = task.script;
        if (task.role === "convert" && input.killConversionBefore) {
          expect(script).toContain(input.killConversionBefore);
          script = script.replace(
            input.killConversionBefore,
            `trap - EXIT\nexit 137\n${input.killConversionBefore}`
          );
          agentDead = true;
        }
        const run = docker(
          [
            "run",
            "--rm",
            "--name",
            `${PREFIX}${task.role}`,
            "--network",
            "none",
            "--memory",
            input.taskMemory ?? "256m",
            "--memory-swap",
            input.taskMemory ?? "256m",
            "-v",
            `${input.volume}:/data`,
            ...task.env.flatMap((entry) => ["-e", entry]),
            "--entrypoint",
            "sh",
            input.image,
            "-c",
            script,
          ],
          { allowFailure: true }
        );
        if (run.exitCode !== 0) {
          throw new Error(`${task.role} task exited ${run.exitCode}: ${run.output.slice(-2000)}`);
        }
        input.afterTask?.(task);
        return run.output;
      },
    },
    {
      targetMode: input.targetMode,
      containerName: input.container,
      dataPath: "/data",
      memoryBytes: 256 * 1024 * 1024,
    }
  );
}

function isRunning(container: string): boolean {
  return (
    docker(["container", "inspect", "-f", "{{.State.Running}}", container]).output.trim() === "true"
  );
}

dockerDescribe("Redis persistence against real Redis", () => {
  beforeAll(() => {
    removeRunResources();
  });

  afterAll(() => {
    removeRunResources();
  });

  for (const image of ["redis:7.4", "redis:8"]) {
    const tag = image.replace(/\W/g, "");
    const withJson = image === "redis:8";
    const names = (scenario: string) => ({
      container: `${PREFIX}${tag}-${scenario}`,
      volume: `${PREFIX}${tag}-${scenario}`,
    });

    describe(image, () => {
      beforeAll(() => {
        docker(["pull", "-q", image]);
      }, TEST_TIMEOUT_MS);

      test(
        "converts a snapshot volume to append-only, keeps every key and survives a kill",
        async () => {
          const { container, volume } = names("to-aof");
          startService(image, container, volume, "snapshot");
          seed(container, withJson);
          const keys = cli(container, "DBSIZE");

          expect(await prepare({ image, volume, container, targetMode: "append_only" })).toEqual({
            action: "rdb_to_aof",
          });
          expect(listVolume(image, volume)).toEqual(
            expect.arrayContaining([
              "./.nouva-redis-persistence",
              "./appendonlydir/appendonly.aof.manifest",
            ])
          );

          startService(image, container, volume, "append_only");
          expect(cli(container, "DBSIZE")).toBe(keys);
          if (withJson) {
            expect(cli(container, "JSON.GET", "doc", "$.n")).toBe("[529]");
          }
          cli(container, "SET", "after-conversion", "kept");
          sleep(2);
          docker(["kill", container]);
          docker(["start", container]);
          sleep(2);
          expect(cli(container, "GET", "after-conversion")).toBe("kept");
        },
        TEST_TIMEOUT_MS
      );

      test(
        "converts an append-only volume back to snapshots",
        async () => {
          const { container, volume } = names("to-rdb");
          docker(["volume", "create", volume]);
          expect(await prepare({ image, volume, container, targetMode: "append_only" })).toEqual({
            action: "mark",
          });
          startService(image, container, volume, "append_only");
          seed(container, withJson);
          const keys = cli(container, "DBSIZE");

          expect(await prepare({ image, volume, container, targetMode: "snapshot" })).toEqual({
            action: "aof_to_rdb",
          });
          expect(listVolume(image, volume)).toEqual(["./dump.rdb"]);

          startService(image, container, volume, "snapshot");
          expect(cli(container, "DBSIZE")).toBe(keys);
          if (withJson) {
            expect(cli(container, "JSON.GET", "doc", "$.name")).toBe('["nouva"]');
          }
        },
        TEST_TIMEOUT_MS
      );

      test(
        "marks an empty volume for append-only and leaves it alone for snapshots",
        async () => {
          const { container, volume } = names("empty");
          docker(["volume", "create", volume]);
          expect(await prepare({ image, volume, container, targetMode: "snapshot" })).toEqual({
            action: "none",
          });
          expect(await prepare({ image, volume, container, targetMode: "append_only" })).toEqual({
            action: "mark",
          });
          startService(image, container, volume, "append_only");
          cli(container, "SET", "first", "1");

          expect(await prepare({ image, volume, container, targetMode: "append_only" })).toEqual({
            action: "none",
          });
          startService(image, container, volume, "append_only");
          expect(cli(container, "GET", "first")).toBe("1");
        },
        TEST_TIMEOUT_MS
      );

      test(
        "converts from dump.rdb past a stale unmarked append-only directory",
        async () => {
          const { container, volume } = names("stale");
          startService(image, container, volume, "snapshot");
          cli(container, "SET", "before-aof", "1");
          cli(container, "CONFIG", "SET", "appendonly", "yes");
          sleep(2);
          cli(container, "CONFIG", "SET", "appendonly", "no");
          cli(container, "SET", "after-aof", "2");

          expect(await prepare({ image, volume, container, targetMode: "snapshot" })).toEqual({
            action: "none",
          });
          startService(image, container, volume, "snapshot");
          expect(await prepare({ image, volume, container, targetMode: "append_only" })).toEqual({
            action: "rdb_to_aof",
          });

          startService(image, container, volume, "append_only");
          expect(cli(container, "GET", "after-aof")).toBe("2");
          expect(listVolume(image, volume)).not.toContain("./appendonlydir.nouva-stale");
        },
        TEST_TIMEOUT_MS
      );

      test(
        "converts a database that enabled append-only at runtime with snapshots still on",
        async () => {
          const { container, volume } = names("mixed");
          startService(image, container, volume, "snapshot");
          cli(container, "CONFIG", "SET", "appendonly", "yes");
          sleep(2);
          seed(container, withJson);
          const keys = cli(container, "DBSIZE");

          // A clean stop flushes the append-only file and then writes dump.rdb, so the snapshot is
          // the newer file and the conversion must go ahead.
          expect(await prepare({ image, volume, container, targetMode: "append_only" })).toEqual({
            action: "rdb_to_aof",
          });
          startService(image, container, volume, "append_only");
          expect(cli(container, "DBSIZE")).toBe(keys);
        },
        TEST_TIMEOUT_MS
      );

      test(
        "refuses when snapshots were turned off at runtime and the append-only file is newer",
        async () => {
          const { container, volume } = names("tampered");
          startService(image, container, volume, "snapshot");
          cli(container, "SET", "in-snapshot", "1");
          cli(container, "SAVE");
          sleep(1.1);
          cli(container, "CONFIG", "SET", "appendonly", "yes");
          sleep(2);
          cli(container, "CONFIG", "SET", "save", "");
          cli(container, "SET", "only-in-aof", "2");
          const filesBefore = listVolume(image, volume);

          await expect(
            prepare({ image, volume, container, targetMode: "append_only" })
          ).rejects.toThrow("run BGSAVE so dump.rdb holds the same data");
          expect(isRunning(container)).toBe(false);
          expect(listVolume(image, volume)).toEqual(filesBefore);

          // The recovery the message gives: load the append-only file, BGSAVE, apply again.
          startService(image, container, volume, "append_only");
          expect(cli(container, "GET", "only-in-aof")).toBe("2");
          cli(container, "BGSAVE");
          sleep(2);
          expect(await prepare({ image, volume, container, targetMode: "append_only" })).toEqual({
            action: "rdb_to_aof",
          });
          startService(image, container, volume, "append_only");
          expect(cli(container, "GET", "only-in-aof")).toBe("2");
          expect(cli(container, "GET", "in-snapshot")).toBe("1");
        },
        TEST_TIMEOUT_MS
      );

      test(
        "puts the volume back and restarts the old container when a conversion fails",
        async () => {
          const { container, volume } = names("failing");
          startService(image, container, volume, "snapshot");
          cli(container, "CONFIG", "SET", "appendonly", "yes");
          sleep(2);
          cli(container, "CONFIG", "SET", "appendonly", "no");
          docker([
            "exec",
            container,
            "sh",
            "-c",
            `head -c 1000000 /dev/zero | tr "\\0" a > /tmp/value; for i in $(seq 1 60); do redis-cli --no-auth-warning -a ${PASSWORD} -x SET big:$i < /tmp/value > /dev/null; done`,
          ]);
          const keys = cli(container, "DBSIZE");

          // The data set cannot be loaded in 24 MB, so the scratch server is killed mid-conversion.
          await expect(
            prepare({ image, volume, container, targetMode: "append_only", taskMemory: "24m" })
          ).rejects.toThrow("convert task exited");

          expect(isRunning(container)).toBe(true);
          expect(cli(container, "DBSIZE")).toBe(keys);
          const files = listVolume(image, volume);
          expect(files).toContain("./appendonlydir/appendonly.aof.manifest");
          expect(files).not.toContain("./.nouva-redis-persistence");
          expect(files).not.toContain("./appendonlydir.nouva-stale");
        },
        TEST_TIMEOUT_MS
      );

      test(
        "keeps a conversion whose task failed after the marker was written",
        async () => {
          const { container, volume } = names("after-commit");
          startService(image, container, volume, "snapshot");
          seed(container, withJson);
          const keys = cli(container, "DBSIZE");

          // The task finished its commit and then reported failure, as a task killed between the
          // marker and the cleanup would.
          const transition = await prepare({
            image,
            volume,
            container,
            targetMode: "append_only",
            afterTask: (task) => {
              if (task.role === "convert") {
                shellOnVolume(image, volume, "mkdir -p /data/appendonlydir.nouva-stale");
                throw new Error("killed after the commit");
              }
            },
          });

          expect(transition).toEqual({ action: "rdb_to_aof" });
          expect(isRunning(container)).toBe(false);
          expect(listVolume(image, volume)).not.toContain("./appendonlydir.nouva-stale");
          startService(image, container, volume, "append_only");
          expect(cli(container, "DBSIZE")).toBe(keys);
        },
        TEST_TIMEOUT_MS
      );

      test(
        "recovers an rdb_to_aof killed before its commit on a volume with no appendonlydir",
        async () => {
          const { container, volume } = names("killed-to-aof");
          startService(image, container, volume, "snapshot");
          seed(container, withJson);
          const keys = cli(container, "DBSIZE");

          await expect(
            prepare({
              image,
              volume,
              container,
              targetMode: "append_only",
              killConversionBefore: BEFORE_APPEND_ONLY_COMMIT,
            })
          ).rejects.toThrow("the agent died");
          expect(listVolume(image, volume)).toEqual(
            expect.arrayContaining([
              "./appendonlydir/appendonly.aof.manifest",
              "./appendonlydir.nouva-stale/.nouva-was-absent",
            ])
          );
          expect(listVolume(image, volume)).not.toContain("./.nouva-redis-persistence");

          // The next run puts the volume back exactly: no appendonlydir at all.
          expect(await prepare({ image, volume, container, targetMode: "snapshot" })).toEqual({
            action: "none",
          });
          expect(listVolume(image, volume)).toEqual(["./dump.rdb"]);

          expect(await prepare({ image, volume, container, targetMode: "append_only" })).toEqual({
            action: "rdb_to_aof",
          });
          startService(image, container, volume, "append_only");
          expect(cli(container, "DBSIZE")).toBe(keys);
          if (withJson) {
            expect(cli(container, "JSON.GET", "doc", "$.n")).toBe("[529]");
          }
        },
        TEST_TIMEOUT_MS
      );

      test(
        "recovers a mark killed before its commit on an empty volume",
        async () => {
          const { container, volume } = names("killed-mark");
          docker(["volume", "create", volume]);

          await expect(
            prepare({
              image,
              volume,
              container,
              targetMode: "append_only",
              killConversionBefore: BEFORE_APPEND_ONLY_COMMIT,
            })
          ).rejects.toThrow("the agent died");
          expect(listVolume(image, volume)).toContain(
            "./appendonlydir.nouva-stale/.nouva-was-absent"
          );

          expect(await prepare({ image, volume, container, targetMode: "snapshot" })).toEqual({
            action: "none",
          });
          expect(listVolume(image, volume)).toEqual([]);

          expect(await prepare({ image, volume, container, targetMode: "append_only" })).toEqual({
            action: "mark",
          });
          startService(image, container, volume, "append_only");
          cli(container, "SET", "first", "1");
          expect(cli(container, "GET", "first")).toBe("1");
        },
        TEST_TIMEOUT_MS
      );

      test(
        "finishes an aof_to_rdb killed between its commit and its cleanup",
        async () => {
          const { container, volume } = names("killed-to-rdb");
          docker(["volume", "create", volume]);
          await prepare({ image, volume, container, targetMode: "append_only" });
          startService(image, container, volume, "append_only");
          seed(container, withJson);
          const keys = cli(container, "DBSIZE");

          await expect(
            prepare({
              image,
              volume,
              container,
              targetMode: "snapshot",
              killConversionBefore: 'tidy "$retired"',
            })
          ).rejects.toThrow("the agent died");
          const killed = listVolume(image, volume);
          expect(killed).toContain("./appendonlydir.nouva-retired/appendonly.aof.manifest");
          expect(killed).not.toContain("./.nouva-redis-persistence");

          expect(await prepare({ image, volume, container, targetMode: "snapshot" })).toEqual({
            action: "none",
          });
          expect(listVolume(image, volume)).toEqual(["./dump.rdb"]);
          startService(image, container, volume, "snapshot");
          expect(cli(container, "DBSIZE")).toBe(keys);

          expect(await prepare({ image, volume, container, targetMode: "append_only" })).toEqual({
            action: "rdb_to_aof",
          });
          startService(image, container, volume, "append_only");
          expect(cli(container, "DBSIZE")).toBe(keys);
          if (withJson) {
            expect(cli(container, "JSON.GET", "doc", "$.name")).toBe('["nouva"]');
          }
        },
        TEST_TIMEOUT_MS
      );

      test(
        "verifies a backup and its restore in the service image, then converts the restore",
        async () => {
          const { container, volume } = names("backup");
          const stage = `${PREFIX}${tag}-stage`;
          const target = `${PREFIX}${tag}-restored`;
          startService(image, container, volume, "append_only");
          seed(container, withJson);
          const keys = cli(container, "DBSIZE");
          docker(["volume", "create", stage]);

          const capture = docker([
            "run",
            "--rm",
            "--name",
            `${PREFIX}capture`,
            "--network",
            `container:${container}`,
            "-e",
            `REDISCLI_AUTH=${PASSWORD}`,
            "-e",
            "NOUVA_BACKUP_ID=backup_docker_test",
            "-v",
            `${stage}:/stage`,
            "--entrypoint",
            "sh",
            image,
            "-c",
            buildRedisBackupCaptureScript(),
          ]).output;
          const sha256 = /NOUVA_SHA256:([0-9a-f]{64})/.exec(capture)?.[1];
          expect(capture).toContain("NOUVA_REDIS_SOURCE_MODE:mixed");
          expect(sha256).toBeDefined();

          const staged = docker([
            "run",
            "--rm",
            "--name",
            `${PREFIX}extract`,
            "--network",
            "none",
            "-v",
            `${stage}:/stage:ro`,
            "-v",
            `${target}:/target`,
            "--entrypoint",
            "sh",
            image,
            "-c",
            "sha256sum /stage/nouva-redis-backup.tar.gz | cut -d ' ' -f 1; tar -C /target -xzf /stage/nouva-redis-backup.tar.gz dump.rdb",
          ]).output;
          expect(staged.trim()).toBe(sha256 ?? "");

          docker([
            "run",
            "--rm",
            "--name",
            `${PREFIX}restore-verify`,
            "--network",
            "none",
            "-v",
            `${target}:/target`,
            "--entrypoint",
            "sh",
            image,
            "-c",
            buildRedisRestoreVerifyScript(),
          ]);

          docker(["rm", "-f", container]);
          expect(
            await prepare({ image, volume: target, container, targetMode: "append_only" })
          ).toEqual({ action: "rdb_to_aof" });
          startService(image, container, target, "append_only");
          expect(cli(container, "DBSIZE")).toBe(keys);
          if (withJson) {
            expect(cli(container, "JSON.GET", "doc", "$.n")).toBe("[529]");
          }
        },
        TEST_TIMEOUT_MS
      );
    });
  }
});
