import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { createJiti } from "jiti";

/**
 * The guard's one-tap question end to end through the REAL routes: the internal long-poll
 * (/api/internal/approvals) and the person's tap (/api/agent/[id]/approval). Only the live chat is faked: a session
 * registered by id, running in a scratch folder, whose event stream the test reads.
 */
const root = mkdtempSync(join(tmpdir(), "cody-approvals-route-"));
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
const internal = await jiti.import("../../app/api/internal/approvals/route.ts");
const tap = await jiti.import("../../app/api/agent/[id]/approval/route.ts");
const { approvalEnv } = await jiti.import("./access.ts");
const { approvalBroker } = await jiti.import("./broker.ts");
const { workersEnv } = await jiti.import("../workers/access.ts");
const { issueDisplayCapability } = await jiti.import("../display/capability.ts");

const MINE = "chat-mine";
const OTHER = "chat-other";
const MINE_SCRATCH = join(root, "scratch", "abcdef012345");
const OTHER_SCRATCH = join(root, "scratch", "0123456789ab");
const BODY = { kind: "force_push", title: "Force-push to origin/main?", detail: "origin main\nOverwrites 3 commits" };

// The broker's timers are unref'd; an open socket keeps the loop alive in the server, this does here.
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

const streams = new Map();
function liveChat(sessionId, scratchDir) {
  const events = [];
  streams.set(sessionId, events);
  (globalThis.__ompSessions ??= new Map()).set(sessionId, { sessionId, cwd: root, scratchDir, isAlive: () => true, isRunning: () => false, announce: (event) => events.push(event) });
}

const ask = (token, body = BODY, init = {}) =>
  internal.POST(new Request("http://cody.test/api/internal/approvals", { method: "POST", headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" }, body: JSON.stringify(body), ...init }));
const answer = (sessionId, body) =>
  tap.POST(new Request(`http://cody.test/api/agent/${sessionId}/approval`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: sessionId }) });
const tokenFor = (scratchDir) => approvalEnv(scratchDir).CODY_APPROVAL_TOKEN;
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(check) {
  for (let i = 0; i < 100 && !check(); i += 1) await tick();
  assert.ok(check(), "condition never held");
}

beforeEach(() => {
  globalThis.__ompSessions?.clear();
  streams.clear();
  liveChat(MINE, MINE_SCRATCH);
  liveChat(OTHER, OTHER_SCRATCH);
});

test("a missing, forged or foreign token is refused before anything is shown", async () => {
  assert.equal((await ask(null)).status, 401);
  assert.equal((await ask("not.a-token")).status, 401);
  const forged = tokenFor(MINE_SCRATCH).replace(/.$/, (c) => (c === "A" ? "B" : "A"));
  assert.equal((await ask(forged)).status, 401);
  assert.equal((await ask(issueDisplayCapability("approval:abcdef012345", -1000))).status, 401, "expired");
  // A valid token of another kind (the workers one speaks for the same chat) cannot raise a card.
  assert.equal((await ask(workersEnv(MINE_SCRATCH).CODY_WORKERS_TOKEN)).status, 403);
  assert.equal((await ask(issueDisplayCapability("approval:../../x"))).status, 403);
  assert.deepEqual(streams.get(MINE), []);
  assert.equal(approvalBroker.pending("abcdef012345").length, 0);
});

test("a bad body is a 400 and a chat that is not running is a plain refusal", async () => {
  const token = tokenFor(MINE_SCRATCH);
  assert.equal((await ask(token, { ...BODY, kind: "delete_everything" })).status, 400);
  assert.equal((await ask(token, { kind: "force_push" })).status, 400);
  const res = await internal.POST(new Request("http://cody.test/x", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{nope" }));
  assert.equal(res.status, 400);
  globalThis.__ompSessions.clear();
  const gone = await ask(token);
  assert.equal(gone.status, 200);
  assert.deepEqual(await gone.json(), { approved: false, reason: "no_chat" });
});

test("a valid token raises one card in ITS chat only, and a tap answers the open call exactly once", async () => {
  const pending = ask(tokenFor(MINE_SCRATCH));
  await until(() => streams.get(MINE).length > 0);
  assert.deepEqual(streams.get(OTHER), [], "the chat comes from the token: the other chat sees nothing");
  const [frame] = streams.get(MINE);
  assert.equal(frame.type, "cody_approval_request");
  assert.equal(frame.approval.title, BODY.title);
  assert.equal(frame.approval.detail, BODY.detail);
  assert.equal(frame.approval.kind, "force_push");

  // Another chat's page cannot answer it, even with the right card id.
  const wrong = await answer(OTHER, { approvalId: frame.approval.id, approved: true });
  assert.deepEqual((await wrong.json()).data, { answered: false });
  assert.equal(approvalBroker.pending("abcdef012345").length, 1, "still waiting");

  const yes = await answer(MINE, { approvalId: frame.approval.id, approved: true });
  assert.deepEqual((await yes.json()).data, { answered: true });
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { approved: true });
  assert.deepEqual(streams.get(MINE).at(-1), { type: "cody_approval_resolved", id: frame.approval.id });

  const again = await answer(MINE, { approvalId: frame.approval.id, approved: false });
  assert.deepEqual((await again.json()).data, { answered: false }, "a second tap changes nothing");
  assert.equal(streams.get(MINE).length, 2, "one request frame, one resolved frame");
});

test("Don't allow answers approved:false with its reason", async () => {
  const pending = ask(tokenFor(MINE_SCRATCH));
  await until(() => streams.get(MINE).length > 0);
  await answer(MINE, { approvalId: streams.get(MINE)[0].approval.id, approved: false });
  assert.deepEqual(await (await pending).json(), { approved: false, reason: "denied" });
});

test("ten minutes without a tap is a refusal, and the card goes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = ask(tokenFor(MINE_SCRATCH));
  await until(() => streams.get(MINE).length > 0);
  t.mock.timers.tick(10 * 60 * 1000 - 1);
  await tick();
  assert.equal(approvalBroker.pending("abcdef012345").length, 1, "still open a moment before");
  t.mock.timers.tick(1);
  assert.deepEqual(await (await pending).json(), { approved: false, reason: "timeout" });
  assert.equal(streams.get(MINE).at(-1).type, "cody_approval_resolved");
  assert.equal(approvalBroker.pending("abcdef012345").length, 0);
});

test("a caller that hangs up takes its card down", async () => {
  const hangup = new AbortController();
  const pending = ask(tokenFor(MINE_SCRATCH), BODY, { signal: hangup.signal });
  await until(() => streams.get(MINE).length > 0);
  hangup.abort();
  assert.deepEqual(await (await pending).json(), { approved: false, reason: "client_gone" });
  assert.equal(approvalBroker.pending("abcdef012345").length, 0);
});

test("with no page attached the card still waits, and the answer route validates its body", async () => {
  // The fake stream records frames whether or not a page listens, like a real chat nobody has open.
  const pending = ask(tokenFor(MINE_SCRATCH));
  await until(() => approvalBroker.pending("abcdef012345").length === 1);
  const [card] = approvalBroker.pending("abcdef012345");
  assert.equal((await answer(MINE, { approved: true })).status, 400);
  assert.equal((await answer(MINE, { approvalId: card.id, approved: "yes" })).status, 400);
  assert.equal(approvalBroker.pending("abcdef012345").length, 1);
  await answer(MINE, { approvalId: card.id, approved: true });
  assert.deepEqual(await (await pending).json(), { approved: true });
});
