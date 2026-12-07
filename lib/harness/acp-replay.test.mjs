import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

/**
 * An agent that replays its history on `session/load` (Antigravity), against
 * the repo's fake ACP agent. The replay must become the chat's HISTORY: in
 * get_messages and in the transcript a cold open returns, and never a run.
 */

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { antigravityHarness } = await jiti.import("./antigravity.ts");
const { AcpHistoryBuilder } = await jiti.import("./acp-replay.ts");
const { upsertEngineSession, getEngineSession, removeEngineSession, clearEngineSessionsCache } = await jiti.import("./engine-sessions.ts");
const { invalidateEngineBinCache } = await jiti.import("./engine-bin.ts");
const { invalidateAgySignIn } = await jiti.import("./antigravity-login.ts");
const { invalidatePerChatEngines } = await jiti.import("./session-engine.ts");
const cache = await jiti.import("./engine-transcript-cache.ts");
const { readEngineMessages } = await jiti.import("../engine-transcript.ts");
const { getRpcSession } = await jiti.import("../rpc-manager.ts");
const sessionRoute = await jiti.import("../../app/api/sessions/[id]/route.ts");
const contextRoute = await jiti.import("../../app/api/sessions/[id]/context/route.ts");

const STUB = fileURLToPath(new URL("./acp-agent-stub.mjs", import.meta.url));
const AGY_SESSION = "stub-session-1";

async function withEnv(vars, body) {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  const apply = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateEngineBinCache();
    invalidateAgySignIn();
    invalidatePerChatEngines();
    clearEngineSessionsCache();
  };
  apply(vars);
  try {
    return await body();
  } finally {
    apply(saved);
  }
}

/** A sandbox with a fake `agy` (the stub) and a chat row that already has an agy session, so opening it uses session/load. */
async function withReplayChat(extraEnv, body) {
  const dir = mkdtempSync(join(tmpdir(), "cody-agy-replay-"));
  const bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${STUB}' "$@"\n`);
  chmodSync(bin, 0o755);
  const sessionId = `antigravity-${randomUUID()}`;
  try {
    return await withEnv(
      { PI_CODING_AGENT_DIR: join(dir, "agent"), CODY_TOOLS_DIR: join(dir, "tools"), CODY_AGY_BIN: bin, CODY_SECONDARY_ENGINES: undefined, ACP_STUB_RECORD: undefined, ...extraEnv },
      async () => {
        upsertEngineSession(sessionId, { engine: "antigravity", engineSessionId: AGY_SESSION, cwd: dir, title: "old chat" });
        return await body({ dir, sessionId, bin });
      },
    );
  } finally {
    await getRpcSession(sessionId)?.destroyAndWait();
    rmSync(dir, { recursive: true, force: true });
  }
}

function waitFor(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const found = predicate();
      if (found) return resolve(found);
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${label}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

const textOf = (message) => (Array.isArray(message.content) ? message.content.map((block) => block.text ?? block.thinking ?? "").join("") : "");
const shape = (messages) => messages.map((message) => `${message.role}:${textOf(message)}`);

async function openSession(sessionId, dir, events) {
  const session = antigravityHarness.createSession({ cwd: dir, sessionId });
  session.onEvent((event) => events.push(event));
  await session.waitUntilReady();
  return session;
}

// --------------------------------------------------------------------------

test("the history builder groups chunks into turns and keeps helper output out", () => {
  const builder = new AcpHistoryBuilder({ provider: "x" });
  const chunk = (sessionUpdate, text, extra = {}) => ({ sessionUpdate, content: { type: "text", text }, ...extra });
  assert.equal(builder.add(chunk("user_message_chunk", "hel")), true);
  assert.equal(builder.add(chunk("user_message_chunk", "lo")), true);
  assert.equal(builder.add(chunk("agent_thought_chunk", "hmm")), true);
  assert.equal(builder.add({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run", rawInput: { a: 1 } }), true);
  assert.equal(builder.add({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] }), true);
  assert.equal(builder.add(chunk("agent_message_chunk", "done")), true);
  // A second user message starts the next turn, even with no assistant text between.
  assert.equal(builder.add(chunk("user_message_chunk", "again", { messageId: "m2" })), true);
  assert.equal(builder.add(chunk("user_message_chunk", "?", { messageId: "m3" })), true);
  // A helper agent's frame belongs to its own panel.
  assert.equal(builder.add(chunk("agent_message_chunk", "helper says", { _meta: { subagentId: "h1" } })), true);
  assert.equal(builder.add({ sessionUpdate: "usage_update", used: 1, size: 2 }), false);
  const messages = builder.finish(10_000);
  assert.deepEqual(shape(messages), ["user:hello", "assistant:hmm", "toolResult:ok", "assistant:done", "user:again", "user:?"]);
  assert.deepEqual(messages.map((message) => message.timestamp), [9994, 9995, 9996, 9997, 9998, 9999]);
});

test("a replayed conversation is the chat's history and never a run", async () => {
  await withReplayChat({ ACP_STUB_REPLAY: "3" }, async ({ dir, sessionId }) => {
    const events = [];
    const session = await openSession(sessionId, dir, events);
    try {
      const { messages } = await session.send({ type: "get_messages" });
      // Per turn: user, (thought + tool call), tool result, answer.
      assert.equal(messages.length, 12);
      assert.deepEqual(shape(messages).slice(0, 4), ["user:question 1 part two", "assistant:thinking 1", "toolResult:contents 1", "assistant:answer 1"]);
      assert.equal(shape(messages)[8], "user:question 3 part two");
      assert.equal(messages[1].content.find((block) => block.type === "toolCall")?.toolName, "Read file");
      assert.equal(new Set(messages.map((message) => message.timestamp)).size, messages.length, "message identity stays unique");

      const state = await session.send({ type: "get_state" });
      assert.equal(state.isStreaming, false);
      assert.equal(state.messageCount, 12);
      assert.equal(state.contextUsage.tokens, 100, "the replayed gauge is kept");
      assert.equal(getEngineSession(sessionId)?.title, "Replayed title");

      const noise = events.filter((event) => event.type !== "notice");
      assert.deepEqual(noise, [], "a replay emits no run, message or notification events");
      assert.equal(events.length, 0);
    } finally {
      await session.destroyAndWait();
    }
  });
});

test("a frame that trails the load answer is still history", async () => {
  await withReplayChat({ ACP_STUB_REPLAY: "2", ACP_STUB_REPLAY_TRAIL: "1" }, async ({ dir, sessionId }) => {
    const events = [];
    const session = await openSession(sessionId, dir, events);
    try {
      const { messages } = await session.send({ type: "get_messages" });
      assert.equal(shape(messages).at(-1), "assistant:answer 2");
      assert.equal(messages.length, 8);
      assert.equal(events.length, 0);
    } finally {
      await session.destroyAndWait();
    }
  });
});

test("a live turn after a replay adds to the history without repeating it", async () => {
  await withReplayChat({ ACP_STUB_REPLAY: "2" }, async ({ dir, sessionId }) => {
    const events = [];
    const session = await openSession(sessionId, dir, events);
    try {
      await session.send({ type: "prompt", message: "now" });
      await waitFor(() => events.find((event) => event.type === "agent_end"), "agent_end");
      const { messages } = await session.send({ type: "get_messages" });
      const lines = shape(messages);
      assert.equal(lines.filter((line) => line === "user:question 1 part two").length, 1);
      assert.equal(lines.filter((line) => line === "assistant:answer 2").length, 1);
      assert.equal(messages.length, 8 + 2, "eight replayed, then the prompt and the stub's reply");
      assert.equal(lines[8], "user:now");
      assert.match(lines[9], /Hello world/);
      // The live turn's own events carry only the live turn.
      const texts = events.filter((event) => event.type === "message_end").map((event) => textOf(event.message));
      assert.ok(texts.every((text) => !text.includes("question") && !text.includes("answer 1")), "no replayed message re-emitted");
    } finally {
      await session.destroyAndWait();
    }
  });
});

test("a turn's end saves the list in Cody's own store, and the chat's removal deletes it", async () => {
  await withReplayChat({ ACP_STUB_REPLAY: "2" }, async ({ dir, sessionId }) => {
    const session = await openSession(sessionId, dir, []);
    try {
      // Saved as soon as the replay lands, so a cold open can paint before agy is up.
      assert.equal(cache.readEngineTranscript(sessionId)?.length, 8);
      const events = [];
      session.onEvent((event) => events.push(event));
      await session.send({ type: "prompt", message: "again" });
      await waitFor(() => events.find((event) => event.type === "agent_end"), "agent_end");
      assert.equal(cache.readEngineTranscript(sessionId)?.length, 10);
    } finally {
      await session.destroyAndWait();
    }
    removeEngineSession(sessionId);
    assert.equal(cache.readEngineTranscript(sessionId), null);
  });
});

test("the saved list keeps the newest messages within its size cap, and old ones age out", async () => {
  await withReplayChat({}, async ({ sessionId }) => {
    const messages = Array.from({ length: 50 }, (_, index) => ({ role: "user", content: [{ type: "text", text: `m${index} ${"x".repeat(1000)}` }] }));
    cache.writeEngineTranscript(sessionId, messages, 10_000);
    const kept = cache.readEngineTranscript(sessionId);
    assert.ok(kept.length > 0 && kept.length < 50);
    assert.match(kept.at(-1).content[0].text, /^m49 /);
    assert.ok(statSync(join(cache.engineTranscriptDir(), readdirSync(cache.engineTranscriptDir())[0])).size <= 10_000);

    const file = join(cache.engineTranscriptDir(), readdirSync(cache.engineTranscriptDir())[0]);
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    utimesSync(file, old, old);
    const pruned = await cache.pruneEngineTranscripts();
    assert.equal(pruned.removed, 1);
    assert.equal(existsSync(file), false);
  });
});

// --------------------------------------------------------------------------

const getDetail = (id, query = "") => sessionRoute.GET(new Request(`http://cody.test/api/sessions/${id}${query}`), { params: Promise.resolve({ id }) });
const getContext = (id) => contextRoute.GET(new Request(`http://cody.test/api/sessions/${id}/context`), { params: Promise.resolve({ id }) });

test("opening a chat whose agent has ended starts it and returns the replayed history", async () => {
  await withReplayChat({ ACP_STUB_REPLAY: "2" }, async ({ sessionId }) => {
    assert.equal(getRpcSession(sessionId), undefined, "no live session to begin with");
    const response = await getDetail(sessionId, "?includeState=1");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.historyPending, undefined);
    assert.deepEqual(shape(body.context.messages).filter((line) => line.startsWith("user:")), ["user:question 1 part two", "user:question 2 part two"]);
    assert.equal(body.context.messages.length, 8);
    assert.equal(body.info.messageCount, 8);
    assert.equal(body.agent.running, true);
    assert.equal(body.agent.state.isStreaming, false);

    // The chat is now alive: a second open reads the same list from it.
    const again = await (await getContext(sessionId)).json();
    assert.equal(again.context.messages.length, 8);
  });
});

test("when the agent cannot start, the saved copy is what opens", async () => {
  await withReplayChat({ ACP_STUB_REPLAY: "2" }, async ({ dir, sessionId }) => {
    const session = await openSession(sessionId, dir, []);
    await session.destroyAndWait();
    assert.equal(cache.readEngineTranscript(sessionId)?.length, 8);
    await waitFor(() => !getRpcSession(sessionId)?.isAlive(), "the old session to be gone");

    // An agy that is installed but dies on start.
    const broken = join(dir, "agy-broken");
    writeFileSync(broken, "#!/bin/sh\nsleep 0.5\nexit 1\n");
    chmodSync(broken, 0o755);
    await withEnv({ CODY_AGY_BIN: broken }, async () => {
      const body = await (await getDetail(sessionId)).json();
      assert.equal(body.context.messages.length, 8);
      assert.equal(body.historyPending, undefined, "a start that failed is not one still pending");
    });
  });
});

test("a start slower than the wait returns what is saved, flagged, and finishes in the background", async () => {
  await withReplayChat({ ACP_STUB_REPLAY: "2" }, async ({ dir, sessionId }) => {
    const first = await openSession(sessionId, dir, []);
    await first.destroyAndWait();
    await waitFor(() => !getRpcSession(sessionId)?.isAlive(), "the old session to be gone");

    const slow = await readEngineMessages(sessionId, { coldStart: true, waitMs: 1 });
    assert.equal(slow.historyPending, true);
    assert.equal(slow.alive, null);
    assert.equal(slow.messages.length, 8, "the saved copy paints meanwhile");

    const live = await waitFor(() => getRpcSession(sessionId)?.isAlive() && getRpcSession(sessionId), "the background start");
    const { messages } = await live.send({ type: "get_messages" });
    assert.equal(messages.length, 8);
  });
});

test("a chat of an engine that does not replay is never started by a read", async () => {
  await withReplayChat({}, async ({ sessionId }) => {
    upsertEngineSession("claude-chat", { engine: "claude", cwd: tmpdir() });
    const result = await readEngineMessages("claude-chat", { coldStart: true });
    assert.deepEqual(result, { messages: [], alive: null });
    assert.equal(getRpcSession("claude-chat"), undefined);
    assert.equal(getRpcSession(sessionId), undefined);
  });
});
