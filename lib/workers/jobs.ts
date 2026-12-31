import type { RunOnWorkerResult } from "./tool";

/**
 * Worker jobs that outlive one tool call.
 *
 * Some engines end any single tool call after a fixed time (Antigravity: 3 minutes, whatever the tool says),
 * and a build or test run takes longer. For those engines the bridge asks the server to answer "still running,
 * job J" after a shorter time than the engine allows; the job keeps going here, and the agent comes back for it
 * with `wait_for_worker_job`. An engine with no such limit never sets a yield time and never reaches this file:
 * its job lives and dies with its one call, as before.
 *
 * A job that is overdue (overdue.ts) answers its waiting call at once, or the next one, with the question whether it
 * hangs; so does omp's side of the tool, in its own way (lib/omp/step-aside.ts).
 *
 * A call that is cancelled while attached (the agent gave up, or its own timer fired) stops the job, the same as
 * a cancelled call always has. A job nobody comes back for is stopped after ORPHAN_MS.
 *
 * Only jobs that still run count towards a chat's limit. Finished ones once did as well, for the half hour their
 * result is kept: a chat with many short jobs was refused although nothing of it was running.
 */

/** A detached job with nobody waiting for it is stopped after this long. */
export const ORPHAN_MS = 60 * 60_000;
/** A result the chat has read stays available this long, so a repeated wait still gets it. */
export const KEEP_RESULT_MS = 30 * 60_000;
/** One it has not read yet stays this long: the work would have to be done again. */
export const KEEP_UNREAD_MS = 6 * 60 * 60_000;
/** Jobs of one chat that may run or wait for a machine at the same time. */
export const MAX_JOBS_PER_OWNER = 8;

export interface JobVoice {
  onProgress(text: string): void;
  /** The file the job's whole output goes to. */
  onLog(path: string): void;
  /** The job is overdue: what its agent should read now. */
  onQuestion(text: string): void;
}

export type JobRunner = (signal: AbortSignal, voice: JobVoice) => Promise<RunOnWorkerResult>;

export type JobOutcome =
  | { state: "done"; jobId: string; result: RunOnWorkerResult }
  | { state: "running"; jobId: string; elapsedSeconds: number; status: string; log: string | null; question: string | null }
  /** The caller's signal ended the wait; the job has been stopped. */
  | { state: "cancelled"; jobId: string };

interface Job {
  id: string;
  owner: string;
  startedAt: number;
  /** First non-empty line of the latest progress text. */
  status: string;
  log: string | null;
  /** Not read by anybody yet. */
  question: string | null;
  /** Ends the wait of the attached call. */
  readonly interrupt: Set<() => void>;
  result: RunOnWorkerResult | undefined;
  /** The chat has the result. */
  read: boolean;
  readonly controller: AbortController;
  readonly done: Promise<RunOnWorkerResult>;
  readonly listeners: Set<(text: string) => void>;
  orphanTimer: NodeJS.Timeout | undefined;
  keepTimer: NodeJS.Timeout | undefined;
}

export interface WaitOptions {
  /** Ends the wait and stops the job. */
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
  /** How long to wait before answering "still running". */
  yieldMs: number;
}

export class WorkerJobs {
  private readonly jobs = new Map<string, Job>();
  private counter = 0;

  constructor(private readonly options: { orphanMs?: number; keepMs?: number; unreadMs?: number; maxPerOwner?: number; now?: () => number } = {}) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /** The chat's jobs that have not ended yet, oldest first. */
  running(owner: string): { id: string; elapsedSeconds: number; status: string }[] {
    return [...this.jobs.values()]
      .filter((job) => job.owner === owner && !job.result)
      .map((job) => ({ id: job.id, elapsedSeconds: Math.round((this.now() - job.startedAt) / 1000), status: job.status }));
  }

  /** Starts a job for `owner` (the chat). Returns null when the most it may have are still running. */
  start(owner: string, run: JobRunner): string | null {
    if (this.running(owner).length >= (this.options.maxPerOwner ?? MAX_JOBS_PER_OWNER)) return null;
    this.counter += 1;
    const id = `job-${this.counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const controller = new AbortController();
    const listeners = new Set<(text: string) => void>();
    const { promise: done, resolve: finish } = Promise.withResolvers<RunOnWorkerResult>();
    const job: Job = {
      id,
      owner,
      startedAt: this.now(),
      status: "starting",
      log: null,
      question: null,
      interrupt: new Set(),
      result: undefined,
      read: false,
      controller,
      listeners,
      orphanTimer: undefined,
      keepTimer: undefined,
      done,
    };
    const onProgress = (text: string) => {
      const line = text.split("\n").find((entry) => entry.trim());
      if (line) job.status = line.trim().slice(0, 300);
      for (const listener of listeners) listener(text);
    };
    const voice: JobVoice = {
      onProgress,
      onLog(path) {
        job.log = path;
      },
      onQuestion(text) {
        job.question = text;
        for (const end of job.interrupt) end();
      },
    };
    run(controller.signal, voice)
      .catch(
        // A runner is meant never to reject; this keeps the contract if that ever slips.
        (error): RunOnWorkerResult => ({ text: error instanceof Error ? error.message : String(error), isError: true }),
      )
      .then((result) => {
        job.result = result;
        clearTimeout(job.orphanTimer);
        this.keep(job, this.options.unreadMs ?? KEEP_UNREAD_MS);
        finish(result);
      });
    this.jobs.set(id, job);
    return id;
  }

  private keep(job: Job, ms: number): void {
    clearTimeout(job.keepTimer);
    job.keepTimer = setTimeout(() => this.jobs.delete(job.id), ms);
    job.keepTimer.unref();
  }

  /** The job's result, now read by its chat. */
  private collect(job: Job, result: RunOnWorkerResult): JobOutcome {
    if (!job.read) this.keep(job, this.options.keepMs ?? KEEP_RESULT_MS);
    job.read = true;
    return { state: "done", jobId: job.id, result };
  }

  /** Stops a job. The result of the stopped job is still reported by the next wait. */
  cancel(owner: string, id: string): void {
    const job = this.jobs.get(id);
    if (job?.owner === owner) job.controller.abort();
  }

  /** Waits for the job's result, but only for `yieldMs`; then says it is still running. */
  async wait(owner: string, id: string, options: WaitOptions): Promise<JobOutcome | null> {
    const job = this.jobs.get(id);
    if (!job || job.owner !== owner) return null;
    if (job.result) return this.collect(job, job.result);
    clearTimeout(job.orphanTimer);
    if (options.onProgress) job.listeners.add(options.onProgress);
    const { promise: ended, resolve } = Promise.withResolvers<"yield" | "cancelled">();
    const timer = setTimeout(() => resolve("yield"), options.yieldMs);
    const asked = () => resolve("yield");
    if (job.question) asked();
    else job.interrupt.add(asked);
    const onAbort = () => resolve("cancelled");
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const winner = await Promise.race([job.done.then(() => "done" as const), ended]);
      if (winner === "done" && job.result) return this.collect(job, job.result);
      if (winner === "cancelled") {
        job.controller.abort();
        return { state: "cancelled", jobId: id };
      }
      job.orphanTimer = setTimeout(() => job.controller.abort(), this.options.orphanMs ?? ORPHAN_MS);
      job.orphanTimer.unref();
      const { status, log, question } = job;
      job.question = null;
      return { state: "running", jobId: id, elapsedSeconds: Math.round((this.now() - job.startedAt) / 1000), status, log, question };
    } finally {
      clearTimeout(timer);
      job.interrupt.delete(asked);
      options.signal?.removeEventListener("abort", onAbort);
      if (options.onProgress) job.listeners.delete(options.onProgress);
    }
  }

  /** Tests: stop everything and forget it. */
  clear(): void {
    for (const job of this.jobs.values()) {
      job.controller.abort();
      clearTimeout(job.orphanTimer);
      clearTimeout(job.keepTimer);
    }
    this.jobs.clear();
  }
}

export const workerJobs = new WorkerJobs();

function elapsedText(elapsedSeconds: number): string {
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  return minutes > 0 ? `${minutes} min ${seconds} s` : `${seconds} s`;
}

/** What the agent reads when a call returned before the job ended. */
export function stillRunningText(outcome: Extract<JobOutcome, { state: "running" }>): string {
  const elapsed = elapsedText(outcome.elapsedSeconds);
  return [
    ...(outcome.question ? [outcome.question] : []),
    `The job is still running (${elapsed} so far; last status: ${outcome.status}). It keeps running on the worker and nothing is lost.${outcome.log ? ` Its output so far is in ${outcome.log}.` : ""}`,
    `Call wait_for_worker_job with {"jobId":"${outcome.jobId}"} to keep waiting; it returns the result as soon as the job ends. A job nobody asks about for an hour is stopped. Pass "cancel": true to stop it.`,
  ].join("\n");
}

export interface JobCall {
  owner: string;
  /** Answer "still running" after this long. */
  yieldMs: number;
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
}

/** Starts a job and waits for it up to the yield time. The text is what the agent reads. */
export async function startJobCall(jobs: WorkerJobs, call: JobCall, run: JobRunner): Promise<RunOnWorkerResult> {
  const id = jobs.start(call.owner, run);
  if (!id) {
    const running = jobs.running(call.owner);
    const list = running.map((job) => `${job.id} (${elapsedText(job.elapsedSeconds)}; ${job.status})`).join("\n");
    return { text: `This chat already has ${running.length} worker jobs running, the most it may have at once. Wait for one with wait_for_worker_job, or cancel one, before starting another:\n${list}`, isError: true };
  }
  return answer(await jobs.wait(call.owner, id, call), id);
}

/** Waits for an earlier job, or stops it (`cancel`) and reports how it ended. */
export async function waitJobCall(jobs: WorkerJobs, call: JobCall, id: string, cancel: boolean): Promise<RunOnWorkerResult> {
  if (cancel) jobs.cancel(call.owner, id);
  return answer(await jobs.wait(call.owner, id, cancel ? { ...call, yieldMs: Math.max(call.yieldMs, 30_000) } : call), id);
}

function answer(outcome: JobOutcome | null, id: string): RunOnWorkerResult {
  if (!outcome) return { text: `No worker job ${id} in this chat (it may have ended long ago or been stopped). Start the work again with run_on_worker.`, isError: true };
  if (outcome.state === "done") return outcome.result;
  if (outcome.state === "cancelled") return { text: `The call was cancelled and job ${id} was stopped.`, isError: true };
  return { text: stillRunningText(outcome), isError: false };
}
