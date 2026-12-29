import { notifyMachineEvent } from "../machines/memory-watch";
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
 *    hours in a chat over its limit; for an hour when space runs short. While
 *    that chat has a process there, only what is unchanged for 3 hours (longer
 *    than a job lasts) and neither open in nor named by one of them;
 * 2. what jobs made under the mirrored ~/.cache (project build folders, venvs)
 *    or at a chat's own path in the mirror: unchanged for 14 days, 3 days when
 *    space runs short;
 * 3. warm Cargo targets (`keep/`): unused for 14 days, 12 hours when space runs
 *    short, when it is nearly gone 3 hours, or one if no job runs;
 * 4. package downloads, which come back by themselves: unchanged for 14 days,
 *    or at once when space is nearly gone;
 * 5. docker build data over 5 GB.
 *
 * 2 and 4 wait for a moment with no job running. A busy worker has none, so when
 * space is nearly gone they take what is unchanged for 3 days and not in use by
 * any process there. "Unchanged" looks inside, at the change time, which copying
 * cannot fake. In 1 and 2 a folder that is in use as
 * a whole may hold build folders of their own (marked CACHEDIR.TAG, as Cargo, uv
 * and ios-check do): each is judged by itself. Everything is renamed before it
 * is deleted, so a job starting just then finds a whole folder or none. Mirrored tools are never touched:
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
/**
 * A big disk with this much free is not short of space, whatever its percentage: two of the biggest builds, for others
 * may write there too (the gaming PC's disk holds the forge's builds, one of which needs over 33 GB).
 */
export const ROOMY_KB = 80 * 1024 * 1024;
/** A big disk still short after so many tidyings in a row, more than an hour: no build does that, so a person hears of it. */
const TELL_AFTER = 3;
/** One chat's scratch on one worker, beyond which its older entries go sooner. */
export const CHAT_SCRATCH_KB = 10 * 1024 * 1024;
/** What no running job can have changed since it started (a job ends after two hours at the latest). */
const LONGER_THAN_A_JOB_MIN = 180;

const TIDY_EVERY_MS = 6 * 60 * 60_000;
const TIDY_PRESSED_EVERY_MS = 30 * 60_000;
/** Something of a chat at work had to stay for now, or space is nearly gone: look again soon. */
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
    'erase() { rm -rf -- "$1" 2>/dev/null; [ -e "$1" ] || return 0; chmod -R u+rwX "$1" 2>/dev/null; wipe "$1" </dev/null; }',
    'free_kb() { df -Pk "$R" | tail -n 1 | { read -r d t u a x; echo "$a"; }; }',
    'over() { df -Pk "$R" | tail -n 1 | { read -r d t u a x; [ "$a" -lt "$ROOMY" ] && [ $((u * 100 / (u + a + 1))) -ge "$1" ]; }; }',
    'disk_of() { df -P "$1" 2>/dev/null | tail -n 1 | cut -d" " -f1; }',
    'here() { [ "$(disk_of "$1")" = "$(disk_of "$R")" ]; }',
    // A folder of this worker's own that may be tidied: real, writable and on the work disk.
    'ours() { [ -d "$1" ] && [ ! -L "$1" ] && [ -w "$1" ] && here "$1"; }',
    // Renamed first (at once, on the same disk), then deleted. What an interrupted run left there goes at the start.
    'gone() { t_=$1; if here "${1%/*}" && mkdir -p "$R/.gone"; then t_=$(mktemp -u "$R/.gone/XXXXXXXXXX"); mv -- "$1" "$t_" 2>/dev/null || t_=$1; fi; erase "$t_"; }',
    // Nothing in it, at any depth, changed within so many minutes. What cannot be read counts as changed.
    'still() { s_=$(find "$1" -cmin "-$2" -print -quit 2>/dev/null) || return 1; [ -z "$s_" ]; }',
    'jobs() { for j_ in "$R"/j-*; do [ -f "$j_/.pid" ] && kill -0 "$(cat "$j_/.pid")" 2>/dev/null && return 0; done; return 1; }',
    // Build folders inside that are marked as such, each a thing of its own. Not a virtualenv: one in daily use never changes.
    'parts() { find "$1" -mindepth 2 -maxdepth 4 -name CACHEDIR.TAG -type f 2>/dev/null | sed "s|/[^/]*$||" | while IFS= read -r p; do [ -e "$p/pyvenv.cfg" ] || printf "%s\\n" "$p"; done; }',
    // For the chat whose scratch is $s: it is at work when a process has that path in its environment.
    'at_work() { grep -qsF "$s/" /proc/[0-9]*/environ; }',
    // Open in, run from or named by one of the processes on stdin (/proc/123). The path is not in the search's own command line.
    'holds() { while IFS= read -r f_; do ls -l "$f_/cwd" "$f_/exe" "$f_/fd"; tr "\\0" "\\n" < "$f_/cmdline"; cat "$f_/maps"; done 2>/dev/null | P_="$1" awk \'index($0, ENVIRON["P_"]) { f = 1; exit } END { exit !f }\'; }',
    // A job sees its chat's scratch as /tmp and this home as its own, so only the path below them counts.
    'used() { grep -lsF "$s/" /proc/[0-9]*/environ | sed "s|/environ$||" | holds "/${1#"$s"/*/}"; }',
    `spare() { over ${hard} && still "$1" 4320 && ! { ls -d /proc/[0-9]* | holds "$2"; }; }`,
    `spent() { still "$1" "$m" || return 1; at_work || return 0; still "$1" ${LONGER_THAN_A_JOB_MIN} && ! used "$1" && return 0; [ "$m" -lt 1440 ] && echo "@LATER"; return 1; }`,
    'echo "@BEFORE $(free_kb)"',
    `short=; over ${pressure} && short=1`,
    `more() { [ -n "$short" ] && over ${relief}; }`,
    'dated() { still "$1" 20160 || { more && still "$1" 4320; }; }',
    '[ -d "$R/.gone" ] && [ ! -L "$R/.gone" ] && erase "$R/.gone"',

    'for s in "$R"/scratch/*; do',
    '  [ -d "$s" ] && [ ! -L "$s" ] || continue',
    '  if [ -n "$(find "$s" -maxdepth 0 -mtime +14 2>/dev/null)" ] && ! at_work; then gone "$s"; continue; fi',
    `  m=1440; [ "$(du -skx "$s" 2>/dev/null | cut -f1)" -gt ${chat} ] && m=180; [ -n "$short" ] && m=60`,
    '  for e in "$s"/tmp/* "$s"/tmp/.[!.]* "$s"/data/* "$s"/data/.[!.]*; do',
    '    [ -e "$e" ] || [ -L "$e" ] || continue',
    '    if spent "$e"; then gone "$e"; continue; fi',
    '    [ -d "$e" ] && [ ! -L "$e" ] && parts "$e" | while IFS= read -r p; do spent "$p" && gone "$p"; done',
    "  done",
    "done",

    'if [ -f "$R/.mirrored" ]; then for c in "$R"/root/*/home/.cache "$R"/root/*/*/cody-data-scratch; do',
    '  ours "$c" || continue',
    '  for e in "$c"/*; do',
    '    [ -d "$e" ] && [ ! -L "$e" ] || continue',
    "    n=${e##*/}",
    '    grep -qxF -- "$n" "$R/.mirrored" && continue',
    '    case " $DOWNLOADS " in *" .cache/$n "*) continue ;; esac',
    '    if jobs; then spare "$e" "/${c##*/}/$n" && gone "$e"; continue; fi',
    '    if dated "$e"; then gone "$e"; continue; fi',
    '    parts "$e" | while IFS= read -r p; do jobs && break; dated "$p" && gone "$p"; done',
    "  done",
    "done; fi",

    // A job touches its target only when it starts, so while one runs only what is older than a job lasts may go.
    'for d in $(ls -1dtr "$R"/keep/* 2>/dev/null); do',
    '  [ -d "$d" ] || continue',
    `  m=20160; if more; then m=720; if over ${hard}; then m=${LONGER_THAN_A_JOB_MIN}; jobs || m=60; fi; fi`,
    '  [ -n "$(find "$d" -maxdepth 0 -mmin "+$m" 2>/dev/null)" ] && gone "$d"',
    "done",

    'for h in "$R"/root/*/home "$R/own" "$R/home"; do',
    '  ours "$h" || continue',
    "  for n in $DOWNLOADS; do",
    '    e=$h/$n; [ -d "$e" ] && [ ! -L "$e" ] || continue',
    '    if jobs; then spare "$e" "/$n" && gone "$e"; continue; fi',
    `    if over ${hard} || still "$e" 20160; then gone "$e"; fi`,
    "  done",
    "done",

    "if command -v docker >/dev/null 2>&1; then docker builder prune -f --max-used-space 5GB </dev/null >/dev/null 2>&1 || docker builder prune -f --keep-storage 5GB </dev/null >/dev/null 2>&1; fi",
    'echo "@AFTER $(free_kb)"',
  ];
  return `nice -n 19 sh -c ${shQuote(lines.join("\n"))}`;
}

interface TidyState {
  /** When each worker was last tidied, and whether something has to be looked at again soon. */
  last: Map<string, { at: number; again: boolean }>;
  running: Set<string>;
  /** How often in a row a worker's big disk was still short after tidying. */
  tight: Map<string, number>;
}

declare global {
  var __codyWorkerTidy: TidyState | undefined;
}

const state = (): TidyState => (globalThis.__codyWorkerTidy ??= { last: new Map(), running: new Set(), tight: new Map() });

type DiskReading = Pick<WorkerLoad, "diskFreeMB" | "diskTotalMB">;

/** Whether this reading of the work disk counts as short of space, or as nearly full with {@link TIDY_HARD_PERCENT}. */
function diskIsShort({ diskFreeMB: free, diskTotalMB: total }: DiskReading, percent = TIDY_PRESSURE_PERCENT): boolean {
  if (free === undefined || !total) return false;
  return free * 1024 < ROOMY_KB && (1 - free / total) * 100 >= percent;
}

/**
 * One push when tidying cannot make room on a big disk; again only after there was room. A small one is short most of
 * the time because of what jobs keep there, and below its floor it takes no job until that is cleared.
 */
function tellStillFull(id: string, name: string, disk: DiskReading, tell: (title: string, message: string) => Promise<void>): void {
  const { tight } = state();
  const { diskFreeMB: free = 0, diskTotalMB: total = 0 } = disk;
  if (total * 1024 < ROOMY_KB * 2) return;
  if (free * 1024 >= ROOMY_KB * 1.25) tight.delete(id);
  if (!diskIsShort(disk)) return;
  const times = (tight.get(id) ?? 0) + 1;
  tight.set(id, times);
  if (times !== TELL_AFTER) return;
  void tell(`${name}: disk nearly full`, `${name} has had less than ${ROOMY_KB / 1024 / 1024} GB free for over an hour (now ${Math.round(free / 1024)}) although Cody cleared what it may. Something else fills it, and big builds may fail there.`).catch((error: unknown) => {
    console.warn(`[workers] the disk notification failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/**
 * Tidy a worker that has just answered a check, when it is time to: every 6
 * hours, every half hour while space is short, every ten minutes while it is
 * nearly gone or a chat that holds too much was at work. Never rejects, nobody waits for
 * it; true when it ran to its end.
 */
export async function tidyWorkerWhenDue(
  machine: { id: string; destination: string; name?: string },
  disk: DiskReading,
  shell: RemoteShell = sshShell,
  now: number = Date.now(),
  tell: (title: string, message: string) => Promise<void> = (title, message) => notifyMachineEvent("workerDiskLow", title, message),
): Promise<boolean> {
  const { last, running } = state();
  const previous = last.get(machine.id);
  const every = previous?.again || diskIsShort(disk, TIDY_HARD_PERCENT) ? TIDY_AGAIN_MS : diskIsShort(disk) ? TIDY_PRESSED_EVERY_MS : TIDY_EVERY_MS;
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
    tellStillFull(machine.id, name, { diskFreeMB: Number(free[2]) / 1024, diskTotalMB: disk.diskTotalMB }, tell);
    return true;
  } catch (error) {
    console.warn(`[workers] tidying ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    running.delete(machine.id);
  }
}
