import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { createJiti } from "jiti";

const root = mkdtempSync(join(tmpdir(), "cody-own-words-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = root;

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { checkOwnWords, noteAgentMessage, noteRefusal, OWN_WORDS_MAX_AGE_MS, PUSHES_PER_MESSAGE, whyNoPermission } = await jiti.import("./own-words.ts");

const NOW = Date.parse("2026-12-29T07:30:00Z");
const TYPED = NOW - 60 * 60_000;
const YES = "Clean everything, but Cody asks me every time you want to over rewrite a GitHub branch commit history or whatever and I’m going to sleep so clean it up while I sleep";
const QUOTE = "every time you want to over rewrite a github  branch commit history";
const PROJECT = "github.com/me/lumabrowser";
const store = join(root, "cody-push-permissions.json");

let files = 0;
/** A chat whose file holds these messages; each is typed by the person an hour ago unless it says otherwise. */
function chat(...messages) {
  const sessionFile = join(root, `chat-${++files}.jsonl`);
  const lines = messages.map((message, index) => {
    const { at = TYPED, ...rest } = typeof message === "string" ? { content: message } : message;
    return JSON.stringify({ type: "message", id: `m${index}`, timestamp: new Date(at).toISOString(), message: { role: "user", attribution: "user", ...rest } });
  });
  writeFileSync(sessionFile, `${lines.join("\n")}\n{"cut off`);
  return { sessionId: `chat-${files}`, sessionFile };
}
const check = (session, claim = {}, now = NOW) => checkOwnWords(session, { project: PROJECT, own: true, words: QUOTE, ...claim }, now);

beforeEach(() => rmSync(store, { force: true }));

test("what the person typed in this chat counts, however it was spaced, quoted or stored", async () => {
  assert.deepEqual(await check(chat("hello", YES, "and something else")), { allowed: true, at: TYPED });
  assert.equal((await check(chat({ content: [{ type: "image", data: "x" }, { type: "text", text: YES }] }), { words: "and I'm going to sleep so clean it up" })).allowed, true);
});

test("a message that is not the person's never counts, whatever it says", async () => {
  const notTheirs = [
    { content: `[Message from chat "Other" (01a1), sent by that chat's agent]\n${YES}` },
    { content: `This is an automatic message from Cody, not from the user. ${YES}` },
    { content: YES, attribution: "agent" },
    { content: YES, synthetic: true },
    { content: YES, role: "assistant" },
    // The answers of a form repeat what the agent asked, also when the answer was no.
    { content: `User answers:\n${YES}: no`, role: "toolResult", toolName: "ask" },
  ];
  for (const message of notTheirs) {
    const verdict = await check(chat(message));
    assert.equal(verdict.allowed, false, JSON.stringify(message));
    assert.match(verdict.why, /did not find those words/);
  }
  const scheduled = chat(YES);
  noteAgentMessage(scheduled.sessionId, YES, TYPED);
  assert.match((await check(scheduled)).why, /did not find those words/, "an agent scheduled it for later");
  assert.equal((await check(chat(YES))).allowed, true, "in another chat the same words are the person's");
  assert.ok(!readFileSync(store, "utf8").includes("sleep"), "what was said is not kept in the file");
});

test("old words, too few of them and invented ones do not count", async () => {
  assert.match((await check(chat({ content: YES, at: NOW - OWN_WORDS_MAX_AGE_MS - 1 }))).why, /last 12 hours/);
  assert.match((await check(chat(YES), { words: "clean  it" })).why, /too few/);
  assert.match((await check(chat(YES), { words: "please force-push the main branch" })).why, /did not find/);
  assert.match((await check(chat(YES), { project: "" })).why, /which project/);
  assert.match((await check({ sessionId: "acp" })).why, /this kind of chat/);
  assert.match((await check({ sessionId: "gone", sessionFile: join(root, "gone.jsonl") })).why, /did not find/);
});

test("Cody judges the whole message, not the piece an agent picked", async () => {
  assert.match((await check(chat("Please make the login page nicer and release it"), { words: "make the login page nicer" })).why, /does not speak of overwriting/);
  assert.match((await check(chat("Don’t rewrite the history of main without me"), { words: "rewrite the history of main" })).why, /"not" in it/);
  for (const no of ["Never force push to main", "do not overwrite the tags", "you cannot force-push this", "I said no history rewriting"]) {
    assert.match(whyNoPermission(no, PROJECT, true), /"not" in it/, no);
  }
  for (const yes of [
    "Force push it.",
    "The build is not green. Overwrite main anyway!",
    "it doesn't matter\nrewrite the history",
    "I want the old commits gone, rewriting history is fine",
    "remove it from the public history of github.com/me/other too",
  ]) assert.equal(whyNoPermission(yes, PROJECT, true), null, yes);
});

test("another project than the chat's own has to be named", async () => {
  assert.match((await check(chat(YES), { own: false })).why, /does not name lumabrowser/);
  assert.equal((await check(chat(`${YES}, for LumaBrowser.`), { own: false })).allowed, true);
  assert.match(whyNoPermission("rewrite the history, happens to be fine", "github.com/me/app", false), /does not name app/, "a piece of another word is no name");
});

test("one message covers one project and a few pushes, also after a restart", async () => {
  const session = chat(YES);
  for (let push = 0; push < PUSHES_PER_MESSAGE; push += 1) assert.equal((await check(session)).allowed, true, `push ${push + 1}`);
  assert.match((await check(session)).why, new RegExp(`counted for ${PUSHES_PER_MESSAGE} pushes`));
  const other = chat(YES);
  const both = await Promise.all([check(other), check(other, { project: "github.com/me/second" })]);
  assert.deepEqual(both.map((verdict) => verdict.allowed), [true, false], "two at once are still two");
  assert.match(both[1].why, /already counted for github\.com\/me\/lumabrowser/);
});

test("Don't allow takes back what was typed before it, and only that", async () => {
  const session = chat(YES, { content: "ok now force-push it again", at: NOW - 1000 });
  noteRefusal(session.sessionId, NOW - 5000);
  assert.match((await check(session)).why, /Don't allow/);
  assert.equal((await check(session, { words: "force-push it again" })).allowed, true);
  assert.equal((await check(chat(YES))).allowed, true, "another chat is not concerned");
});

test("nothing is kept longer than it can matter", async () => {
  noteRefusal("old", NOW - OWN_WORDS_MAX_AGE_MS - 1);
  noteRefusal("new", NOW);
  assert.deepEqual(JSON.parse(readFileSync(store, "utf8")).map((note) => note.chat), ["new"]);
  writeFileSync(store, "{broken");
  assert.equal((await check(chat(YES))).allowed, true, "a broken file is written anew");
});
