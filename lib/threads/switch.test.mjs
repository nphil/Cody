import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { ompTestPackageBin, ompTestPackageSkip } from "../omp/omp-test-package.mjs";
import { startAnthropicMock } from "../omp/fixtures/model-controls/rpc-lab.mjs";

/**
 * A chat that moves engine in place, proven against the REAL omp (talking to a
 * fake model server) and the Antigravity test stub standing in for `agy`
 * (nothing here ever starts the real agy or sends it a prompt).
 *
 * Covers the move itself (omp -> Antigravity -> omp, one thread, the way back
 * resuming its own session with only what was said since), the failure rules
 * (nothing half-made, nothing sent twice), a switch that is noted but never
 * settled, and what automation does with an old id of a chat that moved.
 * Needs omp; skipped without it.
 */
const ompBin = ompTestPackageBin();
const skip = ompTestPackageSkip();
const root = mkdtempSync(path.join(os.tmpdir(), "cody-switch-"));
const agentDir = path.join(root, "agent");
const cwd = path.join(root, "work");
const wireFile = path.join(root, "wire.jsonl");
const argvFile = path.join(root, "argv.log");
mkdirSync(agentDir, { recursive: true });
mkdirSync(cwd, { recursive: true });

const MODELS_YML = (port) => `providers:
  mock:
    baseUrl: http://127.0.0.1:${port}
    api: anthropic-messages
    apiKey: placeholder-not-a-real-key
    models:
      - id: claude-opus-5-5
        name: Mock Opus
        reasoning: true
        contextWindow: 1000000
        maxTokens: 32000
        input:
          - text
      - id: claude-opus-5-6
        name: Mock Opus Two
        reasoning: true
        contextWindow: 1000000
        maxTokens: 32000
        input:
          - text
`;
const CONFIG_YML = `advisor:
  enabled: false
modelRoles:
  default: mock/claude-opus-5-5
`;

const saved = Object.fromEntries(
  ["PI_CODING_AGENT_DIR", "CODY_OMP_BIN", "CODY_SCRATCH_ROOT", "HOME", "PI_CONFIG_FILES", "OMP_PROFILE", "PI_PROFILE", "CODY_HARNESS", "CODY_AGY_BIN", "CODY_SECONDARY_ENGINES", "ACP_STUB_RECORD", "ACP_STUB_AUTH_REQUIRED"]
    .map((key) => [key, process.env[key]]),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.CODY_SCRATCH_ROOT = path.join(root, "scratch");
process.env.HOME = root;
process.env.PI_CONFIG_FILES = "";
process.env.CODY_HARNESS = "omp";
delete process.env.OMP_PROFILE;
delete process.env.PI_PROFILE;
delete process.env.CODY_SECONDARY_ENGINES;
delete process.env.ACP_STUB_AUTH_REQUIRED;
process.env.ACP_STUB_RECORD = wireFile;
if (ompBin) process.env.CODY_OMP_BIN = ompBin;

const stub = path.resolve(import.meta.dirname, "../harness/acp-agent-stub.mjs");
const fakeAgy = path.join(root, "agy");
writeFileSync(fakeAgy, `#!/bin/sh\necho "$@" >> '${argvFile}'\nexec '${process.execPath}' '${stub}' "$@"\n`);
chmodSync(fakeAgy, 0o755);
process.env.CODY_AGY_BIN = fakeAgy;

let mock = null;
test.before(async () => {
  if (skip) return;
  mock = await startAnthropicMock();
  writeFileSync(path.join(agentDir, "models.yml"), MODELS_YML(mock.port));
  writeFileSync(path.join(agentDir, "config.yml"), CONFIG_YML);
});
test.after(async () => {
  await mock?.close();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const lazy = {};
async function mods() {
  if (lazy.ready) return lazy;
  const engineSelect = await jiti.import("../harness/session-engine.ts");
  const engineBin = await jiti.import("../harness/engine-bin.ts");
  engineBin.invalidateEngineBinCache?.();
  engineSelect.invalidatePerChatEngines();
  Object.assign(lazy, {
    ready: true,
    store: await jiti.import("./store.ts"),
    switchMod: await jiti.import("./switch.ts"),
    messages: await jiti.import("./messages.ts"),
    rpc: await jiti.import("../rpc-manager.ts"),
    engineSelect,
    engineSessions: await jiti.import("../harness/engine-sessions.ts"),
    sessionsRoute: await jiti.import("../../app/api/sessions/route.ts"),
    sessionRoute: await jiti.import("../../app/api/sessions/[id]/route.ts"),
    archiveRoute: await jiti.import("../../app/api/sessions/[id]/archive/route.ts"),
    exportRoute: await jiti.import("../../app/api/sessions/[id]/export/route.ts"),
    chatDelivery: await jiti.import("../chat-messages/delivery.ts"),
    chatRegistry: await jiti.import("../chat-messages/registry.ts"),
    scheduledDelivery: await jiti.import("../scheduled/delivery.ts"),
  });
  return lazy;
}

const wire = () => (existsSync(wireFile) ? readFileSync(wireFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const prompts = () => wire().filter((frame) => frame.method === "session/prompt");
const promptText = (frame) => (frame.params?.prompt ?? []).filter((block) => block.type === "text").map((block) => block.text).join("");
const promptResources = (frame) => (frame.params?.prompt ?? []).filter((block) => block.type === "resource").map((block) => block.resource?.text ?? "");

async function waitFor(check, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const textOf = (message) => {
  const content = message?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((block) => block?.type === "text").map((block) => block.text).join("\n") : "";
};

/** An omp chat with one finished turn: the "chat so far" a switch carries. */
async function startOmpChat(question) {
  const { rpc, messages } = await mods();
  const { session, realSessionId } = await rpc.startRpcSession(`__t__${Math.random().toString(36).slice(2)}`, "", cwd);
  await session.send({ type: "prompt", message: question, clientMessageId: `seed-${realSessionId}` });
  await waitFor(async () => (await messages.readSessionMessages(realSessionId)).messages.some((message) => message.role === "assistant"), `first answer of ${question}`);
  await waitFor(() => session.isRunning() === false, "the first turn to end");
  return { session, id: realSessionId };
}

const agy = { engine: "antigravity", modelId: "gemini-flash", modelName: "Gemini Flash" };
const ompTarget = { engine: "omp", provider: "mock", modelId: "claude-opus-5-6", modelName: "Mock Opus Two" };
const carryOn = (clientMessageId, message = "Carry on where we left off.") => ({ type: "prompt", message, clientMessageId });
const getSession = async (id) => {
  const { sessionRoute } = await mods();
  const response = await sessionRoute.GET(new Request(`http://x/api/sessions/${id}`), { params: Promise.resolve({ id }) });
  return (await response.json()).context;
};
const rowText = (message) => (message.role === "custom" ? `[${textOf(message)}]` : `${message.role}:${textOf(message)}`);

test("omp -> Antigravity -> omp is one chat: resumes its own omp session with only what was said since", { skip, timeout: 240_000 }, async () => {
  const m = await mods();
  assert.ok(m.engineSelect.perChatEngines().some((adapter) => adapter.id === "antigravity"), "the stub counts as an installed Antigravity");
  mock.setReply(() => [{ type: "text", text: "MARINARA" }]);
  const first = await startOmpChat("first question about tomatoes");
  mock.setReply(null);

  // omp -> Antigravity
  const toAgy = await m.switchMod.switchAndSend({ fromId: first.id, target: agy, command: carryOn("c-1"), actor: null });
  assert.equal(toAgy.engine.id, "antigravity");
  assert.equal(toAgy.resumed, false);
  const agySession = toAgy.sessionId;
  assert.notEqual(agySession, first.id);
  assert.match(readFileSync(argvFile, "utf8"), /^acp$/m, "argv is exactly `agy acp`");
  const delivered = prompts();
  assert.equal(delivered.length, 1);
  assert.equal(promptText(delivered[0]), "Carry on where we left off.", "the person's text goes through unchanged");
  assert.ok(promptResources(delivered[0]).join("\n").includes("MARINARA"), "the earlier chat rides along as an attached file");
  const thread = m.store.getThreadOf(first.id);
  assert.deepEqual(thread.segments.map((segment) => [segment.sessionId, segment.engine]), [[first.id, "omp"], [agySession, "antigravity"]]);
  assert.equal(m.store.listPendingSwitches().length, 0, "the note is cleared once the move is recorded");

  // One row everywhere, following the current session.
  const list = await (await m.sessionsRoute.GET(new Request("http://x/api/sessions"))).json();
  const rows = (list.sessions ?? list).filter((row) => row.id === first.id || row.id === agySession);
  assert.deepEqual(rows.map((row) => row.id), [agySession], "one row: the current session");
  assert.deepEqual(rows[0].standsInFor, [first.id]);
  assert.equal(m.engineSelect.isInteractiveOnlySession(first.id), true, "the old id of a chat now on Antigravity takes only typed messages");
  assert.equal(m.engineSelect.isInteractiveOnlySession(agySession), true);

  // The same transcript from either id: earlier messages, the divider, the new ones.
  await waitFor(async () => (await getSession(agySession)).messages?.some((message) => textOf(message).includes("Hello world")), "the Antigravity answer");
  await waitFor(() => m.rpc.getRpcSession(agySession)?.isRunning() === false, "the Antigravity turn to end");
  const stitched = (await getSession(agySession)).messages.map(rowText);
  assert.equal(stitched[0], "user:first question about tomatoes");
  assert.equal(stitched[2], "[Continued on Antigravity · Gemini Flash]");
  assert.equal(stitched[3], "user:Carry on where we left off.");

  // Held messages and scheduled ones follow the chat's current session.
  const held = m.chatRegistry.createChatMessage({ fromSessionId: "someone", fromTitle: "Other chat", toSessionId: first.id, urgency: "after_turn", preview: "hi" });
  await m.chatDelivery.sendChatMessage(held, "hello from another chat");
  assert.equal(held.state, "failed", "addressed to the omp session, but the chat is on Antigravity now");
  assert.match(held.error, /Antigravity/);
  await assert.rejects(
    m.scheduledDelivery.deliverScheduledMessage({ id: "s1", sessionId: first.id, message: "later", attempts: 0, deliveryNo: 0, createdAt: Date.now() }),
    (error) => error.name === "ScheduledDeliveryError" && error.retryable === false,
  );

  // Antigravity -> omp: its own omp session again, told only what happened since it left.
  mock.requests.length = 0;
  const back = await m.switchMod.switchAndSend({ fromId: agySession, target: ompTarget, command: carryOn("c-2", "and back to omp"), actor: null });
  assert.equal(back.resumed, true);
  assert.equal(back.sessionId, first.id, "the same omp session");
  const lead = await waitFor(() => mock.requests.map((request) => JSON.stringify(request.body)).find((body) => body.includes("and back to omp")), "omp's answer to the way back");
  const seedFile = /(\/[^\s"']+cody-handoffs\/[^\s"']+\.md)/.exec(lead)?.[1];
  assert.ok(seedFile, "a lead line names the attached file");
  const seed = readFileSync(seedFile, "utf8");
  assert.ok(seed.includes("Carry on where we left off.") && seed.includes("Hello world"), "what happened on Antigravity is attached");
  assert.ok(!seed.includes("MARINARA"), "omp already has the earlier part: only the new part is attached");
  assert.equal(m.store.currentSegmentId(agySession), first.id);
  assert.equal(m.engineSelect.isInteractiveOnlySession(first.id), false);

  await waitFor(async () => (await getSession(first.id)).messages?.some((message) => textOf(message).includes("and back to omp")), "the transcript after the way back");
  const full = (await getSession(first.id)).messages.map(rowText);
  const sequence = full.filter((row) => row.startsWith("[") || row.startsWith("user:"));
  assert.deepEqual(sequence.map((row) => row.replace(/^\[Continued on .*Mock Opus Two\]$/, "[back on omp]")), [
    "user:first question about tomatoes",
    "[Continued on Antigravity · Gemini Flash]",
    "user:Carry on where we left off.",
    "[back on omp]",
    "user:and back to omp",
  ], "each message sits under the stretch it was said in");

  // Now that the chat is back on omp, a message held for the old Antigravity id reaches it.
  const reach = m.chatRegistry.createChatMessage({ fromSessionId: "someone", fromTitle: "Other chat", toSessionId: agySession, urgency: "after_turn", preview: "hi" });
  await m.chatDelivery.sendChatMessage(reach, "hello again");
  assert.equal(reach.state, "accepted", reach.error);
  assert.equal(reach.deliveredTo, first.id);

  // Export is the whole chat.
  const exported = await (await m.exportRoute.GET(new Request(`http://x/api/sessions/${first.id}/export`), { params: Promise.resolve({ id: first.id }) })).text();
  assert.ok(exported.includes("first question about tomatoes") && exported.includes("Hello world") && exported.includes("and back to omp"), "every stretch is in the export");

  // Archive is refused whole while a stretch lives in an engine's own store; the chat is untouched.
  const archive = await m.archiveRoute.POST(new Request(`http://x/api/sessions/${first.id}/archive`, { method: "POST" }), { params: Promise.resolve({ id: first.id }) });
  assert.equal(archive.status, 409);
  const archived = await archive.json();
  assert.equal(archived.code, "session_not_archivable");
  assert.match(archived.error, /Antigravity/);
  assert.ok(m.store.getThreadOf(first.id));

  // Delete removes every stretch and the record.
  const removed = await m.sessionRoute.DELETE(new Request(`http://x/api/sessions/${first.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: first.id }) });
  assert.equal(removed.status, 200);
  assert.equal(m.store.getThreadOf(first.id), null);
  assert.equal(m.engineSessions.getEngineSession(agySession), null, "the Antigravity stretch is gone too");
  assert.equal(await m.messages.sessionExists(first.id), false);
});

test("a switch that fails leaves the chat where it was, and a retry sends exactly once", { skip, timeout: 240_000 }, async () => {
  const m = await mods();
  const chat = await startOmpChat("question for the failure case");
  const promptsBefore = prompts().length;
  const rowsBefore = m.engineSessions.listEngineSessions("antigravity").length;

  // The new engine cannot start work: nothing is made, nothing recorded.
  process.env.ACP_STUB_AUTH_REQUIRED = "1";
  await assert.rejects(m.switchMod.switchAndSend({ fromId: chat.id, target: agy, command: carryOn("c-fail"), actor: null }));
  delete process.env.ACP_STUB_AUTH_REQUIRED;
  assert.equal(m.store.getThreadOf(chat.id), null);
  assert.equal(m.store.listPendingSwitches().length, 0);
  assert.equal(prompts().length, promptsBefore, "no prompt reached the engine");
  assert.equal(m.engineSessions.listEngineSessions("antigravity").length, rowsBefore, "no half-made engine session");
  assert.equal(m.engineSelect.isInteractiveOnlySession(chat.id), false);

  // A write that fails BEFORE the send stops the send.
  const threadsPath = m.store.getThreadsPath();
  rmSync(threadsPath, { force: true });
  m.store.clearThreadsCache();
  mkdirSync(threadsPath);
  try {
    await assert.rejects(m.switchMod.switchAndSend({ fromId: chat.id, target: agy, command: carryOn("c-nowrite"), actor: null }));
  } finally {
    rmSync(threadsPath, { recursive: true, force: true });
  }
  m.store.clearThreadsCache();
  assert.equal(prompts().length, promptsBefore, "the note could not be written, so nothing was sent");
  assert.equal(m.store.getThreadOf(chat.id), null);

  // The same send again, and a twin racing it: one delivery.
  const [one, two] = await Promise.all([
    m.switchMod.switchAndSend({ fromId: chat.id, target: agy, command: carryOn("c-fail"), actor: null }),
    m.switchMod.switchAndSend({ fromId: chat.id, target: agy, command: carryOn("c-fail"), actor: null }),
  ]);
  assert.equal(one.sessionId, two.sessionId);
  assert.equal(prompts().length, promptsBefore + 1, "sent exactly once");

  // Asked again after it worked: answered, not sent.
  const again = await m.switchMod.switchAndSend({ fromId: chat.id, target: agy, command: carryOn("c-fail"), actor: null });
  assert.equal(again.repeat, true);
  assert.equal(again.sessionId, one.sessionId);
  assert.equal(prompts().length, promptsBefore + 1);

  // An old id is told where the chat is now.
  await assert.rejects(
    m.switchMod.switchAndSend({ fromId: chat.id, target: ompTarget, command: carryOn("c-stale"), actor: null }),
    (error) => error.code === "session_moved" && error.extra.movedTo === one.sessionId,
  );
  await m.rpc.getRpcSession(one.sessionId)?.destroyAndWait?.("test over");
  await chat.session.destroyAndWait?.("test over");
});

test("a switch that was noted but never settled is finished when its message arrived, and dropped when it did not", { skip, timeout: 240_000 }, async () => {
  const m = await mods();
  const from = await startOmpChat("question for the noted case");
  const arrived = await startOmpChat("the message that did arrive");
  const long = 200_000;
  const when = Date.now() - long;
  // Delivered: the target holds a message newer than the note.
  m.store.beginSwitch({ fromId: from.id, fromEngine: "omp", title: "Noted", to: { sessionId: arrived.id, engine: "omp", model: "Mock Opus", clientMessageId: "n-1" }, at: when }, { fresh: true, engineMode: false });
  // Not delivered: the target session holds nothing.
  const ghost = "00000000-0000-7000-8000-0000000000ff";
  m.store.beginSwitch({ fromId: arrived.id, fromEngine: "omp", title: "Ghost", to: { sessionId: ghost, engine: "omp", model: "Mock Opus", clientMessageId: "n-2" }, at: when }, { fresh: true, engineMode: false });
  assert.equal(m.store.listPendingSwitches().length, 2);
  assert.equal(m.store.getThreadOf(from.id), null, "a note moves nothing by itself");
  assert.equal(await m.switchMod.settlePendingSwitches(Date.now() - long), 0, "a note younger than the settle window is left alone");
  assert.equal(await m.switchMod.settlePendingSwitches(), 2);
  assert.equal(m.store.listPendingSwitches().length, 0);
  assert.equal(m.store.currentSegmentId(from.id), arrived.id, "the delivered switch is finished");
  assert.equal(m.store.getThreadOf(arrived.id).segments.length, 2);
  await arrived.session.destroyAndWait?.("test over");
  await from.session.destroyAndWait?.("test over");
});
