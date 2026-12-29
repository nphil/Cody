import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createJiti } from "jiti";

process.env.CODY_INTERNAL_DISPLAY_SECRET = randomBytes(32).toString("base64url");
process.env.CODY_INTERNAL_DISPLAY_ORIGIN = "http://127.0.0.1:30178";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { ApprovalBroker, MAX_PENDING_PER_CHAT, parseApprovalInput, replayApprovals } = await jiti.import("./broker.ts");
const { approvalEnv, approvalKeyOf, APPROVAL_SESSION_PREFIX } = await jiti.import("./access.ts");
const { addApproval, liveApprovals, readApprovalCard, removeApproval } = await jiti.import("./card.ts");
const { verifyDisplayCapability } = await jiti.import("../display/capability.ts");
const { workersEnv } = await jiti.import("../workers/access.ts");

// The broker's timer is unref'd (a waiting card must not keep a shutting-down server alive); in the server an open socket holds the loop, here this does.
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

const INPUT = { kind: "force_push", title: "Force-push to origin/main?", detail: "origin main\nOverwrites 3 commits" };
const CHAT = "abcdef012345";

function ask(broker, chat = CHAT, options = {}) {
  const events = [];
  const outcome = broker.request(chat, INPUT, { notify: (event) => events.push(event), ...options });
  return { outcome, events };
}

test("a tap answers the waiting call exactly once and takes the card down", async () => {
  const broker = new ApprovalBroker();
  const { outcome, events } = ask(broker);
  assert.equal(events[0].type, "cody_approval_request");
  const card = events[0].approval;
  assert.deepEqual(broker.pending(CHAT).map((entry) => entry.id), [card.id]);
  assert.equal(broker.answer(CHAT, card.id, true), true);
  assert.deepEqual(await outcome, { approved: true });
  assert.deepEqual(events[1], { type: "cody_approval_resolved", id: card.id });
  assert.equal(broker.answer(CHAT, card.id, false), false, "a second tap finds nothing to answer");
  assert.equal(broker.answer(CHAT, card.id, true), false);
  assert.equal(broker.pending(CHAT).length, 0);
  assert.equal(events.length, 2, "one request frame, one resolved frame");
});

test("a refusal says why, and a tap from another chat answers nothing", async () => {
  const broker = new ApprovalBroker();
  const { outcome, events } = ask(broker);
  const id = events[0].approval.id;
  assert.equal(broker.answer("0123456789ab", id, true), false, "another chat's tap");
  assert.equal(broker.pending(CHAT).length, 1);
  assert.equal(broker.answer(CHAT, id, false), true);
  assert.deepEqual(await outcome, { approved: false, reason: "denied" });
});

test("nobody tapping for the whole window is a refusal, and a late tap is too late", async () => {
  const broker = new ApprovalBroker();
  const { outcome, events } = ask(broker, CHAT, { timeoutMs: 20 });
  assert.deepEqual(await outcome, { approved: false, reason: "timeout" });
  assert.equal(events.at(-1).type, "cody_approval_resolved");
  assert.equal(broker.answer(CHAT, events[0].approval.id, true), false);
  assert.equal(events[0].approval.expiresAt - events[0].approval.createdAt, 20);
});

test("a caller that hangs up takes its card down; one already hung up never shows a card", async () => {
  const broker = new ApprovalBroker();
  const hangup = new AbortController();
  const { outcome, events } = ask(broker, CHAT, { signal: hangup.signal });
  hangup.abort();
  assert.deepEqual(await outcome, { approved: false, reason: "client_gone" });
  assert.equal(broker.pending(CHAT).length, 0);
  assert.equal(events.at(-1).type, "cody_approval_resolved");

  const gone = AbortSignal.abort();
  const late = ask(broker, CHAT, { signal: gone });
  assert.deepEqual(await late.outcome, { approved: false, reason: "client_gone" });
  assert.equal(late.events.some((event) => event.type === "cody_approval_request"), false);
});

test("one chat cannot pile up cards; another chat is unaffected", async () => {
  const broker = new ApprovalBroker();
  const open = Array.from({ length: MAX_PENDING_PER_CHAT }, () => ask(broker));
  assert.deepEqual(await ask(broker).outcome, { approved: false, reason: "too_many" });
  assert.equal(broker.pending(CHAT).length, MAX_PENDING_PER_CHAT);
  const other = ask(broker, "0123456789ab");
  assert.equal(other.events[0].type, "cody_approval_request");
  for (const entry of broker.pending(CHAT)) broker.answer(CHAT, entry.id, false);
  broker.answer("0123456789ab", other.events[0].approval.id, false);
  await Promise.all([...open.map((entry) => entry.outcome), other.outcome]);
});

test("a broken stream never leaves the caller waiting, and a page that attaches later is shown the open card", async () => {
  const broker = new ApprovalBroker();
  const outcome = broker.request(CHAT, INPUT, { notify: () => { throw new Error("no page"); } });
  const [card] = broker.pending(CHAT);
  assert.ok(card, "the card exists although no page took it");
  // replayApprovals reads the process-wide broker; answer through the same one.
  const shared = (await jiti.import("./broker.ts")).approvalBroker;
  const sharedAsk = shared.request(CHAT, INPUT, { notify: () => {} });
  const seen = [];
  replayApprovals(`/tmp/cs/${CHAT}`, (event) => seen.push(event));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].type, "cody_approval_request");
  replayApprovals(null, (event) => seen.push(event));
  replayApprovals("/tmp/cs/0123456789ab", (event) => seen.push(event));
  assert.equal(seen.length, 1, "no scratch folder, or another chat's: nothing");
  shared.answer(CHAT, seen[0].approval.id, true);
  assert.deepEqual(await sharedAsk, { approved: true });
  broker.answer(CHAT, card.id, true);
  assert.deepEqual(await outcome, { approved: true });
});

test("the request body is read strictly and its text clipped", () => {
  assert.deepEqual(parseApprovalInput(INPUT), { input: INPUT });
  assert.ok("error" in parseApprovalInput(null));
  assert.ok("error" in parseApprovalInput({ ...INPUT, kind: "rm_rf" }));
  assert.ok("error" in parseApprovalInput({ ...INPUT, title: "  " }));
  const clipped = parseApprovalInput({ ...INPUT, title: "t".repeat(1000), detail: "d".repeat(9000) });
  assert.equal(clipped.input.title.length, 160);
  assert.equal(clipped.input.detail.length, 1200);
  assert.equal(parseApprovalInput({ kind: "force_push", title: "x" }).input.detail, "");
  assert.deepEqual(parseApprovalInput({ ...INPUT, words: " go on ", project: "h/o/n", own: "yes" }), { input: INPUT, claim: { project: "h/o/n", own: false, words: "go on" } });
  assert.deepEqual(parseApprovalInput({ ...INPUT, words: " ", project: "h/o/n", own: true }), { input: INPUT }, "no words, no claim");
});

test("the token is its own kind: it names the chat's scratch folder and only an approval token passes", () => {
  const env = approvalEnv(`/tmp/cs/${CHAT}`);
  assert.deepEqual(Object.keys(env).sort(), ["CODY_APPROVAL_ENDPOINT", "CODY_APPROVAL_TOKEN"]);
  assert.equal(env.CODY_APPROVAL_ENDPOINT, "http://127.0.0.1:30178/api/internal/approvals");
  const capability = verifyDisplayCapability(env.CODY_APPROVAL_TOKEN);
  assert.equal(capability.sid, `${APPROVAL_SESSION_PREFIX}${CHAT}`);
  assert.equal(approvalKeyOf(capability.sid), CHAT);
  assert.equal(approvalKeyOf(workersEnv(`/tmp/cs/${CHAT}`).CODY_WORKERS_SESSION), null, "a workers token is not an approval token");
  assert.equal(approvalKeyOf("approval:../x"), null);
  assert.equal(approvalKeyOf("chat-1"), null);
  assert.deepEqual(approvalEnv("/tmp/cs/not-hex"), {}, "not one of Cody's scratch folders");
});

test("the page's card list: a replay adds nothing, a resolve removes, an expired card goes", () => {
  const card = readApprovalCard({ id: "a", kind: "force_push", title: "Force-push?", detail: "d", createdAt: 1, expiresAt: 100 });
  assert.deepEqual(card, { id: "a", kind: "force_push", title: "Force-push?", detail: "d", createdAt: 1, expiresAt: 100 });
  for (const bad of [null, "x", {}, { ...card, kind: "other" }, { ...card, id: "" }, { ...card, title: "" }, { ...card, expiresAt: "soon" }]) {
    assert.equal(readApprovalCard(bad), null, JSON.stringify(bad));
  }
  assert.equal(readApprovalCard({ ...card, detail: undefined }).detail, "");

  const one = addApproval([], card);
  assert.equal(addApproval(one, { ...card }), one, "the same array: a replay re-renders nothing");
  const two = addApproval(one, { ...card, id: "b", expiresAt: 500 });
  assert.deepEqual(two.map((entry) => entry.id), ["a", "b"], "oldest first");
  assert.equal(removeApproval(two, "zzz"), two);
  assert.deepEqual(removeApproval(two, "a").map((entry) => entry.id), ["b"]);
  assert.equal(liveApprovals(two, 50), two, "nothing expired: the same array");
  assert.deepEqual(liveApprovals(two, 100).map((entry) => entry.id), ["b"], "a card is gone at its deadline");
});
