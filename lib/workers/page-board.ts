import type { OnCallState } from "../machines/types";
import type { Pause } from "./pause";

/**
 * What the workers page is told about Cody's jobs, and what it last ordered.
 * Nothing here opens a connection: `page-report.ts` carries it to the page and
 * back, and the scheduler, the job run, the sampler and the Settings routes read
 * it. With no page configured the board only collects (and forgets) jobs.
 *
 * On globalThis for the reason the scheduler is: the server entry and the API
 * routes load their own copies of this file, and they must see one board.
 */

/** An unanswered report is overdue after this long... */
export const OVERDUE_AFTER_MS = 4_000;
/** ...and the page counts as gone when the newest answer is older than this as well. */
export const STALE_AFTER_MS = 15_000;
export const MAX_ENDED = 100;
export const MAX_REPORTED_JOBS = 100;
/** A silence that began this close to the known one is the same one. */
const SAME_SILENCE_MS = 60_000;

export type JobStage = "waiting" | "starting" | "running";
export type JobEnd = "ok" | "failed" | "stopped" | "lost";

export interface PageOrders {
  /** Seconds until the next report. */
  next: number;
  /** Jobs whose newest output lines the page wants. */
  watch: string[];
  /** Jobs to stop. */
  stop: string[];
  /** Machines that take no new jobs. */
  closed: string[];
  /** Machines on call. */
  onCall: Record<string, OnCallState>;
  /** Somebody is looking: send meter readings. */
  meters: boolean;
}

/** A job that takes clearly longer than usual, or prints nothing (overdue.ts). */
export interface LateJob {
  /** What is usual on that machine, ms; null when nothing is known. */
  usualMs: number | null;
  /** Nothing was printed since then (epoch ms). */
  quietSince: number;
}

export interface BoardJob {
  id: string;
  sessionId: string;
  /** The helper agent it belongs to; null for the chat's main agent. */
  agent: string | null;
  what: string;
  machine: string | null;
  stage: JobStage;
  paused: boolean;
  /** Epoch ms. */
  since: number;
  started: number | null;
  usualMs: number | null;
  /** It waits for a machine on call to come up. */
  wake: boolean;
  late: LateJob | null;
}

export interface BoardEnded {
  id: string;
  at: number;
  result: JobEnd;
}

export interface OpenJob {
  id: string;
  sessionId: string;
  agent: string | null;
  /** At most 40 plain characters; never the command line. */
  what: string;
  usualMs: number | null;
  /** The page's stop button. Safe to call more than once. */
  stop(): void;
  /** The newest output, at most `maxBytes`, cut at a line; "" when there is none. */
  output(maxBytes: number): string;
}

/** A job's hand on the board. */
export interface JobTicket {
  /** The id it is reported under now (it changes when a run is lost). */
  readonly id: string;
  /** A machine was chosen: the project goes there. */
  place(machine: string): void;
  /** Its first instruction runs now. */
  running(): void;
  /** Back in line (choosing or waiting for a worker). */
  waiting(): void;
  wake(on: boolean): void;
  paused(on: boolean): void;
  late(late: LateJob | null): void;
  /** This run is lost: the page hears so, and the job goes on under a new id. */
  lost(): void;
  /** The job is over. Later calls do nothing. */
  end(result: JobEnd): void;
}

export interface MachineGate extends Pause {
  /** Aborted when the page says `no`: the run on the machine is lost. */
  readonly lost: AbortSignal;
  /** A new connection may be made right now (cleanup asks without waiting). */
  open(): boolean;
  /** Before a new connection: waits while the machine stands still; "lost" when it is not to be connected to. */
  ready(signal?: AbortSignal): Promise<"ready" | "lost" | "aborted">;
  /** How long it has stood still in all. */
  pausedMs(): number;
  dispose(): void;
}

interface Entry {
  job: BoardJob;
  hooks: OpenJob;
}

export class PageBoard {
  private readonly jobs = new Map<string, Entry>();
  private ended: BoardEnded[] = [];
  private orders: PageOrders | null = null;
  private answeredAt = 0;
  /** When the oldest report still without an answer was sent. */
  private unansweredSince: number | null = null;
  private stale = true;
  private readonly listeners = new Set<(change: "jobs" | "orders") => void>();

  constructor(private readonly now: () => number = Date.now) {}

  subscribe(listener: (change: "jobs" | "orders") => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: "jobs" | "orders"): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch (error) {
        console.warn(`[workers] a workers-page listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // ── Orders ─────────────────────────────────────────────────────────────────

  /** True while the page has not answered in a while (or never did): everything is as it is without a page. */
  isStale(): boolean {
    if (!this.orders) return true;
    const now = this.now();
    return this.unansweredSince !== null && now - this.unansweredSince >= OVERDUE_AFTER_MS && now - this.answeredAt > STALE_AFTER_MS;
  }

  /** A machine on call, for a new job: `no` while the page does not answer or does not know it. */
  onCall(machineId: string): OnCallState {
    return this.isStale() ? "no" : (this.orders?.onCall[machineId] ?? "no");
  }

  /** The newest answer as it was, however old; null before the first. For a job already there. */
  private heard(machineId: string): OnCallState | null {
    return this.orders ? (this.orders.onCall[machineId] ?? "no") : null;
  }

  isClosed(machineId: string): boolean {
    return !this.isStale() && (this.orders?.closed.includes(machineId) ?? false);
  }

  watch(): string[] {
    return this.isStale() ? [] : (this.orders?.watch ?? []);
  }

  meters(): boolean {
    return !this.isStale() && (this.orders?.meters ?? false);
  }

  /** A report went out. */
  sent(): void {
    this.unansweredSince ??= this.now();
  }

  /** A report went unanswered (or time passed): says so to the listeners once the page counts as gone. */
  checkStale(): void {
    const stale = this.isStale();
    if (stale === this.stale) return;
    this.stale = stale;
    this.emit("orders");
  }

  /** The page answered: `reported` are the ended jobs that report carried, so they are not sent again. */
  answered(orders: PageOrders, reported: readonly BoardEnded[]): void {
    const changed = this.stale || JSON.stringify([orders.onCall, orders.closed, orders.watch, orders.meters]) !== JSON.stringify([this.orders?.onCall, this.orders?.closed, this.orders?.watch, this.orders?.meters]);
    this.orders = orders;
    this.answeredAt = this.now();
    this.unansweredSince = null;
    this.stale = false;
    if (reported.length > 0) {
      const sent = new Set(reported);
      this.ended = this.ended.filter((entry) => !sent.has(entry));
    }
    for (const id of orders.stop) this.jobs.get(id)?.hooks.stop();
    if (changed) this.emit("orders");
  }

  /** No page configured (any more): forget what it said. */
  reset(): void {
    this.orders = null;
    this.answeredAt = 0;
    this.unansweredSince = null;
    this.stale = true;
    this.ended = [];
    this.emit("orders");
  }

  // ── Jobs ───────────────────────────────────────────────────────────────────

  open(hooks: OpenJob): JobTicket {
    const job: BoardJob = { id: hooks.id, sessionId: hooks.sessionId, agent: hooks.agent, what: hooks.what, machine: null, stage: "waiting", paused: false, since: this.now(), started: null, usualMs: hooks.usualMs, wake: false, late: null };
    const entry: Entry = { job, hooks };
    this.jobs.set(job.id, entry);
    this.emit("jobs");
    let done = false;
    let runs = 1;
    const update = (change: Partial<BoardJob>) => {
      if (done) return;
      let differs = false;
      for (const key of Object.keys(change) as (keyof BoardJob)[]) if (job[key] !== change[key]) differs = true;
      if (!differs) return;
      Object.assign(job, change);
      this.emit("jobs");
    };
    const finish = (id: string, result: JobEnd) => {
      this.ended.push({ id, at: this.now(), result });
      if (this.ended.length > MAX_ENDED) this.ended.splice(0, this.ended.length - MAX_ENDED);
    };
    return {
      get id() {
        return job.id;
      },
      place: (machine) => update({ machine, stage: "starting", wake: false, paused: false, started: null }),
      running: () => update({ stage: "running", started: this.now() }),
      waiting: () => update({ machine: null, stage: "waiting", started: null, paused: false }),
      wake: (on) => update({ wake: on }),
      paused: (on) => update({ paused: on }),
      late: (late) => {
        // Told again only when it says something else: the silence of a job that prints now and then moves all the time.
        const before = job.late;
        if (late && before && late.usualMs === before.usualMs && Math.abs(late.quietSince - before.quietSince) < SAME_SILENCE_MS) return;
        update({ late });
      },
      lost: () => {
        if (done) return;
        this.jobs.delete(job.id);
        finish(job.id, "lost");
        runs += 1;
        Object.assign(job, { id: `${hooks.id}-${runs}`, machine: null, stage: "waiting", started: null, paused: false, wake: false } satisfies Partial<BoardJob>);
        this.jobs.set(job.id, entry);
        this.emit("jobs");
      },
      end: (result) => {
        if (done) return;
        done = true;
        this.jobs.delete(job.id);
        finish(job.id, result);
        this.emit("jobs");
      },
    };
  }

  /** The jobs that are on the board now, oldest first. */
  currentJobs(): BoardJob[] {
    return [...this.jobs.values()].map((entry) => ({ ...entry.job })).sort((a, b) => a.since - b.since).slice(0, MAX_REPORTED_JOBS);
  }

  /** The ended jobs not yet answered for, oldest first (the same objects `answered` takes back). */
  endedJobs(): BoardEnded[] {
    return [...this.ended];
  }

  outputOf(jobId: string, maxBytes: number): string {
    return this.jobs.get(jobId)?.hooks.output(maxBytes) ?? "";
  }

  // ── Machines on call ───────────────────────────────────────────────────────

  /** Watch one machine on call for the length of one attempt on it. */
  gate(machineId: string): MachineGate {
    const lost = new AbortController();
    const listeners = new Set<() => void>();
    let paused = false;
    let since = 0;
    let total = 0;
    const update = () => {
      const now = this.heard(machineId) === "paused" && !this.isStale();
      if (this.heard(machineId) === "no") lost.abort();
      if (now !== paused) {
        paused = now;
        if (now) since = this.now();
        else total += this.now() - since;
      }
      for (const listener of [...listeners]) listener();
    };
    const off = this.subscribe((change) => {
      if (change === "orders") update();
    });
    update();
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
    return {
      paused: () => paused,
      subscribe,
      lost: lost.signal,
      open: () => this.heard(machineId) === "ready",
      ready: (signal) => {
        const { promise, resolve } = Promise.withResolvers<"ready" | "lost" | "aborted">();
        let settled = false;
        let unsubscribe = () => {};
        const onAbort = () => settle("aborted");
        const settle = (value: "ready" | "lost" | "aborted") => {
          if (settled) return;
          settled = true;
          unsubscribe();
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        };
        const look = () => {
          if (signal?.aborted) return settle("aborted");
          if (lost.signal.aborted) return settle("lost");
          const heard = this.heard(machineId);
          if (heard === "ready") return settle("ready");
          // Standing still: wait. With the page gone, go on as without one and let the connection speak.
          if (heard === "paused") return this.isStale() ? settle("ready") : undefined;
          return settle("lost");
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        unsubscribe = subscribe(look);
        look();
        return promise;
      },
      pausedMs: () => total + (paused ? this.now() - since : 0),
      dispose: () => {
        off();
        listeners.clear();
      },
    };
  }
}

declare global {
  var __codyWorkersPageBoard: PageBoard | undefined;
}

export function pageBoard(): PageBoard {
  return (globalThis.__codyWorkersPageBoard ??= new PageBoard());
}

/** A machine on call the page does not call ready: nothing connects to it, and its silence means nothing. */
export function onCallAway(machine: { id: string; onCall?: boolean }): boolean {
  return machine.onCall === true && pageBoard().onCall(machine.id) !== "ready";
}
