import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/**
 * The run supervisor, fed the frames a session really emits and the clock it
 * really runs on. Nothing here waits: the clock is the test's, a "session" is
 * a small object with the surface the wrapper offers, and the supervisor's
 * collaborators (starting a chat again, sending a push) are recorded. What is
 * pinned is what a person would notice: which stalls are recovered, with which
 * words, how many times, and what the journal says afterwards.
 */
const root = mkdtempSync(join(tmpdir(), "cody-run-supervisor-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.CODY_ACCOUNTS_DIR = join(root, "accounts");
after(() => rmSync(root, { recursive: true, force: true }));
delete process.env.CODY_PASSWORD;
delete process.env.OMP_WEB_PASSWORD;
delete process.env.CODY_REQUIRE_ACCOUNTS;
delete process.env.CODY_RUN_RECOVERY;
delete process.env.OMP_WEB_RUN_RECOVERY;

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createRunRecovery } = await jiti.import("./supervisor.ts");
const journal = await jiti.import("./journal.ts");
const waiting = await jiti.import("./waiting-messages.ts");
const { readEngineCrashes, engineCrashLogPath } = await jiti.import("../engine-crash-log.ts");
const shutdown = await jiti.import("./shutdown.ts");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// 2026-10-09 is daylight time in New York: 06:00 UTC is 02:00 EDT.
const T0 = Date.parse("2026-10-09T06:00:00Z");
const ZONE = "America/New_York";

const settle = () => new Promise((resolve) => setImmediate(resolve));
const asked = (session) => session.commands.filter((command) => command.type === "get_state").length;
const prompts = (session) => session.commands.filter((command) => command.type === "prompt");
const toolStart = (id, name, args = {}) => ({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
const toolUpdate = (id, name) => ({ type: "tool_execution_update", toolCallId: id, toolName: name, partialResult: {} });
const engineExit = [
  { type: "notice", level: "error", reason: "engine_exit", message: "The omp process for this session exited unexpectedly." },
  { type: "agent_end", isTerminal: true, messages: [] },
];

/** The surface of a live session the supervisor uses: the wrapper's, with a switch for everything a test varies. */
class FakeSession {
  constructor(sessionId, { running = true, stateReply = "answer", promptReply = { delivery: "started" } } = {}) {
    this.sessionId = sessionId;
    this.sessionFile = `/sessions/${sessionId}.jsonl`;
    this.cwd = "/work/my-project";
    this.alive = true;
    this.running = running;
    this.pendingInput = false;
    this.compacting = false;
    this.stateReply = stateReply;
    this.promptReply = promptReply;
    this.observers = new Set();
    this.closeListeners = [];
    this.commands = [];
    this.destroyReasons = [];
    this.destroyGate = null;
  }

  isAlive() { return this.alive; }
  isRunning() { return this.alive && this.running; }
  hasLeftJobs() { return this.alive && this.jobsLeft === true; }
  hasPendingInput() { return this.pendingInput; }
  livePhase() { return { running: this.isRunning(), streaming: this.running, promptRunning: false, bashRunning: false, compacting: this.compacting }; }
  observeEvents(observer) {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }
  onClose(listener) {
    if (!this.alive) {
      listener();
      return () => {};
    }
    this.closeListeners.push(listener);
    return () => {};
  }
  async send(command) {
    this.commands.push(command);
    if (command.type === "prompt") this.running = true;
    if (command.type !== "get_state") return this.promptReply;
    if (this.stateReply === "never") return new Promise(() => {});
    return {};
  }
  async destroyAndWait(reason) {
    this.destroyReasons.push(reason);
    if (!this.alive) return;
    this.alive = false;
    this.running = false;
    // The wrapper tells every close listener before its child has exited.
    for (const listener of this.closeListeners.splice(0)) listener();
    if (this.destroyGate) await this.destroyGate;
  }
  emit(...frames) {
    for (const frame of frames) for (const observer of [...this.observers]) observer(frame);
  }
}

/**
 * One supervisor on a clock of the test's own. `acquire` starts a chat again
 * the way the session manager does: a new idle session, supervised on arrival.
 */
function world(overrides = {}, { failAcquire = 0, chatGone = false, omit = [] } = {}) {
  rmSync(journal.runJournalPath(), { force: true });
  rmSync(waiting.waitingMessagesDir(), { recursive: true, force: true });
  rmSync(engineCrashLogPath(), { force: true });
  const clock = { now: T0 };
  const notices = [];
  const scheduled = [];
  const slept = [];
  const created = [];
  const acquireLog = [];
  let failures = failAcquire;
  const w = { clock, notices, scheduled, slept, created, acquireLog, pressure: null, stop: null };
  const deps = {
    now: () => clock.now,
    bootAt: T0,
    zoneFor: () => ZONE,
    describeChat: async () => ({ title: "Fix login", project: "my-project" }),
    send: (draft) => { notices.push(draft); },
    isShuttingDown: () => false,
    serverStop: () => w.stop,
    hopeless: async () => null,
    enabled: () => true,
    schedule: (run, delayMs) => {
      const entry = { run, delayMs, cancelled: false };
      scheduled.push(entry);
      return () => { entry.cancelled = true; };
    },
    sleep: async (ms) => { slept.push(ms); w.onSleep?.(ms); },
    pressureReason: () => w.pressure,
    acquire: async (sessionId) => {
      acquireLog.push(sessionId);
      if (chatGone) return null;
      if (failures > 0) {
        failures -= 1;
        throw new Error("the engine would not start");
      }
      const session = new FakeSession(sessionId, { running: false });
      created.push(session);
      w.rr.supervise(session, { judgesTools: true });
      return session;
    },
    ...overrides,
  };
  for (const key of omit) delete deps[key];
  w.rr = createRunRecovery(deps);
  w.advance = (ms) => { clock.now += ms; };
  /** A chat whose run has begun; the supervisor sees its agent_start. */
  w.run = (sessionId, options = {}) => {
    const session = new FakeSession(sessionId);
    w.rr.supervise(session, { judgesTools: options.judgesTools ?? true });
    session.emit({ type: "agent_start" });
    return session;
  };
  return w;
}

// ---------------------------------------------------------------------------
// The watchdog: tools
// ---------------------------------------------------------------------------

test("a tool call that outlives its own timeout restarts the chat once, and the agent is told what happened", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "bash", { command: "sleep 100000", timeout: 600 }));

  w.advance(24 * MINUTE);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0, "inside its ten minutes and the fifteen of grace");

  w.advance(MINUTE);
  await w.rr.tick();
  assert.equal(session.alive, false, "the stalled engine was closed");
  assert.match(session.destroyReasons[0], /^stalled: `bash` had not answered for 25 minutes/, "and the close says why");
  assert.deepEqual(w.acquireLog, ["chat-1"]);
  const [replacement] = w.created;
  const [prompt, ...more] = prompts(replacement);
  assert.equal(more.length, 0);
  assert.equal(prompt.streamingBehavior, "steer", "it interrupts rather than queues");
  assert.equal(prompt.clientMessageId, `recover-chat-1-${T0 + 25 * MINUTE}`);
  assert.equal(prompt.timeZone, ZONE);
  assert.match(prompt.message, /^This is an automatic message from Cody, not from the user\. Your run was cut off: `bash` had not answered for 25 minutes \(it started at 2026-10-09 02:00 EDT\)\. Cody started this chat again at 2026-10-09 02:25 EDT\.\n/);

  const entry = journal.findRun("chat-1");
  assert.deepEqual(entry.recoveries, [{ at: T0 + 25 * MINUTE, reason: "`bash` had not answered for 25 minutes (it started at 2026-10-09 02:00 EDT)", kind: "engine" }]);
  assert.deepEqual(journal.listInterruptions(), [], "it has been told, so it is off the list");

  assert.equal(w.notices.length, 1);
  assert.deepEqual(
    { event: w.notices[0].event, sessionId: w.notices[0].sessionId, title: w.notices[0].title, tags: w.notices[0].tags },
    { event: "error", sessionId: "chat-1", title: "Error · Fix login", tags: ["my-project"] },
  );
  assert.equal(w.notices[0].body, "Stuck since 2026-10-09 02:00 EDT: `bash` never answered. Cody restarted the engine at 2026-10-09 02:25 EDT and asked the agent to carry on.");

  // The replacement is a fresh chat with nothing in flight: later looks leave it alone.
  w.advance(10 * MINUTE);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 1, "exactly one recovery");
  assert.equal(w.notices.length, 1);
});

test("an edit that keeps reporting progress is never overdue, and one that goes quiet is after twenty minutes", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit", { path: "a.ts" }));
  for (let step = 0; step < 8; step += 1) {
    w.advance(10 * MINUTE);
    session.emit(toolUpdate("t1", "edit"));
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 0, "eighty minutes, never quiet for twenty");

  w.advance(19 * MINUTE);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0);
  w.advance(MINUTE);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"]);
  assert.equal(journal.findRun("chat-1").recoveries[0].reason, "`edit` had not answered for 20 minutes (it started at 2026-10-09 02:00 EDT)");
});

test("a progress frame for a call that is not in flight starts none: omp 18.10.2 reports a job after its call ended", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "bash", { command: "npm test" }));
  session.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: {}, isError: false });
  // One trails the call's own end, one names a call this run never started (a job from an earlier run).
  session.emit(toolUpdate("t1", "bash"));
  session.emit(toolUpdate("job-from-an-earlier-run", "bash"));
  for (let step = 0; step < 6; step += 1) {
    w.advance(5 * MINUTE);
    await w.rr.tick();
  }
  await settle();
  assert.equal(w.acquireLog.length, 0, "half an hour with nothing in flight is not a `bash` call that is twenty minutes overdue");
  assert.equal(session.alive, true);
});

test("a command run with no deadline is never overdue and may be silent for hours", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "bash", { command: "make all", timeout: 0 }));
  for (let step = 0; step < 18; step += 1) {
    w.advance(10 * MINUTE);
    await w.rr.tick();
  }
  await settle();
  assert.equal(w.acquireLog.length, 0, "three hours of silence from a command that was told it has all the time it needs");
  assert.equal(session.alive, true);
  assert.ok(asked(session) > 0, "the engine was still asked whether it was there, and answered");

  const control = world();
  const plain = control.run("chat-2");
  plain.emit(toolStart("t1", "bash", { command: "make all" }));
  control.advance(20 * MINUTE);
  await control.rr.tick();
  assert.deepEqual(control.acquireLog, ["chat-2"], "the same command with the default timeout is overdue at twenty minutes");
});

test("tools that wait on others never go overdue: wait, ask, task, yield and goal", async () => {
  for (const name of ["wait", "ask", "task", "yield", "goal"]) {
    const w = world();
    const session = w.run(`chat-${name}`);
    session.emit(toolStart("t1", name));
    for (let step = 0; step < 18; step += 1) {
      w.advance(10 * MINUTE);
      // The engine keeps talking while the work it waits on goes on.
      session.emit({ type: "subagent_progress" });
      await w.rr.tick();
    }
    assert.equal(w.acquireLog.length, 0, `${name} for three hours`);
  }

  const control = world();
  const session = control.run("chat-edit");
  session.emit(toolStart("t1", "edit"));
  for (let step = 0; step < 3; step += 1) {
    control.advance(10 * MINUTE);
    session.emit({ type: "subagent_progress" });
    await control.rr.tick();
  }
  assert.deepEqual(control.acquireLog, ["chat-edit"], "an edit in the same chatter IS overdue, so the quiet above was the tools' doing");
});

test("an engine whose tools are not omp's is never judged call by call", async () => {
  const w = world();
  const session = w.run("chat-1", { judgesTools: false });
  session.emit(toolStart("t1", "bash", { command: "make" }));
  for (let step = 0; step < 10; step += 1) {
    w.advance(5 * MINUTE);
    session.emit({ type: "message_update" });
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 0, "fifty minutes inside a tool call another engine may time out in its own way");

  w.advance(60 * MINUTE);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"], "an hour of silence is still a stall, whatever the engine");
});

// ---------------------------------------------------------------------------
// The watchdog: when it must not judge
// ---------------------------------------------------------------------------

test("a chat waiting on the person is never judged, and the clocks start again when the wait ends", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  session.pendingInput = true;
  for (let step = 0; step < 5; step += 1) {
    w.advance(HOUR);
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 0, "five hours at an approval dialog");

  session.pendingInput = false;
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0, "the minute after the answer is not judged against the hours before it");
  w.advance(19 * MINUTE);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0);
  w.advance(MINUTE);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"], "twenty quiet minutes after the answer is a stall");
  assert.equal(
    journal.findRun("chat-1").recoveries[0].reason,
    "`edit` had not answered for 20 minutes (it started at 2026-10-09 02:00 EDT)",
    "the hours at the dialog are not the call's time, but the call still says when it really began",
  );
  assert.match(w.notices[0].body, /^Stuck since 2026-10-09 07:00 EDT: `edit` never answered\./, "and it has been stuck since the answer");
});

test("a chat that is compacting is never judged", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  session.compacting = true;
  for (let step = 0; step < 4; step += 1) {
    w.advance(HOUR);
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 0);
  session.compacting = false;
  w.advance(5 * MINUTE);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0, "and the clocks start from the end of the compaction");
});

test("a session the wrapper says is not running is not judged, and a run whose end was missed is forgotten", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  session.running = false;
  for (let look = 1; look <= 2; look += 1) {
    w.advance(HOUR);
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 0);
  assert.ok(journal.findRun("chat-1"), "two looks are not enough to be sure it is over");

  w.advance(HOUR);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0);
  assert.equal(journal.findRun("chat-1"), null, "a leftover entry would make the next boot resume a run that finished");
});

test("frames that are not the run moving do not keep a silent chat alive", async () => {
  const w = world();
  const session = w.run("chat-1");
  for (let step = 0; step < 11; step += 1) {
    w.advance(5 * MINUTE);
    session.emit({ type: "btw_delta" }, { type: "cache_warming_start" }, { type: "cache_warming_end" }, { type: "cody_ui_requests_cleared" });
    await w.rr.tick();
  }
  await settle();
  assert.equal(w.acquireLog.length, 0);
  assert.equal(asked(session), 0, "a side answer is a sign of life: nobody needs asking whether the engine is there");

  w.advance(5 * MINUTE);
  session.emit({ type: "btw_record" });
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"], "an hour in which only side answers, cache warming and Cody's own signals arrived");
  assert.equal(journal.findRun("chat-1").recoveries[0].reason, "nothing had happened for 60 minutes");
});

// ---------------------------------------------------------------------------
// The watchdog: the engine itself
// ---------------------------------------------------------------------------

test("an engine that cannot answer a question within ten minutes is restarted", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.stateReply = "never";

  w.advance(9 * MINUTE);
  await w.rr.tick();
  await settle();
  assert.equal(asked(session), 0, "nine quiet minutes are not worth a question");
  w.advance(MINUTE);
  await w.rr.tick();
  await settle();
  assert.equal(asked(session), 1, "ten are");
  assert.deepEqual(session.commands.at(-1), { type: "get_state" });

  w.advance(9 * MINUTE);
  await w.rr.tick();
  await settle();
  assert.equal(w.acquireLog.length, 0, "the engine has had nine minutes to answer");
  assert.equal(asked(session), 1, "one question at a time");

  w.advance(MINUTE);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"]);
  assert.equal(journal.findRun("chat-1").recoveries[0].reason, "the engine had stopped answering for 20 minutes");
  assert.equal(w.notices[0].body, "Stuck since 2026-10-09 02:00 EDT: the engine stopped answering. Cody restarted the engine at 2026-10-09 02:20 EDT and asked the agent to carry on.");
});

test("an engine that answers is left alone, and is not asked again for ten minutes", async () => {
  const w = world();
  const session = w.run("chat-1");
  w.advance(10 * MINUTE);
  await w.rr.tick();
  await settle();
  assert.equal(asked(session), 1);

  w.advance(9 * MINUTE);
  await w.rr.tick();
  await settle();
  assert.equal(asked(session), 1, "an answer is good for another ten minutes");
  w.advance(MINUTE);
  await w.rr.tick();
  await settle();
  assert.equal(asked(session), 2);
  assert.equal(w.acquireLog.length, 0);
});

test("a frame that arrives while a question is open withdraws the suspicion; going quiet again restarts the count", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.stateReply = "never";
  w.advance(10 * MINUTE);
  await w.rr.tick();
  await settle();
  assert.equal(asked(session), 1);

  w.advance(5 * MINUTE);
  session.emit({ type: "message_update" });
  w.advance(5 * MINUTE);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0, "the engine spoke five minutes ago: it is there");

  w.advance(5 * MINUTE);
  await w.rr.tick();
  w.advance(9 * MINUTE);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0, "ten quiet minutes later the old question counts afresh, and has had nine");
  assert.equal(asked(session), 1, "without being asked a second time");
  w.advance(MINUTE);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"]);
});

test("an hour of total silence is a stall, unless a tool is still inside the deadline it declared", async () => {
  const w = world();
  w.run("chat-1");
  for (let step = 0; step < 5; step += 1) {
    w.advance(10 * MINUTE);
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 0, "fifty minutes of quiet from an engine that still answers");
  w.advance(10 * MINUTE);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"]);
  assert.equal(journal.findRun("chat-1").recoveries[0].reason, "nothing had happened for 60 minutes");

  const declared = world();
  const session = declared.run("chat-2");
  session.emit(toolStart("t1", "bash", { command: "npm run e2e", timeout: 3600 }));
  declared.advance(74 * MINUTE);
  await declared.rr.tick();
  assert.equal(declared.acquireLog.length, 0, "an hour-long command may be quiet for its hour and the grace after it");
  declared.advance(MINUTE);
  await declared.rr.tick();
  assert.deepEqual(declared.acquireLog, ["chat-2"]);
  assert.equal(journal.findRun("chat-2").recoveries[0].reason, "`bash` had not answered for 75 minutes (it started at 2026-10-09 02:00 EDT)");
});

test("a run paused on background work may be quiet for hours and is a stall only after six; any other pause keeps the hour, and a dead engine is still caught", async () => {
  const pausedOnWork = { type: "agent_end", isTerminal: false, yielded: true, awaitingAsyncWork: true, messages: [] };
  // omp ended the turn with a job or a helper agent still working: the run waits for it.
  const w = world();
  w.run("chat-1").emit(pausedOnWork);
  for (let step = 0; step < 35; step += 1) {
    w.advance(10 * MINUTE);
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 0, "five hours and fifty minutes of quiet from an engine that still answers, waiting on its work");
  w.advance(10 * MINUTE);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"]);
  assert.equal(journal.findRun("chat-1").recoveries[0].reason, "nothing had happened for 6 hours");

  // A pause that is not waiting on work (a steer hand-off, an engine that sends no flag) is judged as before.
  const handOff = world();
  handOff.run("chat-2").emit({ type: "agent_end", isTerminal: false, messages: [] });
  handOff.advance(60 * MINUTE);
  await handOff.rr.tick();
  assert.deepEqual(handOff.acquireLog, ["chat-2"]);

  // The work wakes the run: it is working again, and an hour of silence after that is a stall.
  const woken = world();
  const run = woken.run("chat-3");
  run.emit(pausedOnWork);
  woken.advance(2 * HOUR);
  await woken.rr.tick();
  assert.equal(woken.acquireLog.length, 0, "two hours into the wait");
  run.emit({ type: "agent_start" });
  woken.advance(60 * MINUTE);
  await woken.rr.tick();
  assert.deepEqual(woken.acquireLog, ["chat-3"]);

  // The question to the engine is still asked: a waiting job is no cover for an engine that has died.
  const dead = world();
  const stuck = dead.run("chat-4");
  stuck.emit(pausedOnWork);
  stuck.stateReply = "never";
  dead.advance(10 * MINUTE);
  await dead.rr.tick();
  await settle();
  dead.advance(10 * MINUTE);
  await dead.rr.tick();
  assert.deepEqual(dead.acquireLog, ["chat-4"]);
  assert.equal(journal.findRun("chat-4").recoveries[0].reason, "the engine had stopped answering for 20 minutes");
});

test("a `wait` call in flight is the work's silence, not the engine's: six hours, not one (omp 19.4 wait.idleTimeout 1h or none); a dead engine is still caught", async () => {
  const w = world();
  w.run("chat-1").emit(toolStart("w1", "wait"));
  for (let step = 0; step < 35; step += 1) {
    w.advance(10 * MINUTE);
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 0, "five hours and fifty minutes of silence behind a wait, from an engine that still answers");
  w.advance(10 * MINUTE);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"]);
  assert.equal(journal.findRun("chat-1").recoveries[0].reason, "nothing had happened for 6 hours");

  // The wait ending ends the allowance: an hour of silence after it is a stall again.
  const ended = world();
  const session = ended.run("chat-2");
  session.emit(toolStart("w2", "wait"));
  ended.advance(2 * HOUR);
  await ended.rr.tick();
  assert.equal(ended.acquireLog.length, 0, "two hours into the wait");
  session.emit({ type: "tool_execution_end", toolCallId: "w2", toolName: "wait" });
  ended.advance(60 * MINUTE);
  await ended.rr.tick();
  assert.deepEqual(ended.acquireLog, ["chat-2"]);

  // Any other silent tool keeps the hour, and the question to the engine is still asked behind a wait.
  const other = world();
  other.run("chat-3").emit(toolStart("g1", "grep"));
  other.advance(60 * MINUTE);
  await other.rr.tick();
  assert.deepEqual(other.acquireLog, ["chat-3"]);
  const dead = world();
  const stuck = dead.run("chat-4");
  stuck.emit(toolStart("w4", "wait"));
  stuck.stateReply = "never";
  dead.advance(10 * MINUTE);
  await dead.rr.tick();
  await settle();
  dead.advance(10 * MINUTE);
  await dead.rr.tick();
  assert.deepEqual(dead.acquireLog, ["chat-4"]);
  assert.equal(journal.findRun("chat-4").recoveries[0].reason, "the engine had stopped answering for 20 minutes");
});

// ---------------------------------------------------------------------------
// The cap
// ---------------------------------------------------------------------------

test("a chat that stalls a fourth time within twelve hours is given up on: one notice, no prompt, no entry", async () => {
  const w = world();
  let session = w.run("chat-1");
  for (let round = 1; round <= 3; round += 1) {
    session.emit(toolStart(`t${round}`, "edit"));
    w.advance(20 * MINUTE);
    await w.rr.tick();
    assert.equal(w.acquireLog.length, round, `recovery ${round}`);
    session = w.created.at(-1);
    // The recovered run begins, and stalls in its turn an hour later.
    session.running = true;
    session.emit({ type: "agent_start" });
    w.advance(HOUR);
  }
  const promptsBefore = prompts(session).length;
  session.emit(toolStart("t4", "edit"));
  w.advance(20 * MINUTE);
  await w.rr.tick();

  assert.equal(w.acquireLog.length, 3, "no fourth restart");
  assert.equal(session.alive, true, "the stuck engine is left as it is for the person to look at");
  assert.equal(prompts(session).length, promptsBefore, "and nothing more is sent to it");
  const gaveUp = w.notices.filter((notice) => /stopped trying/.test(notice.body));
  assert.equal(gaveUp.length, 1);
  assert.equal(gaveUp[0].body, "Cody restarted this chat's engine 3 times in 12 hours and stopped trying. Open the chat to continue.");
  assert.equal(gaveUp[0].event, "error");
  assert.equal(journal.findRun("chat-1"), null, "the entry is deleted: nothing will resume it at boot either");
  w.advance(5 * MINUTE);
  session.emit({ type: "message_update" });
  assert.equal(journal.findRun("chat-1"), null, "and a late frame from the stuck run does not write one back");

  const before = w.notices.length;
  for (let look = 0; look < 3; look += 1) {
    w.advance(HOUR);
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 3);
  assert.equal(w.notices.length, before, "told once, not once a minute");
});

test("recoveries older than twelve hours no longer count toward the cap", async () => {
  const w = world();
  for (const hoursAgo of [30, 13, 12.5]) {
    const at = T0 - hoursAgo * HOUR;
    journal.addRecovery("chat-1", { at, reason: "long ago", kind: "engine" }, at);
  }
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  w.advance(20 * MINUTE);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"], "restarted as usual");
});

test("an engine that will not start is tried again, later each time, and that is one restart for the cap, not one per try", async () => {
  const w = world({}, { failAcquire: 3 });
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  w.advance(20 * MINUTE);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 1);
  assert.equal(w.notices.length, 0, "nothing is announced until the agent has actually been asked to carry on");

  const triedAt = [];
  for (let minute = 1; minute <= 10; minute += 1) {
    w.advance(MINUTE);
    const before = w.acquireLog.length;
    await w.rr.tick();
    if (w.acquireLog.length > before) triedAt.push(minute);
  }
  assert.deepEqual(triedAt, [1, 3, 7], "after one minute, two more, four more: then it started");
  assert.equal(prompts(w.created[0]).length, 1);
  assert.equal(journal.findRun("chat-1").recoveries.length, 1);
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0].body, /asked the agent to carry on\.$/);
});

test("a chat that will not start for twelve hours, or never can, is given up on: one notice that says why", async () => {
  const w = world({}, { failAcquire: 999 });
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  w.advance(20 * MINUTE);
  for (let look = 0; look < 13 * 60; look += 1) {
    await w.rr.tick();
    w.advance(MINUTE);
  }
  assert.ok(w.acquireLog.length > 20 && w.acquireLog.length < 40, `tried at least every half hour, not every minute: ${w.acquireLog.length}`);
  assert.deepEqual(w.notices.map((notice) => notice.body), ["Cody could not start this chat again: the engine would not start. Open the chat to continue."]);
  assert.equal(journal.findRun("chat-1"), null);
  assert.deepEqual(journal.listInterruptions(), []);

  const gone = world({ hopeless: async () => "its model fable is no longer available, so pick another one there" }, { failAcquire: 999 });
  const stuck = gone.run("chat-2");
  stuck.emit(toolStart("t1", "edit"));
  gone.advance(20 * MINUTE);
  await gone.rr.tick();
  assert.deepEqual(gone.notices.map((notice) => notice.body), ["Cody could not start this chat again: its model fable is no longer available, so pick another one there. Open the chat to continue."]);
  assert.deepEqual(journal.listInterruptions(), [], "another try would fail the same way");
});

test("the run Cody restarts is watched from the moment its prompt is sent, even when the engine never says it began", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  w.advance(20 * MINUTE);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 1);
  const replacement = w.created[0];
  assert.equal(replacement.isRunning(), true, "the prompt was accepted; no agent_start follows");

  for (let step = 0; step < 5; step += 1) {
    w.advance(10 * MINUTE);
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 1, "fifty minutes without a word is not yet a stall");
  w.advance(10 * MINUTE);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1", "chat-1"], "an hour is: the original incident again, caught the second time");
  assert.equal(journal.findRun("chat-1").recoveries.length, 2);
  assert.equal(journal.findRun("chat-1").recoveries[1].reason, "nothing had happened for 60 minutes");
  assert.notEqual(prompts(w.created[1])[0].clientMessageId, prompts(w.created[0])[0].clientMessageId, "a new interruption is a new message");
});

test("a recovery whose prompt was never run is forgotten, not judged, once the session is plainly idle", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  w.advance(20 * MINUTE);
  await w.rr.tick();
  w.created[0].running = false;
  for (let look = 0; look < 3; look += 1) {
    w.advance(HOUR);
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 1, "nothing is running, so nothing is stalled");
  assert.equal(journal.findRun("chat-1"), null, "and no entry is left to resume a run that never was");
});

test("an engine that dies before it says a recovered run began is restarted again, within the cap", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  w.advance(20 * MINUTE);
  await w.rr.tick();
  const replacement = w.created[0];
  replacement.emit(...engineExit);
  await replacement.destroyAndWait();
  w.advance(31_000);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 2);
  assert.match(prompts(w.created[1])[0].message, /the engine process exited unexpectedly at /);
  assert.equal(journal.findRun("chat-1").recoveries.length, 2);
});

test("a chat that no longer exists is not restarted, not retried and not announced", async () => {
  const w = world({}, { chatGone: true });
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  w.advance(20 * MINUTE);
  await w.rr.tick();
  for (let look = 0; look < 3; look += 1) {
    w.advance(MINUTE);
    await w.rr.tick();
  }
  assert.equal(w.acquireLog.length, 1);
  assert.equal(w.notices.length, 0);
  assert.equal(journal.findRun("chat-1"), null, "nothing is left to resume");
});

test("a chat that is already working again is told in the middle of its turn, and that message is answered first", async () => {
  const busy = new FakeSession("chat-1", { running: true });
  const w = world({ acquire: async () => busy });
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  w.advance(20 * MINUTE);
  await w.rr.tick();
  const [prompt, ...more] = prompts(busy);
  assert.equal(more.length, 0);
  assert.equal(prompt.streamingBehavior, "steer", "it is read at the next step");
  assert.match(prompt.message, /^This is an automatic message from Cody, not from the user\. Before the message you are answering now, this chat's run was cut off: `edit` had not answered for 20 minutes/);
  assert.match(prompt.message, /\nAnswer that message first\. Then re-check /);
});

test("nothing is started once the server is going down, and the cut-off run is left for the next boot", async () => {
  let down = false;
  const w = world({ isShuttingDown: () => down });
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  let release;
  session.destroyGate = new Promise((resolve) => { release = resolve; });
  w.advance(20 * MINUTE);
  const looking = w.rr.tick();
  await settle();
  down = true; // the stop signal arrives while the stalled engine is still closing
  release();
  await looking;
  assert.equal(w.acquireLog.length, 0, "no engine is started only to be killed with the server");
  assert.equal(journal.findRun("chat-1").recoveries.length, 0, "and the attempt is not counted against the chat");
  assert.deepEqual(journal.listInterruptions().map((item) => item.sessionId), ["chat-1"], "it still has to be told");
  assert.equal(w.notices.length, 0);

  // A recovery that came due during the shutdown is not started either.
  down = false;
  const crashed = world({ isShuttingDown: () => down });
  const dying = crashed.run("chat-2");
  dying.emit(...engineExit);
  await dying.destroyAndWait();
  crashed.advance(31_000);
  down = true;
  await crashed.rr.tick();
  assert.equal(crashed.acquireLog.length, 0);
  assert.ok(journal.findRun("chat-2"), "the entry waits for the next boot");
});

test("two looks at once start one recovery, not two", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  let release;
  session.destroyGate = new Promise((resolve) => { release = resolve; });
  w.advance(20 * MINUTE);
  const first = w.rr.tick();
  const second = w.rr.tick();
  await settle();
  release();
  await Promise.all([first, second]);
  assert.equal(w.acquireLog.length, 1);
  assert.equal(prompts(w.created[0]).length, 1);
});

// ---------------------------------------------------------------------------
// The journal, as the supervisor keeps it
// ---------------------------------------------------------------------------

test("a run that ends normally leaves no entry: the journal holds an entry only while a run is in flight", () => {
  const w = world();
  const session = w.run("chat-1");
  assert.deepEqual(journal.findRun("chat-1"), { sessionId: "chat-1", startedAt: T0, updatedAt: T0, recoveries: [] });

  w.advance(30_000);
  session.emit({ type: "message_update" });
  assert.equal(journal.findRun("chat-1").updatedAt, T0, "a frame half a minute later is not worth a write");
  w.advance(31_000);
  session.emit({ type: "message_update" });
  assert.equal(journal.findRun("chat-1").updatedAt, T0 + 61_000, "once a minute the entry says the run is alive");

  session.emit({ type: "agent_end", isTerminal: false, messages: [] });
  assert.ok(journal.findRun("chat-1"), "a pause inside a run (Steer now) is not its end");
  session.emit({ type: "agent_end", messages: [] });
  assert.equal(journal.findRun("chat-1"), null);
  assert.deepEqual(journal.listRuns(), []);

  session.emit({ type: "agent_start" });
  assert.ok(journal.findRun("chat-1"), "and the next run starts a fresh entry");
  session.emit({ type: "agent_end", isTerminal: true, messages: [] });
  assert.deepEqual(journal.listRuns(), []);
});

test("a run the person stops leaves no entry, is not judged, and the winding down does not bring it back", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  session.emit({ type: "cody_run_stopped" });
  assert.equal(journal.findRun("chat-1"), null);

  session.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "edit" }, { type: "message_end" }, { type: "agent_end", isTerminal: true, messages: [] });
  assert.equal(journal.findRun("chat-1"), null);

  const stopped = world();
  const hung = stopped.run("chat-2");
  hung.emit(toolStart("t1", "edit"));
  hung.emit({ type: "cody_run_stopped" });
  stopped.advance(3 * HOUR);
  await stopped.rr.tick();
  assert.equal(stopped.acquireLog.length, 0, "the person stopped it: Cody must not carry on what they stopped");

  hung.emit({ type: "agent_start" });
  assert.ok(journal.findRun("chat-2"), "a new run is a new run");
});

test("a chat whose session id changes under a run keeps its entry, under the new id", async () => {
  const w = world();
  const session = w.run("old-id");
  session.sessionId = "new-id";
  w.advance(5_000);
  session.emit({ type: "message_update" });
  assert.equal(journal.findRun("old-id"), null);
  assert.equal(journal.findRun("new-id").startedAt, T0);

  // The engine says nothing after the move: the watchdog's own look finds it.
  session.sessionId = "newer-id";
  w.advance(MINUTE);
  await w.rr.tick();
  assert.equal(journal.findRun("new-id"), null);
  assert.equal(journal.findRun("newer-id").startedAt, T0);

  session.emit({ type: "agent_end", messages: [] });
  assert.deepEqual(journal.listRuns(), [], "the end removes it under the id it moved to");
});

test("a chat closed mid-run keeps its entry only when the server is shutting down, the engine died, or Cody is restarting it", async () => {
  // Deleted, archived, the engine switched or updated: somebody decided.
  const abandoned = world();
  await abandoned.run("chat-a").destroyAndWait();
  assert.equal(journal.findRun("chat-a"), null);

  // The server is going down: the run was cut off.
  const going = world({ isShuttingDown: () => true });
  const dying = going.run("chat-b");
  await dying.destroyAndWait();
  assert.ok(journal.findRun("chat-b"), "kept for the next boot");
  assert.deepEqual(going.scheduled, [], "and nothing is restarted while the server is stopping");

  // The engine died on its own: its terminal agent_end is not the run finishing.
  const crashed = world();
  const gone = crashed.run("chat-c");
  gone.emit(...engineExit);
  assert.ok(journal.findRun("chat-c"), "the run did not end, its engine did");
  await gone.destroyAndWait();
  assert.ok(journal.findRun("chat-c"));
  assert.deepEqual(crashed.scheduled.map((entry) => entry.delayMs), [30_000]);

  // A run that ended before the close has nothing left to keep.
  const finished = world();
  const done = finished.run("chat-d");
  done.emit({ type: "agent_end", messages: [] });
  await done.destroyAndWait();
  assert.equal(journal.findRun("chat-d"), null);
});

test("a finished run whose job still goes on keeps its entry fresh until the job ends, and whatever ends the engine first is told to the chat", async () => {
  /** A chat that ended its turn to wait for a job; omp's word that one is left may come before or after the turn's end. */
  const waits = (w, id) => {
    const session = w.run(id);
    session.emit({ type: "agent_end", messages: [] });
    session.running = false;
    session.jobsLeft = true;
    session.emit({ type: "extension_ui_request", method: "setStatus" });
    return session;
  };
  const w = world();
  const session = waits(w, "chat-a");
  w.advance(3 * HOUR);
  await w.rr.tick();
  assert.equal(journal.findRun("chat-a").updatedAt, T0 + 3 * HOUR, "the job is what is alive, though the engine says nothing");
  assert.deepEqual(w.acquireLog, [], "and a quiet engine is no stall here");
  session.jobsLeft = false;
  await w.rr.tick();
  assert.equal(journal.findRun("chat-a"), null, "the job ended");

  const going = world({ isShuttingDown: () => true });
  await waits(going, "chat-b").destroyAndWait();
  assert.ok(journal.findRun("chat-b"), "the server went down under it: the next one tells the chat");

  const crashed = world();
  const gone = waits(crashed, "chat-c");
  gone.emit(engineExit[0]);
  await gone.destroyAndWait();
  assert.deepEqual(crashed.scheduled.map((entry) => entry.delayMs), [30_000], "the engine died under it: told as soon as after a run");

  const closed = world();
  await waits(closed, "chat-d").destroyAndWait();
  assert.equal(journal.findRun("chat-d"), null, "somebody closed it");
});

test("the server's own shutdown flag is what the supervisor reads by default", async () => {
  const w = world({}, { omit: ["isShuttingDown"] });
  const session = w.run("chat-1");
  assert.equal(shutdown.isServerShuttingDown(), false);
  shutdown.markServerShuttingDown();
  try {
    assert.equal(shutdown.isServerShuttingDown(), true);
    await session.destroyAndWait();
    assert.ok(journal.findRun("chat-1"), "closed while the server was shutting down");
  } finally {
    delete globalThis.__codyServerShuttingDown;
  }
  const after = world({}, { omit: ["isShuttingDown"] });
  await after.run("chat-2").destroyAndWait();
  assert.equal(journal.findRun("chat-2"), null, "and an ordinary close once it is not");
});

test("a sidebar chat is never supervised, nor an engine with no observer channel; a session is attached once", async () => {
  const w = world();
  const sidebar = new FakeSession("side-1");
  w.rr.supervise(sidebar, { kind: "sidebar" });
  assert.equal(sidebar.observers.size, 0);

  const bare = new FakeSession("bare");
  bare.observeEvents = undefined;
  w.rr.supervise(bare);
  assert.equal(w.rr.state.trackers.size, 0);

  const main = new FakeSession("main-1");
  w.rr.supervise(main);
  w.rr.supervise(main);
  assert.equal(main.observers.size, 1, "one observer, not two");
  assert.equal(w.rr.state.trackers.size, 1);

  await main.destroyAndWait();
  assert.equal(main.observers.size, 0, "the observer goes with the session");
  assert.equal(w.rr.state.trackers.size, 0);
});

// ---------------------------------------------------------------------------
// An engine that dies, and a server that restarts
// ---------------------------------------------------------------------------

test("an engine that dies mid-run is restarted after thirty seconds, with nothing left to close", async () => {
  const w = world();
  const session = w.run("chat-1");
  w.advance(5 * MINUTE);
  session.emit(...engineExit);
  await session.destroyAndWait("the engine exited");
  assert.deepEqual(w.scheduled.map((entry) => entry.delayMs), [30_000], "the wait is armed, so it is not a minute late");

  w.advance(29_000);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0, "the page gets a moment to reconnect on its own");
  w.advance(2_000);
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"]);
  const [replacement] = w.created;
  assert.deepEqual(replacement.destroyReasons, [], "nothing to close: the engine was already gone");
  const [prompt] = prompts(replacement);
  assert.equal(prompt.streamingBehavior, "steer");
  assert.match(prompt.message, /^This is an automatic message from Cody, not from the user\. Your run was cut off: the engine process exited unexpectedly at 2026-10-09 02:05 EDT\. Cody started this chat again at 2026-10-09 02:05 EDT\.\n/);
  assert.equal(w.notices[0].body, "The engine process exited unexpectedly at 2026-10-09 02:05 EDT. Cody restarted the engine at 2026-10-09 02:05 EDT and asked the agent to carry on.");
  assert.equal(journal.findRun("chat-1").recoveries.length, 1);
});

test("the timer armed for a crash starts the recovery by itself", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit(...engineExit);
  await session.destroyAndWait();
  w.advance(30_000);
  w.scheduled[0].run();
  await settle();
  await settle();
  assert.deepEqual(w.acquireLog, ["chat-1"]);
});

test("an engine stopped for want of memory says so, and the agent is told to go easy on it", async () => {
  const w = world();
  const session = w.run("chat-1");
  session.emit({ ...engineExit[0], crash: { reason: "out_of_memory", recovery: "automatic", at: T0, detail: null, disk: null, quota: false, code: null, signal: "SIGKILL" } }, engineExit[1]);
  await session.destroyAndWait();
  w.advance(31_000);
  await w.rr.tick();
  const [prompt] = prompts(w.created[0]);
  assert.match(prompt.message, /Your run was cut off: the server ran out of memory and stopped the engine process at 2026-10-09 02:00 EDT\./);
  assert.match(prompt.message, /Memory is what ran out: run builds, whole test suites, emulators and analysis databases on a worker/);
});

test("engines that die together are started one after the other, and not into a server that is still struggling", async () => {
  const w = world();
  for (const id of ["chat-1", "chat-2", "chat-3"]) {
    const session = w.run(id);
    session.emit(...engineExit);
    await session.destroyAndWait();
  }
  w.advance(31_000);
  w.pressure = "memory is 95% full";
  const atSleep = [];
  w.onSleep = (ms) => {
    atSleep.push([ms, w.acquireLog.length]);
    if (atSleep.length === 3) w.pressure = null;
  };
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 3);
  assert.deepEqual(atSleep, [[5_000, 0], [5_000, 0], [5_000, 0], [10_000, 1], [10_000, 2]], "three looks at the pressure, then a pause after each chat but the last");
});

test("with run recovery switched off nothing is restarted, but the journal is still written", async () => {
  const w = world({ enabled: () => false });
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  assert.ok(journal.findRun("chat-1"), "the journal does not depend on the switch");
  w.advance(3 * HOUR);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0);

  session.emit(...engineExit);
  await session.destroyAndWait();
  assert.deepEqual(w.scheduled, [], "no crash recovery");
  w.advance(HOUR);
  await w.rr.tick();
  assert.equal(w.acquireLog.length, 0);
  assert.equal(await w.rr.resume(), 0, "no boot resume");
  assert.equal(w.notices.length, 0);
  assert.ok(journal.findRun("chat-1"), "and the entry is left as it was");
});

test("CODY_RUN_RECOVERY=0 is what switches it off", async () => {
  const w = world({}, { omit: ["enabled"] });
  const session = w.run("chat-1");
  session.emit(toolStart("t1", "edit"));
  w.advance(HOUR);
  process.env.CODY_RUN_RECOVERY = "0";
  try {
    await w.rr.tick();
    assert.equal(w.acquireLog.length, 0);
  } finally {
    delete process.env.CODY_RUN_RECOVERY;
  }
  await w.rr.tick();
  assert.deepEqual(w.acquireLog, ["chat-1"], "and on again without it");
});

const updated = { why: "update", at: T0 - 30_000, from: "0.109.1", to: "0.110.0" };
const crashed = { why: "crash", at: T0 - 30_000 };
const told = (w) => w.created.filter((session) => prompts(session).length > 0).map((session) => session.sessionId);

test("after a restart a cut-off chat is started again and told why, with the time it was away", async () => {
  const restarted = T0 + 161 * MINUTE; // 04:41 EDT
  const w = world({ bootAt: restarted });
  journal.beginRun("chat-1", T0 + 120 * MINUTE); // last activity 04:00
  w.clock.now = restarted;
  w.stop = { why: "memory", at: T0 + 121 * MINUTE };

  assert.equal(await w.rr.resume(), 1);
  assert.deepEqual(w.acquireLog, ["chat-1"]);
  const [replacement] = w.created;
  assert.deepEqual(replacement.destroyReasons, [], "no engine to close: the restart already did");
  const [prompt] = prompts(replacement);
  assert.equal(prompt.streamingBehavior, "steer");
  assert.match(prompt.message, /^This is an automatic message from Cody, not from the user\. Your run was cut off: Cody's server ran out of memory and was restarted at 2026-10-09 04:41 EDT, while this chat was working \(last activity 2026-10-09 04:00 EDT\)\. It was away for about 40 minutes\. Cody started this chat again at 2026-10-09 04:41 EDT\.\n/);
  assert.match(prompt.message, /Memory is what ran out/);
  assert.deepEqual(journal.listInterruptions(), []);

  const [line] = readEngineCrashes("chat-1");
  assert.deepEqual({ reason: line.reason, stop: line.stop, recovery: line.recovery }, { reason: "server_restarted", stop: "memory", recovery: "automatic" }, "the chat itself says what happened");
});

test("a restart that cuts off many chats: the owner hears it once, every chat is told within minutes, the busiest first, and none waits for another to finish", async () => {
  const w = world();
  w.stop = updated;
  for (let n = 1; n <= 8; n += 1) journal.beginRun(`chat-${n}`, T0 - n * MINUTE);
  assert.equal(await w.rr.resume(), 8);
  assert.deepEqual(told(w), ["chat-1", "chat-2", "chat-3", "chat-4", "chat-5", "chat-6", "chat-7", "chat-8"], "most recently alive first");
  assert.ok(w.created.every((session) => session.running), "all of them at work at the same time");
  assert.deepEqual(w.slept, Array(7).fill(10_000), "ten seconds between two");
  assert.equal(w.notices.length, 1);
  assert.equal(w.notices[0].title, "Cody restarted");
  assert.match(w.notices[0].body, /^Cody was updated from 0\.109\.1 to 0\.110\.0, which restarted its server at 2026-10-09 02:00 EDT\. 8 chats were working and carry on by themselves: Fix login, /);

  const heavy = world();
  heavy.stop = { why: "memory", at: T0 - 30_000 };
  for (let n = 1; n <= 3; n += 1) journal.beginRun(`chat-${n}`, T0 - n * MINUTE);
  await heavy.rr.resume();
  assert.deepEqual(heavy.slept, [45_000, 45_000], "after a full memory the server gets longer to show what each one weighs");
});

test("a chat that was idle when the server went down is not started and hears nothing", async () => {
  const w = world();
  w.stop = updated;
  journal.beginRun("chat-idle", T0 - 5 * MINUTE);
  journal.endRun("chat-idle", T0 - 4 * MINUTE);
  journal.beginRun("chat-busy", T0 - MINUTE);
  assert.equal(await w.rr.resume(), 1);
  assert.deepEqual(w.acquireLog, ["chat-busy"]);
  assert.deepEqual(readEngineCrashes("chat-idle"), []);
});

test("a chat somebody wrote to before its turn came is told too, whether that turn is still going or already over", async () => {
  const working = new FakeSession("chat-working");
  const answered = new FakeSession("chat-answered", { running: false });
  const live = { "chat-working": working, "chat-answered": answered };
  const w = world({ acquire: async (id) => live[id] });
  w.stop = updated;
  for (const id of Object.keys(live)) journal.beginRun(id, T0 - MINUTE);
  // A quick question came and went before the round reached the chat.
  w.rr.supervise(answered);
  const resuming = w.rr.resume();
  answered.emit({ type: "agent_start" }, { type: "agent_end", messages: [] });
  assert.equal(await resuming, 2);
  assert.match(prompts(working)[0].message, /Before the message you are answering now, this chat's run was cut off: Cody was updated/);
  assert.match(prompts(answered)[0].message, /Your run was cut off: Cody was updated/, "the answered question did not take the chat off the list");
});

test("a second restart before every chat was told loses nobody and tells nobody twice", async () => {
  const w = world();
  w.stop = crashed;
  for (let n = 1; n <= 4; n += 1) journal.beginRun(`chat-${n}`, T0 - n * MINUTE);
  // The server goes down again right after the second chat was told.
  w.onSleep = () => { if (w.acquireLog.length === 2) w.rr.state.generation += 1; };
  assert.equal(await w.rr.resume(), 2);
  assert.deepEqual(journal.listInterruptions().map((item) => item.sessionId), ["chat-3", "chat-4"], "still on the list, on disk");

  // chat-1 finished its work meanwhile; chat-2 was in the middle of it.
  w.created[0].emit({ type: "agent_end", messages: [] });
  const file = readFileSync(journal.runJournalPath(), "utf8");
  const next = world({ bootAt: T0 + 5 * MINUTE });
  writeFileSync(journal.runJournalPath(), file);
  next.clock.now = T0 + 5 * MINUTE;
  next.stop = updated;
  assert.equal(await next.rr.resume(), 3);
  assert.deepEqual(told(next), ["chat-2", "chat-3", "chat-4"]);
  const words = Object.fromEntries(next.created.map((session) => [session.sessionId, prompts(session)[0].message]));
  assert.match(words["chat-2"], /cut off: Cody was updated/, "cut off by the second restart");
  assert.match(words["chat-3"], /cut off: Cody's server stopped without warning/, "cut off by the first, and never told until now");
});

test("restarts somebody made never use up a chat's restarts, however many there are", async () => {
  let file = null;
  for (let round = 0; round < 6; round += 1) {
    const w = world({ bootAt: T0 + round * MINUTE });
    if (file) writeFileSync(journal.runJournalPath(), file);
    w.clock.now = T0 + round * MINUTE;
    w.stop = round % 2 ? updated : { why: "restart", at: w.clock.now - 1_000 };
    if (round === 0) journal.beginRun("chat-1", w.clock.now);
    assert.equal(await w.rr.resume(), 1, `restart ${round + 1}`);
    file = readFileSync(journal.runJournalPath(), "utf8");
  }
});

test("a chat that was working through three failures of the server in two hours is left to the person: it may be what brings it down", async () => {
  let file = null;
  const rounds = [];
  for (let round = 0; round < 5; round += 1) {
    const now = T0 + round * 10 * MINUTE;
    const w = world({ bootAt: now });
    if (file) writeFileSync(journal.runJournalPath(), file);
    w.clock.now = now;
    w.stop = { why: "crash", at: now - 1_000 };
    if (round === 0) journal.beginRun("chat-1", now);
    rounds.push(await w.rr.resume());
    file = readFileSync(journal.runJournalPath(), "utf8");
    if (round === 3) {
      assert.deepEqual(w.notices.map((notice) => notice.body), ["Cody's server went down 3 times in 2 hours while this chat was working, so Cody did not start it again. Send it a message to continue."]);
      assert.equal(readEngineCrashes("chat-1").at(-1).recovery, "gave_up");
    }
  }
  assert.deepEqual(rounds, [1, 1, 1, 0, 0]);

  const later = world({ bootAt: T0 + 5 * HOUR });
  writeFileSync(journal.runJournalPath(), file);
  later.clock.now = T0 + 5 * HOUR;
  later.stop = { why: "crash", at: later.clock.now };
  journal.beginRun("chat-1", later.clock.now);
  assert.equal(await later.rr.resume(), 1, "hours later it is a new start");
});

test("how long the server was away does not matter for a day, only how long the chat had been silent before", async () => {
  const w = world();
  w.stop = { why: "machine", at: T0 - 20 * HOUR };
  journal.beginRun("chat-silent", T0 - 27 * HOUR);
  journal.beginRun("chat-working", T0 - 20 * HOUR);
  assert.equal(await w.rr.resume(), 1, "a power cut overnight: the chat that was working goes on");
  assert.deepEqual(w.acquireLog, ["chat-working"]);
  assert.match(prompts(w.created[0])[0].message, /the machine Cody runs on went down and came back at .* It was away for about 20 hours\./);
  const dropped = w.notices.find((notice) => notice.sessionId === "chat-silent");
  assert.equal(dropped.body, "Not resumed: Cody restarted 27 hours after this chat last did anything (2026-10-07 23:00 EDT).");
  assert.equal(readEngineCrashes("chat-silent")[0].recovery, "manual", "and the chat says a message is needed");
  assert.equal(journal.findRun("chat-silent"), null);

  const week = world();
  week.stop = { why: "machine", at: T0 - 4 * 24 * HOUR };
  journal.beginRun("chat-1", T0 - 4 * 24 * HOUR);
  assert.equal(await week.rr.resume(), 0, "after four days it is for the person to say");
  assert.equal(week.notices.length, 1);
});

test("with no notes from the last server the chats still go on, and are told it was restarted", async () => {
  const w = world();
  journal.beginRun("chat-1", T0 - MINUTE);
  assert.equal(await w.rr.resume(), 1);
  assert.match(prompts(w.created[0])[0].message, /cut off: Cody's server was restarted at 2026-10-09 02:00 EDT, while this chat was working/);
});

test("a server that stays under pressure holds the chats back for a quarter of an hour in all, then they go on", async () => {
  const w = world();
  w.stop = updated;
  journal.beginRun("chat-a", T0 - 20 * MINUTE);
  journal.beginRun("chat-b", T0 - 21 * MINUTE);
  w.pressure = "work is waiting for memory";
  const lines = [];
  const warn = console.warn;
  console.warn = (...args) => { lines.push(args.join(" ")); };
  try {
    assert.equal(await w.rr.resume(), 2);
  } finally {
    console.warn = warn;
  }
  assert.equal(w.slept.filter((ms) => ms === 5_000).length, 180, "every five seconds for fifteen minutes, both chats together");
  assert.equal(lines.filter((line) => line.includes("holding back the next chat")).length, 1, "one line when the wait begins");
  assert.ok(lines.some((line) => /still struggling \(work is waiting for memory\) after 15 minutes/.test(line)));
});

test("one chat that will not start does not hold up the others, and is tried again by the watchdog", async () => {
  const w = world({}, { failAcquire: 1 });
  w.stop = updated;
  for (let n = 1; n <= 3; n += 1) journal.beginRun(`chat-${n}`, T0 - n * MINUTE);
  assert.equal(await w.rr.resume(), 2);
  assert.deepEqual(told(w), ["chat-2", "chat-3"]);
  assert.deepEqual(journal.listInterruptions().map((item) => item.sessionId), ["chat-1"]);
  w.advance(MINUTE);
  await w.rr.tick();
  assert.deepEqual(told(w), ["chat-2", "chat-3", "chat-1"]);
});

test("a message the engine took too slowly to confirm is asked again under the same id, so it is never read twice", async () => {
  const slow = new FakeSession("chat-1", { running: false });
  const ids = [];
  slow.send = async (command) => {
    if (command.type !== "prompt") return {};
    ids.push(command.clientMessageId);
    return ids.length === 1 ? new Promise(() => {}) : { delivery: "started" };
  };
  const w = world({ acquire: async () => slow, limits: { sendBoundMs: 20 } });
  w.stop = updated;
  journal.beginRun("chat-1", T0 - MINUTE);
  // The bound's own timer never keeps a process alive, so the test does.
  const alive = setInterval(() => {}, 5);
  try {
    assert.equal(await w.rr.resume(), 0);
    w.advance(MINUTE);
    await w.rr.tick();
  } finally {
    clearInterval(alive);
  }
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.deepEqual(journal.listInterruptions(), []);
});

test("a chat the person stops before its turn comes is theirs: Cody does not carry on what they stopped", async () => {
  const w = world();
  w.stop = updated;
  journal.beginRun("chat-1", T0 - MINUTE);
  journal.beginRun("chat-2", T0 - 2 * MINUTE);
  const mine = new FakeSession("chat-2");
  w.rr.supervise(mine);
  w.onSleep = () => { mine.emit({ type: "agent_start" }, { type: "cody_run_stopped" }); };
  assert.equal(await w.rr.resume(), 1);
  assert.deepEqual(w.acquireLog, ["chat-1"]);
  assert.deepEqual(journal.listInterruptions(), []);
});

test("messages that were waiting in a cut-off chat are handed over after the news, in order, and one it had read is not", async () => {
  const w = world();
  w.stop = updated;
  journal.beginRun("chat-1", T0 - MINUTE);
  const keep = (id, message, behavior, at, extra = {}) => waiting.keepWaitingMessage({ clientMessageId: id, sessionId: "chat-1", message, images: [], behavior, acceptedAt: at, ...extra });
  keep("m-later", "and then the tests", "followUp", T0 - 20_000, { images: [{ type: "image", data: "aGk=", mimeType: "image/png" }] });
  keep("m-first", "use the blue one", "steer", T0 - 40_000);
  keep("m-other", "not for this chat", "followUp", T0 - 40_000, { sessionId: "chat-9" });
  assert.equal(await w.rr.resume(), 1);
  const sent = prompts(w.created[0]);
  assert.match(sent[0].message, /^This is an automatic message from Cody/);
  assert.deepEqual(sent.slice(1).map(({ message, streamingBehavior, clientMessageId }) => ({ message, streamingBehavior, clientMessageId })), [
    { message: "use the blue one", streamingBehavior: "steer", clientMessageId: "m-first" },
    { message: "and then the tests", streamingBehavior: "followUp", clientMessageId: "m-later" },
  ]);
  assert.equal(sent[2].images.length, 1, "with its picture");
  assert.deepEqual(waiting.waitingMessages("chat-1"), [], "handed over");
  assert.equal(waiting.waitingMessages("chat-9").length, 1, "another chat's message is left alone");

  // One that has to wait again stays on disk; one the transcript shows as read is not sent a second time.
  const transcript = join(root, "chat-1.jsonl");
  const line = (text, timestamp) => `${JSON.stringify({ type: "message", id: "e", parentId: null, timestamp, message: { role: "user", content: [{ type: "text", text }] } })}\n`;
  writeFileSync(transcript, line("go", "2026-10-09T03:00:00Z") + line("already read", "2026-10-09T05:59:30Z"));
  const again = new FakeSession("chat-1", { running: false, promptReply: { delivery: "queued" } });
  again.sessionFile = transcript;
  const second = world({ acquire: async () => again });
  second.stop = updated;
  journal.beginRun("chat-1", T0 - MINUTE);
  keep("m-read", "already read", "followUp", T0 - 50_000);
  keep("m-waits", "still to come", "followUp", T0 - 45_000);
  keep("m-go", "go", "followUp", T0 - 40_000);
  assert.equal(await second.rr.resume(), 1);
  assert.deepEqual(prompts(again).slice(1).map((prompt) => prompt.message), ["still to come", "go"], "a word it read hours ago is not this one");
  assert.deepEqual(waiting.waitingMessages("chat-1").map((message) => message.clientMessageId), ["m-waits", "m-go"]);
});

/**
 * A folder whose files can be read and not replaced, for root too: the journal's own path just fits the
 * system's limit of 4,096 characters, and that of the temporary file each write goes through does not.
 */
function folderWithNoRoom(under) {
  const name = `/${basename(journal.runJournalPath())}`;
  let dir = under;
  while (4_095 - name.length - dir.length > 255) dir += `/${"d".repeat(Math.min(250, 4_095 - name.length - dir.length - 5))}`;
  dir += `/${"d".repeat(4_095 - name.length - dir.length - 1)}`;
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("a disk with no room for the list when the server starts: the chats are taken over as soon as there is, and new runs are left alone", { skip: process.platform !== "linux" }, async () => {
  const w = world();
  journal.beginRun("chat-1", T0 - MINUTE);
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  const full = folderWithNoRoom(join(root, "full"));
  writeFileSync(join(full, basename(journal.runJournalPath())), readFileSync(journal.runJournalPath()));
  const timers = [];
  const { setInterval: realInterval } = globalThis;
  globalThis.setInterval = (run) => { timers.push(run); return { unref() {} }; };
  const { startRunRecovery, stopRunRecovery } = await jiti.import("./supervisor.ts");
  const warn = console.warn;
  console.warn = () => {};
  try {
    process.env.PI_CODING_AGENT_DIR = full;
    startRunRecovery({ ...w.rr.state.deps, bootAt: T0, serverStop: () => updated });
    assert.deepEqual(journal.listRuns().map((run) => run.sessionId), ["chat-1"], "the list can be read, not written");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    w.advance(MINUTE);
    journal.beginRun("chat-new", w.clock.now);
    timers[0]();
    assert.deepEqual(journal.listInterruptions().map((item) => [item.sessionId, item.cause.stop.why]), [["chat-1", "update"]]);
    assert.ok(journal.findRun("chat-new"), "a run of this server is not a leftover");
    for (let turn = 0; turn < 200 && w.acquireLog.length === 0; turn += 1) await settle();
    assert.deepEqual(w.acquireLog, ["chat-1"]);
  } finally {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    console.warn = warn;
    globalThis.setInterval = realInterval;
    stopRunRecovery();
    globalThis.__codyRunRecovery = undefined;
  }
});

test("a round that is stopped half way does not carry on", async () => {
  const w = world();
  journal.beginRun("chat-a", T0 - 20 * MINUTE);
  journal.beginRun("chat-b", T0 - 10 * MINUTE);
  w.onSleep = () => { w.rr.state.generation += 1; };
  assert.equal(await w.rr.resume(), 1, "the first chat was told before the stop");
  assert.deepEqual(w.acquireLog, ["chat-b"]);
});
