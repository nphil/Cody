import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The session index lands in the agent dir; keep it private (see acp-session.test.mjs).
const agentDir = mkdtempSync(join(tmpdir(), "cody-browser-calls-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
// The bridge launch needs Cody's internal origin; tests set their own (as
// server-host-tools.test.mjs does) instead of inheriting a chat's environment.
process.env.CODY_INTERNAL_DISPLAY_ORIGIN = "http://127.0.0.1:1";
process.env.CODY_INTERNAL_DISPLAY_SECRET = "test-secret";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { BrowserHostCalls, noBrowserWindowText } = await jiti.import("./browser-host-calls.ts");
const { AcpEngineSession } = await jiti.import("./harness/acp-session.ts");
const { BROWSER_HOST_TOOLS } = await jiti.import("./browser-host-tools.ts");
const { createDisplayMcpLaunch } = await jiti.import("./display/engine-tools.ts");

const STUB = fileURLToPath(new URL("./harness/acp-agent-stub.mjs", import.meta.url));

function broker({ viewer = true } = {}) {
  const events = [];
  // No chat to push about, as in the Side Bar: `notify` has only the page (the push is lib/notifications/agent-notice.test.mjs).
  const calls = new BrowserHostCalls({ hasViewer: () => viewer, emit: (event) => events.push(event), chat: () => null });
  return { calls, events };
}

test("a call reaches the page and the page's answer comes back as a tool result", async () => {
  const { calls, events } = broker();
  const result = calls.request("open_url", { url: "http://localhost:3000" });
  const [frame] = events;
  assert.equal(frame.type, "host_tool_call");
  assert.equal(frame.toolName, "open_url");
  assert.deepEqual(frame.arguments, { url: "http://localhost:3000" });
  assert.equal(calls.answer({ id: frame.id, result: { content: [{ type: "text", text: "Opened http://localhost:3000" }] } }), true);
  assert.deepEqual(await result, { content: [{ type: "text", text: "Opened http://localhost:3000" }] });
  // A second answer for the same call has nothing to settle.
  assert.equal(calls.answer({ id: frame.id, result: {} }), false);
});

test("notify is handed to the page without waiting for it, and the page's late answer settles nothing else", async () => {
  const { calls, events } = broker();
  assert.deepEqual(await calls.request("notify", { title: "Ready" }), { content: [{ type: "text", text: "Handed to the open Cody page." }] });
  assert.deepEqual(events.map((event) => [event.type, event.toolName, event.arguments]), [["host_tool_call", "notify", { title: "Ready" }]]);
  assert.equal(calls.answer({ id: events[0].id, result: {} }), true, "the page's answer is taken, so no engine is sent one for a call it never made");
});

test("a failed answer stays a failure for the agent", async () => {
  const { calls, events } = broker();
  const result = calls.request("open_file", { path: "" });
  calls.answer({ id: events[0].id, isError: true, result: { content: [{ type: "text", text: "No path provided" }] } });
  assert.deepEqual(await result, { content: [{ type: "text", text: "No path provided" }], isError: true });
});

test("with no page attached a call is refused at once and nothing is emitted", async () => {
  const { calls, events } = broker({ viewer: false });
  const result = await calls.request("notify", { title: "Done" });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, noBrowserWindowText("notify"));
  assert.deepEqual(events, []);
});

test("an agent that gives up on a call takes it back from the page", async () => {
  const { calls, events } = broker();
  const abort = new AbortController();
  const result = calls.request("open_url", { url: "http://localhost:1" }, abort.signal);
  abort.abort();
  assert.equal((await result).isError, true);
  assert.deepEqual(events.map((event) => event.type), ["host_tool_call", "host_tool_cancel"]);
  assert.equal(events[1].targetId, events[0].id);
  // A page that answers late is told no one is waiting.
  assert.equal(calls.answer({ id: events[0].id, result: {} }), false);
});

test("a frame an engine sends is answered through the engine's own settle, and a vanished page rejects it", () => {
  const { calls } = broker();
  const settled = [];
  calls.dispatch({ type: "host_tool_call", id: "omp-1", toolName: "notify" }, (frame) => settled.push(frame));
  calls.dispatch({ type: "host_tool_call", id: "omp-2", toolName: "open_file" }, (frame) => settled.push(frame));
  assert.equal(calls.answer({ id: "omp-1", result: { content: [] }, isError: false }), true);
  calls.rejectAll("The web UI disconnected");
  assert.deepEqual(settled.map((frame) => [frame.id, frame.isError === true]), [["omp-1", false], ["omp-2", true]]);
  assert.equal(settled[1].result.content[0].text, "The web UI disconnected");
});

test("every ACP engine is offered the browser tools through the bridge, next to the server tools", () => {
  const offered = JSON.parse(createDisplayMcpLaunch("chat-1").serverTools).map((tool) => tool.name);
  for (const tool of BROWSER_HOST_TOOLS) assert.ok(offered.includes(tool.name), `${tool.name} is missing from the bridge`);
  assert.ok(offered.includes("preview_screenshot"), "the server tools are still offered");
});

// --------------------------------------------------------------------------
// The same round trip through a real ACP session driven by the stub engine.
// --------------------------------------------------------------------------

async function withAcpSession(body) {
  const dir = mkdtempSync(join(tmpdir(), "cody-browser-calls-"));
  const session = new AcpEngineSession(
    { id: "stubengine", name: "StubEngine", binaryPath: process.execPath, args: [STUB], env: {}, setupHint: "" },
    { cwd: dir, sessionId: `browser-calls-${randomUUID()}` },
  );
  try {
    await session.waitUntilReady();
    return await body(session);
  } finally {
    await session.destroyAndWait();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an ACP chat's call reaches the attached page and the page answers through the chat's own command", async () => {
  await withAcpSession(async (session) => {
    const events = [];
    session.onEvent((event) => events.push(event));
    const result = session.callBrowserTool("open_url", { url: "https://example.com/a" });
    const frame = events.find((event) => event.type === "host_tool_call");
    assert.equal(frame.toolName, "open_url");
    assert.deepEqual(frame.arguments, { url: "https://example.com/a" });
    // The answer is not a prompt: it is the page's reply, delivered on the command channel.
    assert.equal(await session.send({ type: "host_tool_result", id: frame.id, result: { content: [{ type: "text", text: "Opened https://example.com/a" }] } }), null);
    assert.deepEqual(await result, { content: [{ type: "text", text: "Opened https://example.com/a" }] });
  });
});

test("an ACP chat with only a server-side observer has no page, so the call is refused", async () => {
  await withAcpSession(async (session) => {
    const seen = [];
    session.observeEvents((event) => seen.push(event));
    const result = await session.callBrowserTool("open_url", { url: "https://example.com" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /No Cody window is open/);
    assert.deepEqual(seen.filter((event) => event.type === "host_tool_call"), []);
  });
});

test("the last page leaving, and the chat closing, release a call the agent is waiting on", async () => {
  await withAcpSession(async (session) => {
    const events = [];
    const detach = session.onEvent((event) => events.push(event));
    const result = session.callBrowserTool("open_file", { path: "a.ts" });
    detach();
    const gone = await result;
    assert.equal(gone.isError, true);
    assert.match(gone.content[0].text, /disconnected/);
  });
});
