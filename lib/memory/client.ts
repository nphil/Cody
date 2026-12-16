import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { existsSync, realpathSync } from "fs";
import { homedir } from "os";
import path from "path";
import { readEnv } from "../env";
import { resolveOmpBin } from "../omp/omp-cli";
import { isRecord } from "../type-guards";
import { readMemorySettings, type MemorySettings } from "./settings";

/**
 * The seam between Cody and omp's long-term memory for engines omp does not run. One Bun child
 * (lib/memory/worker.mjs) holds the memory open; this class starts it when first needed, speaks JSON lines to it,
 * bounds every call, and lets it go after a quiet spell, so a chat that never touches memory costs nothing.
 * A failure of any kind comes back as a MemoryUnavailableError with a plain reason; callers turn that into
 * "memory unavailable" and carry on, a memory fault must never break a turn.
 */

export class MemoryUnavailableError extends Error {}

/** How long a fresh worker may take to say it is ready. */
export const MEMORY_START_TIMEOUT_MS = 30_000;
/** One call. The first after a start loads the embedding model (about 11 s measured against the real omp; a warm call takes 1.5 s). */
export const MEMORY_CALL_TIMEOUT_MS = 45_000;
/** A worker nobody has used for this long is let go. */
export const MEMORY_IDLE_MS = 180_000;

interface Runtime {
  bun: string;
  ompDir: string;
  settings: MemorySettings;
}

function findBun(): string | null {
  const override = readEnv("MEMORY_BUN");
  if (override) return existsSync(override) ? override : null;
  const names = process.platform === "win32" ? ["bun.exe"] : ["bun"];
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), path.join(homedir(), ".bun", "bin"), "/usr/local/bin", "/opt/homebrew/bin"];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (dir && existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** The installed omp package: the folder above omp's own bin that holds its `src/mnemopi`. */
export function findOmpPackage(): string | null {
  const override = readEnv("MEMORY_OMP_DIR");
  if (override) return override;
  const bin = resolveOmpBin();
  if (!bin) return null;
  let folder = path.dirname(realpathSync(bin));
  for (let depth = 0; depth < 4; depth += 1) {
    if (existsSync(path.join(folder, "src", "mnemopi", "state.ts"))) return folder;
    folder = path.dirname(folder);
  }
  return null;
}

/** Why memory cannot be used right now, or the pieces to run it. */
export function resolveMemoryRuntime(): { ok: true; runtime: Runtime } | { ok: false; reason: string } {
  const settings = readMemorySettings();
  if (!settings.enabled) return { ok: false, reason: "omp's memory is switched off (Settings > Memory)" };
  if (settings.unsupported) return { ok: false, reason: settings.unsupported };
  const bun = findBun();
  if (!bun) return { ok: false, reason: "Bun, which runs omp's memory, was not found" };
  const ompDir = findOmpPackage();
  if (!ompDir) return { ok: false, reason: "the omp package with its memory modules was not found" };
  return { ok: true, runtime: { bun, ompDir, settings } };
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class Worker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private readonly pending = new Map<number, Pending>();
  private next = 1;
  private idle: NodeJS.Timeout | undefined;
  private key = "";

  /** Starts the child (or reuses it, restarting it when omp's memory settings changed) and resolves once it said ready. */
  private start(runtime: Runtime): Promise<void> {
    const { settings, ompDir, bun } = runtime;
    const config = JSON.stringify({
      ompDir,
      dbPath: settings.dbPath,
      scoping: settings.scoping,
      bank: settings.bank,
      noEmbeddings: settings.noEmbeddings,
      embeddingModel: settings.embeddingModel,
      embeddingQueryPrefix: settings.embeddingQueryPrefix,
      embeddingInputType: settings.embeddingInputType,
      denseMinCosine: settings.denseMinCosine,
      enhancedRecall: settings.enhancedRecall,
      recallLimit: settings.recallLimit,
    });
    if (this.child && this.key === config) return this.ready ?? Promise.resolve();
    this.stop("settings changed");
    this.key = config;
    const child = spawn(bun, [path.join(readEnv("PACKAGE_DIR") || process.cwd(), "lib", "memory", "worker.mjs")], {
      env: { ...process.env, CODY_MEMORY_CONFIG: config },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    // The last words the worker said on its error stream; they explain a start that fails.
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => {
      errors = (errors + chunk.toString("utf8")).slice(-400);
    });
    let buffered = "";
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new MemoryUnavailableError("the memory worker did not start in time"));
        this.stop("start timed out");
      }, MEMORY_START_TIMEOUT_MS);
      timer.unref();
      const ended = (why: string) => {
        clearTimeout(timer);
        reject(new MemoryUnavailableError(why));
        // A worker that stop() already replaced reports its exit late; the requests now pending belong to its successor.
        if (this.child !== child) return;
        this.failAll(why);
        this.child = null;
      };
      child.once("error", (error) => ended(`the memory worker could not start (${error.message})`));
      child.once("exit", () => ended(errors.trim() ? `the memory worker stopped: ${errors.trim().split("\n").at(-1)}` : "the memory worker stopped"));
      child.stdout.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("utf8");
        for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
          const text = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          let message: unknown;
          try {
            message = JSON.parse(text);
          } catch {
            continue;
          }
          if (!isRecord(message)) continue;
          if (message.ready === true) {
            clearTimeout(timer);
            resolve();
          } else if (typeof message.id === "number") this.answer(message.id, message);
        }
      });
    });
    // A start that failed is reported to the call that waited for it; this keeps it from also being an unhandled rejection.
    this.ready.catch(() => undefined);
    return this.ready;
  }

  private answer(id: number, message: Record<string, unknown>): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (typeof message.error === "string") entry.reject(new MemoryUnavailableError(message.error));
    else entry.resolve(message);
  }

  private failAll(reason: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new MemoryUnavailableError(reason));
      this.pending.delete(id);
    }
  }

  stop(reason: string): void {
    clearTimeout(this.idle);
    const child = this.child;
    this.child = null;
    this.ready = null;
    this.failAll(reason);
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // Already closed.
    }
    // The worker exits when its input closes; this is the backstop for one that is stuck.
    const killer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    killer.unref();
    child.once("exit", () => clearTimeout(killer));
  }

  async call(runtime: Runtime, request: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    await this.start(runtime);
    const child = this.child;
    if (!child) throw new MemoryUnavailableError("the memory worker is not running");
    const id = this.next++;
    clearTimeout(this.idle);
    const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new MemoryUnavailableError(`memory did not answer within ${Math.round(timeoutMs / 1000)} s`));
        // A worker that missed its deadline may be wedged; the next call starts a fresh one.
        this.stop("timed out");
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
    });
    child.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
    try {
      return await reply;
    } finally {
      if (this.child) {
        this.idle = setTimeout(() => this.stop("idle"), MEMORY_IDLE_MS);
        this.idle.unref();
      }
    }
  }
}

const worker = new Worker();

/** Runs one memory operation. Throws MemoryUnavailableError for every failure, with a reason fit to show an agent. */
export async function callMemory(request: Record<string, unknown>, timeoutMs = MEMORY_CALL_TIMEOUT_MS): Promise<Record<string, unknown>> {
  const resolved = resolveMemoryRuntime();
  if (!resolved.ok) throw new MemoryUnavailableError(resolved.reason);
  return worker.call(resolved.runtime, request, timeoutMs);
}

/** Lets the worker go now (tests, and a server shutting down). */
export function stopMemoryWorker(): void {
  worker.stop("stopped");
}
