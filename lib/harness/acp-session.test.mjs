import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Chat bookkeeping (the engine session index, transcripts, traces) lands in the
// agent dir, and a Cody chat's own environment points PI_CODING_AGENT_DIR at the
// REAL one: this file once wrote 5,000 stub rows into the live chat list. Choose
// a private one before anything loads. (PI_CONFIG_DIR does not override it.)
const agentDir = mkdtempSync(join(tmpdir(), "cody-acp-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AcpEngineSession, translateSessionUpdate } = await jiti.import("./acp-session.ts");
const { getEngineSession, listEngineSessions, upsertEngineSession } = await jiti.import("./engine-sessions.ts");

/** Fresh streaming state, as one session holds across a turn. */
const fresh = () => ({ open: false, text: "" });

test("a run of message chunks opens once and accumulates", () => {
  const state = fresh();
  // ACP sends assistant text as chunks with no explicit start or end, so the
  // FIRST chunk has to synthesize message_start.
  const first = translateSessionUpdate(
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } },
    state,
  );
  assert.deepEqual(first.map((e) => e.type), ["message_start", "message_update"]);
  assert.equal(first[1].delta, "Hel");
  assert.deepEqual(first[1].content, [{ type: "text", text: "Hel" }]);

  const second = translateSessionUpdate(
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } },
    state,
  );
  assert.deepEqual(second.map((e) => e.type), ["message_update"], "no second message_start");
  assert.equal(second[0].delta, "lo");
  assert.deepEqual(second[0].content, [{ type: "text", text: "Hello" }], "content is cumulative");
  assert.deepEqual(state, { open: true, text: "Hello" });
});

test("thinking chunks stream as a thinking block, never as the answer", () => {
  const state = fresh();
  const events = translateSessionUpdate(
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } },
    state,
  );
  assert.deepEqual(events.map((e) => e.type), ["message_start", "message_update"]);
  // The browser draws `message`, so the thinking has to be in it, as its own block.
  assert.deepEqual(events[1].message.content, [{ type: "thinking", thinking: "hmm" }]);
  assert.equal(events[1].delta, "", "thinking adds nothing to the answer text");
  assert.deepEqual(events[1].content, [], "the legacy text content stays text-only");
  assert.deepEqual(state, { open: true, text: "", thinking: "hmm" });
  // The answer that follows lands in the same message, after the thinking.
  const answer = translateSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, state);
  assert.deepEqual(answer.map((e) => e.type), ["message_update"]);
  assert.deepEqual(answer[0].message.content, [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "ok" }]);
});

/** Translate with the per-session tool map a session holds. */
const withTools = () => ({ tools: new Map(), provider: "stub", model: "m1" });
const only = (events, type) => events.find((e) => e.type === type);

test("tool calls become a toolCall message, a start, and a result that carries the tool's output", () => {
  const state = fresh();
  const options = withTools();
  const opened = translateSessionUpdate({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read file", rawInput: { path: "a.ts" } }, state, options);
  assert.deepEqual(opened.map((e) => e.type), ["message_end", "tool_execution_start"]);
  assert.deepEqual(opened[0].message.content, [{ type: "toolCall", toolCallId: "t1", toolName: "Read file", input: { path: "a.ts" } }]);
  assert.deepEqual(opened[1], { type: "tool_execution_start", toolCallId: "t1", toolName: "Read file", args: { path: "a.ts" } });
  // No title: fall back to the kind rather than rendering "undefined".
  assert.equal(only(translateSessionUpdate({ sessionUpdate: "tool_call", toolCallId: "t2", kind: "edit" }, state, options), "tool_execution_start").toolName, "edit");
  // In-progress updates without output are not endings, and say nothing.
  assert.deepEqual(translateSessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" }, state, options), []);
  // In-progress output streams as a partial result.
  const partial = translateSessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "line 1" } }] }, state, options);
  assert.deepEqual(partial[0].partialResult, { content: [{ type: "text", text: "line 1" }] });
  const done = translateSessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "file body" } }] }, state, options);
  assert.deepEqual(done.map((e) => e.type), ["message_end", "tool_execution_end"]);
  assert.deepEqual(done[0].message, { ...done[0].message, role: "toolResult", toolCallId: "t1", toolName: "Read file", content: [{ type: "text", text: "file body" }], isError: false });
  assert.deepEqual(done[1], { type: "tool_execution_end", toolCallId: "t1", toolName: "Read file", isError: false });
  // A repeated terminal update does not end the call twice.
  assert.deepEqual(translateSessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }, state, options), []);
  const failed = translateSessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "failed" }, state, options);
  assert.equal(only(failed, "tool_execution_end").isError, true);
  assert.equal(failed[0].message.isError, true);
});

test("a tool call closes the open message and keeps its text and thinking", () => {
  const state = fresh();
  const options = withTools();
  translateSessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } }, state, options);
  translateSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me look." } }, state, options);
  const events = translateSessionUpdate({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Grep" }, state, options);
  assert.deepEqual(events[0].message.content.map((block) => block.type), ["thinking", "text", "toolCall"]);
  assert.deepEqual(state, { open: false, text: "" }, "the next text opens a new message");
});

test("what a tool produced is shown: text, diffs, terminal output, resource links and raw output", () => {
  const options = withTools();
  const finish = (update) => {
    const state = fresh();
    const events = translateSessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed", ...update }, state, options);
    return events[0].message.content[0]?.text ?? null;
  };
  assert.equal(finish({ content: [{ type: "content", content: { type: "resource_link", uri: "file:///a.ts", name: "a.ts" } }] }), "[a.ts](file:///a.ts)");
  assert.equal(finish({ content: [{ type: "diff", path: "/a.ts", oldText: "x", newText: "y" }] }), "/a.ts\n- x\n+ y");
  assert.equal(finish({ content: [{ type: "terminal", terminalId: "term-1" }] }), "[terminal term-1]");
  assert.equal(finish({ content: [{ type: "content", content: { type: "resource", resource: { uri: "file:///b", text: "inline" } } }] }), "inline");
  assert.equal(finish({ rawOutput: "plain output" }), "plain output");
  assert.equal(finish({ rawOutput: { ok: true } }), JSON.stringify({ ok: true }, null, 2));
  assert.equal(finish({}), null, "nothing produced is an empty result, not a crash");
});

test("message chunks carry resource links, and a new messageId starts a new message", () => {
  const state = fresh();
  const link = translateSessionUpdate({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "resource_link", uri: "https://x.test", name: "x" } }, state);
  assert.equal(link[1].delta, "[x](https://x.test)");
  const next = translateSessionUpdate({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "second" } }, state);
  assert.deepEqual(next.map((e) => e.type), ["message_end", "message_start", "message_update"], "the first message is closed, not merged");
  assert.deepEqual(next[2].message.content, [{ type: "text", text: "second" }]);
});

test("a tool call is named by the engine's own metadata, never by its title", () => {
  const state = fresh();
  // ACP's `title` is a human SENTENCE. One adapter renders a Bash call as the
  // whole command line, so a chip built from `title` reads "npm run typecheck"
  // where every other engine says "Bash". The real name rides in `_meta`,
  // under the agent's own namespace — which is why the PATH is spec data and
  // this module still names no engine.
  const path = ["someEngine", "toolName"];
  assert.equal(
    only(translateSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "npm run typecheck",
        kind: "execute",
        _meta: { someEngine: { toolName: "Bash" } },
      },
      state,
      { toolNameMetaPath: path },
    ), "tool_execution_start").toolName,
    "Bash",
  );
  const named = (update) => only(translateSessionUpdate(update, state, { toolNameMetaPath: path }), "tool_execution_start").toolName;
  // The declared path missing from THIS frame falls back rather than blanking
  // the chip; so does a non-string sitting where the name should be.
  assert.equal(named({ sessionUpdate: "tool_call", toolCallId: "t2", title: "Read file" }), "Read file");
  assert.equal(named({ sessionUpdate: "tool_call", toolCallId: "t3", title: "Read file", _meta: { someEngine: { toolName: 7 } } }), "Read file");
  // An engine with no declared path gets the standard field when it has one.
  assert.equal(only(translateSessionUpdate({ sessionUpdate: "tool_call", toolCallId: "t4", name: "Edit", title: "Rewrite the config" }, state), "tool_execution_start").toolName, "Edit");
});

test("a turn's usage is read as a delta, and never invented", async () => {
  const { readPromptUsage } = await jiti.import("./acp-session.ts");
  // PromptResponse.usage describes the turn that just ended, which is exactly
  // Cody's contract: every usage frame is a delta to ADD. The four fields sum
  // to the agent's own total, so no subtraction is needed and none is done.
  assert.deepEqual(
    readPromptUsage({ inputTokens: 2, outputTokens: 13, cachedReadTokens: 24432, cachedWriteTokens: 8635, totalTokens: 33082 }),
    { input: 2, output: 13, cacheRead: 24432, cacheWrite: 8635 },
  );
  // Cost is deliberately absent: ACP does not state its cost figure is
  // per-turn, and a cumulative number added as a delta compounds into
  // something wrong that looks authoritative.
  assert.equal("cost" in readPromptUsage({ inputTokens: 1, cost: { amount: 0.04 } }), false);
  // Nothing to report is null, not an empty frame the browser would still add.
  for (const empty of [undefined, null, "", 42, {}, { inputTokens: 0, outputTokens: 0 }, { inputTokens: "many" }, { inputTokens: -5 }]) {
    assert.equal(readPromptUsage(empty), null, `no frame for ${JSON.stringify(empty)}`);
  }
});

test("unknown and malformed updates are ignored, never thrown on", () => {
  const state = fresh();
  // ACP keeps gaining sessionUpdate variants; meeting a new one must not break
  // a live chat, and must not disturb an open message.
  state.open = true;
  state.text = "partial";
  for (const input of [
    { sessionUpdate: "plan", entries: [] },
    { sessionUpdate: "some_future_variant", whatever: true },
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "..." } },
    { sessionUpdate: "agent_message_chunk" },
    {},
    null,
    undefined,
    "not an object",
    42,
  ]) {
    assert.deepEqual(translateSessionUpdate(input, state), [], `ignored: ${JSON.stringify(input)}`);
  }
  assert.deepEqual(state, { open: true, text: "partial" }, "open message left intact");
});

test("an empty turn explains itself instead of leaving a void", async () => {
  const { emptyTurnMessage } = await jiti.import("./acp-session.ts");

  // The case that actually happens on a fresh install: a clean end_turn with
  // no content, because no model or credentials are configured. Silence here
  // reads as "Cody is broken", so it must name the likely cause.
  const fresh = emptyTurnMessage("Codex", "end_turn", "Run `codex login` in a Cody terminal.");
  assert.match(fresh, /Codex ended the turn without a reply/);
  assert.match(fresh, /codex login/, "carries the engine's own remedy");

  // Engine-neutral fallback when a spec supplies no hint.
  assert.match(emptyTurnMessage("SomeAgent", "end_turn"), /may have no model configured/);
  assert.doesNotMatch(emptyTurnMessage("SomeAgent", "end_turn"), /codex/i, "no engine leaks into the generic path");

  // Distinct stop reasons get their own sentence rather than the setup guess.
  assert.match(emptyTurnMessage("Codex", "refusal"), /declined/);
  assert.match(emptyTurnMessage("Codex", "max_tokens"), /output limit/);
  assert.match(emptyTurnMessage("Codex", "cancelled"), /stopped before replying/);
  assert.doesNotMatch(emptyTurnMessage("Codex", "refusal"), /setup/, "a refusal is not a config problem");
});

// --------------------------------------------------------------------------
// Transport tests: a real ACP agent on the other end of a real pipe.
//
// Everything above this line tests a pure function, and every one of them
// passed while the transport delivered NOTHING — the SDK hands notification
// handlers a context object, and reading the payload off the wrong one
// discarded every frame the agent sent. These drive the real class.
// --------------------------------------------------------------------------

const STUB = fileURLToPath(new URL("./acp-agent-stub.mjs", import.meta.url));

function stubSpec(env = {}) {
  return {
    id: "stubengine",
    name: "StubEngine",
    binaryPath: process.execPath,
    args: [STUB],
    env,
    setupHint: "Configure it first.",
  };
}

/** Drive one session and collect everything it emits. */
async function withSession(env, body, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cody-acp-test-"));
  const session = new AcpEngineSession(stubSpec(env), { cwd: dir, sessionId: `acp-test-${randomUUID()}`, ...options });
  const events = [];
  session.onEvent((event) => events.push(event));
  try {
    await session.waitUntilReady();
    return await body(session, events);
  } finally {
    await session.destroyAndWait();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Resolve once the session has emitted an event of this type. */
function waitForEvent(events, type, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const found = events.find((event) => event.type === type);
      if (found) return resolve(found);
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${type}: saw ${events.map((e) => e.type).join(",")}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

/** The agent's reply: the first message the ENGINE wrote, not the person's message that is echoed before it. */
function assistantEnd(events) {
  return events.find((event) => event.type === "message_end" && event.message?.role === "assistant");
}

test("a real agent's streamed reply reaches the session", async () => {
  await withSession({}, async (session, events) => {
    await session.send({ type: "prompt", message: "hi" });
    await waitForEvent(events, "agent_end");

    const types = events.map((event) => event.type);
    // The regression this file exists for: every one of these was missing.
    assert.ok(events.some((e) => e.type === "message_update" && e.message?.content.some((b) => b.type === "thinking" && b.thinking === "thinking")), `the thinking never reached a message: ${types.join(",")}`);
    assert.ok(types.includes("message_start"), `no message_start: ${types.join(",")}`);
    assert.ok(types.includes("message_update"), `no message_update: ${types.join(",")}`);

    const end = assistantEnd(events);
    assert.deepEqual(end.content, [{ type: "text", text: "Hello world" }]);

    // A turn that DID answer must not also be explained as empty.
    assert.ok(!events.some((e) => e.type === "notice"), "a streamed turn needs no notice");

    // ...and the reply is banked, so a reload shows it.
    const state = await session.send({ type: "get_messages" });
    const banked = state.messages.at(-1);
    assert.equal(banked.role, "assistant");
    assert.deepEqual(banked.content, [{ type: "thinking", thinking: "thinking" }, { type: "text", text: "Hello world" }]);
    assert.deepEqual(end.message, banked, "the live message and the reloaded one are the same");
  });
});

test("the agent process runs in the zone the session was started with", async () => {
  await withSession({ ACP_STUB_ECHO_TZ: "1" }, async (session, events) => {
    assert.equal(session.timeZone, "Asia/Tokyo");
    await session.send({ type: "prompt", message: "what time is it" });
    await waitForEvent(events, "agent_end");
    const end = assistantEnd(events);
    assert.match(end.content[0].text, /^tz:Asia\/Tokyo/);
  }, { timeZone: "Asia/Tokyo" });
});

test("a session given something that is not a zone starts without one", async () => {
  await withSession({}, async (session) => {
    assert.equal(session.timeZone, undefined);
  }, { timeZone: "not a zone" });
});

test("a prompt is acknowledged immediately, not held for the whole turn", async () => {
  // The browser aborts the prompt POST after 30s and rolls the user's message
  // back out of the transcript, so a slow turn must not be awaited here.
  await withSession({ ACP_STUB_DELAY_MS: "1500" }, async (session, events) => {
    const start = Date.now();
    const ack = await session.send({ type: "prompt", message: "slow one" });
    const elapsed = Date.now() - start;

    assert.equal(ack, null, "prompt returns an acknowledgement, not the turn result");
    assert.ok(elapsed < 700, `prompt blocked for ${elapsed}ms; it must return as soon as the turn starts`);

    // Mid-turn the reconciler must be told the turn is still live, or it ends
    // the run at its 15s check and unlocks the composer under a busy agent.
    const mid = await session.send({ type: "get_state" });
    assert.equal(mid.isStreaming, true);
    assert.equal(mid.isPromptRunning, true);
    assert.equal(session.isRunning(), true);

    await waitForEvent(events, "agent_end");
    const after = await session.send({ type: "get_state" });
    assert.equal(after.isStreaming, false);
    assert.equal(after.isPromptRunning, false);
    // An idle session must not keep the sidebar's running indicator lit.
    assert.equal(session.isRunning(), false);
  });
});

test("an agent process that dies in the middle of a turn is an engine that died: said once, and run recovery starts the chat again", async () => {
  const journal = await jiti.import("../run-recovery/journal.ts");
  const { startRunRecovery, stopRunRecovery, superviseRun } = await jiti.import("../run-recovery/supervisor.ts");
  startRunRecovery({ send: () => {} });
  try {
    await withSession({ ACP_STUB_DELAY_MS: "60000" }, async (session, events) => {
      superviseRun(session);
      await session.send({ type: "prompt", message: "a long one" });
      assert.ok(journal.findRun(session.sessionId));
      session.child.kill("SIGKILL");
      await waitForEvent(events, "agent_end");

      const notices = events.filter((event) => event.type === "notice");
      assert.deepEqual(notices.map(({ reason, crash }) => ({ reason, why: crash?.reason, signal: crash?.signal, recovery: crash?.recovery })), [{ reason: "engine_exit", why: "crashed", signal: "SIGKILL", recovery: "automatic" }]);
      assert.equal(session.isRunning(), false);
      const [owed] = journal.listInterruptions();
      assert.equal(owed.sessionId, session.sessionId);
      assert.equal(owed.cause.kind, "crash");
    });

    // Between turns an agent may leave: the next message starts it again, and nobody has to hear of it.
    await withSession({}, async (session, events) => {
      superviseRun(session);
      await session.send({ type: "prompt", message: "hi" });
      await waitForEvent(events, "agent_end");
      const exited = new Promise((resolve) => session.child.once("exit", resolve));
      session.child.kill("SIGKILL");
      await exited;
      assert.deepEqual(events.filter((event) => event.type === "notice"), []);
      assert.equal(journal.listInterruptions().some((item) => item.sessionId === session.sessionId), false);
    });
  } finally {
    stopRunRecovery();
  }
});

test("a genuinely empty turn is still explained", async () => {
  await withSession({ ACP_STUB_SILENT: "1" }, async (session, events) => {
    await session.send({ type: "prompt", message: "hi" });
    await waitForEvent(events, "agent_end");
    const notice = events.find((event) => event.type === "notice");
    assert.ok(notice, "silence with no explanation is the void this guards against");
    assert.match(notice.message, /StubEngine/);
    assert.match(notice.message, /Configure it first\./);
  });
});
test("ACP sends inline images and steers the active turn without ending it early", async () => {
  await withSession({
    ACP_STUB_DELAY_MS: "300",
    ACP_STUB_IMAGE_CAPABLE: "1",
    ACP_STUB_STEERING_CAPABLE: "1",
    ACP_STUB_ECHO_PROMPTS: "1",
  }, async (session, events) => {
    const initial = await session.send({ type: "get_state" });
    assert.equal(initial.imageSupported, true);
    assert.equal(initial.steeringSupported, true);

    const image = { type: "image", mimeType: "image/png", data: "YWJj" };
    await session.send({ type: "prompt", message: "describe this", images: [image] });
    await waitForEvent(events, "message_start");

    const beforeSteerEnds = events.filter((event) => event.type === "agent_end").length;
    const steering = await session.send({ type: "steer", message: "focus on the corner", images: [image] });
    assert.deepEqual(steering, { outcome: "injected" });
    assert.equal((await session.send({ type: "get_state" })).isPromptRunning, true, "steering must not clear the original active turn");
    assert.equal(events.filter((event) => event.type === "agent_end").length, beforeSteerEnds, "steering itself is not a terminal event");

    await waitForEvent(events, "agent_end");
    const messages = (await session.send({ type: "get_messages" })).messages;
    // The steer is a message of its own between the two halves of the reply, so a reload keeps the order it was sent in.
    assert.deepEqual(messages.map((message) => message.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(messages[2].content[0].text, "focus on the corner");
    assert.deepEqual(messages[2].content[1], { type: "image", data: "YWJj", mimeType: "image/png" });
    const textOf = (message) => message.content.find((block) => block.type === "text").text;
    assert.match(textOf(messages[1]), /prompt-wire:.*"type":"image".*"data":"YWJj".*"mimeType":"image\/png"/);
    assert.match(textOf(messages[3]), /steer-wire:.*focus on the corner.*"type":"image"/);
  });
});

test("ACP refuses image prompts and steering that the server did not advertise", async () => {
  await withSession({}, async (session, events) => {
    const state = await session.send({ type: "get_state" });
    assert.equal(state.imageSupported, false);
    assert.equal(state.steeringSupported, false);
    const image = { type: "image", mimeType: "image/png", data: "YWJj" };
    await assert.rejects(session.send({ type: "prompt", message: "describe this", images: [image] }), (error) => error?.code === "unsupported");
    await assert.rejects(session.send({ type: "steer", message: "interrupt" }), (error) => error?.code === "unsupported");
    assert.ok(!events.some((event) => event.type === "agent_start"), "an unsupported image must never launch a text-only turn");
  });
});
for (const [outcome, code] of [["failed", "steering_failed"], ["promptRequired", "session_idle"], ["startedNewTurn", "session_idle"]]) {
  test("ACP preserves the active turn when steering reports " + outcome, async () => {
    await withSession({
      ACP_STUB_DELAY_MS: "300",
      ACP_STUB_STEERING_CAPABLE: "1",
      ACP_STUB_STEERING_OUTCOME: outcome,
    }, async (session, events) => {
      await session.send({ type: "prompt", message: "work" });
      await waitForEvent(events, "message_start");
      await assert.rejects(session.send({ type: "steer", message: "interrupt" }), (error) => error?.code === code);
      assert.equal((await session.send({ type: "get_state" })).isPromptRunning, true, "a rejected steering response must not end the original turn");
      await waitForEvent(events, "agent_end");
    });
  });
}



/** Wait until a predicate holds over the collected events. */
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

test("an approval reaches the user and the answer reaches the agent", async () => {
  await withSession({ ACP_STUB_ASK_PERMISSION: "1" }, async (session, events) => {
    await session.send({ type: "prompt", message: "edit a file" });

    const ask = await waitFor(() => events.find((e) => e.type === "permission_request"), "permission_request");
    assert.equal(ask.toolCall.title, "Write src/index.ts");
    // The AGENT's options, not buttons Cody invented: only it knows whether
    // "always" is on offer.
    assert.deepEqual(ask.options.map((o) => o.optionId), ["yes", "always", "no"]);
    assert.deepEqual(ask.options.map((o) => o.kind), ["allow_once", "allow_always", "reject_once"]);

    // A blocked turn is still a running turn.
    const blocked = await session.send({ type: "get_state" });
    assert.equal(blocked.isPromptRunning, true);
    // ...and the request survives a reload, which only sees state.
    assert.deepEqual(blocked.pendingPermissions.map((p) => p.requestId), [ask.requestId]);
    assert.equal(session.hasPendingInput(), true);

    const answer = await session.send({ type: "respond_permission", requestId: ask.requestId, optionId: "always" });
    assert.deepEqual(answer, { answered: true });

    await waitForEvent(events, "agent_end");
    const reply = assistantEnd(events);
    assert.match(reply.content[0].text, /"outcome":"selected"/);
    assert.match(reply.content[0].text, /"optionId":"always"/);

    // Nothing is left dangling once the turn is over.
    const after = await session.send({ type: "get_state" });
    assert.deepEqual(after.pendingPermissions, []);
    assert.equal(session.hasPendingInput(), false);
  });
});

test("an unknown option is a denial, never an approval", async () => {
  // A stale card in a second tab, or a client sending an id the agent never
  // offered. Resolving that into "selected" would grant something nobody
  // agreed to.
  await withSession({ ACP_STUB_ASK_PERMISSION: "1" }, async (session, events) => {
    await session.send({ type: "prompt", message: "edit a file" });
    const ask = await waitFor(() => events.find((e) => e.type === "permission_request"), "permission_request");

    await session.send({ type: "respond_permission", requestId: ask.requestId, optionId: "not-an-option" });
    await waitForEvent(events, "agent_end");
    const reply = assistantEnd(events);
    assert.match(reply.content[0].text, /"outcome":"cancelled"/);

    // Answering twice is a stale click, reported rather than thrown.
    const again = await session.send({ type: "respond_permission", requestId: ask.requestId, optionId: "yes" });
    assert.deepEqual(again, { answered: false });
  });
});

test("aborting settles the approval the agent is blocked on", async () => {
  // The protocol requires it: a client that cancels MUST answer every pending
  // request with `cancelled`. Skip it and the agent waits forever on a turn
  // the user already gave up on.
  await withSession({ ACP_STUB_ASK_PERMISSION: "1" }, async (session, events) => {
    await session.send({ type: "prompt", message: "edit a file" });
    const ask = await waitFor(() => events.find((e) => e.type === "permission_request"), "permission_request");

    await session.send({ type: "abort" });
    const resolved = await waitFor(() => events.find((e) => e.type === "permission_resolved"), "permission_resolved");
    assert.equal(resolved.requestId, ask.requestId);
    assert.equal(resolved.outcome, "cancelled");
    assert.deepEqual((await session.send({ type: "get_state" })).pendingPermissions, []);
  });
});

test("an agent offering no usable option is declined, not approved", async () => {
  await withSession({ ACP_STUB_ASK_PERMISSION: "empty" }, async (session, events) => {
    await session.send({ type: "prompt", message: "edit a file" });
    await waitForEvent(events, "agent_end");

    assert.ok(!events.some((e) => e.type === "permission_request"), "nothing to show means nothing to ask");
    const notice = events.find((e) => e.type === "notice");
    assert.match(notice.message, /offered no options/i);
    const reply = assistantEnd(events);
    assert.match(reply.content[0].text, /"outcome":"cancelled"/);
  });
});

// ---------------------------------------------------------------------------
// Model selection over ACP
//
// Two wire shapes are live in the ecosystem at once, and both payloads below
// are transcribed from a real agent rather than invented: the config-option
// one from the installed Claude Code and Codex adapters (which build it in
// `buildConfigOptions` / `createModelConfigOption` with `category: "model"`),
// the session-model one from a live `session/new` against an ACP agent that publishes no configOptions, which
// answers `models: {availableModels, currentModelId}` and no `configOptions`
// at all.
//
// The reason this is pinned: an ACP engine reporting NO models is what made
// /api/models the composer's only source, and /api/models used to answer with
// omp's catalog. An engine that publishes its own models must surface them.

const { readModelSurface, readConfigOptionModels, readSessionModelState } =
  await jiti.import("./acp-session.ts");

/** As `@agentclientprotocol/claude-agent-acp` builds it. */
const CONFIG_OPTION_RESPONSE = {
  sessionId: "sess-1",
  configOptions: [
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "default",
      options: [{ value: "default", name: "Default" }, { value: "acceptEdits", name: "Accept Edits" }],
    },
    {
      id: "model",
      name: "Model",
      description: "AI model to use",
      category: "model",
      type: "select",
      currentValue: "sonnet",
      options: [
        { value: "default", name: "Default", description: "Claude Sonnet 4.6" },
        { value: "sonnet", name: "Sonnet" },
        { value: "opus", name: "Opus" },
      ],
    },
    {
      id: "fast",
      name: "Fast mode",
      category: "model_config",
      type: "select",
      currentValue: "off",
      options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }],
    },
  ],
};

/** As a live legacy-shape `session/new` answered, trimmed to three models. */
const SESSION_MODEL_RESPONSE = {
  sessionId: "d1c23dd0-62e7-4e9c-bf44-b1248e200624",
  models: {
    currentModelId: "bedrock:us.anthropic.claude-sonnet-5",
    availableModels: [
      { modelId: "bedrock:us.anthropic.claude-sonnet-5", name: "us.anthropic.claude-sonnet-5", description: "Provider: AWS Bedrock" },
      { modelId: "bedrock:us.anthropic.claude-sonnet-4-6", name: "us.anthropic.claude-sonnet-4-6", description: "Provider: AWS Bedrock" },
      { modelId: "bedrock:us.anthropic.claude-opus-4-6-v1", name: "us.anthropic.claude-opus-4-6-v1", description: "Provider: AWS Bedrock" },
    ],
  },
  modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
};

test("the model selector is picked out of configOptions by category, not by position", () => {
  const surface = readModelSurface(CONFIG_OPTION_RESPONSE);
  assert.equal(surface.configId, "model");
  assert.equal(surface.current, "sonnet");
  assert.deepEqual(surface.options.map((o) => o.value), ["default", "sonnet", "opus"]);
  // The mode and fast-mode selectors are `type: "select"` too. Mistaking one
  // for the model would let the model picker change the permission mode.
  assert.ok(!surface.options.some((o) => o.value === "acceptEdits"));
  assert.ok(!surface.options.some((o) => o.value === "on"));
});

test("the older session models field is read when an agent publishes no configOptions", () => {
  const surface = readModelSurface(SESSION_MODEL_RESPONSE);
  // configId null is what routes the switch to session/set_model rather than
  // session/set_config_option — the two calls are not interchangeable.
  assert.equal(surface.configId, null);
  assert.equal(surface.current, "bedrock:us.anthropic.claude-sonnet-5");
  assert.equal(surface.options.length, 3);
  assert.equal(surface.options[0].name, "us.anthropic.claude-sonnet-5");
  assert.equal(surface.options[0].description, "Provider: AWS Bedrock");
});

test("an agent that publishes no model selector yields nothing to render", () => {
  // No fabricated single-entry list: an empty picker is a picker the user can
  // click and change nothing with.
  assert.equal(readModelSurface({ sessionId: "s" }), null);
  assert.equal(readModelSurface({ sessionId: "s", configOptions: [] }), null);
  assert.equal(readModelSurface(null), null);
  // A mode selector alone is not a model selector.
  assert.equal(readConfigOptionModels(CONFIG_OPTION_RESPONSE.configOptions.slice(0, 1)), null);
  assert.equal(readSessionModelState({ availableModels: [] }), null);
});

test("config options win when an agent is mid-migration and ships both shapes", () => {
  const both = { ...CONFIG_OPTION_RESPONSE, models: SESSION_MODEL_RESPONSE.models };
  assert.equal(readModelSurface(both).configId, "model", "the current spec's shape is authoritative");
});

test("grouped select options are flattened rather than dropped", () => {
  // ACP's SessionConfigSelectOptions is EITHER a flat list OR a list of
  // {group, name, options}. Reading only the flat form would silently hand
  // back an empty picker for an agent that groups by provider.
  const surface = readConfigOptionModels([{
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "b",
    options: [
      { group: "anthropic", name: "Anthropic", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] },
      { group: "openai", name: "OpenAI", options: [{ value: "c", name: "C" }] },
    ],
  }]);
  assert.deepEqual(surface.options.map((o) => o.value), ["a", "b", "c"]);
});

test("a model with no display name falls back to its id, never to nothing", () => {
  const surface = readSessionModelState({
    currentModelId: "x",
    availableModels: [{ modelId: "x" }, { modelId: "" }, { name: "no id" }],
  });
  assert.deepEqual(surface.options, [{ value: "x", name: "x" }]);
});

test("an agent's own models reach get_state, and a pick reaches the agent", async () => {
  // Over a real pipe, both directions: the selector the agent published at
  // session/new has to arrive in the state the composer reads, and the pick
  // has to leave as session/set_config_option and come back as the agent's
  // own confirmation.
  await withSession({ ACP_STUB_MODELS: "config" }, async (session, events) => {
    const before = await session.send({ type: "get_state" });
    assert.equal(before.modelSelectable, true);
    assert.deepEqual(before.model, { provider: "stubengine", id: "alpha", name: "Alpha" });
    assert.deepEqual(before.availableModels.map((m) => m.id), ["alpha", "beta"]);
    // The MODE selector arrives in the same array and is the same
    // `type: "select"`; it must never be offered as a model.
    assert.ok(!before.availableModels.some((m) => m.id === "yolo"));

    const switched = await session.send({ type: "set_model", provider: "stubengine", modelId: "beta" });
    assert.deepEqual(switched, { provider: "stubengine", id: "beta", name: "Beta" });

    const after = await session.send({ type: "get_state" });
    assert.deepEqual(after.model, { provider: "stubengine", id: "beta", name: "Beta" });
    // config_update is the event Cody's session hook already treats as
    // authoritative for the running model — no new client vocabulary.
    const announced = events.filter((event) => event.type === "config_update");
    assert.equal(announced.at(-1).model.id, "beta");
  });
});

test("the older set_model shape is driven end to end too", async () => {
  await withSession({ ACP_STUB_MODELS: "session" }, async (session, events) => {
    const before = await session.send({ type: "get_state" });
    assert.deepEqual(before.model, { provider: "stubengine", id: "beta", name: "Beta" });
    assert.equal(before.availableModels.find((m) => m.id === "beta").description, "the other one");

    // This agent answers set_model with `{}` and announces the change as a
    // current_model_update notification instead — a client that only read the
    // response would never learn the new value.
    assert.deepEqual(
      await session.send({ type: "set_model", modelId: "alpha" }),
      { provider: "stubengine", id: "alpha", name: "Alpha" },
    );
    assert.equal((await session.send({ type: "get_state" })).model.id, "alpha");
    assert.ok(events.some((event) => event.type === "config_update" && event.model.id === "alpha"));
  });
});

test("an agent with no model selector says unsupported instead of inventing one", async () => {
  await withSession({}, async (session) => {
    const state = await session.send({ type: "get_state" });
    assert.equal(state.modelSelectable, false);
    assert.deepEqual(state.availableModels, []);
    assert.equal(state.model, null);
    // "unsupported" is the code the UI hides on, and it is decided PER
    // SESSION: whether models can be switched depends on the agent and the
    // account behind it, which no static capability flag could tell the truth
    // about.
    await assert.rejects(
      session.send({ type: "set_model", modelId: "alpha" }),
      (error) => error.code === "unsupported",
    );
  });
});

test("a model the agent never offered is refused, not forwarded", async () => {
  await withSession({ ACP_STUB_MODELS: "config" }, async (session) => {
    // omp model ids reach this command from a composer that has not yet
    // learned the engine changed. Passing one through would either error
    // deep in the agent or, worse, be accepted as an opaque id.
    await assert.rejects(
      session.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-4-5" }),
      (error) => error.code === "invalid_model",
    );
    assert.equal((await session.send({ type: "get_state" })).model.id, "alpha", "the selection is unchanged");
  });
});


test("ACP rejects compact before it can fabricate compaction lifecycle events", async () => {
  await withSession({}, async (session, events) => {
    await assert.rejects(
      session.send({ type: "compact" }),
      (error) => error?.code === "unsupported",
    );
    assert.deepEqual(events, [], "unsupported compact must not start a turn or publish compaction progress");
  });
});
test("a message re-sent under the same clientMessageId reaches the agent once and reads as delivered", async () => {
  const record = join(tmpdir(), `cody-acp-wire-${randomUUID()}.jsonl`);
  try {
    await withSession({ ACP_STUB_RECORD: record }, async (session, events) => {
      const command = { type: "prompt", message: "once only", clientMessageId: "msg-1" };
      assert.deepEqual(session.getDeliveryLedger(["msg-1"]), [{ clientMessageId: "msg-1", status: "unknown" }]);
      await session.send(command);
      await waitForEvent(events, "agent_end");
      // The browser outbox re-sends what it has not seen acknowledged.
      await session.send(command);
      await new Promise((resolve) => setTimeout(resolve, 100));

      const prompts = readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((r) => r.method === "session/prompt");
      assert.equal(prompts.length, 1, "the agent saw the prompt once");
      assert.equal(events.filter((e) => e.type === "agent_end").length, 1, "one turn, not two");
      assert.deepEqual(events.filter((e) => e.type === "cody_delivery"), [{ type: "cody_delivery", clientMessageId: "msg-1", status: "delivered" }]);
      assert.equal(session.getDeliveryLedger(["msg-1"])[0].status, "delivered");
    });
  } finally {
    rmSync(record, { force: true });
  }
});

test("a prompt the agent refuses is recorded as failed and announced, so the client can retry", async () => {
  await withSession({ ACP_STUB_PROMPT_ERROR: "1" }, async (session, events) => {
    await session.send({ type: "prompt", message: "nope", clientMessageId: "msg-bad" });
    await waitForEvent(events, "agent_end");
    const frame = events.find((e) => e.type === "cody_delivery");
    assert.equal(frame.status, "failed");
    assert.match(frame.error, /prompt refused/);
    assert.equal(session.getDeliveryLedger(["msg-bad"])[0].status, "failed");
    assert.equal((await session.send({ type: "get_state" })).isStreaming, false, "the turn is released");
  });
});

test("a steer is judged by its own answer, and a message in flight reads pending", async () => {
  await withSession({ ACP_STUB_DELAY_MS: "300" }, async (session, events) => {
    const first = { type: "prompt", message: "first", clientMessageId: "m-first" };
    await session.send(first);
    assert.equal(session.getDeliveryLedger(["m-first", "m-other"])[0].status, "pending");
    assert.equal(session.getDeliveryLedger(["m-first", "m-other"])[1].status, "unknown");
    await waitForEvent(events, "message_update");
    // Activity from the first prompt has accepted it, and only it.
    assert.equal(session.getDeliveryLedger(["m-first"])[0].status, "delivered");
  });
});

test("the chat reads as running from agent_start to agent_end, so a running list built from those events is right", async () => {
  await withSession({ ACP_STUB_DELAY_MS: "120" }, async (session, events) => {
    // The sidebar's running set is recomputed INSIDE these two events. A flag
    // that moved after them showed a working chat as idle and a finished one as
    // running — so the "Active" filter missed it, and kept a done chat.
    const seen = [];
    session.onEvent((event) => {
      if (event.type === "agent_start" || event.type === "agent_end") seen.push([event.type, session.isRunning()]);
    });
    assert.equal(session.isRunning(), false, "idle before the turn");
    await session.send({ type: "prompt", message: "hi" });
    assert.equal(session.isRunning(), true, "running while the agent works");
    await waitForEvent(events, "agent_end");
    assert.deepEqual(seen, [["agent_start", true], ["agent_end", false]]);
    assert.equal(session.isRunning(), false);
    assert.equal((await session.send({ type: "get_state" })).isStreaming, false);
  });
});

test("a message moves the chat up the recent list when it is sent and again when the turn ends", async () => {
  await withSession({ ACP_STUB_DELAY_MS: "120" }, async (session, events) => {
    const own = session.sessionId;
    const other = `acp-test-${randomUUID()}`;
    // Another chat, newer than this one when the turn begins.
    upsertEngineSession(own, { engine: "stubengine", updatedAt: "2025-01-01T00:00:00.000Z" });
    upsertEngineSession(other, { engine: "stubengine", cwd: "/work", updatedAt: "2025-06-01T00:00:00.000Z" });
    const order = () => listEngineSessions("stubengine").map((entry) => entry.sessionId).filter((id) => id === own || id === other);
    assert.deepEqual(order(), [other, own]);

    // The list is refetched from these events: the stamp must already be there.
    const stamps = {};
    session.onEvent((event) => {
      if (event.type === "agent_start" || event.type === "agent_end") stamps[event.type] = getEngineSession(own).updatedAt;
    });
    await session.send({ type: "prompt", message: "hi" });
    await waitForEvent(events, "agent_end");

    assert.ok(stamps.agent_start > "2025-06-01T00:00:00.000Z", "sending moved the chat above the other one");
    assert.ok(stamps.agent_end > stamps.agent_start, "the end of the turn is stamped again");
    assert.deepEqual(order(), [own, other]);
    assert.equal(getEngineSession(other).updatedAt, "2025-06-01T00:00:00.000Z", "the other chat was not touched");
  });
});

test("a prompt the agent refuses still moves the chat: the message was sent", async () => {
  await withSession({ ACP_STUB_PROMPT_ERROR: "1" }, async (session, events) => {
    upsertEngineSession(session.sessionId, { engine: "stubengine", updatedAt: "2025-01-01T00:00:00.000Z" });
    await session.send({ type: "prompt", message: "nope" });
    await waitForEvent(events, "agent_end");
    assert.ok(getEngineSession(session.sessionId).updatedAt > "2025-01-01T00:00:00.000Z");
    assert.equal(session.isRunning(), false);
  });
});

// --------------------------------------------------------------------------
// The person's own messages. An ACP agent never announces them, so the session
// does: the browser draws a steer from that frame alone.

const userEnds = (events) => events.filter((event) => event.type === "message_end" && event.message?.role === "user");
const wireOf = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const newWire = () => join(agentDir, `wire-${randomUUID()}.jsonl`);

test("the message that starts a turn is echoed once, ahead of the reply, and banked in that order", async () => {
  await withSession({}, async (session, events) => {
    await session.send({ type: "prompt", message: "hi" });
    await waitForEvent(events, "agent_end");
    const echoed = userEnds(events);
    assert.equal(echoed.length, 1);
    assert.deepEqual(echoed[0].message.content, [{ type: "text", text: "hi" }]);
    assert.equal(typeof echoed[0].message.timestamp, "number", "the browser tells messages apart by their timestamp");
    assert.ok(events.indexOf(echoed[0]) < events.findIndex((event) => event.type === "message_start"), "the message comes before the reply it caused");
    assert.deepEqual((await session.send({ type: "get_messages" })).messages.map((message) => message.role), ["user", "assistant"]);
  });
});

test("a message sent during a run is shown where it was sent, settles delivered, and never cancels the turn", async () => {
  const record = newWire();
  await withSession({ ACP_STUB_DELAY_MS: "400", ACP_STUB_STEERING_CAPABLE: "1", ACP_STUB_RECORD: record }, async (session, events) => {
    await session.send({ type: "prompt", message: "first", clientMessageId: "m-first" });
    await waitForEvent(events, "message_update");

    // The composer posts a prompt with a streaming behaviour, never a bare steer.
    const answer = await session.send({ type: "prompt", message: "second", clientMessageId: "m-second", streamingBehavior: "steer" });
    assert.deepEqual(answer, { outcome: "injected" });

    const echoed = userEnds(events);
    assert.deepEqual(echoed.map((event) => event.message.content[0].text), ["first", "second"]);
    const at = (event) => events.indexOf(event);
    const reply = events.find((event) => event.type === "message_end" && event.message?.role === "assistant");
    assert.ok(at(reply) < at(echoed[1]), "the reply so far is closed before the steer, so the order survives a reload");
    assert.ok(at(echoed[1]) < events.findIndex((event) => event.type === "cody_delivery" && event.clientMessageId === "m-second"), "the bubble comes before its row settles");
    assert.equal(session.getDeliveryLedger(["m-second"])[0].status, "delivered");
    assert.equal((await session.send({ type: "get_state" })).isPromptRunning, true, "the turn it steered is still running");
    assert.equal(events.filter((event) => event.type === "agent_end").length, 0);

    await waitForEvent(events, "agent_end");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(events.filter((event) => event.type === "agent_end").length, 1, "one turn, one end");
    assert.deepEqual((await session.send({ type: "get_messages" })).messages.map((message) => message.role), ["user", "assistant", "user"]);
    const methods = wireOf(record).map((request) => request.method);
    assert.ok(!methods.includes("session/cancel"), "a steer never cancels the turn");
    assert.equal(methods.filter((method) => method === "session/prompt").length, 1);
    assert.equal(methods.filter((method) => method === "_session/steering").length, 1);
  });
});

test("a steer the agent does not take leaves no message behind and the turn keeps going", async () => {
  await withSession({ ACP_STUB_DELAY_MS: "300", ACP_STUB_STEERING_CAPABLE: "1", ACP_STUB_STEERING_OUTCOME: "failed" }, async (session, events) => {
    await session.send({ type: "prompt", message: "first" });
    await waitForEvent(events, "message_update");
    await assert.rejects(
      session.send({ type: "prompt", message: "second", streamingBehavior: "steer" }),
      (error) => error?.code === "steering_failed",
    );
    assert.deepEqual(userEnds(events).map((event) => event.message.content[0].text), ["first"]);
    assert.equal((await session.send({ type: "get_state" })).isPromptRunning, true);
    await waitForEvent(events, "agent_end");
  });
});

test("a follow-up sent during a run is not a steer: it is refused until the turn ends", async () => {
  await withSession({ ACP_STUB_DELAY_MS: "300", ACP_STUB_STEERING_CAPABLE: "1" }, async (session, events) => {
    await session.send({ type: "prompt", message: "first" });
    await waitForEvent(events, "message_update");
    await assert.rejects(
      session.send({ type: "prompt", message: "later", streamingBehavior: "followUp" }),
      (error) => error?.code === "session_busy",
    );
    assert.deepEqual(userEnds(events).map((event) => event.message.content[0].text), ["first"]);
    await waitForEvent(events, "agent_end");
  });
});
