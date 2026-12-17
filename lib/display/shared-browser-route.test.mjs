import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { createJiti } from "jiti";

/**
 * shared_browser for helper agents, driven through the REAL /api/internal/display
 * route and the real omp extension (lib/omp/extensions/cody-shared-browser.ts):
 * a helper holds its chat's scratch-folder token, and the call must open the
 * PARENT chat's shared browser, refuse what the main chat's call is refused,
 * and speak for no chat that is not live. Only Chromium is stubbed.
 */
const root = mkdtempSync(join(tmpdir(), "cody-shared-browser-route-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.CODY_ACCOUNTS_DIR = join(root, "accounts");
process.env.CODY_SCRATCH_ROOT = join(root, "scratch");
process.env.CODY_INTERNAL_DISPLAY_SECRET = randomBytes(32).toString("base64url");
process.env.CODY_INTERNAL_DISPLAY_ORIGIN = "http://127.0.0.1:30178";
process.env.CODY_OMP_BIN = join(root, "no-such-omp");
delete process.env.CODY_PASSWORD;
delete process.env.OMP_WEB_PASSWORD;
delete process.env.CODY_REQUIRE_ACCOUNTS;

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const route = await jiti.import("../../app/api/internal/display/route.ts");
const { sharedBrowserEnv } = await jiti.import("./shared-browser-access.ts");
const { issueDisplayCapability, verifyDisplayCapability } = await jiti.import("./capability.ts");
const { RasterWebProvider, providerState } = await jiti.import("./provider.ts");
const { getLatestDisplayRequest, resetDisplayBusForTests } = await jiti.import("./bus.ts");
const { parseDisplayRequestInput } = await jiti.import("./validation.ts");
const { createSharedBrowser, OMP_SCREENSHOT_NOTE } = await jiti.import("../omp/extensions/cody-shared-browser.ts");

// Chromium is the one thing not run: the provider reports itself started and hands out a fixed DevTools endpoint.
const ENDPOINT = "http://127.0.0.1:41337";
const started = [];
RasterWebProvider.prototype.ensureStarted = async function ensureStarted() {
  started.push(this.requestId);
};
RasterWebProvider.prototype.cdpEndpoint = () => ENDPOINT;

const PARENT = "chat-parent";
const OTHER = "chat-other";
const PARENT_SCRATCH = join(root, "scratch", "abcdef012345");
const OTHER_SCRATCH = join(root, "scratch", "0123456789ab");

/** A live chat as the routes find it: registered by session id, running its engine in a scratch folder. */
function liveChat(sessionId, scratchDir) {
  (globalThis.__ompSessions ??= new Map()).set(sessionId, { sessionId, cwd: root, scratchDir, isAlive: () => true, isRunning: () => false });
}

/** The route as omp's own fetch would reach it. */
const routeFetch = (url, init) => route.POST(new Request(url, init));

/** The tool an agent of the chat running in `scratchDir` is offered, wired to the real route: a helper inherits the main chat's environment. */
function agentTool(scratchDir) {
  const tools = [];
  createSharedBrowser({ env: sharedBrowserEnv(scratchDir), fetch: routeFetch })({
    registerTool: (tool) => tools.push(tool),
    getActiveTools: () => ["read", "bash"],
    setActiveTools: async () => {},
    on: () => {},
  });
  assert.equal(tools.length, 1);
  return tools[0];
}

const post = (token, body) =>
  route.POST(new Request("http://cody.test/api/internal/display", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }));

beforeEach(() => {
  providerState().providers.clear();
  resetDisplayBusForTests();
  started.length = 0;
  globalThis.__ompSessions?.clear();
  liveChat(PARENT, PARENT_SCRATCH);
  liveChat(OTHER, OTHER_SCRATCH);
});

test("a helper's call opens its PARENT chat's shared browser and returns the same answer the host tool gave, ending in the omp screenshot note", async () => {
  const result = await agentTool(PARENT_SCRATCH).execute("call-1", { url: "http://127.0.0.1:3000/app", title: "Demo" }, undefined);
  assert.equal(result.isError, undefined);
  const [{ text }] = result.content;
  assert.equal(
    text,
    [
      "Shared browser is open at http://127.0.0.1:3000/app and streaming to the user's Preview panel — they can see it and take the mouse at any time.",
      `Attach your browser automation to this CDP endpoint and drive the tab that is already open: ${ENDPOINT}`,
      "Opening a second tab is fine — the user sees whatever that browser shows.",
    ].join(" ") + `\n${OMP_SCREENSHOT_NOTE}`,
  );
  // The browser lives under the chat's own session id, streamed (never auto), and nothing was published under the scratch identity.
  const providers = providerState().providers;
  assert.deepEqual([...providers.keys()], [PARENT]);
  const provider = providers.get(PARENT);
  assert.ok(provider instanceof RasterWebProvider);
  const request = getLatestDisplayRequest(PARENT);
  assert.equal(provider.requestId, request.id);
  assert.equal(request.requestedMode, "stream");
  assert.equal(request.source.url, "http://127.0.0.1:3000/app");
  assert.equal(request.title, "Demo");
  assert.deepEqual(started, [request.id]);
});

test("the ACP bridge's call (a real session id, shared: true) gets the server's own words, and the omp extension adds only its screenshot note to them", async () => {
  const acp = await post(issueDisplayCapability(PARENT), { url: "http://127.0.0.1:3000", shared: true });
  assert.equal(acp.status, 200);
  const answer = await acp.json();
  assert.equal(answer.endpoint, ENDPOINT);
  assert.equal(answer.url, "http://127.0.0.1:3000/");
  assert.equal(answer.requestId, getLatestDisplayRequest(PARENT).id);
  const omp = await agentTool(PARENT_SCRATCH).execute("call-1", { url: "http://127.0.0.1:3000" }, undefined);
  assert.equal(omp.content[0].text, `${answer.text}\n${OMP_SCREENSHOT_NOTE}`);
});

test("a helper speaks for its own chat only: the chat comes from the token, never from the body", async () => {
  const token = sharedBrowserEnv(PARENT_SCRATCH).CODY_SHARED_BROWSER_TOKEN;
  const forged = await post(token, { url: "http://127.0.0.1:3000", shared: true, sessionId: OTHER, sid: OTHER });
  assert.equal(forged.status, 200);
  assert.deepEqual([...providerState().providers.keys()], [PARENT]);
  assert.equal(getLatestDisplayRequest(OTHER), null);

  await agentTool(OTHER_SCRATCH).execute("call-2", { url: "http://127.0.0.1:4000" }, undefined);
  assert.deepEqual([...providerState().providers.keys()].sort(), [OTHER, PARENT].sort());
  assert.equal(getLatestDisplayRequest(PARENT).source.url, "http://127.0.0.1:3000/");
  assert.equal(getLatestDisplayRequest(OTHER).source.url, "http://127.0.0.1:4000/");
});

test("a URL that is not loopback is refused in the same words for a helper, for the ACP bridge and by the validator itself, and starts no browser", async () => {
  let validatorWords = "";
  try {
    parseDisplayRequestInput({ url: "https://example.com" });
  } catch (error) {
    validatorWords = error.message;
  }
  assert.equal(validatorWords, "Preview URL must target localhost or 127.0.0.1");

  const helper = await agentTool(PARENT_SCRATCH).execute("call-1", { url: "https://example.com" }, undefined);
  assert.deepEqual(helper, { content: [{ type: "text", text: validatorWords }], isError: true });
  const acp = await post(issueDisplayCapability(PARENT), { url: "https://example.com", shared: true });
  assert.equal(acp.status, 400);
  assert.deepEqual(await acp.json(), { error: validatorWords });
  assert.equal(providerState().providers.size, 0);
  assert.deepEqual(started, []);
});

test("a chat that is not live gets 'Session not found' and nothing starts; an ordinary session capability is untouched by that lookup", async () => {
  globalThis.__ompSessions.delete(PARENT);
  const helper = await agentTool(PARENT_SCRATCH).execute("call-1", { url: "http://127.0.0.1:3000" }, undefined);
  assert.deepEqual(helper, { content: [{ type: "text", text: "Session not found" }], isError: true });
  const direct = await post(sharedBrowserEnv(PARENT_SCRATCH).CODY_SHARED_BROWSER_TOKEN, { url: "http://127.0.0.1:3000", shared: true });
  assert.equal(direct.status, 404);
  assert.equal(providerState().providers.size, 0);
  assert.deepEqual(started, []);

  // The plain publish and the old ACP path never needed the chat to be in this registry.
  const plain = await post(issueDisplayCapability("history-only-chat"), { url: "http://127.0.0.1:3000" });
  assert.equal(plain.status, 202);
  assert.equal(getLatestDisplayRequest("history-only-chat").source.url, "http://127.0.0.1:3000/");
});

test("an engine in a scratch folder is handed the route and the chat's token, and nothing outside the running server", () => {
  const env = sharedBrowserEnv(PARENT_SCRATCH);
  assert.deepEqual(Object.keys(env).sort(), ["CODY_SHARED_BROWSER_ENDPOINT", "CODY_SHARED_BROWSER_TOKEN"]);
  assert.equal(env.CODY_SHARED_BROWSER_ENDPOINT, "http://127.0.0.1:30178/api/internal/display");
  assert.equal(verifyDisplayCapability(env.CODY_SHARED_BROWSER_TOKEN)?.sid, "scratch:abcdef012345");
  assert.deepEqual(sharedBrowserEnv(join(root, "scratch", "not-hex")), {}, "only a folder named like Cody's own makes an identity");

  const secret = process.env.CODY_INTERNAL_DISPLAY_SECRET;
  delete process.env.CODY_INTERNAL_DISPLAY_SECRET;
  try {
    assert.deepEqual(sharedBrowserEnv(PARENT_SCRATCH), {}, "without the server's secret the extension offers no tool");
  } finally {
    process.env.CODY_INTERNAL_DISPLAY_SECRET = secret;
  }
});
