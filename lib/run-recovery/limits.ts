/**
 * Every number the run supervisor decides by, in one place. A test (or an
 * operator who really needs one) overrides them as a set through the
 * supervisor's `limits`; nothing else in lib/run-recovery has a literal
 * duration in it.
 */
export interface RunRecoveryLimits {
  /** How often the one watchdog looks at every supervised chat. */
  tickMs: number;
  /** A tool with its own timeout is overdue this long AFTER that timeout. */
  toolGraceMs: number;
  /** A tool with no timeout of its own is overdue after this long without a sign of life. */
  quickToolMs: number;
  /** No frame at all for this long: ask the engine whether it is there. */
  probeAfterMs: number;
  /** How long the engine has to answer that question. Above the 3-5 minutes omp is known to freeze on its own databases after a turn. */
  probeBoundMs: number;
  /** No frame at all for this long while running: stalled, unless a tool is inside its own deadline. */
  silenceMs: number;
  /**
   * The same, for a run that ended its turn with a background job or a helper
   * agent still working (`agent_end {isTerminal:false, awaitingAsyncWork:true}`).
   * That run is waiting, and a build or a long review can be quiet for hours;
   * restarting the engine would kill the very work being waited for. An engine
   * that has died is still caught by the question to it (`probeBoundMs`).
   */
  awaitingWorkMs: number;
  /** The journal's "last activity" is refreshed at most this often while frames arrive. */
  heartbeatMs: number;
  /** After an engine crash: how long before Cody restarts it. */
  crashDelayMs: number;
  /** A chat that could not be started or told is tried again after this long, then after twice as long each time, ... */
  retryMs: number;
  /** ... but never less often than this, ... */
  retryMaxMs: number;
  /** ... until this long after the first try. */
  retryGiveUpMs: number;
  /** How long the recovery prompt may take to be accepted before the attempt counts as failed. */
  sendBoundMs: number;
  /** How long getting the chat a live session may take. */
  acquireBoundMs: number;
  /** After boot: long enough for open pages to come back before the first engine starts. */
  bootDelayMs: number;
  /** Between two chats started again: long enough for the first one's weight to show in the pressure readings. */
  gapMs: number;
  /** The same after the server ran out of memory: whatever filled it may be about to start again. */
  gapAfterMemoryMs: number;
  /** How often a wait for a server that is struggling (memory, disk waits) looks again. */
  calmPollMs: number;
  /** The most time the chats of one round wait for that together; after that, pressure no longer holds a chat back. */
  calmMaxWaitMs: number;
  /** A run that was last alive longer than this before the server went down was not going any more. */
  silentBeforeStopMs: number;
  /** After the server was away for longer than this, nothing is picked up by itself. */
  maxOutageMs: number;
  /** Restarts of one chat's engine allowed inside `recoveryWindowMs` before Cody stops trying. */
  maxRecoveries: number;
  recoveryWindowMs: number;
  /** Failures of the server under one working chat allowed inside `serverFailureWindowMs`: the chat may be what brings it down. */
  maxServerFailures: number;
  serverFailureWindowMs: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const RUN_RECOVERY_LIMITS: Readonly<RunRecoveryLimits> = {
  tickMs: MINUTE,
  toolGraceMs: 15 * MINUTE,
  quickToolMs: 20 * MINUTE,
  probeAfterMs: 10 * MINUTE,
  probeBoundMs: 10 * MINUTE,
  silenceMs: 60 * MINUTE,
  awaitingWorkMs: 6 * HOUR,
  heartbeatMs: MINUTE,
  crashDelayMs: 30_000,
  retryMs: MINUTE,
  retryMaxMs: 30 * MINUTE,
  retryGiveUpMs: 12 * HOUR,
  sendBoundMs: 90_000,
  acquireBoundMs: 2 * MINUTE,
  bootDelayMs: 15_000,
  gapMs: 10_000,
  gapAfterMemoryMs: 45_000,
  calmPollMs: 5_000,
  calmMaxWaitMs: 15 * MINUTE,
  silentBeforeStopMs: 6 * HOUR,
  maxOutageMs: 3 * 24 * HOUR,
  maxRecoveries: 3,
  recoveryWindowMs: 12 * HOUR,
  maxServerFailures: 3,
  serverFailureWindowMs: 2 * HOUR,
};
