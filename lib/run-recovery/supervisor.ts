import { recordEngineCrash } from "../engine-crash-log";
import { readEngineCrashNotice, sanitizeCrashLine, type EngineCrashReason, type EngineCrashRecovery } from "../engine-crash";
import { readEnv } from "../env";
import { checkDiskForNewTurn, type DiskGateRefusal } from "../disk/gate";
import { currentPressureReason } from "../machines/psi";
import type { EngineEvent, EngineSession } from "../harness/types";
import { interactiveOnlyRefusal } from "../interactive-only";
import { sendNotification, type NotificationDraft } from "../notifications/dispatch";
import { ownerTimeZone } from "../time-zone-prefs";
import { asString, isRecord } from "../type-guards";
import { readCutOffWork, type CutOffWork } from "./cut-off";
import * as journal from "./journal";
import type { Interruption } from "./journal";
import { findOverdueTool, insideOwnDeadline, type ToolFlight } from "./judge";
import { RUN_RECOVERY_LIMITS, type RunRecoveryLimits } from "./limits";
import { describeChat, notifyRecovery, notifyServerBack, type ChatDescription, type ChatHint } from "./notify";
import { beginServerLife, isServerFailure, noteServerAlive, type ServerStop } from "./server-life";
import { isServerShuttingDown } from "./shutdown";
import { describeCause, describeStop, recoveryPrompt, type RecoveryOutcome, type RunCause } from "./text";
import { dropWaitingMessage, moveWaitingMessages, waitingMessages } from "./waiting-messages";

/**
 * Keeps an unattended run alive: notices a chat's engine has stopped making
 * progress (or died, or was taken down with the server) and carries the run on.
 *
 * Two nights running a long run silently died. Once a tool call hung for four
 * and a half hours with the engine alive and saying nothing; once a server
 * restart killed every engine child and nobody picked the run up again. This is
 * the part of Cody that notices both.
 *
 * It attaches to every MAIN chat session (never a sidebar chat) through
 * `observeEvents` — an observer, not a listener: a listener would keep an idle
 * child alive and make host tools route to a page that may not exist. From the
 * frames it keeps two things:
 *
 *  - the run journal (journal.ts): an entry while a run is in flight, so a
 *    restart knows which chats were cut off;
 *  - what the watchdog needs: when the engine last said anything, and which
 *    tool calls the main agent is waiting on.
 *
 * One `unref`'d timer looks at every chat once a minute. A chat is stalled when
 *  1. a tool call is overdue (judge.ts: its own timeout plus a grace, or twenty
 *     minutes without a sign of life for a tool that has no timeout);
 *  2. the engine has said nothing for ten minutes and then did not answer a
 *     `get_state` for another ten; or
 *  3. nothing at all happened for an hour, and no tool is allowed to be quiet.
 * A run is cut off in four ways: it stalled (its engine is closed), its engine
 * died (30 seconds later), somebody updated or restarted the engine all chats
 * run on (`restartEngines`), or Cody's server went down (every run the journal
 * still holds when the next one starts). Each puts the chat on one list in the
 * journal, and one loop (`tellInterrupted`) works that list off:
 * it starts the chat from its own session and sends the agent one user turn
 * that says what happened and what was lost. A chat somebody set working in
 * the meantime gets the same message in the middle of its turn. It leaves the
 * list when the agent has the message; a try that fails is made again, later
 * each time. The run the message starts is watched from the moment it is sent,
 * so an engine that wedges before it says the run began is caught too.
 *
 * Chats are taken one after the other with a short pause, and not while the
 * server is struggling for memory or its disk (lib/machines/psi.ts). While a
 * disk is almost full they wait (lib/disk/gate.ts): an engine and a turn would
 * go into the disk the run most likely died of, and fail the same way.
 *
 * What a chat brings on itself is capped, so nothing goes round in circles:
 * its engine is restarted three times in twelve hours, and it is started again
 * after three failures of the server in two hours. A server or an engine that
 * somebody restarted or updated, and a machine that went down, do not count.
 *
 * `CODY_RUN_RECOVERY=0` turns the watchdog, crash recovery and boot resume off;
 * the journal is still written.
 *
 * The state is on `globalThis`: the custom server owns the timer and the Next
 * bundle registers the sessions, and they are separate module instances.
 * Nothing here imports the session manager at load time — it imports THIS
 * module — so getting a session back goes through a lazy `import()`.
 */

/** Cody's own signals about a session (a Stop, a dialog that stopped waiting, a session move) say nothing about whether the engine is alive. */
const OWN_SIGNAL_PREFIX = "cody_";
/** A tool call that started and is still going: bounded, so a stream of unmatched starts cannot grow it. */
const MAX_TOOLS_IN_FLIGHT = 256;
/** The wrapper has said "not running" this many looks in a row while a run is open: the end was missed. */
const IDLE_LOOKS_BEFORE_FORGETTING = 3;
const WARN_EVERY_MS = 60_000;

export interface RunRecoveryDeps {
  now: () => number;
  /** When this server came up, for "Cody restarted at …". Defaults to the moment the supervisor started. */
  bootAt?: number;
  zoneFor: (sessionId: string) => string;
  /** The chat's live session, started if it has none; null when the chat can no longer be given one (it was deleted). */
  acquire: (sessionId: string, timeZone: string) => Promise<EngineSession | null>;
  send: (draft: NotificationDraft) => unknown;
  describeChat: (sessionId: string, hint?: ChatHint) => Promise<ChatDescription>;
  isShuttingDown: () => boolean;
  /** What took the last server down, asked once when this one starts; null when it left no notes. */
  serverStop: () => ServerStop | null;
  /** Why starting this chat can never work (its model is gone), in plain words, or null when another try may. */
  hopeless: (error: unknown) => Promise<string | null>;
  enabled: () => boolean;
  /** Run `run` once after `delayMs` without keeping the process alive. Returns how to cancel it. */
  schedule: (run: () => void, delayMs: number) => () => void;
  sleep: (ms: number) => Promise<void>;
  /** Why a new turn may not start right now (a disk is almost full), or null. */
  diskRefusal: () => DiskGateRefusal | null;
  /** Why the server is struggling right now (memory, disk waits), or null. A chat is started again only while it is null, for as long as that wait is worth it. */
  pressureReason: () => string | null;
  limits: RunRecoveryLimits;
}

export type RunRecoveryOverrides = Partial<Omit<RunRecoveryDeps, "limits">> & { limits?: Partial<RunRecoveryLimits> };

export interface SuperviseOptions {
  /** A sidebar chat is a side panel, not work: it is never supervised. */
  kind?: "sidebar";
  /** Judge its tool calls against omp's own deadlines. Set for omp only: another engine's tools of the same name carry other deadlines. */
  judgesTools?: boolean;
}

export interface RunRecoveryState {
  deps: RunRecoveryDeps;
  bootAt: number;
  started: boolean;
  /** Moves when the supervisor is stopped, so a round in progress stops with it. */
  generation: number;
  interval: NodeJS.Timeout | undefined;
  cancels: Set<() => void>;
  trackers: Set<RunTracker>;
  supervised: WeakSet<object>;
  /** The last server's runs still have to be put on the list: a disk with no room left for it is asked again every minute. */
  takeOverPending: boolean;
  /** Chats whose stalled engine is still closing: on the list already, but not to be started yet. */
  closing: Set<string>;
  /** The work on the list, while there is some. Resolves with how many chats were told. */
  round: Promise<number> | null;
  /** Something may have come onto the list since the work last looked. */
  lookAgain: boolean;
  /** Chats whose recovery is waiting for room on the disk: one log line each, when the wait begins. */
  postponed: Set<string>;
  warnedAt: Map<string, number>;
}

declare global {
  var __codyRunRecovery: RunRecoveryState | undefined;
}

function liveSchedule(run: () => void, delayMs: number): () => void {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

function liveSleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  liveSchedule(resolve, ms);
  return promise;
}

/** The real collaborators. */
function liveDeps(): RunRecoveryDeps {
  return {
    now: Date.now,
    zoneFor: ownerTimeZone,
    acquire: async (sessionId, timeZone) => {
      // Dynamic on purpose: session-acquire imports the session manager, which imports this module.
      const { acquireSession, isSessionUnavailableError } = await import("../session-acquire");
      try {
        return await acquireSession(sessionId, timeZone);
      } catch (error) {
        if (isSessionUnavailableError(error)) return null;
        throw error;
      }
    },
    send: (draft) => sendNotification(draft),
    describeChat,
    isShuttingDown: isServerShuttingDown,
    serverStop: () => beginServerLife(Date.now()),
    hopeless: async (error) => {
      const { unrestorableModelOf } = await import("../rpc-manager");
      const model = unrestorableModelOf(error);
      return model ? `its model ${model.provider}/${model.modelId} is no longer available, so pick another one there` : null;
    },
    enabled: () => readEnv("RUN_RECOVERY")?.trim() !== "0",
    schedule: liveSchedule,
    diskRefusal: checkDiskForNewTurn,
    pressureReason: currentPressureReason,
    sleep: liveSleep,
    limits: { ...RUN_RECOVERY_LIMITS },
  };
}

function resolveDeps(overrides: RunRecoveryOverrides): RunRecoveryDeps {
  return { ...liveDeps(), ...overrides, limits: { ...RUN_RECOVERY_LIMITS, ...overrides.limits } };
}

function newState(deps: RunRecoveryDeps): RunRecoveryState {
  return {
    deps,
    bootAt: deps.bootAt ?? deps.now(),
    started: false,
    generation: 0,
    interval: undefined,
    cancels: new Set(),
    trackers: new Set(),
    supervised: new WeakSet(),
    takeOverPending: true,
    closing: new Set(),
    round: null,
    lookAgain: false,
    postponed: new Set(),
    warnedAt: new Map(),
  };
}

function globalState(): RunRecoveryState {
  if (!globalThis.__codyRunRecovery) globalThis.__codyRunRecovery = newState(resolveDeps({}));
  return globalThis.__codyRunRecovery;
}

/** Say what went wrong — at most once a minute per `what`, because a disk that stays full must not fill the log. */
function warnThrottled(state: RunRecoveryState, what: string, error: unknown): void {
  const at = Date.now();
  if (at - (state.warnedAt.get(what) ?? 0) < WARN_EVERY_MS) return;
  state.warnedAt.set(what, at);
  console.warn(`[run-recovery] ${what} failed:`, error instanceof Error ? error.message : error);
}

/**
 * Run `run`; when it throws, say so and carry on. Writing the journal or
 * looking at a chat must never break the chat it watches.
 */
function safely<T>(state: RunRecoveryState, what: string, run: () => T): T | undefined {
  try {
    return run();
  } catch (error) {
    warnThrottled(state, what, error);
    return undefined;
  }
}

/** `work`, but no longer than `ms`: a start or a send that hangs must not hold a chat's recovery for ever. */
function bounded<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  const { promise: timedOut, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`timed out ${what}`)), ms);
  timer.unref?.();
  return Promise.race([work, timedOut]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// One chat's run
// ---------------------------------------------------------------------------

/**
 * What the supervisor knows about one live session: whether a run is in
 * flight, when the engine last spoke, and what the main agent is waiting on.
 * Plain field assignments, not TS parameter properties, so this runs under
 * Node's strip-only TypeScript mode like the rest of lib/.
 */
class RunTracker {
  readonly state: RunRecoveryState;
  readonly session: EngineSession;
  readonly judgesTools: boolean;
  closed = false;
  /** A run is in flight: agent_start seen, no terminal agent_end, no Stop. */
  runActive = false;
  /** The run's turn ended with background work (a job, a helper agent) still going: it is waiting for it, which may take hours. */
  awaitingWork = false;
  /** The run is over, but a job it started with `&` still runs in the engine (`hasLeftJobs`). Its entry stays: whatever ends the engine ends the job, and the chat is told. */
  jobsLeft = false;
  /** Cody itself is closing this session to start it again, so its close keeps the journal entry. */
  recycling = false;
  /** A verdict was acted on: this session is about to be replaced. */
  actedOn = false;
  /** The cap was reached: this run is left to the person. */
  gaveUp = false;
  unobserve: () => void;
  private stopped = false;
  private crash: { exitedAt: number; reason?: EngineCrashReason } | null = null;
  /** The id the journal entry is filed under; moves with the session's own id. */
  private journaledAs: string | null = null;
  private lastHeartbeatAt = 0;
  /** The engine said anything at all (a side answer counts). */
  private lastAliveAt: number;
  /** The run made progress: any frame but a side answer. */
  private lastProgressAt: number;
  private lastJudgedAt: number;
  private idleLooks = 0;
  private readonly tools = new Map<string, ToolFlight>();
  private probeInFlight = false;
  private probeStartedAt: number | null = null;
  private probeAnsweredAt = 0;
  private anonymousTools = 0;

  constructor(state: RunRecoveryState, session: EngineSession, judgesTools: boolean) {
    this.state = state;
    this.session = session;
    this.judgesTools = judgesTools;
    this.unobserve = () => {};
    const now = state.deps.now();
    this.lastAliveAt = now;
    this.lastProgressAt = now;
    this.lastJudgedAt = now;
  }

  /** The session's id right now: it moves when omp moves the session to a new file. */
  currentId(): string {
    return this.session.sessionId || this.journaledAs || "";
  }

  handle(event: EngineEvent): void {
    if (this.closed) return;
    const type = event.type;
    try {
      const now = this.state.deps.now();
      this.followIdentity(now);
      switch (type) {
        // Warming the provider's prompt cache while idle is not the engine working.
        case "cache_warming_start":
        case "cache_warming_end":
          return;
        case "cody_run_stopped":
          this.stopRun();
          return;
        // A side question's answer proves the engine is there; it is not the run going anywhere.
        case "btw_delta":
        case "btw_record":
          this.lastAliveAt = now;
          this.probeStartedAt = null;
          return;
        case "agent_start":
          this.startRun(now);
          break;
        case "agent_end":
          // A pause inside a run is not the end. omp hands a "Steer now" over this way, and a turn that
          // ended with a job or a helper agent still working (`awaitingAsyncWork`) leaves the run waiting for it.
          if (event.isTerminal !== false) this.endRun();
          else this.awaitingWork = event.awaitingAsyncWork === true;
          break;
        case "notice":
          // The wrapper's own report that the child died. Its terminal agent_end follows, and must not read as the run finishing.
          if (event.reason === "engine_exit" && (this.runActive || this.jobsLeft)) this.crash = { exitedAt: now, reason: readEngineCrashNotice(event.crash)?.reason };
          break;
        case "tool_execution_start":
          this.toolStarted(event, now);
          break;
        case "tool_execution_update":
          this.toolUpdated(event, now);
          break;
        case "tool_execution_end":
          this.tools.delete(asString(event.toolCallId) ?? "");
          break;
        default:
          if (typeof type === "string" && type.startsWith(OWN_SIGNAL_PREFIX)) return;
      }
      this.followLeftJobs(now);
      this.sawProgress(now);
    } catch (error) {
      warnThrottled(this.state, "watching a chat", error);
    }
  }

  private followIdentity(now: number): void {
    const id = this.session.sessionId;
    if (!this.journaledAs || !id || id === this.journaledAs) return;
    const from = this.journaledAs;
    this.journaledAs = id;
    safely(this.state, "journal", () => {
      journal.rekeyRun(from, id, now);
      moveWaitingMessages(from, id);
    });
  }

  private startRun(now: number): void {
    this.runActive = true;
    this.awaitingWork = false;
    this.stopped = false;
    this.gaveUp = false;
    this.crash = null;
    this.tools.clear();
    this.probeStartedAt = null;
    this.idleLooks = 0;
    this.lastJudgedAt = now;
    const id = this.session.sessionId;
    if (!id) return;
    this.journaledAs = id;
    this.lastHeartbeatAt = now;
    safely(this.state, "journal", () => journal.beginRun(id, now));
  }

  /** Jobs can outlive the run that started them, and end long after it: the entry goes with the last of them. */
  private followLeftJobs(now: number): void {
    if (this.crash) return;
    const left = this.session.hasLeftJobs?.() === true;
    if (left === this.jobsLeft) return;
    this.jobsLeft = left;
    if (this.runActive) return;
    if (!left) return this.forgetEntry();
    const id = this.session.sessionId;
    if (!id) return;
    this.journaledAs = id;
    this.lastHeartbeatAt = now;
    safely(this.state, "journal", () => journal.beginRun(id, now));
  }

  /**
   * Cody has just handed this session a recovery prompt: a run is about to
   * begin, whether or not its agent_start ever comes. An engine that wedges
   * before saying so would otherwise be the original incident again, unwatched.
   */
  expectRun(): void {
    if (!this.closed) this.startRun(this.state.deps.now());
  }

  /** The run is over, however it ended: its entry goes with it. */
  private endRun(): void {
    this.tools.clear();
    this.awaitingWork = false;
    this.probeStartedAt = null;
    // The engine died, not the run: the entry stays for the recovery that follows the close.
    if (this.crash) return;
    this.runActive = false;
    if (!this.jobsLeft) this.forgetEntry();
  }

  /** The person pressed Stop: whatever the engine does while it winds down, this run is theirs to restart, and so is what was cut off before it. */
  private stopRun(): void {
    safely(this.state, "journal", () => journal.settleInterruption(this.currentId(), this.state.deps.now()));
    if (!this.runActive) return;
    this.stopped = true;
    this.runActive = false;
    this.awaitingWork = false;
    this.tools.clear();
    this.probeStartedAt = null;
    this.forgetEntry();
  }

  private forgetEntry(): void {
    const id = this.journaledAs;
    this.journaledAs = null;
    if (id) safely(this.state, "journal", () => journal.endRun(id, this.state.deps.now()));
  }

  private toolStarted(event: EngineEvent, now: number): void {
    if (this.tools.size >= MAX_TOOLS_IN_FLIGHT) {
      const oldest = this.tools.keys().next();
      if (!oldest.done) this.tools.delete(oldest.value);
    }
    const name = asString(event.toolName) ?? "";
    // A frame with no call id cannot be matched to its end; it still counts as a call in flight until the run ends.
    const id = asString(event.toolCallId) || `${name}#${(this.anonymousTools += 1)}`;
    this.tools.set(id, { id, name, args: event.args, startedAt: now, clockStart: now, lastUpdateAt: now });
  }

  /**
   * A progress frame refreshes a call that is in flight and does nothing else.
   * Since omp 18.10.2 the engine no longer drops a tool's progress frames that
   * arrive after its run ended (a background job that keeps reporting): they
   * come as `tool_execution_update` after `agent_end`, or after the call's own
   * `tool_execution_end`. Such a frame names a call nobody is waiting on, and
   * if it started an entry here that entry would never get an end — it would
   * outlive the run as a ghost, let `insideOwnDeadline` excuse real silence
   * from a `bash` call, and make `findOverdueTool` call a healthy run stalled.
   * A call enters the table only through its `tool_execution_start`.
   */
  private toolUpdated(event: EngineEvent, now: number): void {
    const flight = this.tools.get(asString(event.toolCallId) ?? "");
    if (flight) flight.lastUpdateAt = now;
  }

  /** Any frame that is the run going somewhere: the clocks restart, the question to the engine is withdrawn, the journal's "last activity" moves. */
  private sawProgress(now: number): void {
    this.lastAliveAt = now;
    this.lastProgressAt = now;
    this.probeStartedAt = null;
    // A run Cody gave up on has no entry any more, and a late frame must not write one back.
    if (this.runActive && !this.gaveUp) this.beat(now);
  }

  private beat(now: number): void {
    if (!this.journaledAs || now - this.lastHeartbeatAt < this.state.deps.limits.heartbeatMs) return;
    const id = this.journaledAs;
    this.lastHeartbeatAt = now;
    safely(this.state, "journal", () => journal.touchRun(id, now));
  }

  /** The session closed, however it closed. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unobserve();
    this.state.trackers.delete(this);
    const inFlight = this.runActive || this.jobsLeft;
    this.runActive = false;
    this.jobsLeft = false;
    this.tools.clear();
    // A run that ended (or was stopped) and left nothing behind already took its entry with it.
    if (!inFlight) return;
    const { deps } = this.state;
    this.followIdentity(deps.now());
    // Cut off, not abandoned: the server is stopping, Cody is restarting the engine, or it died.
    // Any other close (the chat deleted or archived, the engine switched or updated, an idle child) was somebody's decision.
    if (deps.isShuttingDown() || this.recycling) return;
    if (this.crash) recoverFromCrash(this.state, this.currentId(), this.crash);
    else this.forgetEntry();
  }

  // -------------------------------------------------------------------------
  // The watchdog
  // -------------------------------------------------------------------------

  /** One look. Returns the recovery it started, if it decided on one. */
  judge(now: number): Promise<void> | undefined {
    const waited = Math.max(0, now - this.lastJudgedAt);
    this.lastJudgedAt = now;
    if (!this.closed && !this.runActive) {
      // The engine says nothing while a job it was left with goes on: this look keeps the entry alive.
      this.followIdentity(now);
      this.followLeftJobs(now);
      if (this.jobsLeft) this.beat(now);
    }
    if (this.closed || !this.runActive || this.stopped || this.gaveUp || this.actedOn) return undefined;
    // A chat that moved to a new file while the engine said nothing is found here, not at the next frame.
    this.followIdentity(now);
    const session = this.session;
    if (!session.isAlive()) return undefined;
    if (!session.isRunning()) {
      this.idleLooks += 1;
      if (this.idleLooks >= IDLE_LOOKS_BEFORE_FORGETTING) {
        // The wrapper says nothing is running and has for a while, yet this run never ended: its end was missed. A leftover entry would make the next boot resume a run that finished.
        this.runActive = false;
        this.tools.clear();
        this.forgetEntry();
      }
      return undefined;
    }
    this.idleLooks = 0;
    if (session.hasPendingInput?.() || session.livePhase?.().compacting) {
      this.holdClocks(now, waited);
      return undefined;
    }
    const cause = this.evaluate(now);
    if (!cause) return undefined;
    this.actedOn = true;
    return restartStalled(this.state, this, cause).then(
      (acted) => {
        // Not acted on after all (the chat moved on, or a disk is too full to start it again): look again next time.
        if (!acted) this.actedOn = false;
      },
      (error: unknown) => {
        this.actedOn = false;
        warnThrottled(this.state, "recovering a chat", error);
      },
    );
  }

  /**
   * The chat is waiting on the person (an approval, a question) or compacting:
   * that is not the engine's silence. The clocks stand still while it lasts, so
   * the minute after the answer is not judged against the hours before it.
   */
  private holdClocks(now: number, waited: number): void {
    this.lastAliveAt = now;
    this.lastProgressAt = now;
    this.probeStartedAt = null;
    for (const flight of this.tools.values()) {
      flight.clockStart += waited;
      flight.lastUpdateAt += waited;
    }
  }

  private evaluate(now: number): RunCause | null {
    const { limits } = this.state.deps;
    if (this.judgesTools) {
      const overdue = findOverdueTool(this.tools.values(), now, limits);
      if (overdue) return { kind: "tool", ...overdue };
    }
    if (this.probeInFlight && this.probeStartedAt !== null && now - this.probeStartedAt >= limits.probeBoundMs) {
      return { kind: "engine_silent", quietSince: this.lastAliveAt, sinceMs: now - this.lastAliveAt };
    }
    const quiet = now - this.lastProgressAt;
    // A run waiting on background work gets the longer bound: only the engine's silence to the question below, not the work's, is a stall.
    // A `wait` call in flight is that same wait: omp 19.4 stretches an idle one to the prompt-cache lifetime, and `wait.idleTimeout` can leave it unbounded, with no frame in between.
    const silenceMs = this.awaitingWork || this.waitInFlight() ? limits.awaitingWorkMs : limits.silenceMs;
    if (quiet >= silenceMs && !(this.judgesTools && insideOwnDeadline(this.tools.values(), now, limits))) {
      return { kind: "quiet", quietSince: this.lastProgressAt, sinceMs: quiet };
    }
    if (now - Math.max(this.lastAliveAt, this.probeAnsweredAt) >= limits.probeAfterMs) {
      // A question still unanswered from before the engine last spoke is not asked twice: its bound starts counting again.
      if (this.probeInFlight) this.probeStartedAt ??= now;
      else this.startProbe(now);
    }
    return null;
  }

  private waitInFlight(): boolean {
    for (const flight of this.tools.values()) if (flight.name === "wait") return true;
    return false;
  }

  /** Ask the engine whether it is there. Any answer, even a refusal, proves it is. */
  private startProbe(now: number): void {
    this.probeInFlight = true;
    this.probeStartedAt = now;
    const answered = () => {
      this.probeInFlight = false;
      this.probeStartedAt = null;
      this.probeAnsweredAt = this.state.deps.now();
    };
    void Promise.resolve().then(() => this.session.send({ type: "get_state" })).then(answered, answered);
  }
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

/** An engine died in the middle of a run: the page gets a moment to reconnect on its own, then the chat is started again. */
function recoverFromCrash(state: RunRecoveryState, sessionId: string, crash: { exitedAt: number; reason?: EngineCrashReason }): void {
  const { deps } = state;
  if (!sessionId || !deps.enabled()) return;
  const now = deps.now();
  safely(state, "journal", () => journal.interrupt({ sessionId, cause: { kind: "crash", ...crash }, at: crash.exitedAt, since: now, notBefore: now + deps.limits.crashDelayMs, failures: 0 }, now));
  // The watchdog's own look would come to it too, a minute late at worst; this makes it 30 seconds.
  const scheduled: { cancel?: () => void } = {};
  scheduled.cancel = deps.schedule(() => {
    if (scheduled.cancel) state.cancels.delete(scheduled.cancel);
    tellInterrupted(state).catch((error: unknown) => warnThrottled(state, "recovering a chat", error));
  }, deps.limits.crashDelayMs);
  state.cancels.add(scheduled.cancel);
}

/** The chat is over for Cody: forget its run and what it still had to be told. */
function forgetChat(state: RunRecoveryState, sessionId: string): void {
  safely(state, "journal", () => {
    const now = state.deps.now();
    journal.endRun(sessionId, now);
    journal.settleInterruption(sessionId, now);
  });
}

/** Stop trying, and tell the owner once. */
async function giveUp(state: RunRecoveryState, sessionId: string, outcome: Extract<RecoveryOutcome, { kind: "gave_up" | "could_not_start" }>, hint?: ChatHint): Promise<void> {
  console.warn(`[run-recovery] giving up on chat ${sessionId}: ${outcome.kind === "gave_up" ? `${outcome.of} failed ${outcome.count} times` : outcome.error}`);
  forgetChat(state, sessionId);
  await notifyRecovery(sessionId, outcome, hint, state.deps);
}

/** The disk is too full to start this chat. The log gets one line when its wait begins, not one per look. */
function waitsForDisk(state: RunRecoveryState, sessionId: string): boolean {
  const refusal = state.deps.diskRefusal();
  if (!refusal) {
    state.postponed.delete(sessionId);
    return false;
  }
  if (!state.postponed.has(sessionId)) {
    state.postponed.add(sessionId);
    console.warn(`[run-recovery] postponing the restart of chat ${sessionId} until there is room on the disk: ${refusal.message}`);
  }
  return true;
}

/** The cap this cause counts toward, or null when the chat has nothing to do with it. */
function capOf(cause: RunCause, limits: RunRecoveryLimits): { of: "engine" | "server"; max: number; windowMs: number } | null {
  if (cause.kind === "engine_restart") return null;
  if (cause.kind !== "restart") return { of: "engine", max: limits.maxRecoveries, windowMs: limits.recoveryWindowMs };
  return isServerFailure(cause.stop) ? { of: "server", max: limits.maxServerFailures, windowMs: limits.serverFailureWindowMs } : null;
}

/** How often this chat was started again for the same kind of failure, when that is as often as Cody does it. */
function spentCap(state: RunRecoveryState, sessionId: string, cause: RunCause): Extract<RecoveryOutcome, { kind: "gave_up" }> | null {
  const { deps } = state;
  const cap = capOf(cause, deps.limits);
  if (!cap) return null;
  const count = safely(state, "journal", () => journal.countRecoveries(sessionId, cap.of, deps.now() - cap.windowMs)) ?? 0;
  return count >= cap.max ? { kind: "gave_up", of: cap.of, count, windowMs: cap.windowMs } : null;
}

/**
 * The watchdog's verdict on a live session: close its engine and start the
 * chat again. False when it was not acted on: the chat moved on, the server is
 * going down, or a disk is too full, and then the engine is left as it is.
 */
async function restartStalled(state: RunRecoveryState, tracker: RunTracker, cause: RunCause): Promise<boolean> {
  const { deps } = state;
  const { session } = tracker;
  const sessionId = tracker.currentId();
  if (!sessionId || deps.isShuttingDown() || tracker.closed || !session.isAlive() || !session.isRunning()) return false;
  if (interactiveOnlyRefusal(sessionId)) {
    forgetChat(state, sessionId);
    return false;
  }
  if (waitsForDisk(state, sessionId)) return false;
  const spent = spentCap(state, sessionId, cause);
  if (spent) {
    tracker.gaveUp = true;
    await giveUp(state, sessionId, spent, { sessionFile: session.sessionFile, cwd: session.cwd });
    return true;
  }
  const now = deps.now();
  // On the list before the engine is closed, so a server that goes down in between still knows.
  safely(state, "journal", () => journal.interrupt({ sessionId, cause, at: now, since: now, notBefore: now, failures: 0 }, now));
  state.closing.add(sessionId);
  tracker.recycling = true;
  try {
    await session.destroyAndWait(`stalled: ${describeCause(cause, deps.zoneFor(sessionId))}`);
  } finally {
    state.closing.delete(sessionId);
  }
  await tellInterrupted(state);
  return true;
}

/** The engine stamps a message a moment after, or before, Cody accepted it. */
const CLOCK_SLACK_MS = 5_000;

/** Hand the chat what it had accepted and never read, under the ids it was sent with, so a page that sends one again sends no second copy. */
async function handWaitingMessages(state: RunRecoveryState, sessionId: string, session: EngineSession, lost: CutOffWork, timeZone: string): Promise<void> {
  for (const waiting of waitingMessages(sessionId)) {
    // An older "go" is not this one.
    if ((lost.read.get(waiting.message.trim()) ?? 0) < waiting.acceptedAt - CLOCK_SLACK_MS) {
      const ack = await bounded(
        session.send({
          type: "prompt",
          message: waiting.message,
          ...(waiting.images.length > 0 ? { images: waiting.images } : {}),
          streamingBehavior: waiting.behavior,
          clientMessageId: waiting.clientMessageId,
          timeZone,
        }),
        state.deps.limits.sendBoundMs,
        "handing the chat a message that was waiting",
      );
      // Waiting again: the session manager keeps the copy up to date from here on.
      if (isRecord(ack) && ack.delivery === "queued") continue;
    }
    dropWaitingMessage(waiting.clientMessageId);
  }
}

/** Start one chat again and tell its agent what happened. True when the agent has the message. */
async function tellChat(state: RunRecoveryState, item: Interruption): Promise<boolean> {
  const { deps } = state;
  const { sessionId, cause } = item;
  // This sends a prompt nobody typed: never into a chat that takes only typed messages.
  if (interactiveOnlyRefusal(sessionId)) {
    forgetChat(state, sessionId);
    return false;
  }
  if (waitsForDisk(state, sessionId)) {
    safely(state, "journal", () => journal.postponeInterruption(sessionId, deps.now() + deps.limits.tickMs, false, deps.now()));
    return false;
  }
  const zone = deps.zoneFor(sessionId);
  const reason = describeCause(cause, zone);
  if (item.failures === 0) {
    const spent = spentCap(state, sessionId, cause);
    if (spent) {
      await giveUp(state, sessionId, spent);
      return false;
    }
    const cap = capOf(cause, deps.limits);
    if (cap) safely(state, "journal", () => journal.addRecovery(sessionId, { at: deps.now(), reason, kind: cap.of }, deps.now()));
  }
  console.warn(`[run-recovery] starting chat ${sessionId} again${item.failures > 0 ? ` (try ${item.failures + 1})` : ""}: ${reason}`);
  try {
    const session = await bounded(deps.acquire(sessionId, zone), deps.limits.acquireBoundMs, "starting the chat's engine");
    if (!session) {
      console.warn(`[run-recovery] chat ${sessionId} no longer exists, so its run was not picked up`);
      forgetChat(state, sessionId);
      return false;
    }
    const lost = await readCutOffWork(session.sessionFile, item.since);
    // The server is going down: the chat stays on the list for the next one.
    if (deps.isShuttingDown()) return false;
    const busy = session.isRunning();
    const at = deps.now();
    // The message starts a run, and the engine's own agent_start may be slow or never come: the watchdog counts from now.
    if (!busy) for (const tracker of state.trackers) if (tracker.session === session) tracker.expectRun();
    await bounded(
      session.send({
        type: "prompt",
        message: recoveryPrompt({ cause, zone, at, lost, busy }),
        streamingBehavior: "steer",
        // The same for every try, so one the engine took too slowly is joined, not repeated.
        clientMessageId: `recover-${sessionId}-${item.at}`,
        timeZone: zone,
      }),
      deps.limits.sendBoundMs,
      "handing the agent the recovery message",
    );
    safely(state, "journal", () => journal.settleInterruption(sessionId, deps.now()));
    await handWaitingMessages(state, sessionId, session, lost, zone).catch((error: unknown) => warnThrottled(state, "handing over a waiting message", error));
    // Whoever restarted something knows; after a server restart the owner was told once, for all chats together.
    if (cause.kind !== "restart" && cause.kind !== "engine_restart") await notifyRecovery(sessionId, { kind: "recovered", cause, at }, { sessionFile: session.sessionFile, cwd: session.cwd }, deps);
    return true;
  } catch (error) {
    await tryAgainLater(state, item, error);
    return false;
  }
}

/** A chat that would not start, or would not take the message: again later, later each time, until it is hopeless. */
async function tryAgainLater(state: RunRecoveryState, item: Interruption, error: unknown): Promise<void> {
  const { deps } = state;
  const { limits } = deps;
  const { sessionId, failures, since } = item;
  const now = deps.now();
  const text = sanitizeCrashLine(error instanceof Error ? error.message : String(error));
  const hopeless = await deps.hopeless(error).catch(() => null);
  if (hopeless !== null || now - since >= limits.retryGiveUpMs) {
    await giveUp(state, sessionId, { kind: "could_not_start", error: hopeless ?? text });
    return;
  }
  const waitMs = Math.min(limits.retryMs * 2 ** failures, limits.retryMaxMs);
  console.warn(`[run-recovery] could not start chat ${sessionId} again, next try in ${Math.round(waitMs / 60_000)} min: ${text}`);
  safely(state, "journal", () => journal.postponeInterruption(sessionId, now + waitMs, true, now));
}

/**
 * Before a chat is started: wait until the server is not struggling for memory
 * or its disk. The chats of one round wait at most `calmMaxWaitMs` for that
 * together: a server that stays loaded is the new normal, and a cut-off run
 * must not wait for ever. Waits are counted in sleeps, not clock reads, so a
 * fake clock cannot hang it.
 */
async function waitUntilCalm(state: RunRecoveryState, waited: { ms: number }, stopped: () => boolean): Promise<void> {
  const { deps } = state;
  const { calmPollMs, calmMaxWaitMs } = deps.limits;
  let said = false;
  for (let reason = deps.pressureReason(); reason && waited.ms < calmMaxWaitMs && !stopped(); reason = deps.pressureReason()) {
    if (!said) {
      said = true;
      console.warn(`[run-recovery] holding back the next chat until the server is calm: ${reason}`);
    }
    await deps.sleep(calmPollMs);
    waited.ms += calmPollMs;
    if (waited.ms >= calmMaxWaitMs) console.warn(`[run-recovery] the server is still struggling (${reason}) after ${Math.round(waited.ms / 60_000)} minutes, so the chats go on`);
  }
}

/**
 * Work off the list of chats that were cut off. Only one such work goes on at
 * a time: a call that finds it going has it look once more before it ends.
 * Resolves with how many agents were told.
 */
function tellInterrupted(state: RunRecoveryState): Promise<number> {
  state.lookAgain = true;
  state.round ??= tellRounds(state);
  return state.round;
}

async function tellRounds(state: RunRecoveryState): Promise<number> {
  let told = 0;
  try {
    while (state.lookAgain) {
      state.lookAgain = false;
      told += await tellRound(state);
    }
    return told;
  } finally {
    // In the same step as the last look, so nobody joins work that has ended.
    state.round = null;
  }
}

/** Every chat that is due, once, most recently alive first, one after the other. */
async function tellRound(state: RunRecoveryState): Promise<number> {
  const { deps } = state;
  const { generation } = state;
  const stopped = () => state.generation !== generation || deps.isShuttingDown();
  const seen = new Set<string>();
  const waited = { ms: 0 };
  const next = () => (safely(state, "journal", () => journal.listInterruptions()) ?? []).find((item) => item.notBefore <= deps.now() && !seen.has(item.sessionId) && !state.closing.has(item.sessionId));
  let told = 0;
  while (deps.enabled() && !stopped()) {
    if (!next()) break;
    await waitUntilCalm(state, waited, stopped);
    if (stopped()) break;
    // Asked again: the wait can be long, and the person may have stopped the chat meanwhile.
    const item = next();
    if (!item) break;
    seen.add(item.sessionId);
    if (!(await tellChat(state, item))) continue;
    told += 1;
    if (next()) await deps.sleep(item.cause.kind === "restart" && item.cause.stop.why === "memory" ? deps.limits.gapAfterMemoryMs : deps.limits.gapMs);
  }
  return told;
}

/** One look at every chat, then whatever chats are due to be told. */
async function tick(state: RunRecoveryState): Promise<void> {
  if (!state.deps.enabled()) return;
  const now = state.deps.now();
  const work: Promise<unknown>[] = [];
  for (const tracker of [...state.trackers]) {
    const started = safely(state, "watching a chat", () => tracker.judge(now));
    if (started) work.push(started);
  }
  work.push(tellInterrupted(state));
  await Promise.allSettled(work);
}

/**
 * What Cody will do about a chat whose engine has just died on its own, said
 * before the death is announced: restart the chat by itself (a run was in
 * flight, recovery is on and the cap in the last twelve hours is not reached),
 * stop trying, or wait for the person. The same tests the recovery itself
 * makes, so what the notice promises is what happens.
 */
export function crashRecoveryOutlook(session: EngineSession): EngineCrashRecovery {
  const state = globalThis.__codyRunRecovery;
  if (!state?.deps.enabled() || state.deps.isShuttingDown()) return "manual";
  for (const tracker of state.trackers) {
    if (tracker.session !== session) continue;
    if (!(tracker.runActive || tracker.jobsLeft) || tracker.recycling) return "manual";
    return spentCap(state, tracker.currentId(), { kind: "crash", exitedAt: state.deps.now() }) ? "gave_up" : "automatic";
  }
  return "manual";
}

/** The line in the chat that says what happened to it. */
function recordRestart(state: RunRecoveryState, sessionId: string, stop: ServerStop, recovery: EngineCrashRecovery): void {
  const at = state.deps.now();
  safely(state, "noting the restart in a chat", () => recordEngineCrash(sessionId, { reason: "server_restarted", stop: stop.why, recovery, at, detail: stop.to ?? null, disk: null, quota: false, code: null, signal: null }, at));
}

/**
 * This server begins. Every run the journal still holds went down with the one
 * before it, and so did every chat that one had not told yet: write down in
 * each what happened, put them on the list, and tell their owner once. Called
 * before any chat can start; asked again later, it leaves the runs that have
 * been going since alone. Resolves when the owner has been told.
 */
function takeOver(state: RunRecoveryState, found: ServerStop | null): Promise<void> {
  const { deps } = state;
  if (!deps.enabled()) return Promise.resolve();
  const now = deps.now();
  const left = safely(state, "journal", () => journal.listRuns().find((run) => run.updatedAt <= state.bootAt));
  const stop: ServerStop = found ?? { why: "restart", at: left?.updatedAt ?? now };
  const interrupted = safely(state, "taking over the last server's chats", () => journal.interruptAll((run) => (
    run.updatedAt <= state.bootAt ? { kind: "restart", stop, restartedAt: state.bootAt, lastActivityAt: run.updatedAt } : null
  ), now));
  if (!interrupted) return Promise.resolve();
  state.takeOverPending = false;
  const goingOn: string[] = [];
  const work: Promise<void>[] = [];
  for (const item of interrupted) {
    const { sessionId, cause } = item;
    if (cause.kind !== "restart" || cause.restartedAt !== state.bootAt) continue; // Told by its own words, whenever it is its turn.
    if (stop.at - item.at > deps.limits.silentBeforeStopMs || now - stop.at > deps.limits.maxOutageMs) {
      recordRestart(state, sessionId, stop, "manual");
      forgetChat(state, sessionId);
      work.push(notifyRecovery(sessionId, { kind: "not_resumed", lastActivityAt: item.at, at: now }, undefined, deps));
      continue;
    }
    const spent = spentCap(state, sessionId, cause);
    recordRestart(state, sessionId, stop, spent ? "gave_up" : "automatic");
    if (spent) work.push(giveUp(state, sessionId, spent));
    else goingOn.push(sessionId);
  }
  if (interrupted.length > 0) console.warn(`[run-recovery] ${describeStop(stop, state.bootAt, deps.zoneFor(interrupted[0].sessionId))}: chats to tell: ${interrupted.length}`);
  if (goingOn.length > 0) work.push(notifyServerBack(goingOn, stop, state.bootAt, deps));
  return Promise.all(work).then(() => undefined);
}

function superviseIn(state: RunRecoveryState, session: EngineSession, options: SuperviseOptions): void {
  if (options.kind === "sidebar" || typeof session.observeEvents !== "function") return;
  if (state.supervised.has(session) || (session.sessionId && interactiveOnlyRefusal(session.sessionId))) return;
  state.supervised.add(session);
  const tracker = new RunTracker(state, session, options.judgesTools === true);
  state.trackers.add(tracker);
  tracker.unobserve = session.observeEvents((event) => tracker.handle(event));
  // Registered after the observer is held, because a session that is already closed calls this at once.
  session.onClose(() => tracker.close());
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/**
 * Start supervising a live chat session. Called by the session manager next to
 * the notification observer, for every main chat and never a sidebar chat.
 */
export function superviseRun(session: EngineSession, options: SuperviseOptions = {}): void {
  superviseIn(globalState(), session, options);
}

/**
 * Close the engines of these chats because the engine itself was updated or
 * restarted: whoever was working goes on with the new one, and is told.
 */
export async function restartEngines(sessions: EngineSession[], updated: boolean): Promise<void> {
  const state = globalState();
  const { deps } = state;
  const now = deps.now();
  const working = deps.enabled() ? [...state.trackers].filter((tracker) => sessions.includes(tracker.session) && (tracker.jobsLeft || (tracker.runActive && tracker.session.isRunning()))) : [];
  const ids = working.map((tracker) => tracker.currentId());
  for (const [index, tracker] of working.entries()) {
    const sessionId = ids[index];
    safely(state, "journal", () => journal.interrupt({ sessionId, cause: { kind: "engine_restart", restartedAt: now, updated }, at: now, since: now, notBefore: now, failures: 0 }, now));
    state.closing.add(sessionId);
    tracker.recycling = true;
  }
  try {
    await Promise.all(sessions.map((session) => session.destroyAndWait(updated ? "the engine was updated" : "the engine was restarted")));
  } finally {
    for (const id of ids) state.closing.delete(id);
  }
  if (ids.length > 0) tellInterrupted(state).catch((error: unknown) => warnThrottled(state, "telling the interrupted chats", error));
}

/**
 * Begin the watchdog, take over what the last server left behind and, a few
 * seconds from now, start telling the chats that were cut off. Idempotent.
 * `overrides` replaces the collaborators (a test seam). Called from
 * bin/cody-server.js beside the scheduled sender.
 */
export function startRunRecovery(overrides: RunRecoveryOverrides = {}): void {
  const state = globalState();
  if (state.started) return;
  state.started = true;
  state.generation += 1;
  state.deps = resolveDeps(overrides);
  state.bootAt = state.deps.bootAt ?? state.deps.now();
  const stop = safely(state, "reading why the server went down", state.deps.serverStop) ?? null;
  const begin = () => takeOver(state, stop).catch((error: unknown) => warnThrottled(state, "taking over", error));
  state.takeOverPending = true;
  void begin();
  const interval = setInterval(() => {
    noteServerAlive(state.deps.now());
    if (state.takeOverPending) void begin();
    tick(state).catch((error: unknown) => warnThrottled(state, "the watchdog", error));
  }, state.deps.limits.tickMs);
  interval.unref?.();
  state.interval = interval;
  state.cancels.add(state.deps.schedule(() => {
    tellInterrupted(state).catch((error: unknown) => warnThrottled(state, "telling the interrupted chats", error));
  }, state.deps.limits.bootDelayMs));
}

/** Stop the watchdog and everything waiting on a timer. Idempotent. A recovery already under way finishes on its own. */
export function stopRunRecovery(): void {
  const state = globalThis.__codyRunRecovery;
  if (!state?.started) return;
  state.started = false;
  state.generation += 1;
  clearInterval(state.interval);
  state.interval = undefined;
  for (const cancel of state.cancels) cancel();
  state.cancels.clear();
  state.postponed.clear();
}

/** A supervisor with its own private state and collaborators: what the tests drive. */
export interface RunRecovery {
  readonly state: RunRecoveryState;
  supervise(session: EngineSession, options?: SuperviseOptions): void;
  /** One watchdog look at every chat, and the chats that are due to be told. Resolves when they are done. */
  tick(): Promise<void>;
  /** What a new server does first: take over, and tell the chats that were cut off. Resolves with how many were told. */
  resume(): Promise<number>;
}

export function createRunRecovery(overrides: RunRecoveryOverrides = {}): RunRecovery {
  const state = newState(resolveDeps(overrides));
  return {
    state,
    supervise: (session, options = {}) => superviseIn(state, session, options),
    tick: () => tick(state),
    resume: async () => {
      await takeOver(state, state.deps.serverStop());
      return tellInterrupted(state);
    },
  };
}
