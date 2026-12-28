import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The run supervisor against the real session manager: `startRpcSession`
 * spawns a child, registers it with the supervisor, and a recovery goes back
 * through the real `acquireSession` to start the chat again. Only the engine
 * binary is a stand-in (the minimal protocol a wrapper needs, plus a command
 * that makes it emit any frame a test wants), and the thresholds are made
 * small enough to wait for. The unit tests in supervisor.test.mjs pin the
 * rules; this proves the pieces are wired together.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { startRpcSession, getRpcSession, restartAllRpcSessions } = await jiti.import("../rpc-manager.ts");
const { invalidateOmpCliCache } = await jiti.import("../omp/omp-cli.ts");
const recovery = await jiti.import("./supervisor.ts");
const journal = await jiti.import("./journal.ts");
const { waitingMessages } = await jiti.import("./waiting-messages.ts");
const shutdown = await jiti.import("./shutdown.ts");

/** Set environment variables for one run and put every one of them back. */
async function withEnv(overrides, run) {
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function waitFor(predicate, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * A scripted stand-in for `omp --mode rpc-ui`: enough protocol for the wrapper
 * to start, report an identity and run a command. Every command is logged with
 * the pid of the child that received it, and every child records when it
 * started and exited (in the transcript too, as omp does), so a test can say WHICH child got a message and prove two
 * children for one chat never overlapped. `fake_emit` makes it send any frame.
 */
const FAKE_OMP = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");

const sessionId = process.env.FAKE_OMP_SESSION_ID;
const sessionFile = process.env.FAKE_OMP_SESSION_FILE;
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const lifecycle = (event) => fs.appendFileSync(process.env.FAKE_OMP_LIFECYCLE, JSON.stringify({ event, pid: process.pid, at: Date.now() }) + "\n");
lifecycle("start");
fs.appendFileSync(sessionFile, JSON.stringify({ type: "custom", customType: "session_activation", id: "a" + process.pid, parentId: null, timestamp: new Date().toISOString() }) + "\n");
send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const command = JSON.parse(line);
  fs.appendFileSync(process.env.FAKE_OMP_LOG, JSON.stringify({ ...command, pid: process.pid }) + "\n");
  const reply = (fields) => send({ type: "response", id: command.id, command: command.type, ...fields });
  switch (command.type) {
    case "get_state":
      return reply({ success: true, data: { sessionId, sessionFile, isStreaming: false, isCompacting: false, messageCount: 0, queuedMessageCount: 0 } });
    case "set_ask_dialog":
      return reply({ success: true, data: { enabled: command.enabled === true } });
    case "fake_emit":
      send(command.frame);
      return reply({ success: true });
    default:
      return reply({ success: true });
  }
});
// A real omp takes a moment to flush and release the session file after stdin closes.
process.stdin.on("end", () => {
  setTimeout(() => {
    lifecycle("exit");
    process.exit(0);
  }, Number(process.env.FAKE_OMP_EXIT_DELAY_MS || 0));
});
`;

const fakeEmit = (session, frame) => session.proc.sendCommand({ type: "fake_emit", frame });
const readLines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

/**
 * Run `run` with a chat on disk, a fake engine and the supervisor started on
 * small thresholds. `notices` collects what would have been pushed.
 */
async function withChat(sessionId, extraEnv, limits, run) {
  const root = mkdtempSync(join(tmpdir(), "cody-run-recovery-e2e-"));
  const bin = join(root, "fake-omp");
  writeFileSync(bin, FAKE_OMP);
  chmodSync(bin, 0o755);
  const sessionsDir = join(root, "agent", "sessions", "-project");
  mkdirSync(sessionsDir, { recursive: true });
  const file = join(sessionsDir, `${sessionId}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: root, title: "Fix login" })}\n`);
  const log = join(root, "commands.log");
  const lifecycle = join(root, "lifecycle.log");
  const notices = [];
  invalidateOmpCliCache();
  try {
    return await withEnv({
      PI_CODING_AGENT_DIR: join(root, "agent"),
      CODY_ACCOUNTS_DIR: join(root, "accounts"),
      CODY_SCRATCH_ROOT: join(root, "scratch"),
      CODY_OMP_BIN: bin,
      FAKE_OMP_SESSION_ID: sessionId,
      FAKE_OMP_SESSION_FILE: file,
      FAKE_OMP_LOG: log,
      FAKE_OMP_LIFECYCLE: lifecycle,
      ...extraEnv,
    }, async () => {
      delete process.env.CODY_RUN_RECOVERY;
      // The boot resume is exercised on its own below; here it must not wake in the middle of a stall.
      recovery.startRunRecovery({ send: (draft) => { notices.push(draft); }, limits: { bootDelayMs: 600_000, ...limits } });
      try {
        return await run({
          root,
          file,
          notices,
          commands: () => readLines(log),
          lifecycle: () => readLines(lifecycle),
        });
      } finally {
        recovery.stopRunRecovery();
      }
    });
  } finally {
    invalidateOmpCliCache();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a main-agent edit that never answers: the child is recycled, a new one starts only after the old one exited, and it is asked to carry on", async () => {
  await withChat("stalled-chat", { FAKE_OMP_EXIT_DELAY_MS: "600" }, { tickMs: 50, quickToolMs: 400 }, async ({ file, root, notices, commands, lifecycle }) => {
    const { session } = await startRpcSession("stalled-chat", file, root);
    try {
      await fakeEmit(session, { type: "agent_start" });
      await fakeEmit(session, { type: "tool_execution_start", toolCallId: "call-1", toolName: "edit", args: { path: "src/login.ts" } });
      assert.ok(journal.findRun("stalled-chat"), "the run is on the journal while it is in flight");

      await waitFor(() => commands().some((command) => command.type === "prompt"), "the recovery prompt");

      assert.equal(session.isAlive(), false, "the stalled child was closed");
      const replacement = getRpcSession("stalled-chat");
      assert.ok(replacement && replacement !== session && replacement.isAlive(), "and the chat has a new one");

      const events = lifecycle();
      const starts = events.filter((event) => event.event === "start");
      assert.equal(starts.length, 2, "one new child, not two");
      const firstExit = events.find((event) => event.event === "exit" && event.pid === starts[0].pid);
      assert.ok(firstExit, "the first child exited");
      assert.ok(starts[1].at >= firstExit.at, "the second child started only after the first had exited");

      const prompt = commands().find((command) => command.type === "prompt");
      assert.equal(prompt.pid, starts[1].pid, "the message went to the NEW child");
      assert.equal(prompt.streamingBehavior, "steer");
      assert.match(prompt.message, /^This is an automatic message from Cody, not from the user\. Your run was cut off: `edit` had not answered for \d+ minutes? \(it started at \d{4}-\d\d-\d\d \d\d:\d\d [A-Z+\d:]+\)\. Cody started this chat again at /);
      assert.match(prompt.message, /re-check your environment variables .*Never repeat a destructive command from before the restart .* resolve to now\.$/);
      assert.equal(commands().filter((command) => command.type === "prompt").length, 1, "once");

      const entry = journal.findRun("stalled-chat");
      assert.equal(entry.recoveries.length, 1, "the journal records the recovery");
      assert.match(entry.recoveries[0].reason, /^`edit` had not answered for /);

      await waitFor(() => notices.length === 1, "the push");
      assert.equal(notices[0].event, "error");
      assert.equal(notices[0].sessionId, "stalled-chat");
      assert.equal(notices[0].title, "Error · Fix login", "the chat's own name, read from its file");
      assert.match(notices[0].body, /^Stuck since .*: `edit` never answered\. Cody restarted the engine at .* and asked the agent to carry on\.$/);
    } finally {
      await getRpcSession("stalled-chat")?.destroyAndWait();
      await session.destroyAndWait();
    }
  });
});

test("a run that ends leaves no entry, one the person stops leaves none, and one cut off by a server shutdown keeps it", async () => {
  await withChat("lifecycle-chat", {}, { tickMs: 60_000 }, async ({ file, root }) => {
    const { session } = await startRpcSession("lifecycle-chat", file, root);
    try {
      assert.equal(journal.findRun("lifecycle-chat"), null, "an idle chat has no entry");

      await fakeEmit(session, { type: "agent_start" });
      assert.ok(journal.findRun("lifecycle-chat"));
      await fakeEmit(session, { type: "agent_end", isTerminal: true, messages: [] });
      assert.equal(journal.findRun("lifecycle-chat"), null, "a run that ends normally");

      await fakeEmit(session, { type: "agent_start" });
      assert.ok(journal.findRun("lifecycle-chat"));
      await session.send({ type: "abort" });
      assert.equal(journal.findRun("lifecycle-chat"), null, "a run the person stopped");

      await fakeEmit(session, { type: "agent_start" });
      assert.ok(journal.findRun("lifecycle-chat"));
      shutdown.markServerShuttingDown();
      await session.destroyAndWait("the server is stopping");
      assert.ok(journal.findRun("lifecycle-chat"), "a run cut off by the server going down");
    } finally {
      delete globalThis.__codyServerShuttingDown;
      await session.destroyAndWait();
    }
  });

  await withChat("closed-chat", {}, { tickMs: 60_000 }, async ({ file, root }) => {
    const { session } = await startRpcSession("closed-chat", file, root);
    await fakeEmit(session, { type: "agent_start" });
    assert.ok(journal.findRun("closed-chat"));
    await session.destroyAndWait("the chat was deleted");
    assert.equal(journal.findRun("closed-chat"), null, "closed for any other reason, a run in flight is abandoned, not interrupted");
  });
});

test("an engine that is killed mid-run is restarted after its wait, from the real exit sequence", async () => {
  await withChat("crashed-chat", {}, { tickMs: 50, crashDelayMs: 200 }, async ({ file, root, notices, commands, lifecycle }) => {
    const { session } = await startRpcSession("crashed-chat", file, root);
    try {
      await fakeEmit(session, { type: "agent_start" });
      const delivered = [];
      session.onEvent((event) => { if (event.type === "cody_delivery") delivered.push(event.status); });
      await session.send({ type: "prompt", message: "and then the tests", streamingBehavior: "followUp", clientMessageId: "m-1" });
      const [first] = lifecycle();
      process.kill(first.pid, "SIGKILL");

      await waitFor(() => !session.isAlive(), "the wrapper to notice the child died");
      assert.ok(journal.findRun("crashed-chat"), "the engine's own exit (and the terminal agent_end it makes) is not the run finishing");

      await waitFor(() => commands().some((command) => command.type === "prompt"), "the recovery prompt");
      const starts = lifecycle().filter((event) => event.event === "start");
      assert.equal(starts.length, 2);
      const prompt = commands().find((command) => command.type === "prompt");
      assert.equal(prompt.pid, starts[1].pid);
      assert.equal(prompt.streamingBehavior, "steer");
      assert.match(prompt.message, /^This is an automatic message from Cody, not from the user\. Your run was cut off: the engine process exited unexpectedly at /);
      await waitFor(() => notices.some((notice) => /exited unexpectedly/.test(notice.body)), "the push");
      assert.deepEqual(delivered, ["queued"], "the message that was waiting is not called lost");
      const [row] = getRpcSession("crashed-chat").getDeliveryLedger(["m-1"]);
      assert.equal(row.status, "queued", "it waits in the new engine's chat, under its own id");
      assert.deepEqual((await getRpcSession("crashed-chat").withdrawQueued("m-1")).text, "and then the tests");
      assert.deepEqual(waitingMessages("crashed-chat"), [], "taken back by the person, no copy is left to send");
    } finally {
      await getRpcSession("crashed-chat")?.destroyAndWait();
    }
  });
});

test("an engine that is updated under a working chat: the chat goes on with the new one, an idle one is left closed, and a switch to another engine carries nothing on", async () => {
  await withChat("updated-chat", {}, { tickMs: 60_000 }, async ({ file, root, notices, commands }) => {
    const { session } = await startRpcSession("updated-chat", file, root);
    try {
      await fakeEmit(session, { type: "agent_start" });
      await session.send({ type: "prompt", message: "and then the tests", streamingBehavior: "followUp", clientMessageId: "m-1" });
      assert.equal(await restartAllRpcSessions("updated"), 1);
      assert.equal(session.isAlive(), false);
      await waitFor(() => commands().some((command) => command.type === "prompt"), "the message to the chat");
      const prompt = commands().find((command) => command.type === "prompt");
      assert.match(prompt.message, /^This is an automatic message from Cody, not from the user\. Your run was cut off: the engine was updated and restarted at /);
      await waitFor(() => getRpcSession("updated-chat")?.getDeliveryLedger(["m-1"])[0].status === "queued", "the message that was waiting");
      assert.deepEqual(notices, [], "whoever updated it knows");
      assert.equal(journal.countRecoveries("updated-chat", "engine", 0), 0, "and it does not count against the chat");

      // Its run ends; the next update finds nobody at work.
      await getRpcSession("updated-chat").withdrawQueued("m-1");
      await fakeEmit(getRpcSession("updated-chat"), { type: "agent_start" });
      await fakeEmit(getRpcSession("updated-chat"), { type: "agent_end", isTerminal: true, messages: [] });
      await restartAllRpcSessions("updated");
      assert.deepEqual(journal.listInterruptions(), []);
      assert.equal(getRpcSession("updated-chat"), undefined);

      const again = await startRpcSession("updated-chat", file, root);
      await fakeEmit(again.session, { type: "agent_start" });
      await restartAllRpcSessions("switched");
      assert.deepEqual([journal.listInterruptions(), journal.listRuns()], [[], []]);
    } finally {
      await getRpcSession("updated-chat")?.destroyAndWait();
    }
  });
});

/** A Cody server of its own, as far as run recovery is concerned: it begins, starts the chat, and is in the middle of a run with a message waiting. */
const SERVER = String.raw`
import { createJiti } from "jiti";
const jiti = createJiti(process.env.TEST_FILE, { tsconfigPaths: true });
const { startRunRecovery } = await jiti.import("./supervisor.ts");
const { startRpcSession } = await jiti.import("../rpc-manager.ts");
startRunRecovery({ send: () => {}, limits: { bootDelayMs: 600_000 } });
const { session } = await startRpcSession("killed-chat", process.env.FAKE_OMP_SESSION_FILE, process.cwd());
await session.proc.sendCommand({ type: "fake_emit", frame: { type: "agent_start" } });
await session.send({ type: "prompt", message: "and then the tests", streamingBehavior: "followUp", clientMessageId: "m-1" });
console.log("working");
setInterval(() => {}, 1_000);
`;

test("a server killed in the middle of a run: the next one tells the chat what happened and what it lost, and hands over the message that was waiting", async () => {
  await withChat("killed-chat", { TEST_FILE: import.meta.filename }, { tickMs: 60_000 }, async ({ file, notices, commands }) => {
    const server = spawn(process.execPath, ["--input-type=module", "-e", SERVER], { cwd: path.resolve(import.meta.dirname, "../.."), stdio: ["ignore", "pipe", "inherit"] });
    const gone = new Promise((resolve) => server.once("exit", resolve));
    try {
      await new Promise((resolve, reject) => {
        server.stdout.on("data", (chunk) => { if (String(chunk).includes("working")) resolve(); });
        void gone.then(() => reject(new Error("the server ended early")));
      });
      const running = { type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "task", content: [], details: { async: { state: "running", jobId: "StockDay", type: "task" } } } };
      appendFileSync(file, `${JSON.stringify(running)}\n`);
    } finally {
      server.kill("SIGKILL");
      await gone;
    }
    const before = commands().length;
    assert.equal(await recovery.createRunRecovery({ send: (draft) => { notices.push(draft); }, pressureReason: () => null, diskRefusal: () => null }).resume(), 1);

    const replacement = getRpcSession("killed-chat");
    const prompts = () => commands().slice(before).filter((command) => command.type === "prompt");
    try {
      assert.ok(replacement?.isAlive(), "the chat was started again from its own file");
      assert.equal(replacement.sessionFile, file);
      assert.equal(prompts().length, 1);
      assert.equal(prompts()[0].streamingBehavior, "steer");
      // By how full the machine that runs this test is.
      assert.match(prompts()[0].message, /Your run was cut off: Cody's server (stopped without warning and came back|ran out of memory and was restarted) at .*, while this chat was working \(last activity /);
      assert.match(prompts()[0].message, /Helpers that were working: `StockDay`\./);
      assert.deepEqual(notices.map((notice) => notice.title), ["Cody restarted"]);
      assert.match(notices[0].body, /1 chat was working and carries on by itself: Fix login\.$/);

      const [row] = replacement.getDeliveryLedger(["m-1"]);
      assert.equal(row.status, "queued", "the message waits for the end of the run again");
      await fakeEmit(replacement, { type: "agent_start" });
      await fakeEmit(replacement, { type: "agent_end", isTerminal: true, messages: [] });
      await waitFor(() => prompts().length === 2, "the waiting message");
      assert.equal(prompts()[1].message, "and then the tests");
      await waitFor(() => waitingMessages("killed-chat").length === 0, "its copy to go, now that the chat has it");
    } finally {
      await replacement?.destroyAndWait();
    }
  });
});
