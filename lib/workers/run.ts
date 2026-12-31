import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureSessionScratch } from "../disk/scratch";
import { estimateKey, type JobIdentity, gigabytes, killedForMemory } from "../machines/memory";
import type { WorkerArch } from "../machines/types";
import { readActivity } from "./activity";
import { DEFAULT_EXECUTE_TIMING, executeOnWorker, type ExecuteTiming } from "./execute";
import { toolPaths } from "./commands";
import { MAX_TIMEOUT_SECONDS } from "./definition";
import { checkResultPaths, findOutsideDirs, listTreeFiles, relativeToCwd, resolveTree, type FileList, type Outcome, type OutsideDirs, type Tree } from "./files";
import { describeReason, formatBytes, formatCount, formatDuration, lastLines } from "./format";
import { jobKind, jobWhat } from "./job-what";
import type { LocalFit, LocalRunOptions, LocalRunResult } from "./local";
import { OutputSink, TAIL_LINES } from "./output";
import { isLate, lateSuffix, questionText, shouldAsk, type JobActivity, type Usual } from "./overdue";
import type { JobEnd, JobTicket, MachineGate, PageBoard } from "./page-board";
import { UNKNOWN_NEED_MB } from "./placement";
import { Progress } from "./progress";
import { buildCleanupCommand, buildExecCommand, jobDirectory, mountableExternal, newJobId, newToken, type ExecMap } from "./remote";
import type { Acquired, WorkerScheduler } from "./scheduler";
import { describeRemoteFailure, runRemote, type RemoteShell } from "./shell";
import { copyBack, copyIn, DEFAULT_STALL_MS, type CopyBackResult, type CopyInResult } from "./transfer";
import type { WorkerMachine } from "./types";

/**
 * One `run_on_worker` call from start to result.
 *
 * Order of events: check the arguments and list the files that would be copied
 * (the same answers whatever the load), with the Cargo crates the project
 * builds from outside itself, ask the scheduler for a worker, then run the job
 * there (copy in, those crates beside it when the worker can show them at
 * their own paths, run, copy results back, delete the copy) or, when the
 * scheduler says so, on this server. A worker that fails BEFORE the command
 * started (unreachable, the copy failed) is skipped and the next one is asked
 * for; one that goes away AFTER it started, or whose kernel stopped the
 * command for lack of memory, gets the job run once more somewhere else (after
 * running out of memory: only on a machine with more of it, this server
 * included); that one re-run is all a job gets, whatever the second loss is.
 * A machine that dropped out is asked once more
 * when nobody else can take the job: the only one with docker used to be given up
 * on for a connection that was back a minute later.
 * The only proof that a command ended is its exit marker: nothing else is
 * ever reported as success. What each run needed is remembered, so the next
 * run of the same command goes where that much memory is free.
 *
 * While it runs it is watched (overdue.ts): one that takes far longer than jobs
 * like it and prints nothing is asked about, and the agent that started it
 * reads that at once instead of the result two hours later.
 *
 * Every job is on the workers page's board (page-board.ts) from its first
 * moment to its end; the page's stop ends it as cancelling the call would. On a
 * machine on call, the job's time and silence limits stand still while the page
 * says the machine does (a game), a page `no` counts as losing the worker, and
 * nothing connects to it unless the page said ready.
 */

/** The result shows at most this much output; the file has all of it. */
const MAX_TAIL_BYTES = 48 * 1024;
/** The usual time limit grows to this many times what the job is expected to take on its machine. */
const LIMIT_ROOM = 1.5;
/** The project is packed this often at most when files of it go away meanwhile. */
const COPY_ROUNDS = 3;
/** A question about the job quotes at most this much of its last line. */
const QUOTED_CHARS = 160;

export interface JobRequest {
  command: string;
  /** The agent's `cwd`, relative to the workspace. */
  cwd?: string;
  /** The agent's `include` globs; omitted: the default copy. */
  include?: string[];
  /** Paths (relative to `cwd`) to bring back. */
  results: string[];
  arch: WorkerArch | null;
  tools: string[];
  /** Stop the command after it has run this long. */
  timeoutMs: number;
  /** The agent set no limit, so `timeoutMs` is the usual one. */
  usualLimit?: boolean;
  fallbackLocal: boolean;
  /** The agent's own short words for the call, when the harness passed them on. */
  intent?: string;
}

export interface JobContext {
  /** The chat's workspace. */
  cwd: string;
  sessionId: string;
  scratchDir?: string | null;
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
  /** The helper agent that made the call; absent for the chat's main agent. */
  agent?: string;
  /** A run started and writes its whole output here from now on. */
  onLog?: (path: string) => void;
  /** The job is overdue: what its agent should read now, and how many times it was asked. */
  onQuestion?: (text: string, times: number) => void;
}

export interface JobResult {
  text: string;
  /** The command failed or the job could not be completed. */
  isError: boolean;
}

export interface JobTiming extends ExecuteTiming {
  /** No data for this long while copying: the connection is stuck. */
  stallMs: number;
  /** The cleanup of a job directory gets this long. */
  cleanupTimeoutMs: number;
  /** How often a running job is looked at for being overdue. */
  watchMs: number;
}

export const DEFAULT_JOB_TIMING: JobTiming = { ...DEFAULT_EXECUTE_TIMING, stallMs: DEFAULT_STALL_MS, cleanupTimeoutMs: 45_000, watchMs: 30_000 };

/** Everything the job touches outside itself, so a test can put a fake in each place. */
export interface JobDeps {
  scheduler: Pick<WorkerScheduler, "acquire">;
  shell: RemoteShell;
  /** Where jobs live on a worker. */
  workRoot: string;
  /** Could this server run the job instead of a worker? */
  localFit(request: { arch: WorkerArch | null; tools: readonly string[] }): LocalFit;
  runLocal(options: LocalRunOptions): Promise<LocalRunResult>;
  timing: JobTiming;
  now(): number;
  memory?: JobMemoryDeps;
  /** Whether a path exists on this server (the real disk by default): only such toolchain paths are required of a worker. */
  serverHas?(path: string): boolean;
  /** The workers page's board; without it jobs are shown nowhere and no machine on call takes one. */
  page?: Pick<PageBoard, "open" | "gate">;
}

/** What a job learns and reads about memory (memory-store.ts and memory-watch.ts in the server). */
export interface JobMemoryDeps {
  /** Memory the job will need, MB, from its last runs or runs like it; null when there is none. */
  needMB(job: JobIdentity): number | null;
  /** A run ended: its peak, and whether the kernel stopped it for lack of memory (with the memory of the machine it ran on, and whether it had the machine to itself). */
  recordRun(run: { key: string; machine: string; label: string; peakBytes: number | null; oom: boolean; capBytes: number | null; shared?: boolean; text?: string }): void;
  /** A run started on a machine (`local` for this server). */
  countJob(place: string): void;
  /** Memory a job may use on this server now, MB, with what Cody keeps for itself taken off; null when unknown. */
  localSpareMB(): number | null;
  /** How long the command usually takes, ms; null when it has not succeeded lately. */
  usualMs?(key: string): number | null;
  /** How long the job would run on a machine with cores free for it, ms; null when nothing like it ran lately. */
  forecastMs?(job: JobIdentity, machine: string): number | null;
  /** How long such jobs take there, typically and at most; null when nothing like it ran lately. */
  usualRun?(job: JobIdentity, machine: string): Usual | null;
  /** A run ended by itself: how long it took when it succeeded (time the machine stood still left out), and what it needed. */
  recordEnd?(job: JobIdentity, run: { machine: string; ms: number | null; bytes: number | null }): void;
}

type WorkerAcquired = Extract<Acquired, { kind: "worker" }>;

/**
 * What one attempt came to: the final answer, or "try again" (excluding the machine that failed).
 * The answer is built by a function that runs AFTER the attempt's cleanup, so that a copy that
 * could not be deleted is in it.
 */
type Step =
  | { kind: "done"; build: () => JobResult }
  /**
   * `rerun`: the command had started there and its run was lost (the job's one re-run); `lost`: the machine went away
   * (the page hears of a lost run); `away`: it dropped out or did not take the job, which may be over in a minute;
   * `minCapMB`: it ran out of memory there, so only a machine with more may take it.
   */
  | { kind: "again"; machineId: string; note: string; rerun: boolean; lost?: boolean; away?: true; minCapMB?: number };

/** What went to a worker for one attempt: files and their size (the project and what it builds from outside itself), and how long it took. */
interface Copied {
  ms: number;
  files: number;
  bytes: number;
}

/** One run being watched for taking too long. */
interface Watched {
  machine: string;
  where: string;
  limitMs: number;
  sink: OutputSink;
  /** How long it has run, the time the machine stood still left out. */
  ran(): number;
  /** The machine stands still, so nothing can be read there. */
  paused?(): boolean;
  look?(signal: AbortSignal): Promise<JobActivity | null>;
}

const MIB = 1024 * 1024;

/** What the progress says while a machine on call stands still. */
function standsStill(label: string): string {
  return `${label} stands still for a game; the job goes on when it ends`;
}

/** The line the job wrapper prints when it could not show the project at its server path. */
const NOT_MAPPED = /^\[cody\] not run at \S+ \((.+?)\): it runs in .+ on the worker, so paths under (\S+) do not resolve here$/m;

function workerName(machine: WorkerMachine): string {
  const { facts } = machine;
  return facts ? `worker "${machine.label}" (${facts.arch}, ${formatCount(facts.cpus, "core")})` : `worker "${machine.label}"`;
}

function failure(text: string): JobResult {
  return { text, isError: true };
}

class JobRun {
  private readonly jobId: string;
  private readonly startedAt: number;
  private readonly excluded = new Set<string>();
  /** Those of them that dropped out, to be asked once more when nobody else can take the job. */
  private readonly away = new Set<string>();
  private askedAgain = false;
  /** What happened in earlier attempts, in order. */
  private readonly notes: string[] = [];
  /** Things that went wrong around the job (a copy that could not be deleted). */
  private readonly problems: string[] = [];
  private readonly localFit: LocalFit;
  /** Runs started so far (each has its own output file). */
  private runs = 0;
  /** The newest output belongs to a run that was lost and is not the final one. */
  private lostRun = false;
  /** Lost runs that were run again: one at most, whether the connection went or the memory ran out. */
  private reruns = 0;
  /** After running out of memory: only a machine with more than this, MB, may take the job. */
  private minCapMB: number | null = null;
  /** The command's entry in the memory ledger, and what it needed lately (MB). */
  private readonly memoryKey: string;
  private readonly identity: JobIdentity;
  private readonly needMB: number | null;
  /** Toolchain paths the command names that a worker must have (those inside the project are copied with it). */
  private readonly needs: string[];
  private sink: OutputSink | null = null;
  private scratch: string | null | undefined;
  /** What the newest attempt on a worker did with the directories the project builds from outside itself. */
  private outsideLines: string[] = [];
  readonly progress: Progress;
  /** The page's stop button. */
  private readonly stopper = new AbortController();
  /** Cancelled by the caller or by the page. */
  private readonly signal: AbortSignal;
  private readonly usualMs: number | null;
  private ticket: JobTicket | undefined;
  /** The job was cut off twice: the page hears it was lost, not that it failed. */
  private lostTwice = false;
  /** How long the newest attempt should take where it runs, and on the next best worker. */
  private expected: WorkerAcquired["expected"] | null = null;
  /** The machine on call the current attempt is on. */
  private onCall: { gate: MachineGate; label: string } | null = null;

  constructor(
    private readonly request: JobRequest,
    private readonly ctx: JobContext,
    private readonly deps: JobDeps,
    private readonly tree: Tree,
    /** What is copied to a worker. */
    private files: FileList,
    private readonly relist: () => Promise<Outcome<FileList>>,
    private readonly resultPaths: string[],
    private readonly outside: OutsideDirs,
  ) {
    this.startedAt = deps.now();
    this.jobId = newJobId(Math.max(0, Math.floor(this.startedAt)));
    this.localFit = request.fallbackLocal ? deps.localFit(request) : { ok: false, why: "fallbackLocal is off" };
    this.memoryKey = estimateKey(tree.root, request.command);
    this.identity = { key: this.memoryKey, project: tree.root, kind: jobKind(request.command, request.tools) };
    this.needMB = deps.memory?.needMB(this.identity) ?? null;
    const has = deps.serverHas ?? fs.existsSync;
    const copiedRoots = [tree.root, ...outside.dirs.map((dir) => dir.path)];
    this.needs = toolPaths(request.command, os.homedir()).filter((entry) => !copiedRoots.some((root) => entry === root || entry.startsWith(`${root}/`)) && has(entry));
    this.progress = new Progress({ emit: ctx.onProgress, tail: (count) => this.sink?.tail(count) ?? [] });
    this.signal = ctx.signal ? AbortSignal.any([ctx.signal, this.stopper.signal]) : this.stopper.signal;
    this.usualMs = deps.memory?.usualMs?.(this.memoryKey) ?? null;
    this.ticket = deps.page?.open({
      id: this.jobId,
      sessionId: ctx.sessionId,
      agent: ctx.agent ?? null,
      what: jobWhat(request.command, request.intent),
      usualMs: this.usualMs,
      stop: () => this.stopper.abort(),
      output: (maxBytes) => this.sink?.recent(maxBytes) ?? "",
    });
  }

  /** The headline, which says so while a machine on call stands still. */
  private say(status: string | (() => string)): void {
    const text = typeof status === "function" ? status : () => status;
    this.progress.setStatus(() => (this.onCall?.gate.paused() ? standsStill(this.onCall.label) : text()));
  }

  /** Report the job's end to the page. */
  close(result: JobResult): void {
    const ended: JobEnd = this.signal.aborted ? "stopped" : this.lostTwice ? "lost" : result.isError ? "failed" : "ok";
    this.ticket?.end(ended);
  }

  /** The job is over, however it went. */
  dispose(): void {
    this.ticket?.end("failed");
    this.progress.stop();
  }

  private elapsed(since: number): string {
    return formatDuration(this.deps.now() - since);
  }

  private logDirectory(): string {
    if (this.scratch === undefined) this.scratch = this.ctx.scratchDir ?? ensureSessionScratch(this.ctx.sessionId);
    return this.scratch ? path.join(this.scratch, "workers") : path.join(os.tmpdir(), "cody-worker-logs");
  }

  private newSink(): OutputSink {
    this.runs += 1;
    this.lostRun = false;
    const suffix = this.runs > 1 ? `-${this.runs}` : "";
    const sink = new OutputSink({ logPath: path.join(this.logDirectory(), `${this.jobId}${suffix}.log`) });
    this.sink = sink;
    if (sink.hasLog && sink.logPath) this.ctx.onLog?.(sink.logPath);
    return sink;
  }

  /**
   * Watch a run that has started: `suffix` is what its status line adds while it
   * is late, `printed` is called for every piece of output, `stop` when it ended.
   */
  private watch(run: Watched): { printed(): void; suffix(): string; stop(): void } {
    const usual = this.deps.memory?.usualRun?.(this.identity, run.machine) ?? null;
    const stopped = new AbortController();
    let printedAt = 0;
    let askedAtMs: number | null = null;
    let times = 0;
    const now = () => {
      const ranMs = run.ran();
      return { ranMs, quietMs: ranMs - printedAt, usual, askedAtMs };
    };
    const ask = async () => {
      askedAtMs = run.ran();
      const nth = (times += 1);
      const activity = (await run.look?.(stopped.signal)) ?? null;
      if (stopped.signal.aborted) return;
      const lastLine = run.sink.tail(20).findLast((line) => line.trim())?.trim().slice(0, QUOTED_CHARS) ?? null;
      this.ctx.onQuestion?.(questionText({ ...now(), where: run.where, limitMs: run.limitMs, lines: run.sink.lineCount, lastLine, logPath: run.sink.hasLog ? run.sink.logPath : null, activity }), nth);
    };
    const timer = setInterval(() => {
      if (run.paused?.()) return;
      const job = now();
      this.ticket?.late(isLate(job) ? { usualMs: usual?.typicalMs ?? null, quietSince: this.deps.now() - job.quietMs } : null);
      if (this.ctx.onQuestion && shouldAsk(job)) void ask();
    }, this.deps.timing.watchMs);
    timer.unref();
    return {
      printed: () => {
        printedAt = run.ran();
      },
      suffix: () => lateSuffix(now()),
      stop: () => {
        clearInterval(timer);
        stopped.abort();
        this.ticket?.late(null);
      },
    };
  }

  /**
   * The time limit on the machine it got. The usual 30 minutes once ended an
   * iPhone build that Cody itself had expected to take an hour where it sent
   * it. A limit the agent chose stays: it is often its guard against hanging.
   */
  private limitFor(expectedMs: number | undefined): number {
    const { timeoutMs, usualLimit } = this.request;
    return usualLimit && expectedMs !== undefined ? Math.max(timeoutMs, Math.min(Math.round(LIMIT_ROOM * expectedMs), MAX_TIMEOUT_SECONDS * 1000)) : timeoutMs;
  }

  async run(): Promise<JobResult> {
    const { request, deps } = this;
    for (;;) {
      this.ticket?.waiting();
      this.say("Choosing a worker…");
      const acquired = await deps.scheduler.acquire(
        {
          arch: request.arch,
          tools: request.tools,
          excluded: this.excluded,
          local: this.localAllowed(),
          needMB: this.needMB,
          minCapMB: this.minCapMB,
          copyMB: Math.ceil((this.files.bytes + this.outside.dirs.reduce((sum, dir) => sum + dir.bytes, 0)) / MIB),
          usualMs: this.usualMs,
          runMs: (machineId) => deps.memory?.forecastMs?.(this.identity, machineId) ?? null,
          owner: this.ctx.sessionId,
        },
        {
          signal: this.signal,
          onWaiting: (info) => {
            this.ticket?.wake(info.waking !== undefined);
            this.say(info.waking !== undefined
              ? `Waking ${info.waking}… (${formatDuration(info.waitedMs)})`
              : `Waiting for a worker (${info.position} of ${info.waiting}, ${formatDuration(info.waitedMs)}): ${info.why}`);
          },
        },
      );
      if (acquired.kind === "aborted") return this.cancelled("waiting");
      if (acquired.kind === "refused") {
        if (this.askedAgain || this.away.size === 0) return this.refused(acquired.why);
        this.askedAgain = true;
        for (const id of this.away) this.excluded.delete(id);
        this.notes.push("No other worker could take the job, so Cody asked the one that had dropped out once more.");
        continue;
      }
      this.ticket?.place(acquired.kind === "local" ? "local" : acquired.lease.machine.id);
      const step = acquired.kind === "local" ? await this.runHereLeased(acquired) : await this.runOnWorker(acquired);
      if (step.kind === "done") return step.build();
      this.excluded.add(step.machineId);
      if (step.away) this.away.add(step.machineId);
      this.notes.push(step.note);
      if (step.minCapMB !== undefined) this.minCapMB = Math.max(this.minCapMB ?? 0, step.minCapMB);
      if (step.rerun) {
        this.lostRun = true;
        this.reruns += 1;
        if (step.lost) this.ticket?.lost();
        if (this.reruns > 1) {
          this.lostTwice = true;
          return this.cutOffTwice();
        }
      }
    }
  }

  /** This server may take the job: it fits, and after the job ran out of memory somewhere it has more than that to spare (unknown counts as enough). */
  private localAllowed(): boolean {
    if (!this.localFit.ok || this.minCapMB === null) return this.localFit.ok;
    const spare = this.deps.memory?.localSpareMB() ?? null;
    return spare === null || spare >= this.minCapMB;
  }

  // ── On a worker ────────────────────────────────────────────────────────────

  private async runOnWorker(acquired: WorkerAcquired): Promise<Step> {
    const { lease } = acquired;
    const { machine } = lease;
    if (acquired.caveat) this.notes.push(`Memory: ${acquired.caveat}.`);
    this.expected = acquired.expected ?? null;
    let directory = "";
    let reached = false;
    let unsubscribe = () => {};
    const gate = machine.onCall ? this.deps.page?.gate(machine.id) : undefined;
    if (gate) {
      this.onCall = { gate, label: machine.label };
      unsubscribe = gate.subscribe(() => {
        this.ticket?.paused(gate.paused());
        this.progress.poke();
      });
    }
    try {
      // A name of its own on a machine it was on before: what still ends there must not take this run with it.
      directory = jobDirectory(this.deps.workRoot, this.askedAgain ? newJobId() : this.jobId);
      return await this.attemptOnWorker(acquired, directory, () => {
        reached = true;
      });
    } finally {
      if (directory) {
        this.say(`Cleaning up on ${machine.label}…`);
        const problem = await this.cleanup(machine, directory);
        // A machine that never took the project has nothing worth reporting.
        if (problem && reached) this.problems.push(`The copy of the project on ${workerName(machine)} could not be deleted (${problem}); it stays in ${directory} on that machine until someone removes it.`);
      }
      unsubscribe();
      gate?.dispose();
      this.onCall = null;
      lease.release();
    }
  }

  /**
   * Before a new connection to a machine on call: waits while it stands still.
   * "go" at once for every other worker.
   */
  private async connect(): Promise<"go" | "lost" | "cancelled"> {
    if (!this.onCall) return "go";
    const state = await this.onCall.gate.ready(this.signal);
    return state === "ready" ? "go" : state === "lost" ? "lost" : "cancelled";
  }

  /** What a copy needs to know of a machine on call; cancelled by a page `no` as well. */
  private transferOptions(): { signal: AbortSignal; pause?: MachineGate; patient?: boolean } {
    const gate = this.onCall?.gate;
    return gate ? { signal: AbortSignal.any([this.signal, gate.lost]), pause: gate, patient: true } : { signal: this.signal };
  }

  /** The page said `no` (and nobody cancelled): the machine is gone for this job. */
  private machineGone(): boolean {
    return (this.onCall?.gate.lost.aborted ?? false) && !this.signal.aborted;
  }


  private async attemptOnWorker(acquired: WorkerAcquired, directory: string, reached: () => void): Promise<Step> {
    const { request, ctx, deps, tree } = this;
    const { machine } = acquired.lease;
    const name = workerName(machine);
    const label = machine.label;

    const gone: Step = { kind: "again", machineId: machine.id, rerun: false, away: true, note: `${name} is not available any more (the workers page says so), so the command was not started there.` };
    let copy: CopyInResult;
    for (let round = 1; ; round += 1) {
      const { files } = this;
      const what = `Copying ${formatCount(files.files.length, "file")} (${formatBytes(files.bytes)}) to ${label}…`;
      this.say(what);
      const state = await this.connect();
      if (state === "lost") return gone;
      if (state === "cancelled") return { kind: "done", build: () => this.cancelled("copying", name) };
      copy = await copyIn({
        shell: deps.shell,
        destination: machine.destination,
        directory,
        tree,
        files: files.files,
        ...this.transferOptions(),
        stallMs: deps.timing.stallMs,
        onMoved: (bytes) => {
          this.say(`${what} ${formatBytes(bytes)} sent`);
        },
      });
      if (copy.ok || copy.fault !== "local" || !copy.vanished) break;
      // Files went away between listing and packing. The list is made again, for what came in their place; a folder that
      // never stands still (a test's output) must not stop the job, so in the end it runs without them.
      if (round === COPY_ROUNDS) {
        if (!copy.rest) break;
        this.notes.push("Some files went away while the project was copied, so the copy does not have them.");
        copy = { ok: true, ...copy.rest };
        break;
      }
      const listed = await this.relist();
      if (this.signal.aborted) return { kind: "done", build: () => this.cancelled("copying", name) };
      if (!listed.ok) return { kind: "done", build: () => failure(listed.message) };
      this.files = listed.value;
      await this.cleanup(machine, directory);
    }
    if (!copy.ok) {
      if (this.machineGone()) return gone;
      if (copy.fault === "cancelled") return { kind: "done", build: () => this.cancelled("copying", name) };
      if (copy.fault === "local") return { kind: "done", build: () => failure(`The project could not be packed for ${name}: ${copy.message}`) };
      return { kind: "again", machineId: machine.id, rerun: false, away: true, note: `${name} could not take the project: ${describeReason(copy.reason, copy.detail)}.` };
    }
    reached();
    this.deps.memory?.countJob(machine.id);
    const map: ExecMap | undefined = machine.facts && machine.facts.mapPaths.length > 0 ? { project: tree.root, anchors: machine.facts.mapPaths } : undefined;
    const copied: Copied = { ms: copy.ms, files: this.files.files.length, bytes: this.files.bytes };
    const outside = await this.copyOutside(machine, directory, map, copied);
    if ("step" in outside) return this.machineGone() ? gone : outside.step;

    const second = await this.connect();
    if (second === "lost") return gone;
    if (second === "cancelled") return { kind: "done", build: () => this.cancelled("copying", name) };
    const gate = this.onCall?.gate;
    const token = newToken();
    const sink = this.newSink();
    // The wrapper's first line says when it could not show the project at its server path (see JOB_WRAPPER in remote.ts).
    let head = "";
    let runStartedAt = deps.now();
    let pausedBefore = 0;
    /** How long it has run, the time the machine stood still left out. */
    const ran = () => deps.now() - runStartedAt - ((gate?.pausedMs() ?? 0) - pausedBefore);
    const limitMs = this.limitFor(acquired.expected?.ms);
    let watch: ReturnType<JobRun["watch"]> | undefined;
    const execution = await executeOnWorker({
      shell: deps.shell,
      destination: machine.destination,
      command: buildExecCommand({
        directory,
        cwdRel: tree.cwdRel,
        command: request.command,
        token,
        ...(map ? { map } : {}),
        ...(outside.mounted.length > 0 ? { external: outside.mounted } : {}),
        ...(ctx.scratchDir ? { scratch: path.basename(ctx.scratchDir) } : {}),
        needs: this.needs,
        bookedMB: this.needMB ?? UNKNOWN_NEED_MB,
      }),
      token,
      timeoutMs: limitMs,
      signal: this.signal,
      ...(gate ? { pause: gate, lost: gate.lost, patient: true } : {}),
      timing: deps.timing,
      onStarted: () => {
        runStartedAt = deps.now();
        pausedBefore = gate?.pausedMs() ?? 0;
        this.ticket?.running();
        const running = (watch = this.watch({
          machine: machine.id,
          where: name,
          limitMs,
          sink,
          ran,
          look: (signal) => readActivity(deps.shell, machine.destination, directory, { signal, ...(gate ? { patient: true } : {}) }),
          ...(gate ? { paused: () => gate.paused() } : {}),
        }));
        this.say(() => `Running on ${label} · ${formatDuration(ran())}${running.suffix()}`);
      },
      onOutput: (text) => {
        if (head.length < 4096) head += text;
        sink.write(text);
        watch?.printed();
        this.progress.poke();
      },
    });
    watch?.stop();
    sink.end();
    const ranMs = ran();
    const refused = map ? NOT_MAPPED.exec(head) : null;
    if (refused && (execution.kind === "exited" || execution.kind === "timeout")) {
      this.notes.push(`${name} did not show the project at its server path (${refused[1]}), so the command ran in a plain copy and paths under ${refused[2]} did not resolve there: a "not found" or "no such file" failure may come from that, not from the command.`);
    }

    if (execution.kind === "cancelled") return { kind: "done", build: () => this.cancelled("running", name) };
    if (execution.kind === "no_start") {
      if (this.machineGone()) return gone;
      return { kind: "again", machineId: machine.id, rerun: false, away: true, note: `${name} did not start the command: ${describeReason(execution.reason, execution.detail)}.` };
    }
    if (execution.kind === "dropped") {
      const saved = sink.hasLog && sink.logPath ? ` Its output until then (${formatCount(sink.lineCount, "line")}) is in ${sink.logPath}.` : "";
      const why = this.machineGone() ? "the workers page says it is not available any more" : describeReason(execution.reason, execution.detail);
      return {
        kind: "again",
        machineId: machine.id,
        rerun: true,
        lost: true,
        away: true,
        note: `${name} went away while the command was running, after ${formatDuration(ranMs)} (${why}), so that run was lost and no result files were copied.${saved} Cody ran the command again from the start.`,
      };
    }
    if (execution.kind === "timeout") {
      const ended = execution.code === null ? "" : ` It ended with exit code ${execution.code}.`;
      const raised = limitMs > request.timeoutMs ? `, more than usual because jobs like it were expected to take ${formatDuration(acquired.expected?.ms ?? 0)} there` : "";
      return {
        kind: "done",
        build: () =>
          this.compose(
            `Stopped after ${formatDuration(ranMs)}: the command was still running when its time limit (${Math.round(limitMs / 1000)} s${raised}) ran out, so Cody ended it on ${name}.${ended} No result files were copied back.`,
            true,
            [...this.outsideLines, this.timingLine(acquired.waitedMs, copied, ranMs, null)],
            sink,
          ),
      };
    }

    const missing = execution.code === 97 ? new RegExp(`^@@cody-${token}-missing: (.*)$`, "m").exec(head) : null;
    if (missing) {
      // The command never started, so there is no output of it to show.
      this.sink = null;
      return { kind: "again", machineId: machine.id, rerun: false, note: `${name} does not have ${missing[1]}, which the command uses, so it was not run there.` };
    }

    // The command ended by itself with `execution.code`. What it needed is remembered (a run cut short says less, so it is not).
    const capMB = machine.facts?.memMB ?? null;
    const peak = execution.memory?.peakBytes ?? null;
    const oom = killedForMemory(execution.code, execution.memory);
    const shared = acquired.lease.shared?.() ?? false;
    const oomText = `${label} ran out of memory: its kernel stopped the command after ${formatDuration(ranMs)} (the worker has ${capMB !== null ? `${gigabytes(capMB * MIB)} GB of` : "an unknown amount of"} memory${peak !== null ? `; the command's processes held ${gigabytes(peak)} GB at the last reading` : ""})`;
    deps.memory?.recordRun({ key: this.memoryKey, machine: machine.id, label, peakBytes: peak, oom, capBytes: capMB !== null ? capMB * MIB : null, ...(shared ? { shared } : {}), ...(oom ? { text: `${oomText}.` } : {}) });
    if (oom) {
      deps.memory?.recordEnd?.(this.identity, { machine: machine.id, ms: null, bytes: (shared && peak) || Math.max(peak ?? 0, (capMB ?? 0) * MIB) || null });
      if (this.reruns === 0) {
        // Within what was booked for it, it was not the job that filled the machine: any other one will do.
        const overran = peak === null || peak > (this.needMB ?? UNKNOWN_NEED_MB) * MIB;
        const saved = sink.hasLog && sink.logPath ? ` Its output (${formatCount(sink.lineCount, "line")}) is in ${sink.logPath}.` : "";
        return {
          kind: "again",
          machineId: machine.id,
          rerun: true,
          ...(capMB !== null && overran ? { minCapMB: capMB } : {}),
          note: `${oomText}, so that run was lost and no result files were copied.${saved} Cody looked for ${capMB !== null && overran ? `a machine with more than ${gigabytes(capMB * MIB)} GB of memory` : "another machine"} to run it again.`,
        };
      }
      return { kind: "done", build: () => this.finished(name, execution.code, ranMs, acquired.waitedMs, copied, null, sink, [`${oomText}. This was already its second run, so Cody did not run it again; no result files were copied.`]) };
    }
    deps.memory?.recordEnd?.(this.identity, { machine: machine.id, ms: execution.code === 0 ? ranMs : null, bytes: peak });
    const back = this.resultPaths.length > 0 ? await this.bringBack(machine, directory, token) : null;
    if (back === "lost") {
      return {
        kind: "again",
        machineId: machine.id,
        rerun: true,
        lost: true,
        away: true,
        note: `${name} stopped being available while the result files were being copied back (the workers page says so), so that run was lost. Cody ran the command again from the start.`,
      };
    }
    return { kind: "done", build: () => this.finished(name, execution.code, ranMs, acquired.waitedMs, copied, back, sink) };
  }

  /**
   * Copy the directories the project builds from outside itself next to the
   * job directory, the ones this worker can show at their own paths. One that
   * cannot be packed here is left out (the job runs as it would have without
   * it); a worker that fails takes the attempt with it, as with the project.
   */
  private async copyOutside(machine: WorkerMachine, directory: string, map: ExecMap | undefined, total: Copied): Promise<{ step: Step } | { mounted: string[] }> {
    const { deps } = this;
    const name = workerName(machine);
    const lines: string[] = [];
    const usable = new Set(mountableExternal(map, this.outside.dirs.map((dir) => dir.path)));
    const mounted: string[] = [];
    const left: string[] = [];
    for (const dir of this.outside.dirs) {
      if (!usable.has(dir.path)) {
        left.push(dir.path);
        continue;
      }
      const sizes = `${formatCount(dir.files.length, "file")} (${formatBytes(dir.bytes)})`;
      this.say(`Copying ${dir.path}, ${sizes}, to ${machine.label}…`);
      const state = await this.connect();
      if (state === "lost") return { step: { kind: "again", machineId: machine.id, rerun: false, away: true, note: `${name} is not available any more (the workers page says so), so the command was not started there.` } };
      if (state === "cancelled") return { step: { kind: "done", build: () => this.cancelled("copying", name) } };
      let copy = await copyIn({
        shell: deps.shell,
        destination: machine.destination,
        directory: `${directory}-ext${dir.path}`,
        tree: { root: dir.path, cwd: dir.path, cwdRel: "", isGit: false },
        files: dir.files,
        ...this.transferOptions(),
        stallMs: deps.timing.stallMs,
      });
      if (!copy.ok && copy.fault === "local" && copy.rest) {
        lines.push(`Some files went away while ${dir.path} was copied, so the copy does not have them.`);
        copy = { ok: true, ...copy.rest };
      }
      if (!copy.ok) {
        if (copy.fault === "cancelled") return { step: { kind: "done", build: () => this.cancelled("copying", name) } };
        if (copy.fault === "worker") {
          return { step: { kind: "again", machineId: machine.id, rerun: false, away: true, note: `${name} could not take ${dir.path}, which the project builds from: ${describeReason(copy.reason, copy.detail)}.` } };
        }
        lines.push(`${dir.path}, which the project builds from, could not be packed (${copy.message}), so the job ran without it.`);
        continue;
      }
      total.ms += copy.ms;
      total.files += dir.files.length;
      total.bytes += dir.bytes;
      mounted.push(dir.path);
      lines.push(`Also copied ${dir.path}, ${sizes}, which the project builds from (a Cargo path dependency outside it), to the same path for the job.`);
    }
    if (left.length > 0) {
      const one = left.length === 1;
      lines.push(`${left.join(", ")}, which the project builds from, ${one ? "was" : "were"} not copied: this worker cannot show ${one ? "it" : "them"} at the same path, so the build may not find ${one ? "it" : "them"}.`);
    }
    if (this.outside.note) lines.push(`${this.outside.note}.`);
    this.outsideLines = lines;
    return { mounted };
  }

  /** The results, or "lost" when the machine on call stopped being available first. */
  private async bringBack(machine: WorkerMachine, directory: string, token: string): Promise<CopyBackResult | "lost"> {
    const { deps, tree } = this;
    const run = async (): Promise<CopyBackResult | "lost"> => {
      const state = await this.connect();
      if (state === "lost") return "lost";
      if (state === "cancelled") return { ok: false, message: "cancelled", cancelled: true, report: null };
      const back = await copyBack({ shell: deps.shell, destination: machine.destination, directory, token, tree, paths: this.resultPaths, ...this.transferOptions(), stallMs: deps.timing.stallMs });
      return !back.ok && this.machineGone() ? "lost" : back;
    };
    this.say(`Copying results back from ${machine.label}…`);
    let back = await run();
    if (back !== "lost" && !back.ok && !back.cancelled) {
      this.notes.push(`Copying the results back failed once (${back.message}); Cody tried again.`);
      back = await run();
    }
    return back;
  }

  private async cleanup(machine: WorkerMachine, directory: string): Promise<string | null> {
    // A machine on call that is not ready is left alone (its next check removes finished jobs' copies), and a
    // game starting meanwhile must not hold the answer back.
    const gate = this.onCall?.gate;
    if (gate && !gate.open()) return null;
    const left = new AbortController();
    const unsubscribe = gate?.subscribe(() => {
      if (!gate.open()) left.abort();
    });
    try {
      const result = await runRemote(this.deps.shell, machine.destination, buildCleanupCommand(directory, this.deps.workRoot), { timeoutMs: this.deps.timing.cleanupTimeoutMs, signal: left.signal, patient: gate !== undefined });
      if (result.code === 0 || result.aborted) return null;
      if (result.timedOut) return "the cleanup did not finish in time";
      const failed = describeRemoteFailure(result);
      return describeReason(failed.reason, failed.detail);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      unsubscribe?.();
    }
  }

  // ── On this server ─────────────────────────────────────────────────────────

  /** The slot on this server is the scheduler's to ration: it is given back whatever happens to the run. */
  private async runHereLeased(acquired: { why: string; waitedMs: number; release(): void }): Promise<Step> {
    try {
      return await this.runHere(acquired.why, acquired.waitedMs);
    } finally {
      acquired.release();
    }
  }

  private async runHere(why: string, waitedMs: number): Promise<Step> {
    const { request, deps, tree } = this;
    const sink = this.newSink();
    const runStartedAt = deps.now();
    deps.memory?.countJob("local");
    this.ticket?.running();
    const watch = this.watch({ machine: "local", where: "this server", limitMs: request.timeoutMs, sink, ran: () => deps.now() - runStartedAt });
    this.say(() => `Running on this server · ${this.elapsed(runStartedAt)}${watch.suffix()}`);
    const outcome = await deps.runLocal({
      command: request.command,
      cwd: tree.cwd,
      scratchDir: this.ctx.scratchDir ?? null,
      timeoutMs: request.timeoutMs,
      signal: this.signal,
      onOutput: (text) => {
        sink.write(text);
        watch.printed();
        this.progress.poke();
      },
    });
    watch.stop();
    sink.end();
    const ranMs = deps.now() - runStartedAt;
    const where = `this server instead of a worker (${why})`;
    const timing = `Timing: ${waitedMs >= 1000 ? `waited ${formatDuration(waitedMs)}, ` : ""}ran ${formatDuration(ranMs)}; ${this.elapsed(this.startedAt)} in all.`;
    const inPlace = `Nothing was copied: the command ran in ${tree.cwd}, so its files are already in the workspace.`;

    if (outcome.startError) return { kind: "done", build: () => failure(`The command could not be started on this server: ${outcome.startError}`) };
    // What a run that ended by itself needed is remembered (a run cut short says less, so it is not).
    const ended = !outcome.timedOut && !outcome.aborted;
    const oom = ended && killedForMemory(outcome.code, outcome.memory);
    const peak = outcome.memory.peakBytes;
    const oomText = `This server ran out of memory and its kernel stopped the command after ${formatDuration(ranMs)}${peak !== null ? ` (its processes held ${gigabytes(peak)} GB at the last reading)` : ""}; Cody's own processes are stopped last, so Cody kept running.`;
    if (ended) deps.memory?.recordRun({ key: this.memoryKey, machine: "local", label: "this server", peakBytes: peak, oom, capBytes: null, ...(oom ? { text: oomText } : {}) });
    if (ended) deps.memory?.recordEnd?.(this.identity, { machine: "local", ms: !oom && outcome.code === 0 ? ranMs : null, bytes: peak });
    if (outcome.aborted) return { kind: "done", build: () => this.cancelled("running", "this server") };
    if (outcome.timedOut) {
      return {
        kind: "done",
        build: () =>
          this.compose(
            `Stopped after ${formatDuration(ranMs)}: the command was still running when its time limit (${Math.round(request.timeoutMs / 1000)} s) ran out, so Cody ended it on ${where}.`,
            true,
            [timing],
            sink,
          ),
      };
    }
    if (outcome.code === null) {
      return { kind: "done", build: () => this.compose(`The command was stopped by signal ${outcome.signal ?? "unknown"} on ${where}.`, true, oom ? [oomText, inPlace, timing] : [inPlace, timing], sink) };
    }
    const details = oom ? [oomText, inPlace, timing] : [inPlace, timing];
    if (this.resultPaths.length > 0) details.push("The `results` paths were not copied: the command ran in place, so they are already in the workspace.");
    const headline = outcome.code === 0
      ? `Exit code 0: the command succeeded on ${where}.`
      : `Exit code ${outcome.code}: the command failed on ${where}.`;
    return { kind: "done", build: () => this.compose(headline, outcome.code !== 0, details, sink) };
  }

  // ── Answers ────────────────────────────────────────────────────────────────

  /** Why this worker, when jobs like it have run before: " (expected 2 min there, 5 min on Proxmox)". */
  private expectation(): string {
    if (!this.expected) return "";
    const { ms, next } = this.expected;
    return ` (expected ${formatDuration(ms)} there${next ? `, ${formatDuration(next.expectedMs)} on ${next.label}` : ""})`;
  }

  private timingLine(waitedMs: number, copy: Copied | null, ranMs: number | null, back: { ms: number } | null): string {
    const parts: string[] = [];
    if (waitedMs >= 1000) parts.push(`waited ${formatDuration(waitedMs)} for a worker`);
    if (copy) parts.push(`copied ${formatCount(copy.files, "file")} (${formatBytes(copy.bytes)}) to the worker in ${formatDuration(copy.ms)}`);
    if (ranMs !== null) parts.push(`ran ${formatDuration(ranMs)}${this.expectation()}`);
    if (back) parts.push(`copied the results back in ${formatDuration(back.ms)}`);
    return `Timing: ${parts.join(", ")}; ${this.elapsed(this.startedAt)} in all.`;
  }

  private finished(
    name: string,
    code: number,
    ranMs: number,
    waitedMs: number,
    copy: Copied,
    back: CopyBackResult | null,
    sink: OutputSink,
    first: readonly string[] = [],
  ): JobResult {
    const details: string[] = [...first];
    if (this.stopper.signal.aborted) details.push("A person stopped this job on the workers page, so not everything may have been brought back.");
    if (this.files.skipped > 0) details.push(`${formatCount(this.files.skipped, "entry", "entries")} were not copied to the worker (names that are not valid UTF-8, sockets, devices).`);
    details.push(...this.outsideLines);
    details.push(this.timingLine(waitedMs, copy, ranMs, back?.ok ? back : null));

    let incomplete: string | null = null;
    if (back?.ok) {
      const shown = back.missing.map((entry) => relativeToCwd(entry, this.tree.cwdRel));
      const sizes = `${formatCount(back.report.files, "file")} (${formatBytes(back.report.bytes)})`;
      const skipped = back.report.skippedCount > 0 ? ` ${formatCount(back.report.skippedCount, "link or special file", "links or special files")} in the results were not copied.` : "";
      if (shown.length === this.resultPaths.length) details.push(`Results: none of the requested paths exist on the worker (${shown.join(", ")}); nothing was copied back.`);
      else details.push(`Results: ${sizes} copied back into the workspace.${shown.length > 0 ? ` Not found on the worker: ${shown.join(", ")}.` : ""}${skipped}`);
      if (shown.length > 0) incomplete = `these requested result paths were not produced: ${shown.join(", ")}`;
    } else if (back) {
      const arrived = back.report && back.report.files > 0 ? ` ${formatCount(back.report.files, "file")} arrived before it failed and stay in the workspace; treat the results as incomplete.` : "";
      details.push(`Results: copying them back FAILED${back.cancelled ? " (cancelled)" : `: ${back.message}`}.${arrived}`);
      incomplete = "the result files could not be copied back";
    }

    let headline: string;
    if (code !== 0) headline = `Exit code ${code}: the command failed on ${name} after ${formatDuration(ranMs)}.`;
    else if (incomplete) headline = `Exit code 0, but the job is NOT complete: ${incomplete}. The command succeeded on ${name} in ${formatDuration(ranMs)}.`;
    else headline = `Exit code 0: the command succeeded on ${name} in ${formatDuration(ranMs)}.`;
    return this.compose(headline, code !== 0 || incomplete !== null, details, sink);
  }

  private cancelled(phase: "waiting" | "copying" | "running", where: string = ""): JobResult {
    const by = this.stopper.signal.aborted ? "A person stopped this job on the workers page" : "Cancelled";
    let text: string;
    if (phase === "waiting") text = `${by} while waiting for a worker: the command was never started.`;
    else if (phase === "copying") text = `${by} while the project was being copied to ${where}: the command was never started.`;
    else if (where === "this server") text = `${by} on this server: the command was stopped. Files it had already written stay in the workspace.`;
    else text = `${by} on ${where}: the command was stopped (or had not started yet) and nothing was copied back.`;
    return this.compose(text, true, [], this.sink);
  }

  private refused(why: string): JobResult {
    const { request } = this;
    const headline = this.reruns > 0
      ? `Failed: the first run was lost (see below) and no worker could take the job again: ${why}.`
      : `No worker could take this job, and it was not run: ${why}.`;
    const lines: string[] = [];
    if (!request.fallbackLocal) lines.push("fallbackLocal is false, so it was not run on this server either.");
    else if (!this.localFit.ok) lines.push(`It could not run on this server instead: ${this.localFit.why}.`);
    else if (this.minCapMB !== null) {
      const spare = this.deps.memory?.localSpareMB() ?? null;
      if (spare !== null) lines.push(`It could not run on this server instead: it has ${gigabytes(spare * MIB)} GB to spare after what Cody keeps for itself, not more than the ${gigabytes(this.minCapMB * MIB)} GB the job already ran out of.`);
    }
    return this.compose(headline, true, lines, this.sink);
  }

  private cutOffTwice(): JobResult {
    return this.compose(
      "Failed: the command was cut off before it finished twice (see below), so Cody did not run it a third time. Nothing here is a result of the command.",
      true,
      [],
      this.sink,
    );
  }

  private compose(headline: string, isError: boolean, details: string[], sink: OutputSink | null): JobResult {
    const lines = [headline, ...this.notes, ...details, ...this.problems];
    const output = sink ? this.outputBlock(sink) : [];
    return { text: output.length > 0 ? `${lines.join("\n")}\n\n${output.join("\n")}` : lines.join("\n"), isError };
  }

  private outputBlock(sink: OutputSink): string[] {
    const total = sink.lineCount;
    const lost = this.lostRun && sink === this.sink;
    if (total === 0) return [lost ? "The lost run printed nothing." : "The command printed nothing."];
    const tail = lastLines(sink.tail(TAIL_LINES), MAX_TAIL_BYTES);
    const lines: string[] = [];
    if (sink.hasLog && sink.logPath) lines.push(`Whole output: ${sink.logPath}${sink.logTruncated ? " (cut off at 32 MB)" : ""}`);
    const whose = lost ? " of the lost run" : "";
    lines.push(tail.shown < total ? `Last ${formatCount(tail.shown, "line")}${whose} (of ${total.toLocaleString("en-US")}):` : `Output${whose} (${formatCount(total, "line")}):`);
    lines.push(tail.text);
    return lines;
  }
}

/** Run one `run_on_worker` call. Never rejects: whatever went wrong is the answer. */
export async function runWorkerJob(request: JobRequest, ctx: JobContext, deps: JobDeps): Promise<JobResult> {
  const { signal } = ctx;
  try {
    const tree = await resolveTree(ctx.cwd, request.cwd, signal);
    if (!tree.ok) return failure(tree.message);
    const results = checkResultPaths(request.results, tree.value.cwdRel);
    if (!results.ok) return failure(results.message);
    const list = () => listTreeFiles(tree.value, request.include, signal);
    const files = await list();
    if (signal?.aborted) return failure("Cancelled before the command started.");
    if (!files.ok) return failure(files.message);
    const outside = await findOutsideDirs(tree.value, files.value, signal);
    if (signal?.aborted) return failure("Cancelled before the command started.");

    const run = new JobRun(request, ctx, deps, tree.value, files.value, list, results.value, outside);
    try {
      const result = await run.run();
      run.close(result);
      return result;
    } finally {
      run.dispose();
    }
  } catch (error) {
    return failure(`The job could not be run: ${error instanceof Error ? error.message : String(error)}`);
  }
}
