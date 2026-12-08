import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * A chat on a turn-based ACP engine (Claude Code, Codex, Antigravity), seen the
 * way the sidebar sees it: the running set pushed over SSE, and the list the
 * sidebar refetches when that set says the list changed. The real session
 * runs against the stub agent; nothing between the two is faked.
 */
const root = mkdtempSync(join(tmpdir(), "cody-engine-running-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const agentDir = join(root, "agent");
mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.CODY_SCRATCH_ROOT = join(root, "scratch");
process.env.CODY_ACCOUNTS_DIR = join(root, "accounts");
process.env.CODY_HARNESS = "claude";
delete process.env.CODY_PASSWORD;
delete process.env.OMP_WEB_PASSWORD;
delete process.env.CODY_REQUIRE_ACCOUNTS;
writeFileSync(join(agentDir, "cody-engine.json"), JSON.stringify({ version: 1, activeEngine: "claude", onboarded: true, updatedAt: new Date().toISOString() }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { startRpcSession, subscribeRunningSessions, getRunningRpcSessionIds } = await jiti.import("./rpc-manager.ts");
const { claudeHarness } = await jiti.import("./harness/claude.ts");
const { AcpEngineSession } = await jiti.import("./harness/acp-session.ts");
const engineSessions = await jiti.import("./harness/engine-sessions.ts");
const sessionsRoute = await jiti.import("../app/api/sessions/route.ts");

const STUB = fileURLToPath(new URL("./harness/acp-agent-stub.mjs", import.meta.url));
const spec = { id: "claude", name: "Claude Code", binaryPath: process.execPath, args: [STUB], env: { ACP_STUB_DELAY_MS: "250" }, setupHint: "" };

const listSessions = async () => (await (await sessionsRoute.GET(new Request("http://cody.test/api/sessions"))).json());

test("a chat on an ACP engine is in the running set while its turn runs and out of it once the turn ends, and the list it refetches has the chat on top", async () => {
  const realCreateSession = claudeHarness.createSession;
  claudeHarness.createSession = (options) => new AcpEngineSession(spec, options);
  const frames = [];
  const unsubscribe = subscribeRunningSessions((update) => frames.push(update));
  const { session, realSessionId } = await startRpcSession("__new__running", "", root, undefined, false, "");
  try {
    // An older chat that was active more recently than this one began.
    engineSessions.upsertEngineSession("older-chat", { engine: "claude", cwd: root, title: "older", updatedAt: "2025-06-01T00:00:00.000Z" });
    engineSessions.upsertEngineSession(realSessionId, { engine: "claude", cwd: root, updatedAt: "2025-01-01T00:00:00.000Z" });
    assert.deepEqual((await listSessions()).sessions.map((entry) => entry.id), ["older-chat", realSessionId]);

    const ended = new Promise((resolve) => session.onEvent((event) => event.type === "agent_end" && resolve()));
    frames.length = 0;
    await session.send({ type: "prompt", message: "hi" });

    // What the sidebar is told when the turn starts: this chat is running, and the list changed.
    const started = frames.find((frame) => frame.refreshSessionList);
    assert.ok(started, "the sidebar was told to refetch when the turn started");
    assert.ok(started.ids.includes(realSessionId), `the running set at agent_start lists the chat: ${JSON.stringify(started.ids)}`);
    assert.deepEqual(started.sessions.map((entry) => entry.id), [realSessionId]);
    assert.ok(getRunningRpcSessionIds().includes(realSessionId));

    await ended;
    // ...and when it ends: not running any more, and the list changed again.
    const finished = frames.filter((frame) => frame.refreshSessionList).at(-1);
    assert.notEqual(finished, started, "a second refetch signal arrived at the end of the turn");
    assert.ok(!finished.ids.includes(realSessionId), `the running set at agent_end no longer lists the chat: ${JSON.stringify(finished.ids)}`);
    assert.deepEqual(finished.sessions, []);
    assert.ok(!getRunningRpcSessionIds().includes(realSessionId));

    // The refetched list puts the chat that just spoke above the older one, and agrees on what runs.
    const body = await listSessions();
    assert.deepEqual(body.sessions.map((entry) => entry.id), [realSessionId, "older-chat"]);
    assert.deepEqual(body.runningSessionIds, []);
  } finally {
    unsubscribe();
    claudeHarness.createSession = realCreateSession;
    await session.destroyAndWait();
  }
});

test("a chat the server started has no page: a browser tool call is refused until a page attaches, and the server's own watching never counts as one", async () => {
  const realCreateSession = claudeHarness.createSession;
  claudeHarness.createSession = (options) => new AcpEngineSession(spec, options);
  const { session } = await startRpcSession("__new__no-page", "", root, undefined, false, "");
  try {
    const refused = await session.callBrowserTool("open_url", { url: "http://127.0.0.1:1/" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /No Cody window is open/);

    const frames = [];
    const detach = session.onEvent((event) => event.type === "host_tool_call" && frames.push(event));
    const answered = session.callBrowserTool("notify", { message: "hi" });
    assert.equal(frames.length, 1, "with a page attached the call reaches it");
    await session.send({ type: "host_tool_result", id: frames[0].id, isError: false, result: { content: [{ type: "text", text: "Notification shown" }] } });
    assert.deepEqual(await answered, { content: [{ type: "text", text: "Notification shown" }] });
    detach();
  } finally {
    claudeHarness.createSession = realCreateSession;
    await session.destroyAndWait();
  }
});
