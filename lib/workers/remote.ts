import { createHash, randomBytes } from "node:crypto";
import { shQuote } from "./shell";

/**
 * The commands that run on a worker, and the reader for what the job prints.
 *
 * Each is a fixed script around a few values Cody made itself (the job
 * directory, a token) or quoted with {@link shQuote} (a relative path, the
 * agent's command). They are sent as `sh -c '…'` so the login shell never has
 * to understand them, the same way the meter loop is.
 */

/** A command is passed on one ssh command line (a few quotes may grow it fourfold); the kernel allows about 128 KiB per argument. */
export const MAX_COMMAND_BYTES = 24 * 1024;

const SAFE_DIRECTORY = /^\/[A-Za-z0-9_./-]*[A-Za-z0-9_]$/;
const TOKEN = /^[0-9a-f]{8,32}$/;

export function newJobId(now: number = Date.now()): string {
  return `j-${now.toString(36)}-${randomBytes(2).toString("hex")}`;
}

/** A word printed around the job's end so nothing the job prints can pass for it. */
export function newToken(): string {
  return randomBytes(8).toString("hex");
}

export function jobDirectory(workRoot: string, jobId: string): string {
  if (!SAFE_DIRECTORY.test(workRoot)) throw new Error("Refusing a work root with unusual characters");
  if (!/^j-[a-z0-9]+-[0-9a-f]+$/.test(jobId)) throw new Error("Refusing a malformed job id");
  return `${workRoot}/${jobId}`;
}

function checkedDirectory(directory: string): string {
  if (!SAFE_DIRECTORY.test(directory)) throw new Error("Refusing a job directory with unusual characters");
  if (directory.split("/").includes("..")) throw new Error("Refusing a job directory with a parent-directory step");
  return directory;
}

/** An absolute path made of plain steps only: nothing to quote, no empty, `.` or `..` step. */
function plainPath(path: string): boolean {
  return SAFE_DIRECTORY.test(path) && path.split("/").slice(1).every((step) => step !== "" && step !== "." && step !== "..");
}

function checkedToken(token: string): string {
  if (!TOKEN.test(token)) throw new Error("Refusing a malformed job token");
  return token;
}

function wrap(lines: readonly string[]): string {
  return `sh -c ${shQuote(lines.join("\n"))}`;
}

function inside(directory: string, relative: string): string {
  return relative ? `${directory}/${relative}` : directory;
}

/** Make the job directory (and the working directory in it) and unpack the tar stream on stdin into it. */
export function buildCopyInCommand(directory: string, cwdRel: string, hasFiles: boolean): string {
  const dir = checkedDirectory(directory);
  const steps = ["umask 077", `mkdir -p ${shQuote(inside(dir, cwdRel))}`];
  if (hasFiles) steps.push(`tar -xof - -C ${dir}`);
  return wrap([steps.join(" && ")]);
}

/** A chat's scratch directory name (the last part of its path on this server): hex Cody made itself. */
const SCRATCH_KEY = /^[0-9a-f]{6,32}$/;

/** Show the project at the path it has on this server, so one command works in both places. */
export interface ExecMap {
  /** The project's top directory on this server (real path). The job's copy appears at exactly this path. */
  project: string;
  /** The worker's `mapPaths`: directories it keeps empty for this. The one that holds `project` is used. */
  anchors: readonly string[];
}

/** `oom_score_adj` of a job: it goes before everything else on the worker ... */
export const OOM_JOB = 500;
/**
 * ... and of one that holds more memory than was booked for it: that one goes first. With one score for all the kernel
 * picks the biggest process, and a batch of 640 MB emulators that filled a machine took another chat's `npm ci` with it.
 */
export const OOM_OVERRUN = 1000;

/**
 * The script a mapped job runs in (inside its private user and mount
 * namespace): `sh -c` with thirteen arguments: the job directory, the project
 * path, the anchor, the working directory (relative to the project), the work
 * root, the chat's scratch name, the project's cache id, `1` when a user and
 * mount namespace is in place, a note to print, the directories outside the
 * project it needs (space-separated, see {@link buildExecCommand}), the
 * command, the server paths the command needs (space-separated) and the job's
 * token. No single quotes in here: it is quoted twice on the way out.
 *
 * With a namespace it puts the worker's mirror of the anchor (`<work
 * root>/root<anchor>`, holding toolchains and caches at their server paths,
 * with whatever is mounted inside it) over the anchor's empty directory, the
 * job's copy over the project's path inside it, the copies of the outside
 * directories over theirs, and a persistent directory over the Cargo `target`
 * of the project (the topmost Cargo.toml from the working directory up), so a
 * second build is incremental. It never covers something writable that has
 * files in it (a directory that holds only empty directories counts as empty:
 * docker bind mounts leave such leftovers at the real paths); a read-only
 * directory (a worker that shows the server's own files read-only) may be
 * covered by the job's copy. Inside the namespace the one user is `root`, whose
 * passwd home (`/root`) it cannot write: the job sees an /etc/passwd whose root
 * home is `$HOME`, because Java and Gradle take the home from there and not
 * from `$HOME`. A needed path that is not there ends the job before the command
 * with `@@cody-<token>-missing:` and exit 97. Any step that fails
 * leaves the command running in the plain job directory, with one line saying
 * why, so the agent knows its absolute paths do not resolve. Then: the chat's
 * persistent scratch (`CODY_SCRATCH`, and `/tmp` in a namespace), a `TMPDIR` of
 * the job's own that goes with it (what tests leave there was never cleared by
 * them: 1,900 folders of one chat in a day; its path is kept short, because a
 * browser two folders below it puts a socket there and a socket's path ends at
 * 107 characters), the worker's own `env.sh` (when it
 * has no syntax error), and the command. When the worker runs out of memory the kernel stops a job
 * before anything else ({@link OOM_JOB}), first the one that took more than was booked for it ({@link OOM_OVERRUN}).
 */
const JOB_WRAPPER = [
  "D=$1 M=$2 T=$3 R=$4 W=$5 K=$6 H=$7 NS=$8 NOTE=$9; shift 9; X=$1 C=$2 NEED=$3 MARK=$4",
  `{ echo ${OOM_JOB} > /proc/self/oom_score_adj; } 2>/dev/null`,
  // Empty means nothing but directories (find does not follow links; an error line counts as content): a job that ran
  // docker with bind mounts leaves empty directories at the real paths, and those must not stop later jobs.
  'bare() { [ -z "$(find "$1" ! -type d 2>&1 | head -n 1)" ]; }',
  "ok=0; why=",
  'if [ -n "$M" ]; then',
  '  if [ "$NS" != 1 ]; then why="user namespaces are not available"',
  '  elif [ ! -d "$T" ] || [ -L "$T" ]; then why="the worker has no empty $T directory"',
  '  elif ! bare "$T"; then why="$T is not empty on the worker"',
  '  elif [ ! -d "$W/root$T" ]; then why="$W/root$T does not exist"',
  '  elif ! mount --rbind "$W/root$T" "$T" 2>/dev/null; then why="mounting $T failed"',
  '  elif [ -L "$M" ] || ! mkdir -p "$M" 2>/dev/null; then why="$M cannot be made"',
  '  elif [ -w "$M" ] && ! bare "$M"; then why="$M is not empty on the worker"',
  '  elif ! mount --bind "$D" "$M" 2>/dev/null; then why="mounting the project at $M failed"',
  "  else ok=1; fi",
  "fi",
  'if [ "$ok" = 1 ]; then',
  "  CODY_JOB_MAPPED=1; CODY_MAPPED_ROOT=$M; export CODY_JOB_MAPPED CODY_MAPPED_ROOT",
  '  top=; d=$M; [ -n "$R" ] && d=$M/$R; n=0',
  '  while [ "$n" -lt 64 ]; do',
  '    [ -f "$d/Cargo.toml" ] && top=$d',
  '    [ "$d" = "$M" ] && break',
  "    d=${d%/*}; n=$((n+1))",
  "  done",
  '  if [ -n "$top" ]; then',
  '    rel=${top#"$M"}; rel=${rel#/}; t=${rel:+$rel/}target; kd=$W/keep/$H/$t',
  '    if [ ! -L "$M/$t" ] && [ -z "$(ls -A "$M/$t" 2>/dev/null)" ] && mkdir -p "$kd" "$M/$t" 2>/dev/null; then',
  '      mount --bind "$kd" "$M/$t" 2>/dev/null && touch "$W/keep/$H" 2>/dev/null',
  "    fi",
  "  fi",
  "  for P in $X; do",
  '    if [ -L "$P" ] || ! mkdir -p "$P" 2>/dev/null; then why="it cannot be made"',
  '    elif [ -w "$P" ] && ! bare "$P"; then why="it is not empty on the worker"',
  '    elif ! mount --bind "$D-ext$P" "$P" 2>/dev/null; then why="mounting it failed"',
  "    else continue; fi",
  '    echo "[cody] $P, which the project uses from outside itself, is not there on the worker ($why)"',
  "  done",
  '  cd "$M/$R" 2>/dev/null || cd "$M"',
  'elif [ -n "$M" ]; then',
  '  echo "[cody] not run at $M ($why): it runs in $PWD on the worker, so paths under $T do not resolve here"',
  'elif [ -n "$NOTE" ]; then',
  '  echo "[cody] $NOTE"',
  "fi",
  'if [ -n "$K" ]; then',
  '  Z=$W/scratch/$K I=$D-ext/.t',
  '  if mkdir -p "$Z/tmp" "$Z/data" "$I" 2>/dev/null; then',
  '    touch "$Z" 2>/dev/null; chmod 1777 "$I" 2>/dev/null',
  // A real path, not /tmp: docker resolves the paths a job mounts outside the job's namespace.
  '    CODY_SCRATCH=$Z/tmp CODY_DATA_SCRATCH=$Z/data TMPDIR=$I TMP=$I TEMP=$I',
  "    export CODY_SCRATCH CODY_DATA_SCRATCH TMPDIR TMP TEMP",
  // What a job writes to a plain /tmp path lands in the same managed folder: it used to stay on the worker for good (21 GB on one of them).
  '    [ "$ok" = 1 ] && [ "$NS" = 1 ] && chmod 1777 "$Z/tmp" 2>/dev/null && mount --bind "$Z/tmp" /tmp 2>/dev/null',
  "  fi",
  "fi",
  'if [ -r "$W/env.sh" ]; then',
  '  if sh -n "$W/env.sh" 2>/dev/null; then . "$W/env.sh"; else echo "[cody] $W/env.sh has a syntax error and was skipped"; fi',
  "fi",
  'if [ "$ok" = 1 ] && [ "$NS" = 1 ] && [ -n "$HOME" ] && mkdir -p "$D-ext" 2>/dev/null; then',
  '  sed "s|^\\(root:[^:]*:[^:]*:[^:]*:[^:]*:\\)[^:]*:|\\1$HOME:|" /etc/passwd > "$D-ext/.passwd" 2>/dev/null && mount --bind "$D-ext/.passwd" /etc/passwd 2>/dev/null',
  "fi",
  'miss=; for P in $NEED; do [ -e "$P" ] || [ -L "$P" ] || miss="$miss $P"; done',
  'if [ -n "$miss" ]; then echo "@@cody-$MARK-missing:$miss"; exit 97; fi',
  'exec sh -c "$C"',
].join("\n");

/**
 * `mine <job directory> [<its session>]`: the process numbers of everything a
 * job started, one a line. Three marks, because each can be lost:
 *
 * - the mounts: a mapped job runs in a mount namespace of its own in which its
 *   directory is mounted, and whatever it starts sees that mount, also in its own
 *   session and after wiping its environment (Chromium writes its title over
 *   it: 126 such processes of finished tests once held 7 of a worker's 10 GB
 *   for two days);
 * - `CODY_JOB_DIR` in the environment, for a job that is not mapped;
 * - the job's session.
 */
export const MINE_FUNCTION = 'mine() { { grep -lsF "/${1##*/}" /proc/[0-9]*/mountinfo; grep -lsF "CODY_JOB_DIR=$1" /proc/[0-9]*/environ; '
  + '[ -n "$2" ] && grep -lsE "^NSsid:[[:space:]]*$2([[:space:]]|$)" /proc/[0-9]*/status; } 2>/dev/null | cut -d/ -f3 | sort -u | grep -vx "$$"; }';

/**
 * `reap <job directory> [<its session>]`: end everything a job started (needs
 * {@link MINE_FUNCTION}). Ending the job's process group is not enough: a
 * browser, a Gradle daemon or anything else that starts its own session leaves
 * it. A few rounds, because a process may fork while the list is read.
 */
export const REAP_FUNCTION = 'reap() { r=0; while [ "$r" -lt 5 ]; do l=$(mine "$1" "$2"); [ -n "$l" ] || return 0; '
  + 'for e in $l; do kill -KILL "$e" 2>/dev/null; done; r=$((r+1)); sleep 0.2 2>/dev/null || sleep 1; done; }';

/** Two paths where one is the other or holds it. */
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Where a mapped job's project appears: at its own path under the worker's anchor that holds it, or (with why) in the job directory. */
function placeProject(map: ExecMap | undefined): { project: string; anchor: string; note: string } {
  if (!map) return { project: "", anchor: "", note: "" };
  const wanted = map.project;
  const found = map.anchors.find((candidate) => plainPath(candidate) && wanted.startsWith(`${candidate}/`));
  if (!plainPath(wanted)) return { project: "", anchor: "", note: "this project's path has unusual characters, so it runs in the worker's own job directory" };
  if (!found) {
    return { project: "", anchor: "", note: `${wanted} is not under ${map.anchors.join(" or ")}, the only paths this worker can show a project at, so absolute paths into the project do not resolve here` };
  }
  return { project: wanted, anchor: found, note: "" };
}

/**
 * Which of `external` (directories on this server that the project uses from
 * outside itself) a job on this worker sees at their own paths: plain paths
 * under the anchor the project is shown at, that neither hold the project nor
 * sit inside it, outermost first. None when the project itself is not shown at
 * its own path.
 */
export function mountableExternal(map: ExecMap | undefined, external: readonly string[]): string[] {
  const { project, anchor } = placeProject(map);
  if (!project) return [];
  return [...new Set(external)]
    .filter((entry) => plainPath(entry) && entry.startsWith(`${anchor}/`) && !overlaps(entry, project))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/** Percent of the last 10 seconds in which every process waited for memory, from which on a worker counts as choking. */
export const CHOKED_PERCENT = 40;
/** So many looks in a row (one about every 2 seconds). */
export const CHOKED_ROUNDS = 30;
/** Read by `older`, the check of a job's age against the others in the same work directory. */
const OLDER_FUNCTION = 'older() { for x in "${D%/*}"/j-*/.pid; do [ "$x" -ot "$D/.pid" ] && [ ! -e "${x%.pid}.done" ] && kill -0 "$(cat "$x" 2>/dev/null)" 2>/dev/null && return 0; done; return 1; }';

/**
 * Run the agent's command in the copy of its working directory.
 *
 * It prints `@@cody-<token>-started` once the directory is entered, the job's
 * own output (stdout and stderr together), and last
 * `@@cody-<token>-exit:<code>:<peak KB>:<OOM kills>`; no exit marker means the
 * connection or the machine went away mid-run. The peak is the most memory the
 * job's processes held together (summed every 2 seconds from `/proc`: what is
 * theirs alone and what they share on purpose, not the program files each of
 * them maps, which counted an iPhone app's tests as 9.3 GB where the kernel
 * counts 4), the OOM
 * count how many processes the kernel killed for memory in the worker's
 * control group while it ran; either is empty when the worker cannot tell.
 * Two jobs that need more memory than there is can crawl for a quarter of an
 * hour before the kernel stops one. So the script looks at the control group's
 * memory pressure too: when everything there mostly waited for memory for
 * {@link CHOKED_ROUNDS} looks in a row and an older job is alive beside this
 * one, this one stops itself and reports a kill, and Cody runs it elsewhere.
 *
 * The job runs at low priority in its own process group (when `setsid` exists)
 * with no stdin, and it is the first thing the kernel stops when memory runs
 * out. Cody keeps ssh's stdin open and never writes to it: the
 * session's stdin is saved as fd 3 and a watcher reads it, so the moment Cody
 * closes it on purpose (a timeout, a cancelled call) or dies by any means, the
 * watcher stops the job: TERM to its group, KILL five seconds later. Without
 * it a job whose ssh vanished would run on, unwatched, for good. `.pid` names
 * this script's shell so a later check can tell the job is alive; `.done` stops
 * a late watcher from signalling a group that is already gone. Whatever the
 * command left running in its group is stopped when it ends, so a build that
 * starts a background server does not leave it on the worker.
 *
 * With `map` and/or `scratch` the command goes through {@link JOB_WRAPPER}
 * (a private user + mount namespace when the worker allows one) first.
 * `external` names directories outside the project that it uses (a Cargo path
 * dependency in a sibling repository); their copies are in `<job>-ext<path>`
 * and appear at their own paths, when those are under the same anchor.
 */
export function buildExecCommand(options: {
  directory: string;
  cwdRel: string;
  command: string;
  token: string;
  map?: ExecMap;
  /** The chat's scratch directory name: the job gets the chat's persistent `CODY_SCRATCH` and `CODY_DATA_SCRATCH`, and a `TMPDIR` of its own. */
  scratch?: string;
  /** Server paths of directories outside the project the job needs, copied to `<directory>-ext<path>`. */
  external?: readonly string[];
  /** Server paths the command needs (toolchains, virtualenvs): without one of them it does not start there. */
  needs?: readonly string[];
  /** Memory the scheduler booked for the job, MB; while it holds more the kernel stops it before other jobs. */
  bookedMB?: number;
}): string {
  const dir = checkedDirectory(options.directory);
  const token = checkedToken(options.token);
  const scratch = options.scratch && SCRATCH_KEY.test(options.scratch) ? options.scratch : "";
  const { project, anchor, note } = placeProject(options.map);
  const external = mountableExternal(options.map, options.external ?? []);
  const needs = (options.needs ?? []).filter(plainPath);
  const bookedKB = Math.max(1, Math.round(options.bookedMB ?? Number.MAX_SAFE_INTEGER / 1024)) * 1024;
  const wrapped = Boolean(options.map) || scratch !== "" || needs.length > 0;
  const workRoot = dir.slice(0, dir.lastIndexOf("/"));
  const launch = wrapped
    ? [
      ...(project ? ['U=; NS=0; if unshare --user --map-root-user --mount true >/dev/null 2>&1; then U="unshare --user --map-root-user --mount"; NS=1; fi'] : ["U=; NS=0"]),
      `CODY_JOB_DIR="$D" $S $N $U sh -c ${shQuote(JOB_WRAPPER)} cody-job "$D" ${[project, anchor, project ? options.cwdRel : "", workRoot, scratch, project ? createHash("sha1").update(project).digest("hex").slice(0, 16) : ""].map(shQuote).join(" ")} "$NS" ${shQuote(note)} ${shQuote(external.join(" "))} ${shQuote(options.command)} ${shQuote(needs.join(" "))} ${token} </dev/null 2>&1 3<&- &`,
    ]
    : [`CODY_JOB_DIR="$D" $S $N sh -c ${shQuote(`{ echo ${OOM_JOB} > /proc/self/oom_score_adj; } 2>/dev/null; exec sh -c "$0"`)} ${shQuote(options.command)} </dev/null 2>&1 3<&- &`];
  return wrap([
    "umask 077",
    `D=${dir}`,
    `cd ${shQuote(inside(dir, options.cwdRel))} 2>/dev/null || { echo @@cody-${token}-nodir; exit 0; }`,
    'echo $$ > "$D/.pid"',
    `echo @@cody-${token}-started`,
    "exec 3<&0",
    "S=; command -v setsid >/dev/null 2>&1 && S=setsid",
    'N=; command -v nice >/dev/null 2>&1 && N="nice -n 19"',
    MINE_FUNCTION,
    REAP_FUNCTION,
    OLDER_FUNCTION,
    'E=/sys/fs/cgroup/memory.events; o=$(sed -n "s/^oom_kill //p" $E 2>/dev/null)',
    ...launch,
    "p=$!",
    '( cat <&3 >/dev/null 2>&1; [ -e "$D/.done" ] && exit 0; kill -TERM -$p 2>/dev/null || kill -TERM $p 2>/dev/null; sleep 5; kill -KILL -$p 2>/dev/null || kill -KILL $p 2>/dev/null; reap "$D" "${S:+$p}" ) >/dev/null 2>&1 &',
    "w=$!",
    "( m=0; c=0; while kill -0 $p 2>/dev/null; do f=0; while read a b x; do [ \"$a\" = full ] && f=${b#avg10=}; done 2>/dev/null < /sys/fs/cgroup/memory.pressure; f=${f%%.*}; "
      + `if [ "\${f:-0}" -ge ${CHOKED_PERCENT} ] 2>/dev/null; then c=$((c+1)); else c=0; fi; if [ $c -ge ${CHOKED_ROUNDS} ] && older; then : > "$D/.choked"; kill -KILL -$p 2>/dev/null || kill -KILL $p 2>/dev/null; break; fi; `
      + "l=$(mine \"$D\" \"${S:+$p}\"); t=$(echo \"$l\" | sed \"s|.*|/proc/&/status|\" | xargs cat 2>/dev/null | awk '/^Rss(Anon|Shmem):/{r+=$2} END{print r+0}'); "
      + `[ "\${t:-0}" -gt ${bookedKB} ] 2>/dev/null && for e in $l; do echo ${OOM_OVERRUN} > "/proc/$e/oom_score_adj"; done 2>/dev/null;`
      + " [ \"${t:-0}\" -gt \"$m\" ] 2>/dev/null && m=$t && echo $m > \"$D/.peak\"; sleep 2; done ) >/dev/null 2>&1 3<&- &",
    "q=$!",
    "wait $p",
    "rc=$?",
    ': > "$D/.done"',
    "kill -KILL -$p 2>/dev/null",
    'reap "$D" "${S:+$p}"',
    "kill $w $q 2>/dev/null",
    'k=$(sed -n "s/^oom_kill //p" $E 2>/dev/null)',
    'case "$o:$k" in *[!0-9:]*|:*|*:) k= ;; *) k=$((k-o)); [ "$k" -ge 0 ] || k= ;; esac',
    '[ -e "$D/.choked" ] && [ "${k:-0}" -eq 0 ] && k=1',
    'm=$(cat "$D/.peak" 2>/dev/null); case "$m" in *[!0-9]*) m= ;; esac',
    `printf '\\n@@cody-${token}-exit:%s:%s:%s\\n' "$rc" "$m" "$k"`,
  ]);
}

/** The marker that ends the text section of {@link buildCopyBackCommand}'s answer. */
export function copyBackMarker(token: string): string {
  return `@@cody-${checkedToken(token)}-data\n`;
}

/**
 * Send paths (relative to the job directory's top) back as a tar stream. The
 * answer starts with a text section, one `missing:<n>` line for each path (by
 * its position in `paths`) that does not exist, then the data marker, then the
 * tar bytes. `@@cody-<token>-nodir` means the job directory is gone.
 */
export function buildCopyBackCommand(options: { directory: string; paths: readonly string[]; token: string }): string {
  const dir = checkedDirectory(options.directory);
  const token = checkedToken(options.token);
  const names = options.paths.map((entry) => shQuote(`./${entry}`)).join(" ");
  return wrap([
    "umask 077",
    `cd ${dir} 2>/dev/null || { echo @@cody-${token}-nodir; exit 0; }`,
    "i=0; set --",
    `for p in ${names}; do if [ -e "$p" ] || [ -L "$p" ]; then set -- "$@" "$p"; else echo "missing:$i"; fi; i=$((i+1)); done`,
    `echo @@cody-${token}-data`,
    'if [ $# -gt 0 ]; then exec tar -cf - "$@"; fi',
  ]);
}

/**
 * `wipe <dir>`: delete a directory on a worker, or say it could not (status 1).
 * A job that ran docker with bind mounts leaves files owned by root in it, which
 * the ssh user cannot remove; where the worker has docker, a throwaway
 * container (an image already there, no network) removes them as root. Written
 * without single quotes, backslashes or `!` so the check command can carry it.
 */
export const WIPE_FUNCTION = 'wipe() { rm -rf "$1" 2>/dev/null; [ -e "$1" ] || return 0; command -v docker >/dev/null 2>&1 || return 1; '
  + 'for i in $(docker image ls -q 2>/dev/null | head -n 4); do timeout 10 docker run --rm --pull never --network none --user 0 -v "$1:/leftover" --entrypoint find "$i" /leftover -mindepth 1 -delete >/dev/null 2>&1 && break; done; '
  + 'rm -rf "$1" 2>/dev/null; [ -e "$1" ] || return 0; return 1; }';

/** Delete the job directory (and the copies of outside directories next to it) once nothing of the job is alive (waiting a few seconds for a stopped one to go). */
export function buildCleanupCommand(directory: string, workRoot: string): string {
  const dir = checkedDirectory(directory);
  const root = checkedDirectory(workRoot);
  if (!dir.startsWith(`${root}/j-`)) throw new Error("Refusing to delete a directory that is not a job directory");
  return wrap([
    `D=${dir}`,
    `case "$D" in ${root}/j-*) ;; *) exit 98;; esac`,
    'p=$(cat "$D/.pid" 2>/dev/null); n=0',
    'while [ -n "$p" ] && kill -0 "$p" 2>/dev/null && [ "$n" -lt 15 ]; do sleep 1; n=$((n+1)); done',
    MINE_FUNCTION,
    REAP_FUNCTION,
    'reap "$D"',
    WIPE_FUNCTION,
    'wipe "$D"; a=$?; wipe "$D-ext"; b=$?',
    '[ "$a" = 0 ] && [ "$b" = 0 ]',
  ]);
}

// ── What a running job does ──────────────────────────────────────────────────

/** Seconds between the two readings of {@link buildActivityCommand}. */
export const ACTIVITY_SECONDS = 3;

/**
 * Read a running job's processes twice, {@link ACTIVITY_SECONDS} apart (activity.ts
 * reads the answer): `@ <uptime>` starts a reading, then two lines a process,
 * its `/proc` stat line and `> ` with the start of its command line. Found like
 * {@link MINE_FUNCTION} finds them.
 */
export function buildActivityCommand(directory: string): string {
  const dir = checkedDirectory(directory);
  return wrap([
    MINE_FUNCTION,
    `f() { read -r u x < /proc/uptime; echo "@ $u"; for p in $(mine ${dir}); do p=/proc/$p; `
      + `s=$(cat "$p/stat" 2>/dev/null) && [ -n "$s" ] && echo "$s" && echo "> $(tr '\\000\\n' '  ' < "$p/cmdline" 2>/dev/null | cut -c1-200)"; done; }`,
    `f; sleep ${ACTIVITY_SECONDS}; f`,
  ]);
}

// ── Reading what the job printed ─────────────────────────────────────────────

/** What the worker could tell about a job's memory when it ended. */
export interface JobMemory {
  /** The most memory the job's processes held together; null when unknown. */
  peakBytes: number | null;
  /** Processes the kernel killed for memory in the worker's control group while the job ran; null when unknown. */
  oomKills: number | null;
}

export type ExecEvent =
  | { kind: "started" }
  /** The working directory was not there: nothing ran. */
  | { kind: "nodir" }
  | { kind: "output"; text: string }
  /** `memory` is there when the worker's script reports it (every script this version sends). */
  | { kind: "exit"; code: number; memory?: JobMemory };

/** How much of what came before the start marker is kept (login banners, or the reason it never started). */
const PREAMBLE_KEEP = 4096;

/**
 * Turns the text of an exec command's stdout into events: the start marker,
 * the job's output (with the exit marker held back until it is complete), the
 * exit code. Anything before the start marker is not the job's (a login
 * banner) and is kept only as `preamble`.
 */
export class ExecStreamParser {
  private state: "pre" | "run" | "done" = "pre";
  private buffer = "";
  /** The stream ended; `finished` stays false unless the job's own end marker was read. */
  private closed = false;
  /** What came before the start marker. */
  preamble = "";
  private readonly startMarker: string;
  private readonly nodirMarker: string;
  private readonly exitMarker: string;

  constructor(token: string) {
    checkedToken(token);
    this.startMarker = `@@cody-${token}-started\n`;
    this.nodirMarker = `@@cody-${token}-nodir\n`;
    this.exitMarker = `\n@@cody-${token}-exit:`;
  }

  get finished(): boolean {
    return this.state === "done";
  }

  feed(text: string): ExecEvent[] {
    const events: ExecEvent[] = [];
    if (this.state === "done" || this.closed || !text) return events;
    this.buffer += text;
    for (;;) {
      if (this.state === "pre") {
        const started = this.buffer.indexOf(this.startMarker);
        const nodir = this.buffer.indexOf(this.nodirMarker);
        const at = started >= 0 && (nodir < 0 || started < nodir) ? started : nodir;
        if (at < 0) {
          if (this.buffer.length > PREAMBLE_KEEP * 4) {
            this.preamble = (this.preamble + this.buffer.slice(0, -PREAMBLE_KEEP)).slice(-PREAMBLE_KEEP);
            this.buffer = this.buffer.slice(-PREAMBLE_KEEP);
          }
          return events;
        }
        const marker = at === started ? this.startMarker : this.nodirMarker;
        this.preamble = (this.preamble + this.buffer.slice(0, at)).slice(-PREAMBLE_KEEP);
        this.buffer = this.buffer.slice(at + marker.length);
        if (at === started) {
          this.state = "run";
          events.push({ kind: "started" });
        } else {
          this.state = "done";
          this.buffer = "";
          events.push({ kind: "nodir" });
          return events;
        }
        continue;
      }
      // run: the output, up to the exit marker
      const at = this.buffer.indexOf(this.exitMarker);
      if (at >= 0) {
        const after = this.buffer.slice(at + this.exitMarker.length);
        const code = /^(\d{1,3})(?::(\d{0,12}):(\d{0,9}))?\n/.exec(after);
        if (code) {
          if (at > 0) events.push({ kind: "output", text: this.buffer.slice(0, at) });
          const exitCode = Number.parseInt(code[1], 10);
          events.push(
            code[2] === undefined
              ? { kind: "exit", code: exitCode }
              : { kind: "exit", code: exitCode, memory: { peakBytes: code[2] ? Number(code[2]) * 1024 : null, oomKills: code[3] ? Number(code[3]) : null } },
          );
          this.state = "done";
          this.buffer = "";
          return events;
        }
        if (!after.includes("\n") && after.length < 32) {
          // the marker is still arriving
          if (at > 0) events.push({ kind: "output", text: this.buffer.slice(0, at) });
          this.buffer = this.buffer.slice(at);
          return events;
        }
        // something that only looks like the marker: it is output
        events.push({ kind: "output", text: this.buffer.slice(0, at + this.exitMarker.length) });
        this.buffer = after;
        continue;
      }
      // Hold back only what could still turn into the marker.
      let hold = 0;
      for (let length = Math.min(this.exitMarker.length - 1, this.buffer.length); length > 0; length -= 1) {
        if (this.buffer.endsWith(this.exitMarker.slice(0, length))) {
          hold = length;
          break;
        }
      }
      if (this.buffer.length > hold) events.push({ kind: "output", text: this.buffer.slice(0, this.buffer.length - hold) });
      this.buffer = this.buffer.slice(this.buffer.length - hold);
      return events;
    }
  }

  /** The stream ended: whatever was held back was output after all. No exit event means the job did not finish. */
  end(): ExecEvent[] {
    const events: ExecEvent[] = [];
    if (this.state === "run" && this.buffer) events.push({ kind: "output", text: this.buffer });
    else if (this.state === "pre") this.preamble = (this.preamble + this.buffer).slice(-PREAMBLE_KEEP);
    this.buffer = "";
    this.closed = true;
    return events;
  }
}
