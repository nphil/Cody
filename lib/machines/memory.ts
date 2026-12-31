/**
 * What Cody learns about the jobs it runs and the machines it runs them on:
 * memory, how long things take, how fast a machine is and where a project was
 * built last. Pure functions over one small ledger (memory-store.ts keeps it on disk). Nothing here calls
 * a model or a machine: the numbers come from a job's exit marker, the worker
 * check, the live meters and this server's own control group.
 *
 * Everything learned is bounded: a command's need is the biggest of its last
 * {@link ESTIMATE_RUNS} runs within {@link ESTIMATE_MAX_AGE_MS}, times
 * {@link ESTIMATE_MARGIN}; a machine that ran out of memory, or was short of
 * it, is only put behind the others for a few minutes. None of it ever stops a
 * job from running somewhere: it only changes the order of the choices.
 */

const MIB = 1024 * 1024;
const HOUR_MS = 3_600_000;

/** A run older than this says nothing about the command any more. */
export const ESTIMATE_MAX_AGE_MS = 14 * 24 * HOUR_MS;
/** The need of a command is the biggest of its last this-many runs. */
export const ESTIMATE_RUNS = 3;
/** ... times this, for the run that needs a little more. */
export const ESTIMATE_MARGIN = 1.2;
/** A machine whose kernel stopped a process for lack of memory goes behind the others for this long. */
export const OOM_COOLDOWN_MS = 5 * 60_000;
/** A machine that was short of memory goes behind the others for this long. */
export const PRESSURE_COOLDOWN_MS = 2 * 60_000;
/** Some task waited on memory for at least this share of the last ten seconds (PSI `some avg10`): the machine is short of memory. */
export const PRESSURE_SOME_PERCENT = 10;
/** This server counts as short of memory from this share of its limit. */
export const CODY_BUSY_FRACTION = 0.85;
/** The recent-events list keeps at most this many, none older than {@link EVENT_MAX_AGE_MS}. */
export const MAX_EVENTS = 50;
export const EVENT_MAX_AGE_MS = 7 * 24 * HOUR_MS;
/** At most this many commands are remembered (the ones run most recently). */
export const MAX_COMMANDS = 500;
/** The job counter covers this long. */
export const JOB_WINDOW_MS = 24 * HOUR_MS;

/** Memory this server keeps for itself and the chats before it runs a job: 2 GiB or a tenth of its limit, whichever is more. */
export function codyReserveBytes(limitBytes: number): number {
  return Math.max(2048 * MIB, Math.round(limitBytes * 0.1));
}

/** A command without the parts that change from run to run (numbers, spacing), so runs of "the same" command share what was learned. */
export function commandShape(command: string): string {
  return command.replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 200);
}

/** What a command's memory need is remembered under: the project and the command's shape. */
export function estimateKey(project: string, command: string): string {
  return `${project}\n${commandShape(command)}`;
}

export interface PeakRecord {
  at: number;
  /** The most memory the run's processes held together. For a run the kernel stopped for lack of memory: at least the limit it ran into. */
  bytes: number;
  machine: string;
  oom: boolean;
}

export interface DurationRecord {
  at: number;
  ms: number;
  /** Where it ran (a machine id, or `local`); absent in what an older version wrote. */
  machine?: string;
  /** The project had been built there before, so the run found its caches. */
  warm?: boolean;
}

/** One run remembered under its kind of work ({@link JobIdentity}): what a command nobody has run before is judged by. */
export interface KindRecord {
  at: number;
  /** Null when it did not succeed (how long it took says nothing then). */
  ms: number | null;
  /** Null when it was not read. */
  bytes: number | null;
  machine: string;
  warm: boolean;
}

/**
 * What a job is, for looking up runs like it: the same command in the same
 * project first, then the same kind of work ("Rust tests", "ios-check") in the
 * same project, then that kind anywhere. Agents rarely write a command twice.
 */
export interface JobIdentity {
  /** {@link estimateKey}. */
  key: string;
  project: string;
  kind: string;
}

/** What a ledger of version 1 said, times this, is about what the kernel counts: 0.4 for Swift builds, 0.9 for emulators. New runs replace it. */
const OLD_MEASURE = 0.6;
/** Runs remembered per kind of work, and how many kinds. */
export const KIND_RUNS = 12;
export const MAX_KINDS = 400;
/** A machine has a project's caches for this long after a run there (a worker clears what is untouched for two weeks, sooner on a full disk). */
export const WARM_MS = 7 * 24 * HOUR_MS;
export const MAX_WARM_PROJECTS = 300;
/** How much longer a build takes where the project was never built, until runs of it say better; other work hardly cares. */
export const COLD_BUILD = 1.8;
export const COLD_OTHER = 1.1;
const BUILDS = /rust|cargo|gradle|swift|ios|xcode|\bzig|\bmake|ninja|build|compile/i;
/** The small fixed task ({@link MemoryLedger.speeds}) counts as much as this many comparisons of real work ({@link timesAsLong}). */
export const SPEED_PRIOR = 6;
/** Work that took less than this on both machines says nothing about their speed. */
const SPEED_MIN_MS = 15_000;
/** No machine is taken to need more than this many times as long as another. */
const SPEED_MAX = 6;
/** Two runs further apart than this many times did not do the same work: one of them broke off. */
const SAME_WORK = 20;

/** A command usually takes the median of its last successful runs, this many of them. */
export const DURATION_RUNS = 5;

export type CooldownReason = "oom" | "pressure";

export interface Cooldown {
  until: number;
  why: CooldownReason;
}

export type MemoryEventKind = "oom" | "pressure" | "high";

/**
 * What an event says, as figures the Machines panel puts into the reader's
 * language; `text` keeps the same in English for the log (and for an event
 * saved without figures).
 */
export type MemoryEventDetail =
  /** The kernel stopped `count` processes in Cody's own container. */
  | { what: "killed"; count: number; usedBytes: number; limitBytes: number }
  /** Cody's own memory crossed the alert line; `biggest` names its largest processes ("node 2.1 GB"). */
  | { what: "high"; usedBytes: number; limitBytes: number; biggest: string[] }
  /** Cody ended a chat's command because its own memory was nearly gone. */
  | { what: "stopped"; command: string; bytes: number; usedBytes: number; limitBytes: number }
  /** A worker goes behind the others for `minutes` (the event's kind says why). */
  | { what: "cooldown"; minutes: number }
  /** A job's command ran out of memory there: the machine's memory, and what the command held at the last reading, when known. */
  | { what: "job"; capBytes: number | null; peakBytes: number | null };

/** One line of the recent memory events the Machines panel lists. */
export interface MemoryEvent {
  at: number;
  /** A machine id, or `local` for this server. */
  machine: string;
  kind: MemoryEventKind;
  /** Plain words, ready to show. */
  text: string;
  detail?: MemoryEventDetail;
}

/** `GET /api/machines/memory`: what the Machines panel lists under each machine. */
export interface MemoryOverview {
  /** The last week's, newest first. */
  events: MemoryEvent[];
  /** Jobs started in the last 24 hours, per place (a machine id, or `local`). */
  jobs24h: Record<string, number>;
}

export interface MemoryLedger {
  /** 2: a run's memory without the program files its processes share; a file of version 1 counted those once for each of them. */
  version: 2;
  /** Recent runs of each command ({@link estimateKey}), newest last. */
  peaks: Record<string, PeakRecord[]>;
  /** How long each command's last successful runs took, newest last: how long it usually takes. */
  durations: Record<string, DurationRecord[]>;
  /** Recent runs per kind of work: `<project>\n<kind>` and `*\n<kind>`, newest last. */
  kinds: Record<string, KindRecord[]>;
  /** When each project last ran on each machine. */
  warm: Record<string, Record<string, number>>;
  /** The processor time a fixed small task takes on each machine, ms: less is faster (facts.ts measures it). */
  speeds: Record<string, number>;
  /** Machines put behind the others for now. */
  cooldowns: Record<string, Cooldown>;
  /** Newest last. */
  events: MemoryEvent[];
  /** Runs started, per hour (epoch hour) and place (a machine id, or `local`). */
  jobs: Record<string, Record<string, number>>;
  /** The last out-of-memory count read from each machine, with the boot it belongs to, so only new ones count. */
  seen: Record<string, { boot: string; oom: number }>;
}

export function emptyLedger(): MemoryLedger {
  return { version: 2, peaks: {}, durations: {}, kinds: {}, warm: {}, speeds: {}, cooldowns: {}, events: [], jobs: {}, seen: {} };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const EVENT_KINDS: readonly string[] = ["oom", "pressure", "high"];
const bytesOrNull = (value: unknown): value is number | null => value === null || count(value);

/** An event's figures as saved, or undefined when they are not a known shape (the event then shows its `text`). */
function checkDetail(raw: unknown): MemoryEventDetail | undefined {
  if (!isObject(raw)) return undefined;
  if (raw.what === "killed" && count(raw.count) && count(raw.usedBytes) && count(raw.limitBytes)) {
    return { what: "killed", count: raw.count, usedBytes: raw.usedBytes, limitBytes: raw.limitBytes };
  }
  if (raw.what === "high" && count(raw.usedBytes) && count(raw.limitBytes) && Array.isArray(raw.biggest) && raw.biggest.every((entry) => typeof entry === "string")) {
    return { what: "high", usedBytes: raw.usedBytes, limitBytes: raw.limitBytes, biggest: raw.biggest as string[] };
  }
  if (raw.what === "stopped" && typeof raw.command === "string" && count(raw.bytes) && count(raw.usedBytes) && count(raw.limitBytes)) {
    return { what: "stopped", command: raw.command, bytes: raw.bytes, usedBytes: raw.usedBytes, limitBytes: raw.limitBytes };
  }
  if (raw.what === "cooldown" && count(raw.minutes)) return { what: "cooldown", minutes: raw.minutes };
  if (raw.what === "job" && bytesOrNull(raw.capBytes) && bytesOrNull(raw.peakBytes)) return { what: "job", capBytes: raw.capBytes, peakBytes: raw.peakBytes };
  return undefined;
}

/**
 * The ledger as read from disk, or null when it is not one at all (it is then
 * started afresh). Entries that are malformed are dropped one by one: a bad
 * line never costs the rest.
 */
export function checkLedger(raw: unknown): MemoryLedger | null {
  if (!isObject(raw) || (raw.version !== 1 && raw.version !== 2)) return null;
  const measured = raw.version === 1 ? OLD_MEASURE : 1;
  const ledger = emptyLedger();
  if (isObject(raw.peaks)) {
    for (const [key, runs] of Object.entries(raw.peaks)) {
      if (!Array.isArray(runs)) continue;
      const good = runs.filter(
        (run): run is PeakRecord => isObject(run) && count(run.at) && count(run.bytes) && typeof run.machine === "string" && typeof run.oom === "boolean",
      );
      if (good.length > 0) ledger.peaks[key] = good.map(({ at, bytes, machine, oom }) => ({ at, bytes: oom ? bytes : Math.round(bytes * measured), machine, oom }));
    }
  }
  if (isObject(raw.durations)) {
    for (const [key, runs] of Object.entries(raw.durations)) {
      if (!Array.isArray(runs)) continue;
      const good = runs.filter((run): run is DurationRecord => isObject(run) && count(run.at) && count(run.ms));
      if (good.length > 0) {
        ledger.durations[key] = good.map(({ at, ms, machine, warm }) => ({ at, ms, ...(typeof machine === "string" ? { machine } : {}), ...(typeof warm === "boolean" ? { warm } : {}) }));
      }
    }
  }
  if (isObject(raw.kinds)) {
    for (const [key, runs] of Object.entries(raw.kinds)) {
      if (!Array.isArray(runs)) continue;
      const good = runs.filter(
        (run): run is KindRecord => isObject(run) && count(run.at) && bytesOrNull(run.ms) && bytesOrNull(run.bytes) && typeof run.machine === "string" && typeof run.warm === "boolean",
      );
      if (good.length > 0) ledger.kinds[key] = good.map(({ at, ms, bytes, machine, warm }) => ({ at, ms, bytes: bytes === null ? null : Math.round(bytes * measured), machine, warm }));
    }
  }
  if (isObject(raw.warm)) {
    for (const [project, places] of Object.entries(raw.warm)) {
      if (!isObject(places)) continue;
      const kept: Record<string, number> = {};
      for (const [place, at] of Object.entries(places)) if (count(at)) kept[place] = at;
      ledger.warm[project] = kept;
    }
  }
  if (isObject(raw.speeds)) {
    for (const [machine, ms] of Object.entries(raw.speeds)) if (count(ms) && ms > 0) ledger.speeds[machine] = ms;
  }
  if (isObject(raw.cooldowns)) {
    for (const [machine, cooldown] of Object.entries(raw.cooldowns)) {
      if (isObject(cooldown) && count(cooldown.until) && (cooldown.why === "oom" || cooldown.why === "pressure")) {
        ledger.cooldowns[machine] = { until: cooldown.until, why: cooldown.why };
      }
    }
  }
  if (Array.isArray(raw.events)) {
    for (const event of raw.events) {
      if (isObject(event) && count(event.at) && typeof event.machine === "string" && typeof event.kind === "string" && EVENT_KINDS.includes(event.kind) && typeof event.text === "string") {
        const detail = checkDetail(event.detail);
        ledger.events.push({ at: event.at, machine: event.machine, kind: event.kind as MemoryEventKind, text: event.text, ...(detail ? { detail } : {}) });
      }
    }
  }
  if (isObject(raw.jobs)) {
    for (const [hour, places] of Object.entries(raw.jobs)) {
      if (!/^\d+$/.test(hour) || !isObject(places)) continue;
      const kept: Record<string, number> = {};
      for (const [place, runs] of Object.entries(places)) if (count(runs)) kept[place] = runs;
      ledger.jobs[hour] = kept;
    }
  }
  if (isObject(raw.seen)) {
    for (const [machine, seen] of Object.entries(raw.seen)) {
      if (isObject(seen) && typeof seen.boot === "string" && count(seen.oom)) ledger.seen[machine] = { boot: seen.boot, oom: seen.oom };
    }
  }
  return ledger;
}

/** Forget what is too old to matter; keeps the ledger small. */
export function pruneLedger(ledger: MemoryLedger, now: number): void {
  const recent: Array<[string, PeakRecord[]]> = [];
  for (const [key, runs] of Object.entries(ledger.peaks)) {
    const kept = runs.filter((run) => now - run.at < ESTIMATE_MAX_AGE_MS).slice(-ESTIMATE_RUNS);
    if (kept.length > 0) recent.push([key, kept]);
  }
  recent.sort((a, b) => (b[1].at(-1)?.at ?? 0) - (a[1].at(-1)?.at ?? 0));
  ledger.peaks = Object.fromEntries(recent.slice(0, MAX_COMMANDS));
  const timed: Array<[string, DurationRecord[]]> = [];
  for (const [key, runs] of Object.entries(ledger.durations)) {
    const kept = runs.filter((run) => now - run.at < ESTIMATE_MAX_AGE_MS).slice(-DURATION_RUNS);
    if (kept.length > 0) timed.push([key, kept]);
  }
  timed.sort((a, b) => (b[1].at(-1)?.at ?? 0) - (a[1].at(-1)?.at ?? 0));
  ledger.durations = Object.fromEntries(timed.slice(0, MAX_COMMANDS));
  const kinds: Array<[string, KindRecord[]]> = [];
  for (const [key, runs] of Object.entries(ledger.kinds)) {
    const kept = runs.filter((run) => now - run.at < ESTIMATE_MAX_AGE_MS).slice(-KIND_RUNS);
    if (kept.length > 0) kinds.push([key, kept]);
  }
  kinds.sort((a, b) => (b[1].at(-1)?.at ?? 0) - (a[1].at(-1)?.at ?? 0));
  ledger.kinds = Object.fromEntries(kinds.slice(0, MAX_KINDS));
  const warm: Array<[string, Record<string, number>, number]> = [];
  for (const [project, places] of Object.entries(ledger.warm)) {
    const kept = Object.entries(places).filter(([, at]) => now - at < WARM_MS);
    if (kept.length > 0) warm.push([project, Object.fromEntries(kept), Math.max(...kept.map(([, at]) => at))]);
  }
  warm.sort((a, b) => b[2] - a[2]);
  ledger.warm = Object.fromEntries(warm.slice(0, MAX_WARM_PROJECTS).map(([project, places]) => [project, places]));
  for (const [machine, cooldown] of Object.entries(ledger.cooldowns)) if (cooldown.until <= now) delete ledger.cooldowns[machine];
  ledger.events = ledger.events.filter((event) => now - event.at < EVENT_MAX_AGE_MS).slice(-MAX_EVENTS);
  const firstHour = Math.floor((now - JOB_WINDOW_MS) / HOUR_MS);
  for (const hour of Object.keys(ledger.jobs)) if (Number(hour) <= firstHour) delete ledger.jobs[hour];
}

/** How long a command usually takes, ms: the median of its last successful runs; null when it has not succeeded lately. */
export function usualDurationMs(ledger: MemoryLedger, key: string, now: number): number | null {
  const runs = (ledger.durations[key] ?? []).filter((run) => now - run.at < ESTIMATE_MAX_AGE_MS).slice(-DURATION_RUNS);
  if (runs.length === 0) return null;
  return Math.round(median(runs.map((run) => run.ms)));
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The two places a run is remembered under its kind: in its project, and anywhere. */
function kindKeys(job: JobIdentity): [string, string] {
  return [`${job.project}\n${job.kind}`, `*\n${job.kind}`];
}

function kindRuns(ledger: MemoryLedger, key: string, now: number): KindRecord[] {
  return (ledger.kinds[key] ?? []).filter((run) => now - run.at < ESTIMATE_MAX_AGE_MS).slice(-KIND_RUNS);
}

/** Does the machine still have what an earlier run of the project left there? */
export function isWarm(ledger: MemoryLedger, project: string, machine: string, now: number): boolean {
  const at = ledger.warm[project]?.[machine];
  return at !== undefined && now - at < WARM_MS;
}

/** The runs that took a known time: of the very command, of its kind in the project, and of its kind anywhere. */
function timedRuns(ledger: MemoryLedger, job: JobIdentity, now: number): [DurationRecord[], DurationRecord[], DurationRecord[]] {
  const exact = (ledger.durations[job.key] ?? []).filter((run) => now - run.at < ESTIMATE_MAX_AGE_MS).slice(-DURATION_RUNS);
  const [inProject, anywhere] = kindKeys(job);
  const timed = (key: string) => kindRuns(ledger, key, now).filter((run): run is KindRecord & { ms: number } => run.ms !== null);
  return [exact, timed(inProject), timed(anywhere)];
}

/** What {@link timesAsLong} worked out, for as long as the ledger's runs stay as they are. */
const ratios = new WeakMap<MemoryLedger, Map<string, number>>();

/**
 * How many times as long the same work takes on `machine` as on `other`. Real
 * work says it best: everything in the ledger that ran on both. The small fixed
 * task called the gaming PC 1.2 times as fast as the others, which was 3.3 times
 * as fast in 30 real comparisons (2026-12-28), so it only counts until there are
 * enough of them.
 */
export function timesAsLong(ledger: MemoryLedger, machine: string, other: string): number {
  if (machine === other) return 1;
  let known = ratios.get(ledger);
  if (!known) ratios.set(ledger, (known = new Map()));
  const name = `${machine}\n${other}`;
  const before = known.get(name);
  if (before !== undefined) return before;

  const compared: number[] = [];
  for (const runs of [ledger.durations, ledger.kinds]) {
    for (const [key, list] of Object.entries<ReadonlyArray<DurationRecord | KindRecord>>(runs)) {
      // Work of one kind from all projects together compares different work.
      if (key.startsWith("*\n")) continue;
      const cold = BUILDS.test(key.slice(key.indexOf("\n") + 1)) ? COLD_BUILD : COLD_OTHER;
      const typical = (place: string): number | null => {
        const times = list.flatMap((run) => (run.machine === place && run.ms ? [run.warm === false ? run.ms / cold : run.ms] : []));
        return times.length > 0 ? median(times) : null;
      };
      const here = typical(machine);
      const there = typical(other);
      if (here === null || there === null || Math.max(here, there) < SPEED_MIN_MS) continue;
      const times = here / there;
      if (times <= SAME_WORK && times >= 1 / SAME_WORK) compared.push(Math.log(times));
    }
  }
  const speeds = Object.values(ledger.speeds);
  const speed = (id: string) => ledger.speeds[id] ?? (speeds.length > 0 ? median(speeds) : 1);
  const measured = Math.log(speed(machine) / speed(other));
  const learned = compared.length > 0 ? (compared.length * median(compared) + SPEED_PRIOR * measured) / (compared.length + SPEED_PRIOR) : measured;
  const ratio = Math.min(SPEED_MAX, Math.max(1 / SPEED_MAX, Math.exp(learned)));
  known.set(name, ratio);
  return ratio;
}

/** The processor time the fixed small task took on a machine, ms. */
export function recordSpeed(ledger: MemoryLedger, machine: string, ms: number): void {
  ledger.speeds[machine] = ms;
  ratios.delete(ledger);
}

/**
 * How long a run would have taken on `machine`: one from elsewhere is converted
 * with how fast the two machines are, and one that found the project's caches
 * (or not) with what a cold start costs that kind of work.
 */
function convertTo(ledger: MemoryLedger, job: JobIdentity, machine: string, now: number): (run: DurationRecord) => number {
  const warm = isWarm(ledger, job.project, machine, now);
  const cold = BUILDS.test(job.kind) ? COLD_BUILD : COLD_OTHER;
  return (run) => {
    const converted = run.machine === undefined ? run.ms : run.ms * timesAsLong(ledger, machine, run.machine);
    return run.warm === undefined || run.warm === warm ? converted : warm ? converted / cold : converted * cold;
  };
}

/**
 * How long the job would run on one machine with enough free cores, ms, from
 * the closest runs like it ({@link convertTo}); null when there is none.
 *
 * Every machine is judged by the same runs, wherever they were. Runs of one kind
 * of work differ widely (typically by 2.2 times), so judging each machine by its
 * own few chose between them almost by chance: one broken run of 5 seconds sent
 * a training of 38 minutes to the slowest machine, while the PC, which needs a
 * third of that, was free (2026-12-28).
 */
export function forecastMs(ledger: MemoryLedger, job: JobIdentity, machine: string, now: number): number | null {
  const runs = timedRuns(ledger, job, now).find((list) => list.length > 0);
  if (!runs) return null;
  return Math.round(median(runs.map(convertTo(ledger, job, machine, now))));
}

/**
 * What is usual for such a job on one machine: its forecast, and the longest of
 * the runs like it in the project (anywhere, when the project has none). Work
 * of one kind varies widely, so a job is overdue only beyond both.
 */
export function usualRun(ledger: MemoryLedger, job: JobIdentity, machine: string, now: number): { typicalMs: number; longestMs: number } | null {
  const typicalMs = forecastMs(ledger, job, machine, now);
  if (typicalMs === null) return null;
  const [exact, inProject, anywhere] = timedRuns(ledger, job, now);
  const alike = [...exact, ...inProject];
  return { typicalMs, longestMs: Math.round(Math.max(typicalMs, ...(alike.length > 0 ? alike : anywhere).map(convertTo(ledger, job, machine, now)))) };
}

/**
 * Memory the job will need, bytes; null when nothing like it ran lately. A
 * command seen often enough is judged by its own last runs. Before that the most
 * such work took in the project counts too: the same build is a quick, small one
 * or a full one by what is cached, and taking a full one for small puts two on a
 * machine that holds one. Work new to the project is judged by nearly the most it
 * took anywhere (one odd run aside).
 */
export function forecastBytes(ledger: MemoryLedger, job: JobIdentity, now: number): number | null {
  const exact = estimateBytes(ledger, job.key, now);
  const seen = (ledger.peaks[job.key] ?? []).filter((run) => now - run.at < ESTIMATE_MAX_AGE_MS).length;
  if (exact !== null && seen >= ESTIMATE_RUNS) return exact;
  const [inProject, anywhere] = kindKeys(job);
  const sizes = (key: string) => kindRuns(ledger, key, now).flatMap((run) => (run.bytes !== null ? [run.bytes] : [])).sort((x, y) => x - y);
  const here = sizes(inProject);
  if (exact !== null || here.length > 0) return Math.max(exact ?? 0, here.at(-1) ?? 0);
  const all = sizes(anywhere);
  return all.length > 0 ? all[Math.ceil(all.length * 0.9) - 1] : null;
}

/** Remember a run that ended by itself under its kind, and that the machine now has the project's caches. */
export function recordKind(ledger: MemoryLedger, job: JobIdentity, run: { at: number; ms: number | null; bytes: number | null; machine: string }): void {
  const record: KindRecord = { ...run, warm: isWarm(ledger, job.project, run.machine, run.at) };
  for (const key of kindKeys(job)) ledger.kinds[key] = [...(ledger.kinds[key] ?? []), record].slice(-KIND_RUNS);
  if (run.ms !== null) ledger.durations[job.key] = [...(ledger.durations[job.key] ?? []), { at: run.at, ms: run.ms, machine: run.machine, warm: record.warm }].slice(-DURATION_RUNS);
  (ledger.warm[job.project] ??= {})[run.machine] = run.at;
  ratios.delete(ledger);
}

/** What a command needed lately, with the margin, in bytes; null when it has not run lately (unknown: anything will do). */
export function estimateBytes(ledger: MemoryLedger, key: string, now: number): number | null {
  const runs = (ledger.peaks[key] ?? []).filter((run) => now - run.at < ESTIMATE_MAX_AGE_MS).slice(-ESTIMATE_RUNS);
  if (runs.length === 0) return null;
  return Math.round(Math.max(...runs.map((run) => run.bytes)) * ESTIMATE_MARGIN);
}

/** Remember one run. A run stopped for lack of memory counts as needing at least `capBytes`, the limit it ran into. */
export function recordPeak(ledger: MemoryLedger, key: string, run: { at: number; bytes: number | null; machine: string; oom: boolean; capBytes?: number | null }): void {
  const bytes = Math.max(run.bytes ?? 0, run.oom ? (run.capBytes ?? 0) : 0);
  if (!(bytes > 0)) return;
  const runs = ledger.peaks[key] ?? [];
  runs.push({ at: run.at, bytes, machine: run.machine, oom: run.oom });
  ledger.peaks[key] = runs.slice(-ESTIMATE_RUNS);
}

/** Put a machine behind the others for a while. True when this starts (or worsens) a cool-down, false when one already covers it. */
export function startCooldown(ledger: MemoryLedger, machine: string, why: CooldownReason, now: number): boolean {
  const until = now + (why === "oom" ? OOM_COOLDOWN_MS : PRESSURE_COOLDOWN_MS);
  const current = ledger.cooldowns[machine];
  const active = current && current.until > now ? current : null;
  if (active && (active.why === "oom" || why === "pressure")) {
    if (until > active.until && active.why === why) active.until = until;
    return false;
  }
  ledger.cooldowns[machine] = { until, why };
  return true;
}

export function coolingDown(ledger: MemoryLedger, machine: string, now: number): Cooldown | null {
  const cooldown = ledger.cooldowns[machine];
  return cooldown && cooldown.until > now ? cooldown : null;
}

export function recordEvent(ledger: MemoryLedger, event: MemoryEvent): void {
  ledger.events.push(event);
  if (ledger.events.length > MAX_EVENTS) ledger.events.splice(0, ledger.events.length - MAX_EVENTS);
}

/** A run started on `place` (a machine id, or `local`). */
export function countJob(ledger: MemoryLedger, place: string, now: number): void {
  const hour = String(Math.floor(now / HOUR_MS));
  const places = (ledger.jobs[hour] ??= {});
  places[place] = (places[place] ?? 0) + 1;
}

/** Runs started in the last 24 hours, per place. */
export function jobsLast24h(ledger: MemoryLedger, now: number): Record<string, number> {
  const firstHour = Math.floor((now - JOB_WINDOW_MS) / HOUR_MS);
  const totals: Record<string, number> = {};
  for (const [hour, places] of Object.entries(ledger.jobs)) {
    if (Number(hour) <= firstHour) continue;
    for (const [place, runs] of Object.entries(places)) totals[place] = (totals[place] ?? 0) + runs;
  }
  return totals;
}

/**
 * A machine's out-of-memory count as read now. True when it went up since the
 * last reading of the same boot; a first reading, or one after a reboot, only
 * sets the baseline.
 */
export function noteOomCount(ledger: MemoryLedger, machine: string, boot: string, oom: number): boolean {
  const seen = ledger.seen[machine];
  ledger.seen[machine] = { boot, oom };
  return Boolean(seen && seen.boot === boot && oom > seen.oom);
}

/** The `oom_kill` count of a cgroup v2 `memory.events` file; null when it has none. */
export function parseOomKills(text: string): number | null {
  const match = /^oom_kill (\d+)$/m.exec(text);
  return match ? Number(match[1]) : null;
}

/** `some avg10` of a pressure file (`/proc/pressure/memory`, a cgroup's `memory.pressure`), in percent; null when it has none. */
export function parsePressure(text: string): number | null {
  const match = /^some avg10=(\d+(?:\.\d+)?)\b/m.exec(text);
  return match ? Number(match[1]) : null;
}

/** The job failed and the kernel stopped a process for lack of memory while it ran. */
export function killedForMemory(code: number | null, memory: { oomKills: number | null } | null | undefined): boolean {
  return code !== 0 && (memory?.oomKills ?? 0) > 0;
}

/** A machine is short of memory: something waited on it for at least {@link PRESSURE_SOME_PERCENT} of the last ten seconds. */
export function underPressure(pressure: number | null | undefined): boolean {
  return pressure != null && pressure >= PRESSURE_SOME_PERCENT;
}

/** This server's memory, as `memory-watch.ts` reads it. */
export interface LocalMemory {
  /** In use, caches the kernel can drop already taken off. */
  usedBytes: number;
  /** The control group's limit (the lower of `memory.max` and `memory.high`), or the machine's memory when it has none. */
  limitBytes: number;
  /** PSI `some avg10` of the control group, percent; null when unknown. */
  pressure: number | null;
  /** Processes the kernel killed for memory in the control group so far; null when unknown. */
  oomKills: number | null;
  /** The kernel's boot id: the same for every container on this machine. */
  bootId: string | null;
}

/** Bytes as GB with one decimal, for the plain-words lines here. */
export function gigabytes(bytes: number): string {
  return (bytes / (1024 * MIB)).toFixed(1);
}

/** Memory a job may use on this server now, MB, keeping {@link codyReserveBytes} for Cody and its chats; null when unknown. */
export function localSpareMB(memory: LocalMemory | null): number | null {
  if (!memory) return null;
  return Math.max(0, Math.floor((memory.limitBytes - memory.usedBytes - codyReserveBytes(memory.limitBytes)) / MIB));
}

/** Why this server is short of memory now, in plain words; null when it is not (or nobody can tell). */
export function localStrain(memory: LocalMemory | null): string | null {
  if (!memory) return null;
  const share = memory.usedBytes / memory.limitBytes;
  const waiting = underPressure(memory.pressure);
  if (share < CODY_BUSY_FRACTION && !waiting) return null;
  return `this server is using ${gigabytes(memory.usedBytes)} of its ${gigabytes(memory.limitBytes)} GB of memory (${Math.round(share * 100)}%)${waiting ? " and is waiting on memory" : ""}`;
}
