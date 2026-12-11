import type { DockerApiClient } from "./docker-api.js";

/**
 * How a managed Redis persists. `append_only` runs with `--appendonly yes`, and Redis then loads
 * only the append-only file at startup: a volume that holds just `dump.rdb` comes up empty while
 * still answering `PING`. Everything in this module exists to keep that from happening.
 */
export type RedisPersistenceMode = "snapshot" | "append_only";

/**
 * What a volume needs before a Redis container in the target mode may start on it.
 *
 * The marker file (`.nouva-redis-persistence` in the data directory) is the only statement of
 * which representation is authoritative: with it the append-only file is, without it `dump.rdb`
 * is. File presence alone cannot say this, because a snapshot database can carry a stale
 * `appendonlydir` left by a runtime `CONFIG SET appendonly yes`.
 *
 * `keepPreviousStopped` marks refusals where the only copy of the newest data is an append-only
 * file the previous container does not load: started again, it would serve the older snapshot and
 * its next save would overwrite the evidence that makes the refusal possible.
 */
export type RedisPersistenceTransition =
  | { action: "none" }
  | { action: "mark" }
  | { action: "rdb_to_aof" }
  | { action: "aof_to_rdb" }
  | { action: "refuse"; reason: string; keepPreviousStopped: boolean };

const RECOVER_FROM_APPEND_ONLY_FILE =
  "Start Redis on this volume with --appendonly yes, run BGSAVE so dump.rdb holds the same data, then apply the change again.";

export function planRedisPersistenceTransition(input: {
  targetMode: RedisPersistenceMode;
  hasRdb: boolean;
  hasAof: boolean;
  hasMarker: boolean;
  /** An unmarked append-only file written after `dump.rdb`, so it may hold newer data. */
  aofNewerThanRdb: boolean;
}): RedisPersistenceTransition {
  if (input.hasMarker && !input.hasAof) {
    return {
      action: "refuse",
      reason:
        "The volume is marked as append-only but holds no append-only file, so its authoritative data is missing",
      keepPreviousStopped: false,
    };
  }
  if (input.targetMode === "snapshot") {
    return input.hasMarker ? { action: "aof_to_rdb" } : { action: "none" };
  }
  if (input.hasMarker) {
    return { action: "none" };
  }
  if (input.hasRdb && input.aofNewerThanRdb) {
    // A clean stop with save points writes dump.rdb after the final append-only flush, so an
    // append-only file written later means snapshots were turned off at runtime (CONFIG SET save "")
    // and dump.rdb is older than the data.
    return {
      action: "refuse",
      reason: `The volume's append-only file was written after dump.rdb, so it holds newer data than the snapshot a conversion would start from (append-only persistence was enabled and snapshots disabled at runtime with CONFIG SET). Nothing was converted, and the database was left stopped so it cannot overwrite that data. ${RECOVER_FROM_APPEND_ONLY_FILE}`,
      keepPreviousStopped: true,
    };
  }
  if (input.hasRdb) {
    return { action: "rdb_to_aof" };
  }
  if (input.hasAof) {
    return {
      action: "refuse",
      reason: `The volume holds an append-only file that was never marked authoritative and no snapshot, so it is unclear which data is current. Nothing was converted, and the database was left stopped so it cannot overwrite that data. ${RECOVER_FROM_APPEND_ONLY_FILE}`,
      keepPreviousStopped: true,
    };
  }
  return { action: "mark" };
}

/**
 * Reads the mode a hydrated payload asks for. Absent means the control plane predates persistence
 * modes, and the caller must behave exactly as it did before them.
 */
export function readRedisPersistenceMode(value: unknown): RedisPersistenceMode | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (value === "snapshot" || value === "append_only") {
    return value;
  }
  throw new Error(`Invalid redisPersistenceMode: expected "snapshot" or "append_only"`);
}

const GIB = 1024 * 1024 * 1024;

/**
 * How long Docker should wait for Redis to finish its final save before it sends SIGKILL. A save
 * writes the whole data set, which is bounded by the memory limit, so the allowance grows with it.
 */
export function redisStopTimeoutSeconds(memoryBytes: number): number {
  const gib = Math.max(1, Math.ceil(memoryBytes / GIB));
  return Math.min(900, 30 + 30 * gib);
}

/**
 * Shell functions that run a scratch Redis server on 127.0.0.1:6380.
 *
 * The server is started through the image's own `docker-entrypoint.sh`, as the service itself is:
 * the Redis 8 images load their bundled modules (JSON, search, time series, probabilistic) there,
 * and a server without them cannot load a data set that uses their types. Images without that
 * entrypoint (Redis 7 has one that loads nothing) fall back to `redis-server`. The entrypoint
 * drops to the `redis` user, so liveness is read from `/proc` (a zombie counts as exited) rather
 * than from a PID file.
 */
export const REDIS_SCRATCH_SERVER_SHELL = [
  "scratch_running() {",
  '  [ -r "/proc/$scratch_pid/status" ] && ! grep -q "^State:[[:space:]]*Z" "/proc/$scratch_pid/status"',
  "}",
  "start_scratch_redis() {",
  '  scratch_dir="$1"',
  "  shift",
  "  (",
  '    cd "$scratch_dir"',
  "    if command -v docker-entrypoint.sh >/dev/null 2>&1; then",
  '      exec docker-entrypoint.sh redis-server --port 6380 --bind 127.0.0.1 --dir "$scratch_dir" --dbfilename dump.rdb --save "" --daemonize no "$@"',
  "    fi",
  '    exec redis-server --port 6380 --bind 127.0.0.1 --dir "$scratch_dir" --dbfilename dump.rdb --save "" --daemonize no "$@"',
  "  ) &",
  "  scratch_pid=$!",
  "  i=0",
  '  while [ "$i" -lt 3600 ]; do',
  '    if [ "$(redis-cli -h 127.0.0.1 -p 6380 PING 2>/dev/null | tr -d "\\r")" = PONG ]; then return 0; fi',
  "    if ! scratch_running; then",
  '      echo "The scratch Redis server exited before it loaded the data set" >&2',
  "      return 1",
  "    fi",
  "    sleep 1",
  "    i=$((i + 1))",
  "  done",
  '  echo "The scratch Redis server did not load the data set within an hour" >&2',
  "  return 1",
  "}",
  "stop_scratch_redis() {",
  // A successful SHUTDOWN closes the connection without a reply, which redis-cli can report as a
  // failure; the server's own exit status, read by `wait` below, is the evidence.
  "  redis-cli -h 127.0.0.1 -p 6380 SHUTDOWN NOSAVE >/dev/null 2>&1 || true",
  "  i=0",
  "  while scratch_running; do",
  '    if [ "$i" -ge 300 ]; then echo "The scratch Redis server did not shut down" >&2; return 1; fi',
  "    sleep 1",
  "    i=$((i + 1))",
  "  done",
  '  wait "$scratch_pid"',
  "}",
].join("\n");

/** Prints "<keys> <keys with a TTL>" summed over every logical database of the scratch server. */
const REDIS_KEY_COUNT_SHELL = [
  "redis_key_counts() {",
  '  keyspace=$(redis-cli -h 127.0.0.1 -p 6380 INFO keyspace | tr -d "\\r")',
  '  case "$keyspace" in',
  '    "# Keyspace"*) ;;',
  '    *) echo "The scratch Redis server did not report its keyspace: $keyspace" >&2; return 1 ;;',
  "  esac",
  '  printf "%s\\n" "$keyspace" | awk -F "[:=,]" \'/^db[0-9]+:/ { keys += $3; expires += $5 } END { printf "%d %d\\n", keys, expires }\'',
  "}",
  // Keys with a TTL can expire between the two loads (Redis drops expired keys while loading), so
  // only keys without one must match exactly; keys with one may only have become fewer.
  // Called with the two "<keys> <keys with a TTL>" pairs; splitting them gives $1 $2 before, $3 $4 after.
  "require_same_data_set() {",
  "  set -- $1 $2",
  '  if [ $(($1 - $2)) -ne $(($3 - $4)) ] || [ "$4" -gt "$2" ]; then',
  '    echo "The converted data set does not match the original (keys and keys with a TTL: before $1 $2, after $3 $4)" >&2',
  "    return 1",
  "  fi",
  '  printf "NOUVA_REDIS_KEYS:%s\\n" "$3"',
  "}",
].join("\n");

/**
 * `aof_enabled:1` alone is true while the initial rewrite is still running, so completion is read
 * from every field that can show it is not done or did not succeed.
 */
const REDIS_AOF_REWRITE_WAIT_SHELL = [
  "wait_for_aof_rewrite() {",
  "  i=0",
  '  while [ "$i" -lt 3600 ]; do',
  '    persistence=$(redis-cli -h 127.0.0.1 -p 6380 INFO persistence | tr -d "\\r")',
  '    case "$persistence" in',
  '      *"aof_last_bgrewrite_status:err"*|*"aof_last_write_status:err"*) echo "The append-only rewrite failed: $persistence" >&2; return 1 ;;',
  "    esac",
  '    if printf "%s\\n" "$persistence" | grep -qx "aof_enabled:1" &&',
  '      printf "%s\\n" "$persistence" | grep -qx "aof_rewrite_in_progress:0" &&',
  '      printf "%s\\n" "$persistence" | grep -qx "aof_rewrite_scheduled:0" &&',
  '      printf "%s\\n" "$persistence" | grep -qx "aof_last_bgrewrite_status:ok"; then',
  "      return 0",
  "    fi",
  '    if ! scratch_running; then echo "The scratch Redis server exited during the append-only rewrite" >&2; return 1; fi',
  "    sleep 1",
  "    i=$((i + 1))",
  "  done",
  '  echo "The append-only rewrite did not finish within an hour" >&2',
  "  return 1",
  "}",
].join("\n");

const MARKER_FILE = ".nouva-redis-persistence";
const AOF_MANIFEST = "appendonlydir/appendonly.aof.manifest";

/**
 * Every conversion starts by putting a set-aside name on the volume, so a task killed at any point
 * leaves a state the next inspection can finish or undo. The marker change is the commit point:
 *
 * - `appendonlydir.nouva-stale` (towards append-only) holds the original `appendonlydir`, or only a
 *   `.nouva-was-absent` file when there was none. Without the marker it is put back exactly; with
 *   it the conversion happened and it is deleted.
 * - `appendonlydir.nouva-retired` (towards snapshots) holds the append-only directory being given
 *   up. With the marker still present it is moved back; without it it is deleted.
 */
const SET_ASIDE_SHELL = [
  'case "$NOUVA_DATA_PATH" in',
  '  ""|/) echo "NOUVA_DATA_PATH must name the Redis data directory" >&2; exit 1 ;;',
  "esac",
  'dir="$NOUVA_DATA_PATH"',
  `marker="$dir/${MARKER_FILE}"`,
  'stale="$dir/appendonlydir.nouva-stale"',
  'retired="$dir/appendonlydir.nouva-retired"',
  "put_back_stale() {",
  '  rm -rf "$dir/appendonlydir"',
  '  if [ -e "$stale/.nouva-was-absent" ]; then rm -rf "$stale"; else mv "$stale" "$dir/appendonlydir"; fi',
  "}",
  "settle_interrupted_conversion() {",
  '  rm -rf "$stale.tmp"',
  '  rm -f "$marker.tmp"',
  '  if [ -e "$stale" ] && [ -f "$marker" ]; then',
  '    rm -rf "$stale"',
  '    echo "NOUVA_REDIS_WARNING:finished an append-only conversion that was interrupted after it took effect"',
  '  elif [ -e "$stale" ]; then',
  "    put_back_stale",
  '    echo "NOUVA_REDIS_WARNING:undid an append-only conversion that was interrupted before it took effect"',
  "  fi",
  '  if [ -e "$retired" ] && [ -f "$marker" ]; then',
  '    if [ -e "$dir/appendonlydir" ]; then echo "Both $retired and $dir/appendonlydir exist; the volume needs a manual check" >&2; return 1; fi',
  '    mv "$retired" "$dir/appendonlydir"',
  '    echo "NOUVA_REDIS_WARNING:undid a snapshot conversion that was interrupted before it took effect"',
  '  elif [ -e "$retired" ]; then',
  '    rm -rf "$retired"',
  '    echo "NOUVA_REDIS_WARNING:finished a snapshot conversion that was interrupted after it took effect"',
  "  fi",
  "}",
].join("\n");

/** Reports what the volume holds, after settling anything an interrupted conversion left behind. */
function buildInspectScript(): string {
  return [
    "set -eu",
    SET_ASIDE_SHELL,
    "settle_interrupted_conversion",
    'if [ -s "$dir/dump.rdb" ]; then rdb=1; else rdb=0; fi',
    `if [ -s "$dir/${AOF_MANIFEST}" ]; then aof=1; else aof=0; fi`,
    'if [ -f "$marker" ]; then marker_present=1; else marker_present=0; fi',
    "aof_newer=0",
    // Only the data files witness when data was written: Redis 8 also rewrites the manifest while
    // it shuts down, after its final dump.rdb.
    'if [ "$rdb" = 1 ] && [ -d "$dir/appendonlydir" ] && [ -n "$(find "$dir/appendonlydir" -type f ! -name "*.manifest" -newer "$dir/dump.rdb" | head -n 1)" ]; then aof_newer=1; fi',
    'printf "NOUVA_REDIS_HAS_RDB:%s\\n" "$rdb"',
    'printf "NOUVA_REDIS_HAS_AOF:%s\\n" "$aof"',
    'printf "NOUVA_REDIS_HAS_MARKER:%s\\n" "$marker_present"',
    'printf "NOUVA_REDIS_AOF_NEWER_THAN_RDB:%s\\n" "$aof_newer"',
  ].join("\n");
}

function buildConversionPrelude(): string {
  return [
    "set -eu",
    SET_ASIDE_SHELL,
    'scratch_pid=""',
    // The inspection that planned this conversion settled every set-aside name; one present now
    // belongs to a conversion this one must not run over.
    'if [ -e "$stale" ] || [ -e "$retired" ]; then echo "An earlier conversion left a set-aside copy on the volume" >&2; exit 1; fi',
    // The Redis 8 entrypoint only hands the data directory to the `redis` user when it holds
    // nothing but Redis files, and the marker is not one; the scratch servers run as that user and
    // must be able to write here, so ownership is settled the way the service image intends.
    'if id -u redis >/dev/null 2>&1; then chown -R redis:redis "$dir"; fi',
    REDIS_SCRATCH_SERVER_SHELL,
    REDIS_KEY_COUNT_SHELL,
    REDIS_AOF_REWRITE_WAIT_SHELL,
    "require_reply() {",
    '  if [ "$2" != "$1" ]; then echo "Redis answered \\"$2\\" where \\"$1\\" was required" >&2; return 1; fi',
    "}",
    "kill_scratch_redis() {",
    // The process may already have exited between the check and the signal.
    '  if [ -n "$scratch_pid" ] && scratch_running; then kill -KILL "$scratch_pid" 2>/dev/null || true; wait "$scratch_pid" 2>/dev/null || true; fi',
    "}",
    // After the commit point the conversion has happened; a leftover is reported, not fatal, and the
    // next inspection removes it.
    "tidy() {",
    '  rm -rf "$1" || echo "NOUVA_REDIS_WARNING:could not remove $1; the next provision removes it"',
    "}",
  ].join("\n");
}

/**
 * Towards append-only: the set-aside goes on the volume before anything else changes (built under a
 * temporary name, so it appears complete or not at all), and a failure before the marker exists puts
 * the volume back exactly as it began. The marker itself is checked rather than a shell variable, so
 * a failure after the commit cannot undo it.
 */
const SET_ASIDE_FOR_APPEND_ONLY_SHELL = [
  "roll_back() {",
  '  if [ "$1" = 0 ] || [ -e "$marker" ]; then return 0; fi',
  "  kill_scratch_redis",
  '  rm -f "$marker.tmp"',
  "  put_back_stale",
  '  echo "The conversion failed before it took effect; the volume was put back as it was" >&2',
  "}",
  'if [ -e "$dir/appendonlydir" ]; then',
  '  mv "$dir/appendonlydir" "$stale"',
  "else",
  '  mkdir "$stale.tmp"',
  '  : > "$stale.tmp/.nouva-was-absent"',
  '  mv "$stale.tmp" "$stale"',
  "fi",
  // Armed only once the set-aside exists: from here on any appendonlydir is one this conversion
  // created.
  "trap 'roll_back $?' EXIT",
].join("\n");

/** Renaming is atomic, so the marker is either absent or complete. */
const COMMIT_APPEND_ONLY_SHELL = [
  'printf "append_only\\n" > "$marker.tmp"',
  'mv "$marker.tmp" "$marker"',
  'tidy "$stale"',
].join("\n");

function buildConversionScript(action: "mark" | "rdb_to_aof" | "aof_to_rdb"): string {
  const steps =
    action === "mark"
      ? [
          SET_ASIDE_FOR_APPEND_ONLY_SHELL,
          // Starting append-only on an empty directory writes an empty base file and manifest, so
          // the marker never exists without the file it names.
          'start_scratch_redis "$dir" --appendonly yes',
          "wait_for_aof_rewrite",
          "stop_scratch_redis",
          `test -s "$dir/${AOF_MANIFEST}"`,
          COMMIT_APPEND_ONLY_SHELL,
        ]
      : action === "rdb_to_aof"
        ? [
            SET_ASIDE_FOR_APPEND_ONLY_SHELL,
            'start_scratch_redis "$dir" --appendonly no',
            "before=$(redis_key_counts)",
            'require_reply OK "$(redis-cli -h 127.0.0.1 -p 6380 CONFIG SET appendonly yes | tr -d "\\r")"',
            "wait_for_aof_rewrite",
            "stop_scratch_redis",
            'start_scratch_redis "$dir" --appendonly yes',
            "after=$(redis_key_counts)",
            "stop_scratch_redis",
            'require_same_data_set "$before" "$after"',
            COMMIT_APPEND_ONLY_SHELL,
          ]
        : [
            // Until the marker is removed the append-only file stays authoritative; the dump.rdb
            // SAVE rewrites is one the previous container would not load.
            "roll_back() {",
            "  kill_scratch_redis",
            '  if [ "$1" != 0 ] && [ -e "$marker" ] && [ -e "$retired" ] && [ ! -e "$dir/appendonlydir" ]; then mv "$retired" "$dir/appendonlydir"; fi',
            "}",
            "trap 'roll_back $?' EXIT",
            'start_scratch_redis "$dir" --appendonly yes',
            "before=$(redis_key_counts)",
            'require_reply OK "$(redis-cli -h 127.0.0.1 -p 6380 SAVE | tr -d "\\r")"',
            "stop_scratch_redis",
            'start_scratch_redis "$dir" --appendonly no',
            "after=$(redis_key_counts)",
            "stop_scratch_redis",
            'require_same_data_set "$before" "$after"',
            'mv "$dir/appendonlydir" "$retired"',
            'rm -f "$marker"',
            'tidy "$retired"',
          ];

  return [
    buildConversionPrelude(),
    ...steps,
    `printf "NOUVA_REDIS_PERSISTENCE_CONVERTED:%s\\n" "${action}"`,
  ].join("\n");
}

function readFlag(logs: string, prefix: string): boolean {
  const line = logs
    .split(/\r?\n/)
    .reverse()
    .find((entry) => entry.startsWith(prefix));
  const value = line?.slice(prefix.length).trim();
  if (value !== "0" && value !== "1") {
    throw new Error(`The Redis volume inspection did not report ${prefix.slice(0, -1)}`);
  }
  return value === "1";
}

export interface RedisVolumeTask {
  role: "inspect" | "convert";
  script: string;
  env: string[];
  timeoutMs: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Brings the volume's authoritative file in line with `targetMode` before the container starts.
 *
 * The previous container, if any, is stopped gracefully first so its final save lands on the
 * volume. `runVolumeTask` must run the script in the service image with the volume mounted, no
 * network and the service's resource limits, and reject when the script exits non-zero.
 *
 * On failure the previous container is started again when it is stopped and either was running
 * when this call began or had exited cleanly, so the database is back on its previous data; one
 * that was already down after a crash stays down. Refusals that protect an unloaded append-only
 * file, and a conversion whose outcome could not be read back, leave it stopped instead. The new
 * container is never started on an unconverted volume.
 */
export async function prepareRedisVolumeForMode(
  deps: {
    docker: Pick<DockerApiClient, "inspectContainer" | "stopContainer" | "startContainer">;
    runVolumeTask: (task: RedisVolumeTask) => Promise<string>;
    /** Force-removes the container a task with this role runs in, if one is left over. */
    discardVolumeTask: (role: RedisVolumeTask["role"]) => Promise<void>;
  },
  input: {
    targetMode: RedisPersistenceMode;
    containerName: string;
    dataPath: string;
    memoryBytes: number;
  }
): Promise<RedisPersistenceTransition> {
  const { docker } = deps;
  const env = [`NOUVA_DATA_PATH=${input.dataPath}`];
  const inspectVolume = async (): Promise<RedisPersistenceTransition> => {
    const facts = await deps.runVolumeTask({
      role: "inspect",
      script: buildInspectScript(),
      env,
      timeoutMs: 5 * 60_000,
    });
    return planRedisPersistenceTransition({
      targetMode: input.targetMode,
      hasRdb: readFlag(facts, "NOUVA_REDIS_HAS_RDB:"),
      hasAof: readFlag(facts, "NOUVA_REDIS_HAS_AOF:"),
      hasMarker: readFlag(facts, "NOUVA_REDIS_HAS_MARKER:"),
      aofNewerThanRdb: readFlag(facts, "NOUVA_REDIS_AOF_NEWER_THAN_RDB:"),
    });
  };
  const refusal = (reason: string) =>
    new Error(`Redis persistence cannot change to ${input.targetMode}: ${reason}`);

  // An agent that died mid-conversion leaves its task running. It has to be gone before the
  // inspection settles the set-aside copies, or it could commit its marker over the restored volume.
  await deps.discardVolumeTask("convert");
  const previous = await docker.inspectContainer(input.containerName);
  const previousWasRunning = previous?.State?.Running === true;
  let keepPreviousStopped = false;
  try {
    if (previous) {
      const timeoutSeconds = redisStopTimeoutSeconds(
        previous.HostConfig?.Memory || input.memoryBytes
      );
      await docker.stopContainer(previous.Id, timeoutSeconds, (timeoutSeconds + 30) * 1000);
    }
    const stopped = previous ? await docker.inspectContainer(previous.Id) : null;
    const transition = await inspectVolume();
    if (transition.action === "refuse") {
      keepPreviousStopped = transition.keepPreviousStopped;
      throw refusal(transition.reason);
    }
    if (transition.action === "none") {
      return transition;
    }
    if (
      (transition.action === "rdb_to_aof" || transition.action === "aof_to_rdb") &&
      stopped &&
      (stopped.State?.Running === true || stopped.State?.ExitCode !== 0)
    ) {
      const exitCode = stopped.State?.ExitCode ?? "unknown";
      const observed =
        stopped.State?.Running === true
          ? "was still running after it was asked to stop"
          : previousWasRunning
            ? `exited with code ${exitCode} when it was stopped for this change`
            : `was already stopped, having exited with code ${exitCode}`;
      throw refusal(
        `the previous container ${observed}, so its last save cannot be trusted. Restart the database so Redis can save cleanly when it is stopped, then apply the change again.`
      );
    }

    try {
      await deps.runVolumeTask({
        role: "convert",
        script: buildConversionScript(transition.action),
        env,
        timeoutMs: 6 * 60 * 60_000,
      });
    } catch (conversionError) {
      // The marker change is the commit point. A task that failed or was killed after it has
      // converted the volume, and starting the previous container in its old mode would contradict
      // the marker; reading the volume back tells the two apart.
      let after: RedisPersistenceTransition;
      try {
        after = await inspectVolume();
      } catch (inspectionError) {
        keepPreviousStopped = true;
        throw new Error(
          `${messageOf(conversionError)}; the volume could not be read back afterwards (${messageOf(inspectionError)}), so the previous container was left stopped rather than started on data it may no longer match`
        );
      }
      if (after.action === "none") {
        return transition;
      }
      keepPreviousStopped = after.action === "refuse" && after.keepPreviousStopped;
      throw conversionError;
    }
    return transition;
  } catch (error) {
    if (previous && !keepPreviousStopped) {
      await startPreviousIfItWasUp(docker, previous.Id, previousWasRunning, error);
    }
    throw error;
  }
}

async function startPreviousIfItWasUp(
  docker: Pick<DockerApiClient, "inspectContainer" | "startContainer">,
  id: string,
  wasRunning: boolean,
  failure: unknown
): Promise<void> {
  try {
    const current = await docker.inspectContainer(id);
    if (
      current &&
      current.State?.Running !== true &&
      (wasRunning || current.State?.ExitCode === 0)
    ) {
      await docker.startContainer(id);
    }
  } catch (restartError) {
    throw new Error(
      `${messageOf(failure)}; the previous Redis container could not be started again: ${messageOf(restartError)}`
    );
  }
}
