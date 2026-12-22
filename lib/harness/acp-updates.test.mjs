import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AcpEngineSession } = await jiti.import("./acp-session.ts");
const { keyPaths, pruneAcpTraces } = await jiti.import("./acp-trace.ts");

const STUB = fileURLToPath(new URL("./acp-agent-stub.mjs", import.meta.url));

const text = (value) => ({ type: "text", text: value });
const chunk = (value, extra = {}) => ({ sessionUpdate: "agent_message_chunk", content: text(value), ...extra });

/** One scripted turn: the stub sends `frames` as session/update, in order. */
async function scripted(frames, body, { spec = {}, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cody-acp-updates-"));
  const saved = { cfg: process.env.PI_CONFIG_DIR, agent: process.env.PI_CODING_AGENT_DIR, trace: process.env.CODY_ACP_TRACE };
  process.env.PI_CONFIG_DIR = dir;
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  delete process.env.CODY_ACP_TRACE;
  const session = new AcpEngineSession(
    {
      id: "stubengine",
      name: "StubEngine",
      binaryPath: process.execPath,
      args: [STUB],
      env: { ACP_STUB_FRAMES: JSON.stringify(frames), ...env },
      ...spec,
    },
    { cwd: dir, sessionId: `acp-updates-${randomUUID()}` },
  );
  const events = [];
  session.onEvent((event) => events.push(event));
  const turn = async (message = "go") => {
    const before = events.filter((e) => e.type === "agent_end").length;
    await session.send({ type: "prompt", message });
    await waitFor(() => events.filter((e) => e.type === "agent_end").length > before);
  };
  try {
    await session.waitUntilReady();
    return await body({ session, events, turn, dir });
  } finally {
    await session.destroyAndWait();
    for (const [key, value] of [["PI_CONFIG_DIR", saved.cfg], ["PI_CODING_AGENT_DIR", saved.agent], ["CODY_ACP_TRACE", saved.trace]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function waitFor(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a tool-using turn streams thinking, tool calls and results as messages, and banks them for a reload", async () => {
  const frames = [
    { sessionUpdate: "agent_thought_chunk", content: text("checking") },
    chunk("Looking."),
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit file", kind: "edit", rawInput: { path: "/a.ts" } },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", content: [{ type: "content", content: text("working") }] },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "diff", path: "/a.ts", oldText: "a", newText: "b" }] },
    chunk("Done."),
  ];
  await scripted(frames, async ({ session, events, turn }) => {
    await turn("fix it");
    const types = events.map((e) => e.type);
    assert.ok(types.includes("tool_execution_update"), `live tool output: ${types}`);
    assert.equal(events.some((e) => e.type === "notice"), false, "a turn with a reply needs no notice");
    const { messages } = await session.send({ type: "get_messages" });
    assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "toolResult", "assistant"]);
    assert.deepEqual(messages[1].content.map((b) => b.type), ["thinking", "text", "toolCall"]);
    assert.deepEqual(messages[1].content[2], { type: "toolCall", toolCallId: "t1", toolName: "Edit file", input: { path: "/a.ts" } });
    assert.equal(messages[2].content[0].text, "/a.ts\n- a\n+ b");
    assert.equal(messages[3].content[0].text, "Done.");
  });
});

test("a turn that only runs tools is not reported as silent", async () => {
  const frames = [
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", kind: "read" },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
  ];
  await scripted(frames, async ({ events, turn }) => {
    await turn();
    assert.equal(events.some((e) => e.type === "notice"), false);
  });
});

test("update kinds Cody cannot draw are counted and logged once per session", async (t) => {
  const debug = t.mock.method(console, "debug", () => {});
  const frames = [
    { sessionUpdate: "some_future_variant", x: 1 },
    { sessionUpdate: "some_future_variant", x: 2 },
    { sessionUpdate: "agent_message_chunk", content: { type: "audio", data: "AA==", mimeType: "audio/wav" } },
    { sessionUpdate: "user_message_chunk", content: text("echo") },
    chunk("hi"),
  ];
  await scripted(frames, async ({ session, turn }) => {
    await turn();
    await turn();
    assert.deepEqual(session.droppedUpdateKinds(), { some_future_variant: 4, "agent_message_chunk:audio": 2 });
    const lines = debug.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("dropped session/update kinds"));
    assert.equal(lines.length, 1, "one debug line per session");
    assert.match(lines[0], /some_future_variant/);
  });
});

test("a compaction announces itself", async () => {
  const frames = [{ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" }, chunk("ok")];
  await scripted(frames, async ({ events, turn }) => {
    await turn();
    const notice = events.find((e) => e.type === "notice");
    assert.equal(notice.level, "info");
    assert.match(notice.message, /compacting/);
  });
});

test("the context figure is pushed as it changes, and a compaction voids the one from before it", async () => {
  const usage = (used) => ({ sessionUpdate: "usage_update", used, size: 1000 });
  const compaction = (status) => ({ sessionUpdate: "compaction_update", compactionId: "c1", status });
  const run = (frames, expected) => scripted([...frames, chunk("ok")], async ({ session, events, turn }) => {
    await turn();
    assert.deepEqual(events.filter((e) => e.type === "context_usage").map((e) => e.contextUsage.tokens), expected);
    assert.equal((await session.send({ type: "get_state" })).contextUsage.tokens, expected.at(-1));
  }, { spec: { usageUpdates: true } });
  // Nothing reported since the compaction: unknown, never the old figure.
  await run([usage(900), compaction("in_progress"), compaction("completed")], [900, null]);
  // The agent's own new figure wins, whichever side of "completed" it lands on.
  await run([usage(900), compaction("in_progress"), usage(200), compaction("completed")], [900, 200]);
  await run([usage(900), compaction("in_progress"), compaction("completed"), usage(200)], [900, null, 200]);
  await run([usage(900), compaction("in_progress"), compaction("failed")], [900]);
});

test("plan_update and plan_removed drive the to-do list", async () => {
  const frames = [
    { sessionUpdate: "plan_update", plan: { type: "items", planId: "p", entries: [{ content: "Do it", priority: "high", status: "pending" }] } },
    chunk("ok"),
  ];
  await scripted(frames, async ({ session, turn }) => {
    await turn();
    assert.deepEqual((await session.send({ type: "get_state" })).todoPhases, [{ name: "Plan", tasks: [{ content: "Do it", status: "pending" }] }]);
  }, { spec: { planUpdates: true } });
  await scripted([{ sessionUpdate: "plan_removed", planId: "p" }, chunk("ok")], async ({ session, turn }) => {
    await turn();
    assert.deepEqual((await session.send({ type: "get_state" })).todoPhases, []);
  }, { spec: { planUpdates: true } });
});

// --------------------------------------------------------------------------
// The trace recorder

test("keyPaths records the shape of a frame and never its text", () => {
  const paths = keyPaths({
    sessionUpdate: "tool_call",
    title: "rm -rf /secret/place",
    content: [{ type: "content", content: { type: "text", text: "TOP SECRET BODY" } }],
    _meta: { subagent_id: "abc-123", deep: { agent: "Hydrogen" } },
  });
  const flat = paths.join("\n");
  assert.ok(paths.includes("sessionUpdate=tool_call"));
  assert.ok(paths.includes("title:string"));
  assert.ok(paths.includes("content[].content.type=text"));
  assert.ok(paths.includes("content[].content.text:string"));
  assert.ok(paths.includes("_meta.subagent_id:string"), "subagent keys are captured");
  assert.ok(paths.includes("_meta.deep.agent:string"));
  for (const secret of ["secret", "SECRET", "abc-123", "Hydrogen"]) assert.ok(!flat.includes(secret), `${secret} leaked`);
});

test("tracing is off by default for other engines, on for one that asks, and CODY_ACP_TRACE=0 wins", async () => {
  const frames = [chunk("hi")];
  const traced = async (spec, setting) =>
    scripted(frames, async ({ turn, dir }) => {
      if (setting === undefined) delete process.env.CODY_ACP_TRACE;
      else process.env.CODY_ACP_TRACE = setting;
      await turn();
      return existsSync(join(dir, "agent", "cody-acp-trace"));
    }, { spec });
  assert.equal(await traced({}, undefined), false);
  assert.equal(await traced({ traceByDefault: true }, undefined), true);
  assert.equal(await traced({ traceByDefault: true }, "0"), false);
  assert.equal(await traced({}, "1"), true);
});

test("a trace file stops at its size cap and only the newest 50 files are kept", async () => {
  const { recordAcpFrame, ACP_TRACE_MAX_FILE_BYTES, ACP_TRACE_MAX_FILES } = await jiti.import("./acp-trace.ts");
  const dir = mkdtempSync(join(tmpdir(), "cody-acp-cap-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const traceDir = join(dir, "cody-acp-trace");
    mkdirSync(traceDir, { recursive: true });
    for (let i = 0; i < ACP_TRACE_MAX_FILES + 5; i += 1) {
      const file = join(traceDir, `old-${i}.jsonl`);
      writeFileSync(file, "{}\n");
      const at = new Date(Date.now() - (i + 1) * 1000);
      utimesSync(file, at, at);
    }
    const wide = { a: "x", ...Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`key${i}`, 1])) };
    for (let i = 0; i < 6000; i += 1) recordAcpFrame("capped", "k", wide, true);
    const files = readdirSync(traceDir).filter((name) => name.endsWith(".jsonl"));
    assert.ok(files.length <= ACP_TRACE_MAX_FILES, `${files.length} files`);
    assert.ok(files.includes("capped.jsonl") && !files.includes(`old-${ACP_TRACE_MAX_FILES + 4}.jsonl`), "newest kept, oldest dropped");
    const size = readFileSync(join(traceDir, "capped.jsonl")).length;
    assert.ok(size <= ACP_TRACE_MAX_FILE_BYTES + 4096 && size > ACP_TRACE_MAX_FILE_BYTES / 2, `capped at ${size}`);
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tracing writes one shape-only line per update", async () => {
  await scripted([chunk("PRIVATE WORDS", { _meta: { subagent_id: "sa-9" } })], async ({ turn, dir }) => {
    await turn();
    assert.equal(existsSync(join(dir, "agent", "cody-acp-trace")), false, "nothing is written unless asked");
  });
  await scripted([chunk("PRIVATE WORDS", { _meta: { subagent_id: "sa-9" } })], async ({ turn, dir }) => {
    process.env.CODY_ACP_TRACE = "1";
    await turn();
    const traceDir = join(dir, "agent", "cody-acp-trace");
    const files = readdirSync(traceDir).filter((name) => name.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const raw = readFileSync(join(traceDir, files[0]), "utf8");
    const lines = raw.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines[0].kind, "agent_message_chunk");
    assert.ok(lines[0].paths.includes("_meta.subagent_id:string"));
    assert.ok(!raw.includes("PRIVATE WORDS") && !raw.includes("sa-9"), "no value reaches the file");
  });
});

test("traces older than three days are pruned and newer ones kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "cody-acp-prune-"));
  try {
    mkdirSync(dir, { recursive: true });
    const old = join(dir, "old.jsonl");
    const fresh = join(dir, "fresh.jsonl");
    writeFileSync(old, "{}\n");
    writeFileSync(fresh, "{}\n");
    const now = Date.now();
    utimesSync(old, new Date(now - 4 * 86_400_000), new Date(now - 4 * 86_400_000));
    assert.equal(pruneAcpTraces(undefined, now, dir).removed, 1);
    assert.deepEqual(readdirSync(dir), ["fresh.jsonl"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------------------
// Helper agents → the Subagents panel. ACP carries none of a helper's work, so the engine's own log of it is
// read (here a temp copy of Antigravity's brain layout, built from lib/fixtures/antigravity-helpers).

const { antigravityHelperSource } = await jiti.import("./antigravity-helpers.ts");
const FIXTURES = fileURLToPath(new URL("../fixtures/antigravity-helpers/", import.meta.url));
const fixtureRows = readFileSync(join(FIXTURES, "child-transcript.jsonl"), "utf8").trim().split("\n");
const fixtureEntry = JSON.parse(readFileSync(join(FIXTURES, "registry-entry.json"), "utf8"));
const spawnFrames = (role = fixtureEntry.subagentDescriptor.role) => [
  { sessionUpdate: "tool_call", toolCallId: "inv1", name: "invoke_subagent", title: "invoke_subagent", kind: "other", status: "in_progress", rawInput: { Prompt: "audit the BLE code", Role: role, TypeName: "research" } },
  { sessionUpdate: "tool_call_update", toolCallId: "inv1", name: "invoke_subagent", status: "completed" },
  chunk("parent wraps up"),
];

/** A fake brain directory for one parent agent, with the helper's registry entry and log written by `write`. */
function helperBrain(dir) {
  const brain = join(dir, "brain");
  const registry = join(brain, "parent-1", ".system_generated", "subagents");
  const logs = join(brain, fixtureEntry.conversationId, ".system_generated", "logs");
  mkdirSync(registry, { recursive: true });
  mkdirSync(logs, { recursive: true });
  return {
    brain,
    register: (state, role = fixtureEntry.subagentDescriptor.role, id = fixtureEntry.conversationId) =>
      writeFileSync(join(registry, `${id}.json`), JSON.stringify({ ...fixtureEntry, conversationId: id, state, subagentDescriptor: { typeName: "research", role } })),
    log: (count) => writeFileSync(join(logs, "transcript.jsonl"), `${fixtureRows.slice(0, count).join("\n")}\n`),
    registryDir: registry,
  };
}

const withHelperSource = (brain) => ({ helperSource: (parentId) => antigravityHelperSource({ provider: "stubengine", parentId: () => (parentId() ? "parent-1" : null), brainDir: brain }) });

test("an engine's helper becomes a chip and a transcript window, and its empty tool cards say what happened", async () => {
  const root = mkdtempSync(join(tmpdir(), "cody-agy-brain-"));
  const files = helperBrain(root);
  await scripted(spawnFrames(), async ({ session, events }) => {
    await session.send({ type: "prompt", message: "delegate" });
    await waitFor(() => events.some((e) => e.type === "tool_execution_start" && e.toolCallId === "inv1"));
    // The engine writes the helper's registry entry and first steps after the spawn call.
    files.register("SUBAGENT_STATE_ALIVE");
    files.log(5);
    await waitFor(() => events.some((e) => e.type === "subagent_lifecycle"));
    const started = events.find((e) => e.type === "subagent_lifecycle").payload;
    assert.equal(started.id, fixtureEntry.conversationId);
    assert.equal(started.agent, "research");
    assert.equal(started.description, fixtureEntry.subagentDescriptor.role);
    assert.equal(started.parentToolCallId, "inv1");
    await waitFor(() => events.some((e) => e.type === "subagent_progress" && e.payload.progress.toolCount >= 2));
    const progress = events.filter((e) => e.type === "subagent_progress").at(-1).payload.progress;
    assert.ok(progress.recentTools.length >= 2 && progress.currentTool, JSON.stringify(progress));
    assert.ok(progress.tokens > 0 && progress.requests >= 1 && progress.resolvedModel);
    assert.equal(progress.status, "running");

    // The window's transcript: its assignment, its tool calls and their results, in order.
    const page = await session.send({ type: "get_subagent_messages", subagentId: fixtureEntry.conversationId, fromByte: 0 });
    assert.deepEqual(page.messages.map((m) => m.role), ["user", "assistant", "toolResult", "toolResult", "assistant"]);
    assert.ok(JSON.stringify(page.messages[0]).includes("Inspect `/data/home/rf-dashboard`"), "the assignment is the helper's first message");
    assert.deepEqual((await session.send({ type: "get_subagents" })).subagents.map((s) => s.id), [fixtureEntry.conversationId]);
    assert.ok(session.liveSubagentFrames().length >= 2, "a page attaching mid-run is caught up");

    // Its closing answer makes it idle (completed), and the next steps that arrive make it a running chip again.
    files.log(6);
    await waitFor(() => events.filter((e) => e.type === "subagent_lifecycle").at(-1).payload.status === "completed");
    await waitFor(() => events.some((e) => e.type === "agent_end"));

    // The helper tool cards are no longer blank, and the helper's own steps never became main tool rows.
    const results = events.filter((e) => e.type === "message_end" && e.message?.role === "toolResult").map((e) => JSON.stringify(e.message.content));
    assert.ok(results.some((r) => r.includes("Started helper") && r.includes("BLE Codebase")), results.join("\n"));
    assert.equal(events.filter((e) => e.type === "message_update").map((e) => e.delta).join(""), "parent wraps up");
    assert.ok(!events.some((e) => e.type === "tool_execution_start" && String(e.toolCallId).includes(":")));
  }, { spec: withHelperSource(files.brain), env: { ACP_STUB_DELAY_MS: "1200" } }).finally(() => rmSync(root, { recursive: true, force: true }));
});

test("a helper the engine stopped ends as aborted", async () => {
  const root = mkdtempSync(join(tmpdir(), "cody-agy-brain-"));
  const files = helperBrain(root);
  await scripted(spawnFrames(), async ({ session, events }) => {
    await session.send({ type: "prompt", message: "delegate" });
    await waitFor(() => events.some((e) => e.type === "tool_execution_start" && e.toolCallId === "inv1"));
    files.register("SUBAGENT_STATE_ALIVE");
    files.log(5);
    await waitFor(() => events.some((e) => e.type === "subagent_lifecycle"));
    files.register("SUBAGENT_STATE_KILLED");
    await waitFor(() => events.filter((e) => e.type === "subagent_lifecycle").at(-1).payload.status === "aborted");
    assert.deepEqual((await session.send({ type: "get_subagents" })).subagents, [], "a stopped helper is not in the running roster");
  }, { spec: withHelperSource(files.brain), env: { ACP_STUB_DELAY_MS: "1200" } }).finally(() => rmSync(root, { recursive: true, force: true }));
});

test("a registry entry from before the spawn is not taken for the new helper, and a refused spawn leaves no chip", async () => {
  const root = mkdtempSync(join(tmpdir(), "cody-agy-brain-"));
  const files = helperBrain(root);
  // An older helper with the same role and kind: its entry is an hour old.
  const old = join(files.registryDir, "11111111-aaaa-bbbb-cccc-000000000000.json");
  files.register("SUBAGENT_STATE_ALIVE", undefined, "11111111-aaaa-bbbb-cccc-000000000000");
  const hourAgo = new Date(Date.now() - 3_600_000);
  utimesSync(old, hourAgo, hourAgo);
  await scripted(spawnFrames(), async ({ session, events, turn }) => {
    await turn("delegate");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(events.some((e) => e.type === "subagent_lifecycle"), false);
    assert.deepEqual((await session.send({ type: "get_subagents" })).subagents, []);
    // The invoke card still gets its sentence, with no helper behind it.
    assert.ok(events.some((e) => e.type === "message_end" && e.message?.role === "toolResult" && JSON.stringify(e.message.content).includes("Started helper")));
  }, { spec: withHelperSource(files.brain) }).finally(() => rmSync(root, { recursive: true, force: true }));
});

test("without a helper source, the subagent commands are unsupported and helper tool cards are plain", async () => {
  await scripted(spawnFrames(), async ({ session, events, turn }) => {
    await turn();
    assert.equal(events.some((e) => e.type.startsWith("subagent_")), false);
    await assert.rejects(session.send({ type: "get_subagents" }), /not supported/);
  });
});
