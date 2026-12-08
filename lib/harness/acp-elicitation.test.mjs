import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Chat bookkeeping lands in the agent dir; keep it private (see acp-session.test.mjs).
const agentDir = mkdtempSync(join(tmpdir(), "cody-acp-elicit-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AcpEngineSession } = await jiti.import("./acp-session.ts");
const { elicitationCard, elicitationContent } = await jiti.import("./acp-elicitation.ts");
const { parseHtmlForm } = await jiti.import("../ask-form-parse.ts");
const { simpleChoice } = await jiti.import("../ask-form-view.ts");
const { answerOfferForUiRequest } = await jiti.import("../notifications/compose.ts");

const STUB = fileURLToPath(new URL("./acp-agent-stub.mjs", import.meta.url));

const COLOR_SCHEMA = {
  type: "object",
  properties: { color: { type: "string", title: "Colour", enum: ["red", "blue"] } },
  required: ["color"],
};
const BIG_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", title: "Your name", minLength: 2, default: "Ada" },
    age: { type: "integer", title: "Age", minimum: 0, maximum: 120 },
    ratio: { type: "number", title: "Ratio" },
    subscribe: { type: "boolean", title: "Subscribe", default: true },
    size: { type: "string", title: "Size", oneOf: [{ const: "s", title: "Small" }, { const: "l", title: "Large" }] },
    tags: { type: "array", title: "Tags", items: { type: "string", enum: ["a", "b", "c"] }, minItems: 1 },
  },
  required: ["name", "age"],
};

function spec(env, elicitation = true) {
  return { id: "stubengine", name: "StubEngine", binaryPath: process.execPath, args: [STUB], env, setupHint: "", ...(elicitation ? { elicitation: true } : {}) };
}

async function withSession(env, body, elicitation = true) {
  const dir = mkdtempSync(join(tmpdir(), "cody-acp-elicit-cwd-"));
  const session = new AcpEngineSession(spec(env, elicitation), { cwd: dir, sessionId: `acp-elicit-${randomUUID()}` });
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

const askEnv = (requestedSchema, extra = {}) => ({ ACP_STUB_ELICIT: JSON.stringify({ message: "Pick one", requestedSchema }), ...extra });
const agentSaid = (events) => events.find((e) => e.type === "message_end" && e.message?.role === "assistant")?.content[0].text ?? "";

test("a schema becomes a card the existing form reader understands, field for field", () => {
  const card = elicitationCard("Tell me about <you> & yours", BIG_SCHEMA);
  const form = parseHtmlForm(card.html);
  const byName = Object.fromEntries(form.fields.map((field) => [field.name, field]));
  assert.deepEqual(Object.keys(byName), ["name", "age", "ratio", "subscribe", "size", "tags"]);
  assert.equal(byName.name.type, "text");
  assert.equal(byName.name.required, true);
  assert.equal(byName.name.minLength, 2);
  assert.equal(byName.age.type, "number");
  assert.equal(byName.age.max, 120);
  assert.equal(byName.ratio.required, false);
  assert.equal(byName.size.kind, "choice");
  assert.deepEqual(byName.size.options.map((o) => o.value), ["s", "l"]);
  assert.equal(byName.tags.multi, true);
  // Typed text in the message is shown as text, never as markup.
  assert.ok(!card.html.includes("<you>"));
  assert.match(card.html, /&lt;you&gt; &amp; yours/);
});

test("the card's answer comes back as typed content", () => {
  const card = elicitationCard("q", BIG_SCHEMA);
  const content = elicitationContent(card, { name: "Bo", age: "42", ratio: 0.5, size: "l", tags: ["a", "c", "zzz"] });
  // The checkbox left out means false; a choice the schema never offered is dropped; the number is a number.
  assert.deepEqual(content, { name: "Bo", age: 42, ratio: 0.5, subscribe: false, size: "l", tags: ["a", "c"] });
  assert.deepEqual(elicitationContent(card, { name: "Bo", age: 3, subscribe: "true" }).subscribe, true);
  // An optional field left empty is simply absent, as the agent's schema allows.
  assert.ok(!("ratio" in elicitationContent(card, { name: "Bo", age: 3, ratio: "" })));
});

test("a schema the card cannot answer faithfully is not rendered", () => {
  assert.equal(elicitationCard("q", { type: "object", properties: {} }), null);
  assert.equal(elicitationCard("q", { type: "object", properties: { x: { type: "object" } } }), null);
  assert.equal(elicitationCard("q", { type: "object", properties: { a: { type: "string" }, x: { type: "string", enum: [1, 2] } } }), null);
  assert.equal(elicitationCard("q", undefined), null);
});

test("the agent's question reaches the page as a form card and the answer is the reply", async () => {
  await withSession(askEnv(COLOR_SCHEMA), async (session, events) => {
    await session.send({ type: "prompt", message: "go" });
    const ask = await waitFor(() => events.find((e) => e.type === "extension_ui_request" && e.method === "form"), "the card");
    assert.match(ask.html, /Pick one/);
    assert.equal(session.hasPendingInput(), true);
    assert.equal(session.getPendingUiRequest(ask.id), ask);
    // A blocked turn is still a running turn, so "waiting for you" can show.
    assert.equal((await session.send({ type: "get_state" })).isPromptRunning, true);

    const answer = await session.send({ type: "extension_ui_response", id: ask.id, data: { color: "blue" } });
    assert.deepEqual(answer, { answered: true });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    assert.deepEqual(JSON.parse(agentSaid(events).replace(/^elicitation:/, "")), { action: "accept", content: { color: "blue" } });

    // Taken down on every page, and nothing is left behind.
    assert.ok(events.some((e) => e.type === "extension_ui_request" && e.method === "cancel" && e.targetId === ask.id));
    assert.equal(session.hasPendingInput(), false);
    assert.equal(session.getPendingUiRequest(ask.id), null);
    // A second tap is a stale click, reported rather than thrown.
    assert.deepEqual(await session.send({ type: "extension_ui_response", id: ask.id, data: { color: "red" } }), { answered: false });
  });
});

test("dismissing the card declines the question", async () => {
  await withSession(askEnv(COLOR_SCHEMA), async (session, events) => {
    await session.send({ type: "prompt", message: "go" });
    const ask = await waitFor(() => events.find((e) => e.type === "extension_ui_request" && e.method === "form"), "the card");
    await session.send({ type: "extension_ui_response", id: ask.id, cancelled: true });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    assert.deepEqual(JSON.parse(agentSaid(events).replace(/^elicitation:/, "")), { action: "decline" });
  });
});

test("aborting cancels the open question, and no prompt is ever sent for it", async () => {
  const record = join(agentDir, `record-${randomUUID()}.jsonl`);
  await withSession(askEnv(COLOR_SCHEMA, { ACP_STUB_RECORD: record }), async (session, events) => {
    await session.send({ type: "prompt", message: "go" });
    const ask = await waitFor(() => events.find((e) => e.type === "extension_ui_request" && e.method === "form"), "the card");
    await session.send({ type: "abort" });
    await waitFor(() => events.find((e) => e.type === "extension_ui_request" && e.method === "cancel" && e.targetId === ask.id), "the card taken down");
    assert.equal(session.hasPendingInput(), false);
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    assert.deepEqual(JSON.parse(agentSaid(events).replace(/^elicitation:/, "")), { action: "cancel" });
  });
  const { readFileSync } = await import("node:fs");
  const prompts = readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((line) => line.method === "session/prompt");
  assert.equal(prompts.length, 1, "only the person's own prompt reached the agent");
});

test("a question raised before any page attaches is found by the stream and by state", async () => {
  await withSession(askEnv(COLOR_SCHEMA), async (session, events) => {
    await session.send({ type: "prompt", message: "go" });
    const ask = await waitFor(() => events.find((e) => e.type === "extension_ui_request" && e.method === "form"), "the card");
    const late = [];
    session.onEvent((event) => late.push(event));
    assert.deepEqual(late.map((e) => e.id), [ask.id]);
    // A page that reads state before (or instead of) the stream finds the same open question there.
    const open = (await session.send({ type: "get_state" })).pendingUiRequests;
    assert.deepEqual(open.map((e) => [e.id, e.method]), [[ask.id, "form"]]);
    assert.equal(open[0].html, ask.html);
    await session.send({ type: "extension_ui_response", id: ask.id, data: { color: "red" } });
    assert.deepEqual((await session.send({ type: "get_state" })).pendingUiRequests, []);
  });
});

test("a form it cannot show is declined with a notice, never shown short", async () => {
  await withSession(askEnv({ type: "object", properties: { x: { type: "object" } } }), async (session, events) => {
    await session.send({ type: "prompt", message: "go" });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    assert.ok(!events.some((e) => e.type === "extension_ui_request"));
    assert.match(events.find((e) => e.type === "notice").message, /cannot show/);
    assert.deepEqual(JSON.parse(agentSaid(events).replace(/^elicitation:/, "")), { action: "decline" });
  });
});

test("the capability is advertised only for an engine that opts in", async () => {
  await withSession(askEnv(COLOR_SCHEMA), async (session, events) => {
    await session.send({ type: "prompt", message: "go" });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    assert.equal(agentSaid(events), 'elicitation:"unadvertised"');
    assert.ok(!events.some((e) => e.type === "extension_ui_request"));
  }, false);
});

test("a lone single pick is offered as buttons on a notification; a bigger form is not", async () => {
  const single = elicitationCard("Pick one", COLOR_SCHEMA);
  assert.deepEqual(simpleChoice(parseHtmlForm(single.html))?.options.map((o) => o.value), ["red", "blue"]);
  const offer = answerOfferForUiRequest({ type: "extension_ui_request", id: "elicit-1", method: "form", html: single.html });
  assert.deepEqual(offer?.choices.map((c) => c.answer), [{ data: { color: "red" } }, { data: { color: "blue" } }]);
  const many = elicitationCard("q", BIG_SCHEMA);
  assert.equal(answerOfferForUiRequest({ type: "extension_ui_request", id: "elicit-2", method: "form", html: many.html }), null);
});
