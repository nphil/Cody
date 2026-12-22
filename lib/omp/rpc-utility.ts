import { homedir } from "os";
import { RpcProcess, type RpcProcessLaunch } from "./rpc-process";

/**
 * Shared short-lived `omp` utility process for global registry/auth queries
 * (get_available_models, get_login_providers, get_state). These commands do
 * not belong to any user session, so they run against a single lazily-started
 * RPC process that is killed after ~60s of inactivity. Access is serialized:
 * the omp RPC loop handles one command at a time anyway, and serialization
 * lets lazy start/idle-kill stay race-free.
 *
 * Real user sessions must use lib/rpc-manager.ts instead — this process runs
 * with --no-session and its agent state is throwaway.
 */

// Extensions stay ENABLED: they can register models and login providers, and
// omitting them made the web UI's model/provider lists disagree with the CLI's.
// Measured against a real install (omp/17.1.3): ready-frame latency is the same
// either way (~3.6s with vs ~4.0s without over 4 runs each).
const UTILITY_EXTRA_ARGS = ["--no-session", "--no-skills", "--no-lsp"];
const READY_TIMEOUT_MS = 60_000;
// Longer than the 60s models-cache TTL on purpose: with idle-kill == TTL every
// pause past a minute paid a cold multi-second respawn on top of the stale
// cache. Cost of the longer window is one idle omp process.
const IDLE_KILL_MS = 300_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;

/** Minimal mirror of omp's Model (packages/catalog/src/types.ts) — only the
 * fields the models/auth routes read. Everything else passes through opaque. */
export interface OmpModel {
  id: string;
  name: string;
  provider: string;
  api?: string;
  reasoning?: boolean;
  thinking?: {
    mode?: string;
    efforts?: string[];
    defaultLevel?: string;
    effortMap?: Record<string, string>;
    /** omp 18.10.3+: no evidence this model reasons (a live-discovered model on
     * a host without capability data). `reasoning` is false and the ladder is an
     * opt-in: the session leaves thinking unset until a level is picked. */
    unverified?: boolean;
    /** The model cannot turn thinking off (`suppressWhenOff` excepted). */
    requiresEffort?: boolean;
    suppressWhenOff?: boolean;
  };
  input?: string[];
  contextWindow?: number | null;
  maxTokens?: number | null;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  /** How to read an all-zero `cost` (omp 18.4.5+; absent on older engines and
   * on models with a rate card). */
  pricingStatus?: "fixed" | "free" | "included" | "variable" | "unknown";
}

/** Entry of the get_login_providers response (modes/rpc/rpc-types.ts). */
export interface OmpLoginProvider {
  id: string;
  name: string;
  available: boolean;
  authenticated: boolean;
}

interface UtilityRpcState {
  proc: RpcProcess | null;
  /** Which engine the live proc belongs to ("omp" default, or launch.label).
   * A launch for a different engine disposes the old child first. */
  procKey: string;
  idleTimer: NodeJS.Timeout | null;
  queue: Promise<void>;
}

declare global {
  var __ompUtilityRpcState: UtilityRpcState | undefined;
}

function getState(): UtilityRpcState {
  if (!globalThis.__ompUtilityRpcState) {
    globalThis.__ompUtilityRpcState = { proc: null, procKey: "omp", idleTimer: null, queue: Promise.resolve() };
    // Mirror the session registry in lib/rpc-manager.ts: dispose the shared
    // utility omp process on server shutdown so it does not outlive the server.
    // Idempotent and safe to call any time (clears the idle timer + disposes).
    const cleanup = () => disposeUtilityRpc();
    process.once("exit", cleanup);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  }
  return globalThis.__ompUtilityRpcState;
}

/**
 * Tear down the shared utility omp process immediately (skip the idle timer).
 * Registered as a server-shutdown hook in getState() above (mirroring the
 * session registry in lib/rpc-manager.ts) so the utility process does not
 * outlive the server; also safe to call any time — it just clears any pending
 * idle kill and disposes the live child.
 */
export function disposeUtilityRpc(): void {
  const state = globalThis.__ompUtilityRpcState;
  if (!state) return;
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
  const proc = state.proc;
  state.proc = null;
  if (proc) void proc.dispose();
}

function scheduleIdleKill(state: UtilityRpcState): void {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  state.idleTimer = setTimeout(() => {
    state.idleTimer = null;
    const proc = state.proc;
    state.proc = null;
    if (proc) void proc.dispose();
  }, IDLE_KILL_MS);
  state.idleTimer.unref?.();
}

async function startProcess(state: UtilityRpcState, launch?: RpcProcessLaunch): Promise<RpcProcess> {
  const proc = new RpcProcess({
    cwd: homedir(),
    extraArgs: UTILITY_EXTRA_ARGS,
    launch,
    onExit: () => {
      if (state.proc === proc) state.proc = null;
    },
  });
  try {
    const ready = await proc.waitReady(READY_TIMEOUT_MS);
    // Protocol v2 or the big responses never arrive. get_available_models
    // grows with the provider catalog — an OpenRouter key alone contributes
    // hundreds of entries — and at v1 omp cannot chunk, so it replaces any
    // response over MAX_RPC_FRAME_BYTES with "RPC response exceeded the
    // transport limit". That surfaced as a bare "Model error" banner with an
    // empty model list. The session path (lib/rpc-manager) has always
    // negotiated; this path must too. Engines that do not advertise v2 are
    // never sent the command, so a restricted dialect (pi) still starts.
    await proc.negotiateProtocol(ready);
  } catch (error) {
    void proc.dispose();
    throw error;
  }
  return proc;
}

/**
 * Run one RPC command on the shared utility process (lazy start, serialized,
 * idle-killed). Rejections from earlier commands never poison the queue.
 *
 * `launch` selects a non-omp rpc-dialect engine (see `utilityRpcLaunchFor` in
 * lib/rpc-manager). **An absent `launch` means the installed OMP** — it is a
 * choice of engine, not a default, and the only callers entitled to make it
 * are surfaces that have already established omp is the active engine
 * (lib/engine-guard). Passing `undefined` because an engine "has no launch" is
 * how /api/models came to serve omp's catalog on Claude Code; that path now
 * throws instead.
 *
 * The shared child is keyed by engine — a command for a different engine
 * disposes the old child first, so an engine switch can never be answered by
 * the previous engine's process, and equally a launch-less call while another
 * engine's child is live would KILL it to start omp. One more reason the
 * omp-only callers refuse rather than reaching here.
 */
export function runUtilityCommand<T = unknown>(
  command: { type: string; [key: string]: unknown },
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
  launch?: RpcProcessLaunch,
): Promise<T> {
  const state = getState();
  const key = launch ? `${launch.label ?? "engine"}:${launch.bin}` : "omp";
  const run = state.queue.then(async () => {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    try {
      if (state.proc && state.proc.isAlive && state.procKey !== key) {
        const old = state.proc;
        state.proc = null;
        void old.dispose();
      }
      if (!state.proc || !state.proc.isAlive) {
        state.proc = await startProcess(state, launch);
        state.procKey = key;
      }
      return await state.proc.sendCommand<T>(command, timeoutMs);
    } finally {
      scheduleIdleKill(state);
    }
  });
  state.queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Run one RPC command on a dedicated throwaway process. Used where the shared
 * process must not be reused — e.g. the models-config connectivity test, which
 * points PI_CODING_AGENT_DIR at a temp dir via `env`. */
export async function runIsolatedUtilityCommand<T = unknown>(
  command: { type: string; [key: string]: unknown },
  options: { env?: Record<string, string>; cwd?: string; timeoutMs?: number } = {},
): Promise<T> {
  const proc = new RpcProcess({
    cwd: options.cwd ?? homedir(),
    extraArgs: UTILITY_EXTRA_ARGS,
    env: options.env,
  });
  try {
    const ready = await proc.waitReady(READY_TIMEOUT_MS);
    // Same reason as startProcess: without v2 a large response is replaced by
    // a transport-limit error instead of being chunked.
    await proc.negotiateProtocol(ready);
    return await proc.sendCommand<T>(command, options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
  } finally {
    // Await the child's exit (not fire-and-forget): callers like the
    // models-config test remove their throwaway temp dir right after this
    // resolves, and on Windows a still-exiting child holding handles on that
    // dir makes rmSync fail (EBUSY, only suppressed by force: true).
    await proc.dispose();
  }
}
