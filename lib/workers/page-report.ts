import { statfs } from "node:fs/promises";
import { readEnv } from "../env";
import { workerCheckOf, workerDiskOf } from "../machines/jobs";
import { getMachineStates, subscribeMachines } from "../machines/sampler";
import { listMachineConfigs } from "../machines/store";
import { ON_CALL_STATES, type MachineConfig, type MachineState, type OnCallState, type WorkersPageState } from "../machines/types";
import { getAgentDir } from "../omp/paths";
import { listAllSessions } from "../session-reader";
import { displaySessionTitle } from "../session-title";
import { startWorkerMonitor } from "./health";
import { pageBoard, type BoardEnded, type PageBoard, type PageOrders } from "./page-board";
import { readPageConfig, type PageConfig } from "./page-config";

/**
 * The reporter: what Cody's workers do goes to the workers page
 * (`POST <address>/api/report/cody`), and the page's answer goes on the board
 * (page-board.ts). Every few seconds while there are jobs or the page asks for
 * meter readings, else every fifteen, and at once when a job changes. With no
 * page set up there is no timer, no request and no cost. Every request is short
 * and one at a time, and nothing a job does ever waits for one.
 */

/** A request the page has not answered by then is given up. */
export const REPORT_TIMEOUT_MS = 4_000;
const BUSY_EVERY_MS = 2_000;
const IDLE_EVERY_MS = 15_000;
const RETRY_EVERY_MS = 5_000;
/** A job change is reported this soon, with whatever else changed meanwhile. */
const SOON_MS = 100;
const MAX_ANSWER_BYTES = 64 * 1024;
const OUTPUT_BYTES = 64 * 1024;
const MAX_WATCHED = 8;
const MAX_ORDER_IDS = 200;
const TITLE_CACHE_MS = 30_000;
const TITLE_WAIT_MS = 1_000;

export interface ReportDisk {
  free: number;
  total: number;
}

export interface ReportMachine {
  id: string;
  name: string;
  ready: boolean;
  cpu: number | null;
  mem: number | null;
  disk: ReportDisk | null;
}

export interface ReporterDeps {
  board: PageBoard;
  readConfig(): PageConfig | null;
  fetch: typeof fetch;
  /** Runs `run` once after `ms`; the returned function cancels it. */
  after(ms: number, run: () => void): () => void;
  now(): number;
  /** The server and its workers as they are now. */
  machines(): Promise<ReportMachine[]>;
  /** The chat's title; never rejects. */
  chatTitle(sessionId: string): Promise<string>;
  /** Cody's own public address, or null. */
  origin(): string | null;
  /** Keep the meter readings coming until the returned function is called. */
  holdMeters(): () => void;
}

const seconds = (ms: number): number => Math.floor(ms / 1000);

function ids(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((id): id is string => typeof id === "string").slice(0, MAX_ORDER_IDS);
}

/** The page's answer as orders, or null when it is not one. */
export function parseOrders(text: string): PageOrders | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  const watch = ids(body.watch);
  const stop = ids(body.stop);
  const closed = ids(body.closed);
  const onCall = body.on_call;
  if (typeof body.next !== "number" || !Number.isFinite(body.next) || typeof body.meters !== "boolean") return null;
  if (!watch || !stop || !closed || typeof onCall !== "object" || onCall === null || Array.isArray(onCall)) return null;
  return {
    next: body.next,
    watch,
    stop,
    // This server is never closed.
    closed: closed.filter((id) => id !== "local"),
    onCall: Object.fromEntries(Object.entries(onCall).filter((entry): entry is [string, OnCallState] => (ON_CALL_STATES as readonly unknown[]).includes(entry[1])).slice(0, MAX_ORDER_IDS)),
    meters: body.meters,
  };
}

/** The answer's body, or null when it is longer than an answer can be. */
async function readAnswer(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      void reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

export class PageReporter {
  private config: PageConfig | null = null;
  private unsubscribe: (() => void) | null = null;
  private cancelTimer: (() => void) | null = null;
  private timerAt = 0;
  private releaseMeters: (() => void) | null = null;
  private request: AbortController | null = null;
  /** A job changed while a report was on its way. */
  private again = false;
  private next = IDLE_EVERY_MS / 1000;
  private outcome: "connecting" | "connected" | "not_answering" = "connecting";

  constructor(private readonly deps: ReporterDeps) {}

  state(): WorkersPageState {
    return this.config ? this.outcome : "off";
  }

  /** At server start, and after the settings changed. */
  reload(): void {
    const config = this.deps.readConfig();
    if (config && this.config && config.url === this.config.url && config.token === this.config.token) return;
    this.stop();
    this.deps.board.reset();
    if (!config) return;
    this.config = config;
    this.outcome = "connecting";
    this.unsubscribe = this.deps.board.subscribe((change) => {
      if (change === "jobs") this.schedule(SOON_MS);
    });
    this.schedule(0);
  }

  stop(): void {
    this.config = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.request?.abort();
    this.request = null;
    this.again = false;
    this.releaseMeters?.();
    this.releaseMeters = null;
  }

  /** The next report in `ms`, or sooner when one is already due sooner. */
  private schedule(ms: number): void {
    if (this.request) {
      this.again = true;
      return;
    }
    const at = this.deps.now() + ms;
    if (this.cancelTimer && this.timerAt <= at) return;
    this.cancelTimer?.();
    this.timerAt = at;
    this.cancelTimer = this.deps.after(ms, () => {
      this.cancelTimer = null;
      void this.report();
    });
  }

  private async report(): Promise<void> {
    const { config } = this;
    if (!config || this.request) return;
    const request = new AbortController();
    this.request = request;
    this.again = false;
    const { board } = this.deps;
    let ok = false;
    try {
      const ended = board.endedJobs();
      const body = JSON.stringify(await this.build(ended));
      if (this.request !== request) return;
      board.sent();
      const response = await this.deps.fetch(`${config.url}/api/report/cody`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
        body,
        redirect: "error",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(REPORT_TIMEOUT_MS)]),
      });
      const text = await readAnswer(response);
      const orders = response.ok && text !== null ? parseOrders(text) : null;
      if (this.request !== request) return;
      if (orders) {
        ok = true;
        this.next = orders.next;
        board.answered(orders, ended);
      }
    } catch {
      // Not answering: everything goes on as without a page.
    }
    if (this.request !== request) return;
    this.request = null;
    this.outcome = ok ? "connected" : "not_answering";
    if (!ok) board.checkStale();
    this.syncMeters();
    this.schedule(this.wait(ok));
  }

  private wait(ok: boolean): number {
    if (this.again) return SOON_MS;
    const { board } = this.deps;
    const busy = board.currentJobs().length > 0 || board.endedJobs().length > 0 || board.meters();
    if (!ok) return busy ? BUSY_EVERY_MS : RETRY_EVERY_MS;
    return Math.min(Math.max(this.next * 1000, 1_000), busy ? BUSY_EVERY_MS : IDLE_EVERY_MS);
  }

  private syncMeters(): void {
    if (this.deps.board.meters()) {
      this.releaseMeters ??= this.deps.holdMeters();
    } else {
      this.releaseMeters?.();
      this.releaseMeters = null;
    }
  }

  private async build(ended: readonly BoardEnded[]) {
    const { board } = this.deps;
    const origin = this.deps.origin();
    const current = board.currentJobs();
    const [machines, chats] = await Promise.all([this.deps.machines(), Promise.all(current.map((job) => this.deps.chatTitle(job.sessionId)))]);
    const watched = board.watch().filter((id) => current.some((job) => job.id === id)).slice(0, MAX_WATCHED);
    const output: Record<string, string> = {};
    for (const id of watched) {
      const text = board.outputOf(id, OUTPUT_BYTES);
      if (text) output[id] = text;
    }
    return {
      v: 1,
      machines,
      jobs: current.map((job, index) => ({
        id: job.id,
        machine: job.machine,
        chat: chats[index],
        link: origin ? `${origin}/?session=${encodeURIComponent(job.sessionId)}` : null,
        what: job.what,
        state: job.paused ? "paused" : job.stage,
        since: seconds(job.since),
        started: job.started === null ? null : seconds(job.started),
        usual: job.usualMs === null ? null : Math.round(job.usualMs / 1000),
        wake: job.wake,
      })),
      ended: ended.map((job) => ({ id: job.id, at: seconds(job.at), result: job.result })),
      output,
    };
  }
}

// ── The real server ──────────────────────────────────────────────────────────

const share = (percent: number | null | undefined): number | null => (percent === null || percent === undefined ? null : Math.round(Math.min(Math.max(percent, 0), 100)) / 100);

async function localDisk(): Promise<ReportDisk | null> {
  try {
    const stats = await statfs(getAgentDir());
    return { free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize };
  } catch {
    return null;
  }
}

/** This server and every worker, with what is known of each without connecting to anything. */
export async function reportMachines(
  configs: readonly MachineConfig[],
  states: readonly MachineState[],
  onCall: (machineId: string) => OnCallState,
  disk: () => Promise<ReportDisk | null> = localDisk,
): Promise<ReportMachine[]> {
  const local = await disk();
  return configs.filter((config) => config.kind === "local" || config.worker).map((config) => {
    const state = states.find((candidate) => candidate.id === config.id);
    const away = config.onCall === true && onCall(config.id) !== "ready";
    const metrics = away ? null : (state?.metrics ?? null);
    const workerDisk = away ? null : workerDiskOf(config.id);
    return {
      id: config.id,
      name: config.name,
      ready: config.kind === "local" || (config.onCall ? !away : workerCheckOf(config.id)?.ok !== false && state?.status !== "offline"),
      cpu: share(metrics?.cpuPercent),
      mem: share(metrics?.memPercent),
      disk: config.kind === "local" ? local : workerDisk ? { free: workerDisk.freeBytes, total: workerDisk.totalBytes } : null,
    };
  });
}

const titles = new Map<string, { at: number; title: Promise<string> }>();

async function readTitle(sessionId: string): Promise<string> {
  try {
    const session = (await listAllSessions()).find((candidate) => candidate.id === sessionId);
    const first = session?.firstMessage === "(no messages)" ? "" : (session?.firstMessage.split("\n", 1)[0] ?? "");
    return (displaySessionTitle(session?.name) ?? displaySessionTitle(first) ?? "Chat").slice(0, 80);
  } catch {
    return "Chat";
  }
}

/** What the person calls the chat; "Chat" when nothing says it soon. */
export function chatTitle(sessionId: string): Promise<string> {
  const now = Date.now();
  let cached = titles.get(sessionId);
  if (!cached || now - cached.at > TITLE_CACHE_MS) {
    cached = { at: now, title: readTitle(sessionId) };
    titles.delete(sessionId);
    titles.set(sessionId, cached);
    if (titles.size > 200) titles.delete(titles.keys().next().value as string);
  }
  // A slow listing must not hold the report back; the next one has the title.
  const late = Promise.withResolvers<string>();
  const timer = setTimeout(late.resolve, TITLE_WAIT_MS, "Chat");
  timer.unref();
  return Promise.race([cached.title, late.promise]).finally(() => clearTimeout(timer));
}

function publicOrigin(): string | null {
  const raw = readEnv("PUBLIC_ORIGIN");
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function liveDeps(): ReporterDeps {
  return {
    board: pageBoard(),
    readConfig: readPageConfig,
    fetch,
    after(ms, run) {
      const timer = setTimeout(run, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
    now: Date.now,
    machines: () => reportMachines(listMachineConfigs(), getMachineStates(), (id) => pageBoard().onCall(id)),
    chatTitle,
    origin: publicOrigin,
    holdMeters: () => {
      const unsubscribe = subscribeMachines(() => {});
      const stopMonitor = startWorkerMonitor();
      return () => {
        unsubscribe?.();
        stopMonitor();
      };
    },
  };
}

declare global {
  var __codyWorkersPageReporter: PageReporter | undefined;
}

/** On globalThis: the server entry starts it and the Settings route reloads it. */
export function pageReporter(): PageReporter {
  return (globalThis.__codyWorkersPageReporter ??= new PageReporter(liveDeps()));
}

export function startPageReporter(): void {
  pageReporter().reload();
}

export function stopPageReporter(): void {
  globalThis.__codyWorkersPageReporter?.stop();
}
