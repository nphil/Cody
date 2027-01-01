import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { ompTestPackageBin, ompTestPackageSkip } from "../omp/omp-test-package.mjs";
import { startAnthropicMock, stopDaemonsOf } from "../omp/fixtures/model-controls/rpc-lab.mjs";

/**
 * The agent's `notify` tool: what reaches the phone of the chat's owner, and
 * that the agent is told the truth about it. Through the real settings store
 * and a stand-in ntfy server; at the end with the real omp, in the middle of a
 * run that no Cody page is watching.
 */
const root = mkdtempSync(path.join(tmpdir(), "cody-agent-notice-"));
const agentDir = path.join(root, "agent");
const work = path.join(root, "watch-app");
for (const dir of [agentDir, work]) mkdirSync(dir, { recursive: true });
Object.assign(process.env, { PI_CODING_AGENT_DIR: agentDir, CODY_ACCOUNTS_DIR: path.join(root, "accounts"), CODY_PACKAGE_DIR: fileURLToPath(new URL("../..", import.meta.url)), HOME: root });
for (const name of ["CODY_PASSWORD", "OMP_WEB_PASSWORD", "CODY_REQUIRE_ACCOUNTS"]) delete process.env[name];

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { sendAgentNotice, MAX_NOTICES_PER_HOUR } = await jiti.import("./agent-notice.ts");
const store = await jiti.import("./store.ts");
const presence = await jiti.import("./presence.ts");

/** The phone's server: what it received, and the status it answers. */
const received = [];
let status = 200;
const ntfy = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    received.push({ auth: request.headers.authorization, ...JSON.parse(body) });
    response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(status === 200 ? { id: "m1" } : { error: "forbidden" }));
  });
});
await new Promise((resolve) => ntfy.listen(0, "127.0.0.1", resolve));
after(async () => {
  ntfy.close();
  await stopDaemonsOf(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const configure = (patch = {}) =>
  store.updateNotificationPrefs("__instance", { enabled: true, server: `http://127.0.0.1:${ntfy.address().port}`, topic: "mytopic", token: "tk_secret", codyUrl: "https://cody.test", ...patch });
const chat = (sessionId) => ({ sessionId, sessionFile: "", cwd: "/work/watch-app" });
const describe = () => ({ chatTitle: "Garmin Notch", project: "watch-app" });
const notice = (id, args, shown = false, over = {}) => sendAgentNotice(chat(id), args, shown, { describe, ...over });

test("a message reaches the owner's own topic, says which chat it is from and opens it, and the agent hears that it arrived", async () => {
  configure();
  received.length = 0;
  const outcome = await notice("a", { title: "Ready to\ntest", message: "Version 1.4 is on your watch.\n\n\n\nTry the map." });
  assert.deepEqual(outcome, { text: "Sent to the user's phone.", isError: false });
  assert.deepEqual(received, [{
    auth: "Bearer tk_secret", topic: "mytopic", title: "Ready to test · Garmin Notch", message: "Version 1.4 is on your watch.\n\nTry the map.",
    priority: 4, tags: ["bell", "watch-app"], click: "https://cody.test/?session=a",
  }]);
  await notice("a", { title: "Ready" });
  assert.equal(received[1].message, "Open the chat to see more.", "ntfy would write its own text under an empty message");
});

test("the agent is never told it arrived when it did not, and never learns the topic, address or token", async () => {
  const cases = [
    { what: "refused by the server", before: () => { configure(); status = 403; }, text: /did not accept it/, isError: true, sent: 1 },
    { what: "switched off by the person", before: () => configure({ events: { agentNote: { enabled: false } } }), text: /switched messages from the agent off/, isError: true },
    { what: "no push set up", before: () => configure({ enabled: false, events: { agentNote: { enabled: true } } }), text: /no push notifications set up/, isError: true },
    { what: "looking at the chat", before: () => { configure(); presence.recordPresence("__instance", "b"); }, text: /looking at this chat right now/, isError: false },
    { what: "no title", before: () => configure(), args: { message: "x" }, text: /Give the notification a title/, isError: true },
  ];
  for (const { what, before, text, isError, sent = 0, args = { title: "Ready" } } of cases) {
    status = 200;
    received.length = 0;
    presence.recordPresence("__instance", null);
    before();
    const outcome = await notice("b", args);
    assert.match(outcome.text, text, what);
    assert.equal(outcome.isError, isError, what);
    assert.equal(received.length, sent, what);
    assert.doesNotMatch(outcome.text, /mytopic|tk_secret|127\.0\.0\.1/, what);
  }
  status = 200;
  presence.recordPresence("__instance", null);
  configure({ enabled: false });
  const shown = await notice("b", { title: "Ready" }, true);
  assert.equal(shown.isError, false, "an open page was handed it");
  assert.match(shown.text, /no push notifications set up.*Also handed to the open Cody page\.$/);
  configure();
});

test("one chat rings at most six times an hour; another chat and the next hour are free, and a message that was not sent does not count", async () => {
  configure();
  received.length = 0;
  let now = 1_000_000;
  const clock = { now: () => now };
  presence.recordPresence("__instance", "loop");
  for (let i = 0; i < 10; i += 1) await notice("loop", { title: "Still here" }, false, clock);
  presence.recordPresence("__instance", null);
  for (let i = 0; i < MAX_NOTICES_PER_HOUR; i += 1) assert.equal((await notice("loop", { title: `Ready ${i}` }, false, clock)).isError, false);
  const refused = await notice("loop", { title: "Ready again" }, false, clock);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /already sent 6 notifications in the last hour/);
  assert.equal(received.length, MAX_NOTICES_PER_HOUR);
  assert.equal((await notice("other", { title: "Ready" }, false, clock)).isError, false);
  now += 60 * 60 * 1000;
  assert.equal((await notice("loop", { title: "Ready" }, false, clock)).isError, false);
  assert.equal(globalThis.__codyAgentNoticeTimes.has("other"), false, "a chat with nothing recent is forgotten");
});

test("the real omp: an agent sends one in the middle of a run that no page is watching, and works on with the answer", { skip: ompTestPackageSkip(), timeout: 90_000 }, async () => {
  process.env.CODY_OMP_BIN = ompTestPackageBin();
  configure();
  received.length = 0;
  const mock = await startAnthropicMock();
  writeFileSync(path.join(agentDir, "models.yml"), `providers:\n  mock:\n    baseUrl: http://127.0.0.1:${mock.port}\n    api: anthropic-messages\n    apiKey: placeholder-not-a-real-key\n    models:\n      - id: claude-opus-5-5\n        name: Mock Opus\n        contextWindow: 1000000\n        maxTokens: 32000\n        input:\n          - text\n`);
  writeFileSync(path.join(agentDir, "config.yml"), "advisor:\n  enabled: false\nmodelRoles:\n  default: mock/claude-opus-5-5\n  smol: mock/claude-opus-5-5\n");
  let answer = null;
  mock.setReply((request) => {
    const text = JSON.stringify(request.messages);
    if (!text.includes("BUILD THE APP")) return [{ type: "text", text: "OK" }];
    const last = request.messages.at(-1).content;
    const result = Array.isArray(last) ? last.find((block) => block.type === "tool_result") : null;
    if (!result) return [{ type: "tool_use", id: "toolu_1", name: "bash", input: { command: "notify 'Ready to test' --message 'The app is on your watch.'", i: "Telling the person" } }];
    answer = JSON.stringify(result.content);
    return [{ type: "text", text: "Done." }];
  });
  const { startRpcSession } = await jiti.import("../rpc-manager.ts");
  const { session } = await startRpcSession("__new__notice", "", work);
  try {
    await session.send({ type: "prompt", message: "BUILD THE APP" });
    for (const end = Date.now() + 40_000; answer === null || session.isRunning();) {
      assert.ok(Date.now() < end, `no answer; the chat's state: ${JSON.stringify(session.livePhase())}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.match(answer, /Sent to the user's phone\./);
    const [push] = received.filter((message) => message.title.startsWith("Ready to test"));
    assert.equal(push.message, "The app is on your watch.");
    assert.deepEqual(push.tags, ["bell", "watch-app"]);
    assert.equal(push.click, `https://cody.test/?session=${session.sessionId}`);
  } finally {
    await session.destroyAndWait();
    await mock.close();
  }
});
