import { describe, expect, mock, test } from "bun:test";
import {
  planRedisPersistenceTransition,
  prepareRedisVolumeForMode,
  REDIS_SCRATCH_SERVER_SHELL,
  type RedisVolumeTask,
  readRedisPersistenceMode,
  redisStopTimeoutSeconds,
} from "./redis-persistence.js";

describe("planRedisPersistenceTransition", () => {
  const cases = [
    // [target, marker, rdb, aof, aof newer than rdb, expected action]
    ["snapshot", false, false, false, false, "none"],
    ["snapshot", false, true, false, false, "none"],
    ["snapshot", false, true, true, false, "none"],
    ["snapshot", false, false, true, false, "none"],
    ["snapshot", true, false, true, false, "aof_to_rdb"],
    ["snapshot", true, true, true, false, "aof_to_rdb"],
    ["append_only", true, false, true, false, "none"],
    ["append_only", true, true, true, false, "none"],
    ["append_only", true, true, true, true, "none"],
    ["append_only", false, false, false, false, "mark"],
    ["append_only", false, true, false, false, "rdb_to_aof"],
    ["append_only", false, true, true, false, "rdb_to_aof"],
    ["append_only", false, true, true, true, "refuse"],
    ["append_only", false, false, true, false, "refuse"],
    ["append_only", true, false, false, false, "refuse"],
    ["append_only", true, true, false, false, "refuse"],
    ["snapshot", true, false, false, false, "refuse"],
    ["snapshot", true, true, false, false, "refuse"],
  ] as const;

  for (const [targetMode, hasMarker, hasRdb, hasAof, aofNewerThanRdb, action] of cases) {
    test(`${targetMode} with marker=${hasMarker} rdb=${hasRdb} aof=${hasAof} newer=${aofNewerThanRdb} is ${action}`, () => {
      const transition = planRedisPersistenceTransition({
        targetMode,
        hasMarker,
        hasRdb,
        hasAof,
        aofNewerThanRdb,
      });
      expect(transition.action).toBe(action);
      if (transition.action === "refuse") {
        expect(transition.reason.length).toBeGreaterThan(0);
      }
    });
  }

  test("refuses to build an append-only file from a snapshot older than the unmarked one", () => {
    const transition = planRedisPersistenceTransition({
      targetMode: "append_only",
      hasMarker: false,
      hasRdb: true,
      hasAof: true,
      aofNewerThanRdb: true,
    });

    expect(transition).toEqual({
      action: "refuse",
      reason: expect.stringContaining("run BGSAVE so dump.rdb holds the same data"),
      keepPreviousStopped: true,
    });
  });

  test("lets the previous container start again when the marker has lost its file", () => {
    const transition = planRedisPersistenceTransition({
      targetMode: "append_only",
      hasMarker: true,
      hasRdb: true,
      hasAof: false,
      aofNewerThanRdb: false,
    });

    expect(transition).toEqual(expect.objectContaining({ keepPreviousStopped: false }));
  });
});

describe("readRedisPersistenceMode", () => {
  test("treats an absent mode as a control plane without persistence modes", () => {
    expect(readRedisPersistenceMode(undefined)).toBeNull();
    expect(readRedisPersistenceMode(null)).toBeNull();
  });

  test("accepts both modes and refuses anything else", () => {
    expect(readRedisPersistenceMode("snapshot")).toBe("snapshot");
    expect(readRedisPersistenceMode("append_only")).toBe("append_only");
    expect(() => readRedisPersistenceMode("always")).toThrow("Invalid redisPersistenceMode");
  });
});

describe("redisStopTimeoutSeconds", () => {
  test("gives a larger data set longer to save, within a bound", () => {
    expect(redisStopTimeoutSeconds(256 * 1024 * 1024)).toBe(60);
    expect(redisStopTimeoutSeconds(8 * 1024 * 1024 * 1024)).toBe(270);
    expect(redisStopTimeoutSeconds(512 * 1024 * 1024 * 1024)).toBe(900);
  });
});

describe("REDIS_SCRATCH_SERVER_SHELL", () => {
  test("starts the scratch server through the image entrypoint, falling back to redis-server", () => {
    expect(REDIS_SCRATCH_SERVER_SHELL).toContain(
      "exec docker-entrypoint.sh redis-server --port 6380"
    );
    expect(REDIS_SCRATCH_SERVER_SHELL).toContain("exec redis-server --port 6380 --bind 127.0.0.1");
    expect(REDIS_SCRATCH_SERVER_SHELL).toContain('--save ""');
    expect(REDIS_SCRATCH_SERVER_SHELL).toContain('wait "$scratch_pid"');
  });
});

type VolumeFacts = { rdb: boolean; aof: boolean; marker: boolean; aofNewer?: boolean };

function facts(input: VolumeFacts): string {
  return [
    "some entrypoint noise",
    `NOUVA_REDIS_HAS_RDB:${input.rdb ? 1 : 0}`,
    `NOUVA_REDIS_HAS_AOF:${input.aof ? 1 : 0}`,
    `NOUVA_REDIS_HAS_MARKER:${input.marker ? 1 : 0}`,
    `NOUVA_REDIS_AOF_NEWER_THAN_RDB:${input.aofNewer ? 1 : 0}`,
  ].join("\r\n");
}

/**
 * A previous container and a volume. Inspections report `volume` until a conversion ran, then
 * `volumeAfterConversion` (the volume as the failed or successful task left it).
 */
function createHarness(options: {
  volume: VolumeFacts;
  volumeAfterConversion?: VolumeFacts;
  previous?: { running: boolean; exitCode?: number; exitCodeAfterStop: number; memory?: number };
  failConversion?: boolean;
  failStop?: boolean;
  failInspectionAfterConversion?: boolean;
}) {
  const calls: string[] = [];
  const tasks: RedisVolumeTask[] = [];
  let stopped = false;
  let restarted = false;
  let converted = false;
  const previous = options.previous ?? null;
  const docker = {
    inspectContainer: mock(async (_name: string) => {
      if (!previous) {
        return null;
      }
      const state = restarted
        ? { Running: true, ExitCode: 0 }
        : stopped
          ? { Running: false, ExitCode: previous.exitCodeAfterStop }
          : { Running: previous.running, ExitCode: previous.exitCode ?? 0 };
      return {
        Id: "ctr_previous",
        Name: "/nouva-redis-svc_1",
        State: state,
        HostConfig: { Memory: previous.memory ?? 0 },
      };
    }),
    stopContainer: mock(async (id: string, timeoutSeconds?: number) => {
      calls.push(`stop:${id}:${timeoutSeconds}`);
      stopped = true;
      if (options.failStop) {
        throw new Error("Docker API request timed out");
      }
    }),
    startContainer: mock(async (id: string) => {
      calls.push(`start:${id}`);
      restarted = true;
    }),
  };
  const runVolumeTask = mock(async (task: RedisVolumeTask) => {
    calls.push(`task:${task.role}`);
    tasks.push(task);
    if (task.role === "inspect") {
      if (converted && options.failInspectionAfterConversion) {
        throw new Error("Docker daemon is not responding");
      }
      return facts(converted ? (options.volumeAfterConversion ?? options.volume) : options.volume);
    }
    converted = true;
    if (options.failConversion) {
      throw new Error("The scratch Redis server exited before it loaded the data set");
    }
    return "NOUVA_REDIS_PERSISTENCE_CONVERTED:ok";
  });
  const discardVolumeTask = mock(async (role: RedisVolumeTask["role"]) => {
    calls.push(`discard:${role}`);
  });
  const run = (targetMode: "snapshot" | "append_only") =>
    prepareRedisVolumeForMode(
      { docker, runVolumeTask, discardVolumeTask },
      {
        targetMode,
        containerName: "nouva-redis-svc_1",
        dataPath: "/data",
        memoryBytes: 256 * 1024 * 1024,
      }
    );
  return { calls, tasks, docker, run };
}

describe("prepareRedisVolumeForMode", () => {
  test("stops the previous container gracefully, inspects, then converts", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: false, marker: false },
      previous: { running: true, exitCodeAfterStop: 0, memory: 2 * 1024 * 1024 * 1024 },
    });

    const transition = await harness.run("append_only");

    expect(transition).toEqual({ action: "rdb_to_aof" });
    expect(harness.calls).toEqual([
      "discard:convert",
      "stop:ctr_previous:90",
      "task:inspect",
      "task:convert",
    ]);
    expect(harness.tasks.every((task) => task.env.includes("NOUVA_DATA_PATH=/data"))).toBe(true);
  });

  test("runs only the inspection when the volume already matches", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: true, marker: false },
      previous: { running: true, exitCodeAfterStop: 0 },
    });

    expect(await harness.run("snapshot")).toEqual({ action: "none" });
    expect(harness.calls).toEqual(["discard:convert", "stop:ctr_previous:60", "task:inspect"]);
  });

  test("removes a conversion task an earlier agent left running before anything else", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: false, marker: false },
      previous: { running: true, exitCodeAfterStop: 0 },
    });

    await harness.run("append_only");

    expect(harness.calls[0]).toBe("discard:convert");
  });

  describe("the inspection settles an interrupted conversion before reporting", () => {
    async function inspectionScript(): Promise<string> {
      const harness = createHarness({ volume: { rdb: true, aof: false, marker: false } });
      await harness.run("snapshot");
      return harness.tasks[0]?.script ?? "";
    }

    test("refuses an empty or root data path before touching anything", async () => {
      const script = await inspectionScript();
      expect(script).toContain('""|/) echo "NOUVA_DATA_PATH must name the Redis data directory"');
      expect(script.indexOf('""|/)')).toBeLessThan(
        script.indexOf("settle_interrupted_conversion\n")
      );
    });

    test("undoes an append-only conversion without a marker, down to no appendonlydir at all", async () => {
      const script = await inspectionScript();
      expect(script).toContain('elif [ -e "$stale" ]; then\n    put_back_stale');
      expect(script).toContain(
        'if [ -e "$stale/.nouva-was-absent" ]; then rm -rf "$stale"; else mv "$stale" "$dir/appendonlydir"; fi'
      );
    });

    test("finishes an append-only conversion whose marker exists", async () => {
      const script = await inspectionScript();
      expect(script).toContain('if [ -e "$stale" ] && [ -f "$marker" ]; then\n    rm -rf "$stale"');
    });

    test("moves a retired append-only directory back while the marker exists, else deletes it", async () => {
      const script = await inspectionScript();
      expect(script).toContain('if [ -e "$retired" ] && [ -f "$marker" ]; then');
      expect(script).toContain('mv "$retired" "$dir/appendonlydir"');
      expect(script).toContain('elif [ -e "$retired" ]; then\n    rm -rf "$retired"');
    });

    test("judges the append-only file by its data files, after settling", async () => {
      const script = await inspectionScript();
      const settle = script.lastIndexOf("settle_interrupted_conversion");
      expect(settle).toBeLessThan(script.indexOf("NOUVA_REDIS_HAS_RDB:"));
      expect(script).toContain(
        'find "$dir/appendonlydir" -type f ! -name "*.manifest" -newer "$dir/dump.rdb"'
      );
    });
  });

  test("initializes an empty volume as append-only and marks it", async () => {
    const harness = createHarness({ volume: { rdb: false, aof: false, marker: false } });

    expect(await harness.run("append_only")).toEqual({ action: "mark" });
    const script = harness.tasks[1]?.script ?? "";
    expect(script).toContain('start_scratch_redis "$dir" --appendonly yes');
    expect(script.indexOf('test -s "$dir/appendonlydir/appendonly.aof.manifest"')).toBeLessThan(
      script.indexOf('mv "$marker.tmp" "$marker"')
    );
  });

  test("commits rdb_to_aof with the marker only after the reloaded data set matches", async () => {
    const harness = createHarness({ volume: { rdb: true, aof: true, marker: false } });

    await harness.run("append_only");

    const script = harness.tasks[1]?.script ?? "";
    expect(script).toContain('mv "$dir/appendonlydir" "$stale"');
    // With nothing to set aside, the set-aside still appears, complete, recording that.
    expect(script).toContain(
      'mkdir "$stale.tmp"\n  : > "$stale.tmp/.nouva-was-absent"\n  mv "$stale.tmp" "$stale"'
    );
    expect(script).toContain("CONFIG SET appendonly yes");
    expect(script).toContain('grep -qx "aof_last_bgrewrite_status:ok"');
    expect(script).toContain('grep -qx "aof_rewrite_in_progress:0"');
    // Rolling back is armed once the original directory is aside, and is a no-op once the marker
    // exists, so a failure after the commit cannot undo it.
    expect(script.indexOf('mv "$stale.tmp" "$stale"')).toBeLessThan(
      script.indexOf("trap 'roll_back $?' EXIT")
    );
    expect(script).toContain('if [ "$1" = 0 ] || [ -e "$marker" ]; then return 0; fi');
    const proof = script.indexOf('require_same_data_set "$before" "$after"');
    expect(script.indexOf('start_scratch_redis "$dir" --appendonly yes')).toBeLessThan(proof);
    expect(proof).toBeLessThan(script.indexOf('mv "$marker.tmp" "$marker"'));
    expect(script.indexOf('mv "$marker.tmp" "$marker"')).toBeLessThan(
      script.indexOf('tidy "$stale"')
    );
  });

  test("removes the marker before the append-only directory for aof_to_rdb", async () => {
    const harness = createHarness({ volume: { rdb: true, aof: true, marker: true } });

    expect(await harness.run("snapshot")).toEqual({ action: "aof_to_rdb" });

    const script = harness.tasks[1]?.script ?? "";
    expect(script).toContain('redis-cli -h 127.0.0.1 -p 6380 SAVE | tr -d "\\r")"');
    const proof = script.indexOf('require_same_data_set "$before" "$after"');
    // The directory is retired under its set-aside name before the commit, and deleted after it.
    const retire = script.indexOf('mv "$dir/appendonlydir" "$retired"');
    expect(proof).toBeLessThan(retire);
    expect(retire).toBeLessThan(script.lastIndexOf('rm -f "$marker"'));
    expect(script.lastIndexOf('rm -f "$marker"')).toBeLessThan(script.indexOf('tidy "$retired"'));
  });

  test("starts the previous container again when the conversion fails before its commit", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: false, marker: false },
      previous: { running: true, exitCodeAfterStop: 0 },
      failConversion: true,
    });

    await expect(harness.run("append_only")).rejects.toThrow("exited before it loaded");
    expect(harness.calls).toEqual([
      "discard:convert",
      "stop:ctr_previous:60",
      "task:inspect",
      "task:convert",
      "task:inspect",
      "start:ctr_previous",
    ]);
  });

  test("treats a conversion that failed after its commit as converted", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: false, marker: false },
      volumeAfterConversion: { rdb: true, aof: true, marker: true },
      previous: { running: true, exitCodeAfterStop: 0 },
      failConversion: true,
    });

    expect(await harness.run("append_only")).toEqual({ action: "rdb_to_aof" });
    expect(harness.docker.startContainer).not.toHaveBeenCalled();
  });

  test("leaves the previous container stopped when the volume cannot be read back", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: true, marker: true },
      previous: { running: true, exitCodeAfterStop: 0 },
      failConversion: true,
      failInspectionAfterConversion: true,
    });

    await expect(harness.run("snapshot")).rejects.toThrow(
      "could not be read back afterwards (Docker daemon is not responding)"
    );
    expect(harness.docker.startContainer).not.toHaveBeenCalled();
  });

  test("starts the previous container again when the stop request fails", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: false, marker: false },
      previous: { running: true, exitCodeAfterStop: 137 },
      failStop: true,
    });

    await expect(harness.run("append_only")).rejects.toThrow("Docker API request timed out");
    expect(harness.calls).toEqual([
      "discard:convert",
      "stop:ctr_previous:60",
      "start:ctr_previous",
    ]);
  });

  test("refuses an ambiguous volume and leaves the previous container stopped", async () => {
    const harness = createHarness({
      volume: { rdb: false, aof: true, marker: false },
      previous: { running: true, exitCodeAfterStop: 0 },
    });

    await expect(harness.run("append_only")).rejects.toThrow("never marked authoritative");
    expect(harness.calls).toEqual(["discard:convert", "stop:ctr_previous:60", "task:inspect"]);
  });

  test("refuses a snapshot older than the unmarked append-only file and leaves it stopped", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: true, marker: false, aofNewer: true },
      previous: { running: true, exitCodeAfterStop: 0 },
    });

    await expect(harness.run("append_only")).rejects.toThrow(
      "the database was left stopped so it cannot overwrite that data"
    );
    expect(harness.calls).toEqual(["discard:convert", "stop:ctr_previous:60", "task:inspect"]);
  });

  test("refuses a conversion after an unclean stop and says how to recover", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: false, marker: false },
      previous: { running: true, exitCodeAfterStop: 137 },
    });

    await expect(harness.run("append_only")).rejects.toThrow(
      "exited with code 137 when it was stopped for this change, so its last save cannot be trusted. Restart the database so Redis can save cleanly when it is stopped, then apply the change again."
    );
    expect(harness.calls).toEqual([
      "discard:convert",
      "stop:ctr_previous:60",
      "task:inspect",
      "start:ctr_previous",
    ]);
  });

  test("does not claim to have stopped a container it found already stopped", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: false, marker: false },
      previous: { running: false, exitCode: 137, exitCodeAfterStop: 137 },
    });

    await expect(harness.run("append_only")).rejects.toThrow(
      "was already stopped, having exited with code 137"
    );
    // It was down after a crash before this run, so it stays down.
    expect(harness.docker.startContainer).not.toHaveBeenCalled();
  });

  test("starts a container an interrupted earlier run stopped cleanly", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: false, marker: false },
      previous: { running: false, exitCode: 0, exitCodeAfterStop: 0 },
      failConversion: true,
    });

    await expect(harness.run("append_only")).rejects.toThrow();
    expect(harness.docker.startContainer).toHaveBeenCalledWith("ctr_previous");
  });

  test("reports both failures when the previous container cannot be started again", async () => {
    const harness = createHarness({
      volume: { rdb: true, aof: false, marker: false },
      previous: { running: true, exitCodeAfterStop: 0 },
      failConversion: true,
    });
    harness.docker.startContainer.mockRejectedValueOnce(new Error("port is already allocated"));

    await expect(harness.run("append_only")).rejects.toThrow(
      "could not be started again: port is already allocated"
    );
  });

  test("refuses to decide when the inspection did not report the volume", async () => {
    const runVolumeTask = mock(async () => "NOUVA_REDIS_HAS_RDB:1");

    await expect(
      prepareRedisVolumeForMode(
        {
          docker: createHarness({ volume: { rdb: true, aof: false, marker: false } }).docker,
          runVolumeTask,
          discardVolumeTask: async () => {},
        },
        { targetMode: "append_only", containerName: "c", dataPath: "/data", memoryBytes: 1 }
      )
    ).rejects.toThrow("did not report NOUVA_REDIS_HAS_AOF");
    expect(runVolumeTask).toHaveBeenCalledTimes(1);
  });
});
