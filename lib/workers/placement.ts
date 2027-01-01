import { underPressure } from "../machines/memory";
import { formatBytes } from "./format";
import type { Placement, PlacementRequest, Refusal, WorkerCandidate } from "./types";

/**
 * Which worker takes a job. Pure: the scheduler gathers what is known about
 * every worker (its facts, its health, a fresh reading of its load, how many of
 * Cody's jobs already run there) and this function only decides.
 *
 * A worker is eligible when it is a known, healthy worker of the right
 * architecture with the required tools, enough free disk and a free slot, (when
 * it says `onlyWhenIdle`) is quiet right now, and (after the job ran out of
 * memory somewhere) has more memory than that machine. A machine the workers
 * page closed takes nothing, and a machine on call only while the page says it
 * is ready. A worker on this server's own machine competes with every chat,
 * so while that machine is busy it comes last, after a machine on call too.
 * Among those, in this order: one that is not short of memory and did not just
 * run out of it, one with room for the memory the job will need (what running
 * jobs will still take counts as taken), then the one where the job is expected
 * to END first ({@link expectedMs}: how long such a job runs there, stretched
 * by how few cores are free), then an always-on machine, the most free cores (a
 * worker on this server's own machine counts two fewer even while it is calm),
 * the fewest running jobs, the most free memory, then the name, so the same
 * inputs always give the same answer. A machine on call has to win clearly:
 * see {@link ON_CALL_SAVES_MS} and {@link WAKE_SAVES_MS}. Memory only orders
 * the choices: when no worker has what the job needs, or every one is short,
 * the best of them still takes the job, and the answer says why it is a
 * compromise.
 *
 * A machine's `slots` are what it takes whatever it does. Beyond them it takes
 * more while it plainly has room ({@link hasRoomForMore}): a test that waits on
 * an emulator uses half a core, and four of those kept a machine at 12 %.
 *
 * "Busy", "soon" and "none" are different answers: busy means a worker that
 * matches would take the job once something finishes, soon that one would as
 * soon as it answers again or its disk is cleared (both worth waiting for),
 * none that nobody ever could (wrong architecture, missing tools).
 */

/** A worker marked `onlyWhenIdle` takes a job only while its CPU is at or under this. */
export const IDLE_CPU_PERCENT = 25;
/** Free cores a worker on this server's own machine gives up in the ranking. */
export const SAME_HOST_CORES = 2;
/** From this CPU use on, a worker on this server's own machine is the last choice: its jobs would slow every chat. */
export const SAME_HOST_BUSY_PERCENT = 50;
/** A worker with less memory than this available takes no new job. */
export const MIN_FREE_MEM_MB = 512;
/** A worker whose work disk has less free than this (plus the job's copy) takes no new job: builds would fail with no space left. */
export const MIN_FREE_DISK_MB = 3 * 1024;
/** The same for a system disk of its own: without room there nothing starts at all. */
export const MIN_FREE_SYSTEM_MB = 1024;
/** Docker keeps images and containers on the system disk, so a job that asks for `docker` needs more there. */
export const MIN_FREE_SYSTEM_DOCKER_MB = 2 * 1024;

/** A machine with room takes up to this many times its slots. */
export const ROOMY_SLOTS = 2;
/**
 * From these shares of the last minute on (percent) a machine has no room beyond its slots: work waited for a core, or
 * everything for the disks. From a day of Proxmox's readings (2026-12-31): with 6 to 8 cores free 9 minutes of 10 stayed
 * under 15 % on the first, with fewer than 2 free 9 of 10 were over it; 95 % of all minutes were under 11 % on the second.
 */
export const FULL_CPU_WAIT = 15;
export const FULL_IO_WAIT = 15;
/** Memory a job of unknown size is taken to need, MB. */
export const UNKNOWN_NEED_MB = 1024;
/** Cores a job is taken to use: with this many free a machine runs it at full speed. */
export const WANT_CORES = 6;
/** However busy a machine is, a job there is not expected to take longer than this many times its usual. */
export const MAX_SLOWDOWN = 6;
/** What a job nobody has seen the like of is taken to run. */
export const DEFAULT_RUN_MS = 90_000;
/** A machine on call that is up takes a job an always-on worker has room for only when it ends this much sooner. */
export const ON_CALL_SAVES_MS = 30_000;
/** Waking one costs about this long ... */
export const WAKE_COST_MS = 30_000;
/** ... and is worth it, while an always-on worker has room, only when the job still ends this much sooner. */
export const WAKE_SAVES_MS = 60_000;

const ON_CALL_REFUSALS = {
  asleep: "it is asleep",
  waking: "it is still waking up",
  paused: "it stands still for a game",
  no: "it is not available now",
} as const;

/** How busy the CPU is, 0–100: the reading when there is one, else the load average against the core count. */
function busyPercent(candidate: WorkerCandidate): number | null {
  const { facts, load } = candidate;
  if (load?.cpuPercent != null) return load.cpuPercent;
  if (load?.load1 != null && facts) return Math.min(100, (load.load1 / facts.cpus) * 100);
  return null;
}

/**
 * Cores that are idle on the worker, counting jobs Cody started a moment ago
 * (they are not in the reading yet) at one slot's share of the cores each.
 */
export function freeCores(candidate: WorkerCandidate): number {
  const { facts } = candidate;
  if (!facts) return 0;
  const busy = busyPercent(candidate);
  const used = (busy === null ? 0 : (facts.cpus * busy) / 100) + candidate.recentLaunches * (facts.cpus / facts.slots);
  return Math.max(0, facts.cpus - used);
}

/** Memory a job could use on the worker now, MB: what the machine has available, and what is left under the worker's own limit when it has one. Null when unknown. */
export function freeMemoryMB(candidate: WorkerCandidate): number | null {
  const load = candidate.load;
  const available = load?.memAvailMB ?? null;
  const underCap = load?.capMB != null && load.capUsedMB != null ? load.capMB - load.capUsedMB : null;
  if (available === null) return underCap;
  return underCap === null ? available : Math.min(available, underCap);
}

/**
 * Memory a new job can count on, MB: what is free now, and no more than what is
 * left when every job already there has taken what it will need (a build that
 * just started holds a fraction of its peak).
 */
export function spareMemoryMB(candidate: WorkerCandidate): number | null {
  const free = freeMemoryMB(candidate);
  const cap = memoryCapMB(candidate);
  if (!candidate.reservedMB || cap === null) return free;
  const unclaimed = Math.max(0, cap - candidate.reservedMB);
  return free === null ? unclaimed : Math.min(free, unclaimed);
}

/** How long the job is expected to take on the machine from its start, ms. */
export function expectedMs(candidate: WorkerCandidate, request: PlacementRequest): number {
  const free = freeCores(candidate) - (candidate.sameHost ? SAME_HOST_CORES : 0);
  const slowdown = Math.min(MAX_SLOWDOWN, Math.max(1, WANT_CORES / Math.max(0.5, free)));
  return (request.runMs?.(candidate.id) ?? DEFAULT_RUN_MS) * slowdown;
}

/** Expected times this close are the same: a forecast is no better than about a tenth. */
function timeClass(ms: number): number {
  return Math.round(Math.log(Math.max(1, ms)) / Math.log(1.1));
}

/** The most memory a job could ever have on the worker, MB: its own limit when one was read, else its description's. */
export function memoryCapMB(candidate: WorkerCandidate): number | null {
  return candidate.load?.capMB ?? candidate.facts?.memMB ?? null;
}

function megabytes(mb: number): string {
  return formatBytes(mb * 1024 * 1024);
}

/** The command's known need fits in the worker's free memory (an unknown need or unknown free memory fits). */
function fits(candidate: WorkerCandidate, needMB: number | null | undefined): boolean {
  if (!needMB) return true;
  const spare = spareMemoryMB(candidate);
  return spare === null || needMB <= spare;
}

/** Short of memory now, or it ran out of it (or was short) a few minutes ago. */
function strained(candidate: WorkerCandidate): boolean {
  return candidate.cooling !== undefined || underPressure(candidate.load?.pressure);
}

/** On this server's own machine while that is busy: only when nothing else takes the job. */
export function lastResort(candidate: WorkerCandidate): boolean {
  return candidate.sameHost === true && (busyPercent(candidate) ?? 0) >= SAME_HOST_BUSY_PERCENT;
}

/**
 * Whether the machine's last minute was a full one (a quiet second in it is no
 * room). The kernel says how much work waited; the load average only stands in
 * where it does not, because that also counts every process that waits for a
 * moment on a disk: it kept a machine with 10 idle cores closed for half an hour.
 */
function hadFullMinute({ facts, load, recentLaunches }: WorkerCandidate): boolean {
  if (!facts || !load) return true;
  if (load.cpuWait !== undefined && load.ioWait !== undefined) return load.cpuWait >= FULL_CPU_WAIT || load.ioWait >= FULL_IO_WAIT;
  return load.load1 === null || facts.cpus - load.load1 - recentLaunches * (facts.cpus / facts.slots) < WANT_CORES;
}

/**
 * Room for a job beyond the machine's slots: a whole job's worth of idle cores
 * now, a last minute that was not full, and memory for it beside what the
 * running jobs will still take. Never on this server's own machine, where the
 * chats are.
 */
function hasRoomForMore(candidate: WorkerCandidate, request: PlacementRequest): boolean {
  const { facts, load } = candidate;
  if (!facts || !load || load.cpuPercent === null || candidate.sameHost) return false;
  if (candidate.running >= facts.slots * ROOMY_SLOTS || strained(candidate)) return false;
  if (freeCores(candidate) < WANT_CORES || hadFullMinute(candidate)) return false;
  const spare = spareMemoryMB(candidate);
  return spare !== null && spare >= (request.needMB || UNKNOWN_NEED_MB);
}

function refusalFor(candidate: WorkerCandidate, request: PlacementRequest): Refusal | null {
  const { id, label, facts } = candidate;
  const permanent = (why: string): Refusal => ({ id, label, kind: "permanent", why });
  const busy = (why: string): Refusal => ({ id, label, kind: "busy", why });
  const soon = (why: string): Refusal => ({ id, label, kind: "soon", why });

  if (request.excluded.has(id)) return permanent("it already failed this job");
  if (candidate.closed) return permanent("it is closed on the workers page");
  if (candidate.onCall !== undefined && candidate.onCall !== "ready") return permanent(ON_CALL_REFUSALS[candidate.onCall]);
  if (!facts) return permanent(candidate.healthy ? "its description (/etc/cody-worker.json) has not been read yet" : "it did not answer its last check");
  if (request.arch && facts.arch !== request.arch) return permanent(`it is ${facts.arch}, the job needs ${request.arch}`);
  const missing = request.tools.filter((tool) => !facts.tools.includes(tool));
  if (missing.length > 0) return permanent(`it has no ${missing.join(", ")}`);
  if (request.minCapMB != null) {
    const cap = memoryCapMB(candidate);
    if (cap !== null && cap <= request.minCapMB) return permanent(`it has ${megabytes(cap)} of memory, and the job already ran out of memory on a worker with ${megabytes(request.minCapMB)}`);
  }
  if (!candidate.healthy) return soon("it did not answer its last check");
  const disks = [
    { name: "work", free: candidate.diskFreeMB, need: MIN_FREE_DISK_MB + (request.copyMB ?? 0) },
    { name: "system", free: candidate.systemFreeMB, need: request.tools.includes("docker") ? MIN_FREE_SYSTEM_DOCKER_MB : MIN_FREE_SYSTEM_MB },
  ];
  for (const { name, free, need } of disks) {
    if (free === undefined || free >= need) continue;
    const why = `its ${name} disk has only ${megabytes(free)} free (a job needs ${megabytes(need)})`;
    // Running jobs give their space back when they end; with none, the check that found this has started the cleanup (tidy.ts).
    return candidate.running > 0 ? busy(why) : soon(why);
  }
  if (candidate.running >= facts.slots && !hasRoomForMore(candidate, request)) return busy(`all ${facts.slots} of its job slots are in use`);
  if (facts.onlyWhenIdle) {
    const percent = busyPercent(candidate);
    if (percent === null) return busy("it only takes jobs while idle and its load could not be read");
    if (percent > IDLE_CPU_PERCENT) return busy(`it only takes jobs while idle and its CPU is at ${Math.round(percent)}%`);
  }
  const free = candidate.load?.memAvailMB;
  if (free != null && free < MIN_FREE_MEM_MB) return busy(`only ${Math.round(free)} MB of its memory is free`);
  return null;
}

/** An always-on worker that is a good home for the job now: calm, with room for its memory, and not a busy server's own. */
function isSteady(candidate: WorkerCandidate, needMB: number | null | undefined): boolean {
  return candidate.onCall === undefined && !strained(candidate) && fits(candidate, needMB) && !lastResort(candidate);
}

/** Best first. */
function compare(a: WorkerCandidate, b: WorkerCandidate, request: PlacementRequest): number {
  const { needMB } = request;
  // A worker short of memory never beats a calm one, even one with less free than the command needed last time.
  const strain = Number(strained(a)) - Number(strained(b));
  if (strain !== 0) return strain;
  const fit = Number(fits(b, needMB)) - Number(fits(a, needMB));
  if (fit !== 0) return fit;
  const last = Number(lastResort(a)) - Number(lastResort(b));
  if (last !== 0) return last;
  if (needMB && !fits(a, needMB)) {
    // Neither has the room: where the most is left it goes wrong last.
    const room = (spareMemoryMB(b) ?? 0) - (spareMemoryMB(a) ?? 0);
    if (room !== 0) return room;
  }
  const time = timeClass(expectedMs(a, request)) - timeClass(expectedMs(b, request));
  if (time !== 0) return time;
  const onCall = Number(a.onCall !== undefined) - Number(b.onCall !== undefined);
  if (onCall !== 0) return onCall;
  const coresA = freeCores(a) - (a.sameHost ? SAME_HOST_CORES : 0);
  const coresB = freeCores(b) - (b.sameHost ? SAME_HOST_CORES : 0);
  const cores = Math.round(coresB * 10) - Math.round(coresA * 10);
  if (cores !== 0) return cores;
  if (a.running !== b.running) return a.running - b.running;
  const memA = a.load?.memAvailMB ?? a.facts?.memMB ?? 0;
  const memB = b.load?.memAvailMB ?? b.facts?.memMB ?? 0;
  if (memA !== memB) return memB - memA;
  return a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
}

export function place(candidates: readonly WorkerCandidate[], request: PlacementRequest): Placement {
  const open: WorkerCandidate[] = [];
  const refusals: Refusal[] = [];
  for (const candidate of candidates) {
    const refusal = refusalFor(candidate, request);
    if (refusal) refusals.push(refusal);
    else open.push(candidate);
  }
  open.sort((a, b) => compare(a, b, request));
  let best: WorkerCandidate | undefined = open[0];
  const steady = open.find((candidate) => isSteady(candidate, request.needMB));
  if (steady && best?.onCall !== undefined && expectedMs(steady, request) - expectedMs(best, request) < ON_CALL_SAVES_MS) best = steady;
  if (best) {
    const tight = !fits(best, request.needMB);
    const caveats: string[] = [];
    if (tight && request.needMB) {
      const who = open.some((candidate) => fits(candidate, request.needMB)) ? "no worker that was not short of memory" : "no worker";
      caveats.push(`jobs like this one lately needed about ${megabytes(request.needMB)} of memory and ${who} had that much to spare (${best.label} had ${megabytes(spareMemoryMB(best) ?? 0)})`);
    }
    if (strained(best)) {
      caveats.push(`${best.label} ${best.cooling === "oom" ? "ran out of memory a few minutes ago" : "is short of memory"}, and was still the best choice`);
    }
    const chosen = best;
    const other = open.find((candidate) => candidate !== chosen);
    return {
      kind: "placed",
      id: best.id,
      label: best.label,
      freeCores: freeCores(best),
      ...(caveats.length > 0 ? { caveat: caveats.join("; ") } : {}),
      ...(tight ? { tight: true as const } : {}),
      ...(tight && request.needMB && (freeMemoryMB(best) ?? 0) >= request.needMB ? { roomNow: true as const } : {}),
      ...(request.runMs?.(best.id) != null ? { expectedMs: expectedMs(best, request), ...(other ? { next: { label: other.label, expectedMs: expectedMs(other, request) } } : {}) } : {}),
    };
  }
  const some = (kind: Refusal["kind"]) => refusals.some((refusal) => refusal.kind === kind);
  return { kind: some("busy") ? "busy" : some("soon") ? "soon" : "none", refusals };
}

/** Could the machine take the job once it is up: nothing about it rules the job out. */
export function couldTake(candidate: WorkerCandidate, request: PlacementRequest): boolean {
  const { facts } = candidate;
  if (candidate.closed || request.excluded.has(candidate.id)) return false;
  // Never read yet: it may well fit.
  if (!facts) return true;
  if (request.arch && facts.arch !== request.arch) return false;
  if (!request.tools.every((tool) => facts.tools.includes(tool))) return false;
  if (request.minCapMB != null && facts.memMB <= request.minCapMB) return false;
  return !request.needMB || request.needMB <= facts.memMB;
}

/** Only a machine on call could ever take this job: no always-on worker has its tools, architecture and memory. */
export function needsOnCall(candidates: readonly WorkerCandidate[], request: PlacementRequest): boolean {
  return !candidates.some((candidate) => candidate.onCall === undefined && couldTake(candidate, request));
}

/**
 * The machine on call worth waking for this job, or null. While a steady
 * always-on worker has room, only when the job ends much sooner on the sleeping
 * one, waking included (`faster`). Otherwise the workers that could take it now
 * are full, short of memory, or a busy server's own, which it is woken to spare.
 */
export function wakeTarget(candidates: readonly WorkerCandidate[], request: PlacementRequest): { machine: WorkerCandidate; faster: boolean } | null {
  const machine = candidates.find((candidate) => (candidate.onCall === "asleep" || candidate.onCall === "waking") && couldTake(candidate, request));
  if (!machine) return null;
  const open = candidates.filter((candidate) => !refusalFor(candidate, request));
  if (open.some((candidate) => candidate.onCall === "ready" && !strained(candidate) && fits(candidate, request.needMB))) return null;
  const steady = open.filter((candidate) => isSteady(candidate, request.needMB));
  if (steady.length === 0) return { machine, faster: false };
  const soonest = Math.min(...steady.map((candidate) => expectedMs(candidate, request)));
  return soonest - expectedMs(machine, request) - WAKE_COST_MS >= WAKE_SAVES_MS ? { machine, faster: true } : null;
}

/** One line per refusal, for a message to the agent or the person. */
export function describeRefusals(refusals: readonly Refusal[]): string {
  if (refusals.length === 0) return "no machine is switched on as a worker";
  return refusals.map((refusal) => `${refusal.label}: ${refusal.why}`).join("; ");
}
