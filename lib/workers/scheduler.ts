import { gigabytes, localSpareMB, localStrain, type LocalMemory } from "../machines/memory";
import type { WorkerArch } from "../machines/types";
import type { PageBoard } from "./page-board";
import { couldTake, describeRefusals, lastResort, needsOnCall, place, UNKNOWN_NEED_MB, wakeTarget } from "./placement";
import type { PlacementRequest, ProbeOutcome, Refusal, WorkerCandidate, WorkerLoad, WorkerMachine } from "./types";

/**
 * Who gets which worker, and when. A job asks for a worker ({@link
 * WorkerScheduler.acquire}) and is answered with one of four things: a worker
 * (a lease it gives back when done), "run it here" (nothing could take it and
 * the caller allowed that), "refused" (nothing ever could, or the wait ran
 * out), or "aborted".
 *
 * One dispatcher decides for everybody: a freed slot goes to the oldest job that
 * can use it, except that chats take turns (a chat with jobs running or waiting
 * ahead steps back behind one with none, for at most {@link FAIR_WAIT_MS}). It looks at
 * the workers again whenever something changes (a lease ends, a job arrives)
 * and every few seconds while a job waits, because a worker that is only used
 * while idle can open up with nothing of Cody's finishing.
 *
 * What it knows about a worker comes from three places, newest wins: the live
 * meters (when someone has the Machines list open), a probe over ssh
 * (cached for a few seconds, and dropped when one of Cody's jobs ends there),
 * and Cody's own count of jobs it has running. Memory adds two things: a
 * worker that just ran out of memory (or is short of it) goes behind the
 * others for a few minutes, and a job that may run here waits up to
 * {@link LOCAL_WAIT_MS} for a worker while this server itself is short of
 * memory, then runs here anyway.
 *
 * Running here is rationed, because a worker beside Cody shares its host and
 * the host froze once under a pile of local builds: at most
 * {@link LOCAL_JOBS_MAX} jobs run here at once (a local grant is a lease the
 * caller gives back), and while the kernel reports pressure (lib/machines/psi.ts:
 * memory or disk waits) a job waits up to {@link LOCAL_PRESSURE_WAIT_MS} for a
 * worker or for the server to calm down, and meanwhile only one job runs here.
 * All of it is injected, so the rules can be tested without a network or a clock.
 *
 * A machine on call (lib/workers/page-board.ts) is never looked at unless the
 * workers page says it is ready. When no worker takes a job now with the memory
 * it needs, and the command usually runs a while (or is new), or when the job
 * would end much sooner there, the machine is
 * asked for: the job waits up to {@link WAKE_WAIT_MS} for the page to say ready,
 * then goes on as it would have without it. A free worker meanwhile takes it.
 *
 * Memory is promised, not only read: every job Cody has on a worker counts with
 * what it will need at its peak. A job that fits nowhere for now, but will once
 * something ends, waits for that ({@link TIGHT_WAIT_MS}, {@link TIGHT_MAX_WAIT_MS})
 * instead of being started where it would run out of memory.
 *
 * A busy server is the last choice also for the worker beside Cody: a job waits
 * up to {@link HOST_BUSY_WAIT_MS} for a place on another machine that is full now
 * (a short one {@link SHORT_WAIT_MS}). And it runs one job at a time while it is
 * busy, here and on that worker together: side by side they only slow each other
 * down. The next one waits up to {@link HOST_SHARE_WAIT_MS}, never until refused.
 *
 * A machine that missed one check is not gone: 47 jobs of one week were refused
 * because the only machine with their tools had, most of them minutes before it
 * answered again. A job only such a machine could take waits
 * {@link AWAY_WAIT_MS} for it; the look every 30 seconds goes on meanwhile.
 */

/** At most this many jobs wait at once; the next one is told to try later. */
export const MAX_QUEUE = 16;
/** A job gives up waiting after this long. */
export const MAX_WAIT_MS = 30 * 60_000;
/** A job that only a machine out of reach (or one whose disk is being cleared) could take waits this long for it. */
export const AWAY_WAIT_MS = 10 * 60_000;
/** While anything waits, the workers are looked at again this often. */
export const TICK_MS = 5_000;
/** A probe answers for this long. */
export const PROBE_TTL_MS = 15_000;
/** A probe that failed answers for this long (so a dead machine is not asked for every job). */
export const FAILED_PROBE_TTL_MS = 30_000;
/** A live meter reading is trusted for this long. */
export const METER_FRESH_MS = 6_000;
/** What only a probe reads (free disk space, how full the last minute was) is re-read when older than this. */
export const DISK_TTL_MS = 60_000;
/** A job Cody started this recently is not in any reading yet. */
export const RECENT_LAUNCH_MS = 15_000;
/** A job whose memory does not fit beside what running jobs will still take waits this long for one to end; then what is free right now decides ... */
export const TIGHT_WAIT_MS = 4 * 60_000;
/** ... and after this long it starts wherever the most is left. */
export const TIGHT_MAX_WAIT_MS = 25 * 60_000;
/** While this server's own machine is busy, a job waits at most this long for another one before it runs here or on the worker beside Cody. */
export const HOST_BUSY_WAIT_MS = 5 * 60_000;
/** ... but one known to run for no longer than {@link SHORT_RUN_MS} only this long: it is over before it could slow anybody, and 5 minutes for 15 seconds of work were the rule on a full day. */
export const SHORT_WAIT_MS = 30_000;
/** While this server's own machine is busy and already runs a job, the next one for it waits at most this long (a short one {@link SHORT_WAIT_MS}). */
export const HOST_SHARE_WAIT_MS = 10 * 60_000;
export const SHORT_RUN_MS = 60_000;
/** A job that has waited this long no longer steps back for other chats. */
export const FAIR_WAIT_MS = 5 * 60_000;
/** A machine on call that did not come up is not asked again for this long just because it is faster. */
export const WAKE_RETRY_MS = 15 * 60_000;
/** A job that could run here waits at most this long for a worker while this server is short of memory. */
export const LOCAL_WAIT_MS = 60_000;
/** The most jobs that run on this server at once. */
export const LOCAL_JOBS_MAX = 2;
/** A job that could run here waits at most this long for a worker, or for the server to stop struggling (memory or disk waits), before it runs here anyway. */
export const LOCAL_PRESSURE_WAIT_MS = 5 * 60_000;
/** A machine on call asked for gets this long to come up. */
export const WAKE_WAIT_MS = 90_000;
/** A command that usually takes less than this is not worth waking a machine for. */
export const WAKE_MIN_USUAL_MS = 3 * 60_000;

export interface SchedulerClock {
  now(): number;
  /** Run `run` once after `ms`; the returned function cancels it. */
  after(ms: number, run: () => void): () => void;
}

export const REAL_CLOCK: SchedulerClock = {
  now: () => Date.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/** What the scheduler learns and reads about memory (memory-store.ts and memory-watch.ts in the server). */
export interface SchedulerMemory {
  /** A fresh reading of a worker: notices it running short, or out, of memory. */
  noteLoad(machine: WorkerMachine, load: WorkerLoad, now: number): void;
  /** The cool-down a worker is in, if any. */
  cooling(machineId: string, now: number): "oom" | "pressure" | null;
  /** This server's memory now; null when it cannot tell. */
  local(): LocalMemory | null;
}

export interface SchedulerDeps {
  /** Machines switched on as workers, in Settings order. */
  listWorkers(): WorkerMachine[];
  /** The newest live meter reading of a machine; null when nobody is watching or it is offline. */
  meterOf(machineId: string): WorkerLoad | null;
  /** Read a worker over ssh. Never rejects. */
  probe(machine: WorkerMachine): Promise<ProbeOutcome>;
  /** The number of Cody's jobs on a machine changed. */
  publishJobs(machineId: string, count: number): void;
  clock: SchedulerClock;
  memory?: SchedulerMemory;
  /** Why this server is struggling right now (kernel pressure), in plain words, or null. */
  pressure?: () => string | null;
  /** What the workers page says of machines; without it a machine on call takes nothing. */
  page?: Pick<PageBoard, "onCall" | "isClosed">;
}

export interface AcquireRequest {
  arch: WorkerArch | null;
  tools: readonly string[];
  /** Machines that already failed this job. */
  excluded: ReadonlySet<string>;
  /** This server may run the job instead of waiting (the caller allowed it and arch and tools fit). */
  local: boolean;
  /** What the command needed lately (with a margin), MB; workers with that much free go first. */
  needMB?: number | null;
  /** The job already ran out of memory on a worker with this much: only workers with more may take it. */
  minCapMB?: number | null;
  /** The size of what is copied to the worker, MB. */
  copyMB?: number;
  /** How long the command usually takes; null or absent: never seen. */
  usualMs?: number | null;
  /** How long the job would run on a machine with cores free for it, ms ({@link PlacementRequest.runMs}). */
  runMs?(machineId: string): number | null;
  /** Whose job it is (the chat), so that one with many jobs does not hold up the others. */
  owner?: string;
}

export interface WaitingInfo {
  /** 1-based place among the jobs that are waiting. */
  position: number;
  waiting: number;
  waitedMs: number;
  /** Why the workers cannot take it yet, in plain words. */
  why: string;
  /** The machine on call it waits for, when it asked for one. */
  waking?: string;
}

export interface AcquireOptions {
  signal?: AbortSignal;
  /** Called while the job waits, at least every {@link TICK_MS}. */
  onWaiting?: (info: WaitingInfo) => void;
}

export interface WorkerLease {
  machine: WorkerMachine;
  /** Give the slot back. Safe to call twice. */
  release(): void;
  /** Another job of Cody's was on the machine at some time during this one. */
  shared?(): boolean;
}

export type Acquired =
  /** `caveat`: why the worker is a compromise (memory), in plain words, when it is one. */
  /** `expected`: how long the job should take there and on the next best worker, when jobs like it have run before. */
  | { kind: "worker"; lease: WorkerLease; waitedMs: number; freeCores: number; caveat?: string; expected?: { ms: number; next?: { label: string; expectedMs: number } } }
  /** `release`: give this server's slot back when the job ends. Safe to call twice. */
  | { kind: "local"; why: string; waitedMs: number; release(): void }
  | { kind: "refused"; why: string; waitedMs: number }
  | { kind: "aborted" };

interface Waiter {
  request: AcquireRequest;
  options: AcquireOptions;
  enqueuedAt: number;
  /** True once a pass found no worker for it right now and it stays queued. */
  waiting: boolean;
  /** When it first asked for a machine on call; {@link WAKE_WAIT_MS} from then it stops asking. */
  wakeSince: number | null;
  /** Since when every machine that could take it is out of reach. */
  awaySince: number | null;
  settle(result: Acquired): void;
}

interface LeaseRecord {
  machine: WorkerMachine;
  at: number;
  released: boolean;
  /** The memory the job will need, MB. */
  needMB: number;
  owner: string | undefined;
  shared: boolean;
}

interface CachedProbe {
  at: number;
  outcome: ProbeOutcome;
}

export class WorkerScheduler {
  private readonly leases = new Map<string, Set<LeaseRecord>>();
  private readonly probes = new Map<string, CachedProbe>();
  /** What each machine's last good probe read that meters do not carry, and when; outlives the probe cache. */
  private readonly probed = new Map<string, { at: number } & Pick<WorkerLoad, "diskFreeMB" | "systemFreeMB" | "cpuWait" | "ioWait">>();
  private readonly inflight = new Map<string, Promise<void>>();
  private queue: Waiter[] = [];
  private dispatching = false;
  private again = false;
  private cancelTick: (() => void) | null = null;
  /** Jobs granted a run on this server that have not given it back. */
  private localRunning = 0;
  /** When each chat last got a place, for as long as that sets its turn. */
  private readonly served = new Map<string, number>();
  /** When each machine on call last failed to come up in time. */
  private readonly wakeFailed = new Map<string, number>();

  constructor(private readonly deps: SchedulerDeps) {}

  /** Ask for a worker. Resolves when one is free, or with why none will be. Never rejects. */
  acquire(request: AcquireRequest, options: AcquireOptions = {}): Promise<Acquired> {
    const { promise, resolve } = Promise.withResolvers<Acquired>();
    const { signal } = options;
    if (signal?.aborted) {
      resolve({ kind: "aborted" });
      return promise;
    }
    let settled = false;
    const onAbort = () => waiter.settle({ kind: "aborted" });
    const waiter: Waiter = {
      request,
      options,
      enqueuedAt: this.deps.clock.now(),
      waiting: false,
      wakeSince: null,
      awaySince: null,
      settle: (result) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        this.queue = this.queue.filter((other) => other !== waiter);
        resolve(result);
        this.arrangeTick();
      },
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.queue.push(waiter);
    void this.dispatch();
    return promise;
  }

  /** What is going on, for tests and the status line. */
  snapshot(): { waiting: number; running: Record<string, number> } {
    const running: Record<string, number> = {};
    for (const [id, set] of this.leases) running[id] = set.size;
    return { waiting: this.queue.filter((waiter) => waiter.waiting).length, running };
  }

  /** Jobs running on this server right now (granted and not yet given back). */
  localJobs(): number {
    return this.localRunning;
  }

  /** Something outside changed (the workers page's orders): look again now. */
  poke(): void {
    if (this.queue.length > 0) void this.dispatch();
  }

  /** Forget what was read about a machine (its settings changed, or a check just ran). */
  forget(machineId: string): void {
    this.probes.delete(machineId);
    this.probed.delete(machineId);
  }

  // ── Dispatch ───────────────────────────────────────────────────────────────

  private async dispatch(): Promise<void> {
    if (this.dispatching) {
      this.again = true;
      return;
    }
    this.dispatching = true;
    try {
      do {
        this.again = false;
        if (this.queue.length === 0) break;
        await this.refresh();
        this.pass();
      } while (this.again);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const now = this.deps.clock.now();
      for (const waiter of [...this.queue]) {
        waiter.settle({ kind: "refused", why: `Could not choose a worker: ${message}`, waitedMs: now - waiter.enqueuedAt });
      }
    } finally {
      this.dispatching = false;
      this.arrangeTick();
    }
  }

  private arrangeTick(): void {
    if (!this.queue.some((waiter) => waiter.waiting)) {
      this.cancelTick?.();
      this.cancelTick = null;
      return;
    }
    if (this.cancelTick) return;
    this.cancelTick = this.deps.clock.after(TICK_MS, () => {
      this.cancelTick = null;
      void this.dispatch();
    });
  }

  /** Read the workers whose last reading is too old to trust. */
  private async refresh(): Promise<void> {
    const now = this.deps.clock.now();
    const due = this.deps.listWorkers().filter((machine) => {
      // A machine on call that is not ready is never connected to; what was read before says nothing once it is up again.
      if (machine.onCall && this.deps.page?.onCall(machine.id) !== "ready") {
        this.forget(machine.id);
        return false;
      }
      return this.needsProbe(machine, now);
    });
    await Promise.all(due.map((machine) => this.probeOnce(machine)));
  }

  private needsProbe(machine: WorkerMachine, now: number): boolean {
    if (this.freshProbe(machine.id, now)) return false;
    const meter = this.deps.meterOf(machine.id);
    // A live meter says the machine is up and how busy it is; its description is already known. Its disk is not in the meter.
    const probed = this.probed.get(machine.id);
    return !(meter && now - meter.at <= METER_FRESH_MS && machine.facts && probed && now - probed.at < DISK_TTL_MS);
  }

  private freshProbe(machineId: string, now: number): ProbeOutcome | null {
    const cached = this.probes.get(machineId);
    if (!cached) return null;
    return now - cached.at < (cached.outcome.ok ? PROBE_TTL_MS : FAILED_PROBE_TTL_MS) ? cached.outcome : null;
  }

  private probeOnce(machine: WorkerMachine): Promise<void> {
    const running = this.inflight.get(machine.id);
    if (running) return running;
    const task = (async () => {
      let outcome: ProbeOutcome;
      try {
        outcome = await this.deps.probe(machine);
      } catch (error) {
        outcome = { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
      }
      const at = this.deps.clock.now();
      this.probes.set(machine.id, { at, outcome });
      if (outcome.ok) {
        const { diskFreeMB, systemFreeMB, cpuWait, ioWait } = outcome.load ?? {};
        this.probed.set(machine.id, { at, diskFreeMB, systemFreeMB, cpuWait, ioWait });
      }
    })().finally(() => this.inflight.delete(machine.id));
    this.inflight.set(machine.id, task);
    return task;
  }

  /**
   * The waiting jobs in the order they are served: the chat with the fewest jobs running or ahead of this one, then
   * the one served longest ago, then the oldest job. One that has waited {@link FAIR_WAIT_MS} goes by its age alone.
   */
  private turns(now: number): Waiter[] {
    for (const [owner, at] of this.served) if (now - at >= FAIR_WAIT_MS) this.served.delete(owner);
    const ahead = new Map<string, number>();
    for (const set of this.leases.values()) for (const { owner } of set) if (owner !== undefined) ahead.set(owner, (ahead.get(owner) ?? 0) + 1);
    return this.queue
      .map((waiter, index) => {
        const { owner } = waiter.request;
        const turn = owner === undefined ? 0 : (ahead.get(owner) ?? 0);
        if (owner !== undefined) ahead.set(owner, turn + 1);
        const aged = owner === undefined || now - waiter.enqueuedAt >= FAIR_WAIT_MS;
        return { waiter, index, turn: aged ? 0 : turn, last: aged ? 0 : (this.served.get(owner) ?? 0) };
      })
      .sort((a, b) => a.turn - b.turn || a.last - b.last || a.index - b.index)
      .map(({ waiter }) => waiter);
  }

  /** Decide for every queued job, in turn, with what is known right now. */
  private pass(): void {
    const now = this.deps.clock.now();
    const machines = this.deps.listWorkers();
    const local = this.deps.memory?.local() ?? null;
    for (const waiter of this.turns(now)) {
      if (!this.queue.includes(waiter)) continue;
      const { request } = waiter;
      const waitedMs = now - waiter.enqueuedAt;
      const candidates = this.candidates(machines, now, local);
      const wanted: PlacementRequest = {
        arch: request.arch,
        tools: request.tools,
        excluded: request.excluded,
        needMB: request.needMB,
        minCapMB: request.minCapMB,
        copyMB: request.copyMB,
        ...(request.runMs ? { runMs: request.runMs } : {}),
      };
      const placement = place(candidates, wanted);
      waiter.awaySince = placement.kind === "soon" ? (waiter.awaySince ?? now) : null;
      if (this.wakeFor(waiter, candidates, wanted, now)) continue;

      /** This server's own machine is busy: a job here would slow every chat. */
      const hostBusy = candidates.some(lastResort);
      const short = candidates.some((candidate) => lastResort(candidate) && (request.runMs?.(candidate.id) ?? Infinity) <= SHORT_RUN_MS);
      const busyWaitMs = short ? SHORT_WAIT_MS : HOST_BUSY_WAIT_MS;
      const hostJobs = this.localRunning + candidates.reduce((sum, candidate) => sum + (candidate.sameHost ? candidate.running : 0), 0);
      const hostTaken = hostBusy && hostJobs > 0 && waitedMs < (short ? SHORT_WAIT_MS : HOST_SHARE_WAIT_MS) ? "this server is busy and already runs a job, so this one waits for that to end" : null;
      // Running here, if this server may take another job now: the lease is counted at once, so two jobs in one pass cannot both take the last slot.
      const hold: { reason: string | null } = { reason: null };
      const goLocal = (why: string): boolean => {
        hold.reason = hostTaken ?? this.localHold(waitedMs);
        if (hold.reason) return false;
        waiter.settle({ kind: "local", why, waitedMs, release: this.takeLocal() });
        return true;
      };

      let why: string;
      const machine = placement.kind === "placed" ? machines.find((candidate) => candidate.id === placement.id) : undefined;
      if (placement.kind === "placed" && machine) {
        const spare = localSpareMB(local);
        if (placement.tight && request.local && !hostBusy && request.needMB && spare !== null && spare >= request.needMB
          && goLocal(`no worker had the ${gigabytes(request.needMB * 1024 * 1024)} GB of memory jobs like this one lately needed to spare, and this server had ${gigabytes(spare * 1024 * 1024)} GB`)) {
          continue;
        }
        const later = placement.tight && request.needMB && waitedMs < (placement.roomNow ? TIGHT_WAIT_MS : TIGHT_MAX_WAIT_MS)
          ? candidates.find((candidate) => candidate.running > 0 && candidate.healthy && (candidate.onCall === undefined || candidate.onCall === "ready") && couldTake(candidate, wanted))
          : undefined;
        const onHost = candidates.some((candidate) => candidate.id === placement.id && lastResort(candidate));
        const other = onHost && waitedMs < busyWaitMs
          ? candidates.find((candidate) => !lastResort(candidate) && candidate.running > 0 && candidate.healthy && (candidate.onCall === undefined || candidate.onCall === "ready") && couldTake(candidate, wanted))
          : undefined;
        if (!later && !other && !(onHost && hostTaken)) {
          const { expectedMs: expected, next } = placement;
          waiter.settle({
            kind: "worker",
            lease: this.grant(machine, now, request),
            waitedMs,
            freeCores: placement.freeCores,
            ...(placement.caveat ? { caveat: placement.caveat } : {}),
            ...(expected !== undefined ? { expected: { ms: expected, ...(next ? { next } : {}) } } : {}),
          });
          continue;
        }
        why = later && request.needMB
          ? `jobs like this one lately needed about ${gigabytes(request.needMB * 1024 * 1024)} GB of memory, and the jobs already on ${later.label} leave less than that for now`
          : other ? `this server is busy, so it waits for a place on ${other.label} first` : (hostTaken ?? "");
      } else {
        why = placement.kind === "none" ? describeRefusals(placement.refusals) : placement.kind === "busy" || placement.kind === "soon" ? busyReasons(placement.refusals) : "the machine that was chosen has just been removed from the list";
        if (!request.local) {
          if (placement.kind === "none") {
            waiter.settle({ kind: "refused", why, waitedMs });
            continue;
          }
          if (waiter.awaySince !== null && now - waiter.awaySince >= AWAY_WAIT_MS) {
            waiter.settle({ kind: "refused", why: `${why} (Cody waited ${Math.round(AWAY_WAIT_MS / 60_000)} minutes for that to change)`, waitedMs });
            continue;
          }
        } else {
          if (placement.kind === "none") {
            if (goLocal(why)) continue;
          } else {
            const strain = localStrain(local) ?? (hostBusy ? "this server is busy" : null);
            const patience = hostBusy ? busyWaitMs : LOCAL_WAIT_MS;
            if (!strain) {
              if (goLocal(why)) continue;
            } else if (waitedMs >= patience) {
              if (goLocal(`${why}; ${strain}, so it waited ${Math.round(waitedMs / 1000)} s for a worker first`)) continue;
            } else {
              why = `${why}; ${strain}, so it waits up to ${Math.round(patience / 1000)} s for a worker before running here`;
            }
          }
          if (hold.reason) why = `${why}; ${hold.reason}`;
        }
      }
      if (!waiter.waiting) {
        const waitingNow = this.queue.filter((other) => other.waiting).length;
        if (waitingNow >= MAX_QUEUE) {
          const full = `${waitingNow} jobs are already waiting for a worker (the queue holds ${MAX_QUEUE}); ${why}`;
          if (request.local && goLocal(full)) continue;
          waiter.settle({ kind: "refused", why: full, waitedMs });
          continue;
        }
        waiter.waiting = true;
      }
      if (waitedMs >= MAX_WAIT_MS) {
        waiter.settle({ kind: "refused", why: `waited ${Math.round(MAX_WAIT_MS / 60_000)} minutes for a worker and none became free (${why})`, waitedMs });
        continue;
      }
      this.notify(waiter, why, waitedMs);
    }
  }

  /** Ask for the machine on call when it is worth it for this job, and say so. True: the job waits for it. */
  private wakeFor(waiter: Waiter, candidates: readonly WorkerCandidate[], wanted: PlacementRequest, now: number): boolean {
    const target = wakeTarget(candidates, wanted);
    if (!target) return false;
    const { machine, faster } = target;
    const { usualMs } = waiter.request;
    // A short command waits for an always-on worker instead, unless none of them could ever take it.
    if (!faster && usualMs != null && usualMs < WAKE_MIN_USUAL_MS && !needsOnCall(candidates, wanted)) return false;
    // A machine that did not come up lately costs every job the wait for nothing: then only one that needs it asks.
    if (faster && now - (this.wakeFailed.get(machine.id) ?? -Infinity) < WAKE_RETRY_MS) return false;
    if (!waiter.waiting && this.queue.filter((other) => other.waiting).length >= MAX_QUEUE) return false;
    waiter.wakeSince ??= now;
    if (now - waiter.wakeSince >= WAKE_WAIT_MS) {
      this.wakeFailed.set(machine.id, now);
      return false;
    }
    waiter.waiting = true;
    this.notify(waiter, `waking ${machine.label}`, now - waiter.enqueuedAt, machine.label);
    return true;
  }

  /**
   * Why this server may not take another job now, or null when it may. Never
   * more than {@link LOCAL_JOBS_MAX} at once; while the kernel reports pressure
   * a job waits {@link LOCAL_PRESSURE_WAIT_MS} for a worker or for calm, and
   * after that still only one runs here at a time.
   */
  private localHold(waitedMs: number): string | null {
    if (this.localRunning >= LOCAL_JOBS_MAX) return `${this.localRunning} jobs are already running on this server, the most it runs at once`;
    let reason: string | null = null;
    try {
      reason = this.deps.pressure?.() ?? null;
    } catch {
      // a reading that fails is no reason to hold a job
    }
    if (!reason) return null;
    if (waitedMs < LOCAL_PRESSURE_WAIT_MS) return `this server is struggling (${reason}), so it waits up to ${Math.round(LOCAL_PRESSURE_WAIT_MS / 60_000)} minutes for a worker or for it to calm down before running here`;
    if (this.localRunning >= 1) return `this server is struggling (${reason}) and a job is already running on it`;
    return null;
  }

  private takeLocal(): () => void {
    this.localRunning += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.localRunning -= 1;
      void this.dispatch();
    };
  }

  private notify(waiter: Waiter, why: string, waitedMs: number, waking?: string): void {
    const handler = waiter.options.onWaiting;
    if (!handler) return;
    const waiting = this.queue.filter((other) => other.waiting);
    try {
      handler({ position: waiting.indexOf(waiter) + 1, waiting: waiting.length, waitedMs, why, ...(waking ? { waking } : {}) });
    } catch {
      // a status line that throws must not stop the queue
    }
  }

  private candidates(machines: readonly WorkerMachine[], now: number, local: LocalMemory | null): WorkerCandidate[] {
    const { memory } = this.deps;
    return machines.map((machine): WorkerCandidate => {
      const probe = this.freshProbe(machine.id, now);
      const meter = this.deps.meterOf(machine.id);
      let load: WorkerLoad | null = meter && now - meter.at <= METER_FRESH_MS ? meter : null;
      let facts = machine.facts;
      let healthy = true;
      let live = 0;
      if (probe?.ok) {
        facts = probe.facts;
        live = probe.liveJobs;
        if (probe.load && (!load || probe.load.at > load.at)) load = probe.load;
      } else if (probe) {
        healthy = false;
      }
      if (load && memory) memory.noteLoad(machine, load, now);
      const probed = this.probed.get(machine.id);
      if (load && probed && load.cpuWait === undefined) load = { ...load, cpuWait: probed.cpuWait, ioWait: probed.ioWait };
      const cooling = memory?.cooling(machine.id, now) ?? null;
      const ours = [...(this.leases.get(machine.id) ?? [])];
      const onCall = machine.onCall ? (this.deps.page?.onCall(machine.id) ?? "no") : undefined;
      if (onCall === "ready") this.wakeFailed.delete(machine.id);
      return {
        id: machine.id,
        label: machine.label,
        facts,
        healthy,
        // Jobs of other Cody instances show up only in the probe.
        running: Math.max(ours.length, live),
        recentLaunches: ours.filter((record) => now - record.at < RECENT_LAUNCH_MS).length,
        ...(ours.length > 0 ? { reservedMB: ours.reduce((sum, record) => sum + record.needMB, 0) } : {}),
        load,
        ...(cooling ? { cooling } : {}),
        ...(load?.bootId && local?.bootId === load.bootId ? { sameHost: true } : {}),
        diskFreeMB: probed?.diskFreeMB,
        systemFreeMB: probed?.systemFreeMB,
        ...(onCall ? { onCall } : {}),
        ...(this.deps.page?.isClosed(machine.id) ? { closed: true } : {}),
      };
    });
  }

  // ── Leases ─────────────────────────────────────────────────────────────────

  private grant(machine: WorkerMachine, now: number, request: AcquireRequest): WorkerLease {
    const record: LeaseRecord = { machine, at: now, released: false, needMB: request.needMB ?? UNKNOWN_NEED_MB, owner: request.owner, shared: false };
    let set = this.leases.get(machine.id);
    if (!set) {
      set = new Set();
      this.leases.set(machine.id, set);
    }
    set.add(record);
    if (set.size > 1) for (const each of set) each.shared = true;
    if (request.owner !== undefined) this.served.set(request.owner, now);
    this.deps.publishJobs(machine.id, set.size);
    return { machine, release: () => this.release(record), shared: () => record.shared };
  }

  private release(record: LeaseRecord): void {
    if (record.released) return;
    record.released = true;
    const set = this.leases.get(record.machine.id);
    set?.delete(record);
    if (set?.size === 0) this.leases.delete(record.machine.id);
    // The load changed: the next job reads the machine again.
    this.probes.delete(record.machine.id);
    this.deps.publishJobs(record.machine.id, set?.size ?? 0);
    void this.dispatch();
  }
}

/** What a job waits for, of a refusal list, for one line of status. */
export function busyReasons(refusals: readonly Refusal[]): string {
  const busy = refusals.filter((refusal) => refusal.kind !== "permanent");
  return describeRefusals(busy.length > 0 ? busy : refusals);
}

declare global {
  var __codyWorkerScheduler: WorkerScheduler | undefined;
}

/**
 * Drop what the server's scheduler remembers about a machine (a check just
 * ran). The scheduler lives on globalThis, like the machine sampler, because
 * the server entry and the API routes each load their own copy of this file.
 */
export function forgetWorker(machineId: string): void {
  globalThis.__codyWorkerScheduler?.forget(machineId);
}
