import { WIPE_FUNCTION } from "./remote";
import { runRemote, shQuote, sshShell, type RemoteShell } from "./shell";
import { DEFAULT_WORK_ROOT, type WorkerLoad } from "./types";

/**
 * Keeping a worker's disk from filling up. The check that runs every minute
 * only removes crashed jobs; everything jobs leave on purpose is tidied here,
 * by a slow low-priority script a few times a day, more often when the disk is
 * filling up. What it may delete, in this order:
 *
 * 1. entries of a chat's scratch, one by one (a chat that works all day never
 *    leaves its folder alone, and one had 51 GB): unchanged for a day; for 3
 *    hours in a chat over its limit; for an hour when space runs short. Never
 *    of a chat with a live process there;
 * 2. what jobs made under the mirrored ~/.cache (project build folders, venvs):
 *    unchanged for 14 days, 3 days when space runs short;
 * 3. warm Cargo targets (`keep/`): unused for 14 days, 12 hours when space runs
 *    short, an hour when it is nearly gone;
 * 4. package downloads, which come back by themselves: unchanged for 14 days,
 *    or at once when space is nearly gone;
 * 5. docker build data over 5 GB.
 *
 * 2 and 4 need a moment with no job running. "Unchanged" looks inside, at the
 * change time, which copying cannot fake. Mirrored tools are never touched:
 * the ~/.cache folders named in `<work root>/.mirrored` (written by
 * scripts/sync-worker-mirror.sh) stay, and without that list rule 2 does
 * nothing. A home on another filesystem (the server's own, which a worker
 * beside Cody shows read-only) is never looked at.
 */

/** Space runs short from here, unless {@link ROOMY_KB} is free anyway; tidying goes on until {@link TIDY_RELIEF_PERCENT}. */
export const TIDY_PRESSURE_PERCENT = 70;
export const TIDY_RELIEF_PERCENT = 60;
/** Nearly gone: warm targets of the last hours and package downloads go too. */
export const TIDY_HARD_PERCENT = 85;
/** A big disk with this much free is not short of space, whatever its percentage. */
export const ROOMY_KB = 40 * 1024 * 1024;
/** One chat's scratch on one worker, beyond which its older entries go sooner. */
export const CHAT_SCRATCH_KB = 10 * 1024 * 1024;

const TIDY_EVERY_MS = 6 * 60 * 60_000;
const TIDY_PRESSED_EVERY_MS = 30 * 60_000;
/** A chat that holds too much was at work: look again soon, or one that builds back to back is never tidied. */
const TIDY_AGAIN_MS = 10 * 60_000;
const TIDY_TIMEOUT_MS = 30 * 60_000;
const SAFE_PATH = /^\/[A-Za-z0-9_./-]*$/;

/** Package downloads below a home, each removed whole: half a registry breaks builds, a missing one is fetched again. */
const DOWNLOADS = [
  ".cache/uv", ".cache/pip", ".cache/zig", ".cache/go-build", ".cache/node-gyp", ".cache/org.swift.swiftpm", ".cache/clang", ".cache/gradle-home",
  ".cargo/registry", ".cargo/git", ".gradle/caches", ".npm/_cacache", ".bun/install/cache", ".m2/repository",
].join(" ");

export interface TidyOptions {
  workRoot?: string;
  pressurePercent?: number;
  reliefPercent?: number;
  hardPercent?: number;
  roomyKB?: number;
  chatKB?: number;
}

export function buildWorkerTidyCommand(options: TidyOptions = {}): string {
  const workRoot = options.workRoot ?? DEFAULT_WORK_ROOT;
  if (!SAFE_PATH.test(workRoot)) throw new Error("Refusing to tidy an unsafe path");
  const pressure = options.pressurePercent ?? TIDY_PRESSURE_PERCENT;
  const relief = options.reliefPercent ?? TIDY_RELIEF_PERCENT;
  const hard = options.hardPercent ?? TIDY_HARD_PERCENT;
  const roomy = options.roomyKB ?? ROOMY_KB;
  const chat = options.chatKB ?? CHAT_SCRATCH_KB;
  if (![pressure, relief, hard, roomy, chat].every((value) => Number.isInteger(value) && value >= 0)) throw new Error("Refusing a tidy threshold that is no whole number");
  const lines = [
    `R=${workRoot} ROOMY=${roomy} DOWNLOADS="${DOWNLOADS}"`,
    'cd "$R" 2>/dev/null || { echo "@NOROOT"; exit 0; }',
    WIPE_FUNCTION,
    // Go's module cache and the like are read-only folders.
    'gone() { rm -rf -- "$1" 2>/dev/null; [ -e "$1" ] || return 0; chmod -R u+rwX "$1" 2>/dev/null; wipe "$1" </dev/null; }',
    'free_kb() { df -Pk "$R" | tail -n 1 | { read -r d t u a x; echo "$a"; }; }',
    'over() { df -Pk "$R" | tail -n 1 | { read -r d t u a x; [ "$a" -lt "$ROOMY" ] && [ $((u * 100 / (u + a + 1))) -ge "$1" ]; }; }',
    'disk_of() { df -P "$1" 2>/dev/null | tail -n 1 | cut -d" " -f1; }',
    // A folder of this worker's own that may be tidied: real, writable and on the work disk.
    'ours() { [ -d "$1" ] && [ ! -L "$1" ] && [ -w "$1" ] && [ "$(disk_of "$1")" = "$(disk_of "$R")" ]; }',
    // Nothing in it, at any depth, changed within so many minutes. What cannot be read counts as changed.
    'still() { s_=$(find "$1" -cmin "-$2" -print -quit 2>/dev/null) || return 1; [ -z "$s_" ]; }',
    'jobs() { for j_ in "$R"/j-*; do [ -f "$j_/.pid" ] && kill -0 "$(cat "$j_/.pid")" 2>/dev/null && return 0; done; return 1; }',
    // A chat is at work when a process has its scratch in the environment, or a job touched the folder just now.
    'at_work() { [ -n "$(find "$R/scratch/$1" -maxdepth 0 -mmin -5 2>/dev/null)" ] || grep -qsF "$R/scratch/$1/" /proc/[0-9]*/environ; }',
    'echo "@BEFORE $(free_kb)"',
    `short= later=; over ${pressure} && short=1`,
    `more() { [ -n "$short" ] && over ${relief}; }`,

    'for s in "$R"/scratch/*; do',
    '  [ -d "$s" ] && [ ! -L "$s" ] || continue',
    '  if [ -n "$(find "$s" -maxdepth 0 -mtime +14 2>/dev/null)" ]; then gone "$s"; continue; fi',
    `  m=1440; [ "$(du -skx "$s" 2>/dev/null | cut -f1)" -gt ${chat} ] && m=180; [ -n "$short" ] && m=60`,
    '  if at_work "${s##*/}"; then [ "$m" -lt 1440 ] && later=1; continue; fi',
    '  for e in "$s"/tmp/* "$s"/tmp/.[!.]* "$s"/data/* "$s"/data/.[!.]*; do',
    '    [ -e "$e" ] || [ -L "$e" ] || continue',
    '    still "$e" "$m" && gone "$e"',
    "  done",
    "done",

    'if [ -f "$R/.mirrored" ]; then for c in "$R"/root/*/home/.cache; do',
    '  ours "$c" || continue',
    '  for e in "$c"/*; do',
    '    [ -d "$e" ] && [ ! -L "$e" ] || continue',
    "    n=${e##*/}",
    '    grep -qxF -- "$n" "$R/.mirrored" && continue',
    '    case " $DOWNLOADS " in *" .cache/$n "*) continue ;; esac',
    "    jobs && break 2",
    '    if still "$e" 20160 || { more && still "$e" 4320; }; then gone "$e"; fi',
    "  done",
    "done; fi",

    // A job touches its target only when it starts, so while one runs only what is older than a job lasts may go.
    'for d in $(ls -1dtr "$R"/keep/* 2>/dev/null); do',
    '  [ -d "$d" ] || continue',
    `  m=20160; if more; then m=720; over ${hard} && ! jobs && m=60; fi`,
    '  [ -n "$(find "$d" -maxdepth 0 -mmin "+$m" 2>/dev/null)" ] && gone "$d"',
    "done",

    'for h in "$R"/root/*/home "$R/own" "$R/home"; do',
    '  ours "$h" || continue',
    "  for n in $DOWNLOADS; do",
    '    e=$h/$n; [ -d "$e" ] && [ ! -L "$e" ] || continue',
    "    jobs && break 2",
    `    if over ${hard} || still "$e" 20160; then gone "$e"; fi`,
    "  done",
    "done",

    "if command -v docker >/dev/null 2>&1; then docker builder prune -f --max-used-space 5GB </dev/null >/dev/null 2>&1 || docker builder prune -f --keep-storage 5GB </dev/null >/dev/null 2>&1; fi",
    '[ -n "$later" ] && echo "@LATER"',
    'echo "@AFTER $(free_kb)"',
  ];
  return `nice -n 19 sh -c ${shQuote(lines.join("\n"))}`;
}

interface TidyState {
  /** When each worker was last tidied, and whether a chat has to be looked at again soon. */
  last: Map<string, { at: number; again: boolean }>;
  running: Set<string>;
}

declare global {
  var __codyWorkerTidy: TidyState | undefined;
}

const state = (): TidyState => (globalThis.__codyWorkerTidy ??= { last: new Map(), running: new Set() });

type DiskReading = Pick<WorkerLoad, "diskFreeMB" | "diskTotalMB">;

/** Whether this reading of the work disk counts as short of space. */
function diskIsShort({ diskFreeMB: free, diskTotalMB: total }: DiskReading): boolean {
  if (free === undefined || !total) return false;
  return free * 1024 < ROOMY_KB && (1 - free / total) * 100 >= TIDY_PRESSURE_PERCENT;
}

/**
 * Tidy a worker that has just answered a check, when it is time to: every 6
 * hours, every half hour while space is short, sooner when a chat that holds
 * too much was at work. Never rejects, nobody waits for
 * it; true when it ran to its end.
 */
export async function tidyWorkerWhenDue(
  machine: { id: string; destination: string; name?: string },
  disk: DiskReading,
  shell: RemoteShell = sshShell,
  now: number = Date.now(),
): Promise<boolean> {
  const { last, running } = state();
  const previous = last.get(machine.id);
  const every = previous?.again ? TIDY_AGAIN_MS : diskIsShort(disk) ? TIDY_PRESSED_EVERY_MS : TIDY_EVERY_MS;
  if (running.has(machine.id) || (previous && now - previous.at < every)) return false;
  running.add(machine.id);
  last.set(machine.id, { at: now, again: false });
  const name = machine.name ?? machine.id;
  try {
    const result = await runRemote(shell, machine.destination, buildWorkerTidyCommand(), { timeoutMs: TIDY_TIMEOUT_MS });
    const free = /^@BEFORE (\d+)$[\s\S]*^@AFTER (\d+)$/m.exec(result.stdout);
    if (!free) {
      console.warn(`[workers] tidying ${name} did not finish`);
      return false;
    }
    last.set(machine.id, { at: now, again: /^@LATER$/m.test(result.stdout) });
    const freedGB = (Number(free[2]) - Number(free[1])) / 1024 / 1024;
    if (freedGB >= 1) console.log(`[workers] tidied ${name}: ${freedGB.toFixed(1)} GB freed`);
    return true;
  } catch (error) {
    console.warn(`[workers] tidying ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    running.delete(machine.id);
  }
}
