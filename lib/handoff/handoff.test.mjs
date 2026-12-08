import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * A handoff is a readable copy of a chat. These pin what the copy contains
 * (text and one-line tool calls, no thinking), the size cap (start + most
 * recent, never the middle) and the two prompt shapes.
 * The agent dir is redirected before anything imports it.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cody-handoff-"));
const saved = Object.fromEntries(["PI_CODING_AGENT_DIR", "CODY_SCRATCH_ROOT", "HOME", "PI_CONFIG_FILES", "OMP_PROFILE", "PI_PROFILE", "CODY_HARNESS"].map((key) => [key, process.env[key]]));
const agentDir = path.join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.CODY_SCRATCH_ROOT = path.join(root, "scratch");
process.env.HOME = root;
process.env.PI_CONFIG_FILES = "";
delete process.env.OMP_PROFILE;
delete process.env.PI_PROFILE;
delete process.env.CODY_HARNESS;

test.after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const handoff = await jiti.import("./index.ts");
const store = await jiti.import("./store.ts");

const textUser = (text, extra = []) => ({ role: "user", content: [{ type: "text", text }, ...extra], timestamp: 1 });
const textAssistant = (content) => ({ role: "assistant", provider: "test", model: "m", content, timestamp: 2 });
const write = (messages, extra = {}) => handoff.writeHandoff({ ownerId: "small", title: "Fix login", intro: "A copy.", messages, incomplete: false, ...extra });

test("a conversation condenses to text and one line per tool call, without thinking or tool output", async () => {
  const seed = write([
    textUser("Please fix the login bug"),
    textAssistant([
      { type: "thinking", thinking: "SECRET REASONING" },
      { type: "text", text: "Looking at it." },
      { type: "toolCall", toolCallId: "t1", toolName: "read", input: { path: "src/login.ts" } },
      { type: "toolCall", toolCallId: "t2", toolName: "bash", input: { command: "npm test\n--silent" } },
    ]),
    { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "TOOL OUTPUT" }], timestamp: 3 },
    textUser("see this", [{ type: "image", data: "AAAA", mimeType: "image/png" }]),
  ]);
  const text = fs.readFileSync(seed.file, "utf8");
  assert.equal(seed.chars, text.length);
  assert.equal(seed.title, "Fix login");
  assert.match(text, /^# Fix login\n\nA copy\./);
  assert.ok(text.indexOf("Please fix the login bug") < text.indexOf("Looking at it."), "in order");
  assert.match(text, /^- ran read: src\/login\.ts$/m);
  assert.match(text, /^- ran bash: npm test --silent$/m);
  assert.match(text, /\[image\]/);
  assert.doesNotMatch(text, /SECRET REASONING/);
  assert.doesNotMatch(text, /TOOL OUTPUT/);
  assert.equal(path.dirname(seed.file), store.handoffDir());
  assert.match(path.basename(seed.file), /^small-.*\.md$/);
  assert.equal(fs.statSync(seed.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(store.handoffDir()).mode & 0o777, 0o700);
});

test("a long conversation keeps its start and its most recent messages and says how many were left out", async () => {
  const messages = [];
  for (let i = 0; i < 40; i += 1) {
    const body = `message-${String(i).padStart(2, "0")} ${"x".repeat(3000)}`;
    messages.push(i % 2 === 0 ? textUser(body) : textAssistant([{ type: "text", text: body }]));
  }
  const seed = write(messages);
  const text = fs.readFileSync(seed.file, "utf8");
  assert.ok(text.length <= handoff.HANDOFF_CHAR_CAP, `${text.length} within the cap`);
  assert.ok(text.length > handoff.HANDOFF_CHAR_CAP * 0.9, "the cap is used, not undershot");
  assert.match(text, /message-00 /, "the start is kept");
  assert.match(text, /message-39 /, "the newest is kept");
  assert.doesNotMatch(text, /message-20 /, "the middle goes");
  const marker = /… (\d+) messages left out …/.exec(text);
  assert.ok(marker, "the gap is marked");
  const kept = (text.match(/message-\d\d /g) ?? []).length;
  assert.equal(Number(marker[1]) + kept, 40, "every message is either kept or counted");
  assert.ok(text.indexOf("message-00 ") < text.indexOf(marker[0]) && text.indexOf(marker[0]) < text.indexOf("message-39 "));
});

test("a conversation that could not be fully read says so", async () => {
  const seed = write([textUser("only this survived")], { incomplete: true });
  assert.match(fs.readFileSync(seed.file, "utf8"), /could not be read/);
});

test("the lead line omp's first message carries is removed from what the transcript shows", async () => {
  const seed = write([textUser("hi")]);
  const lead = handoff.handoffPromptParts(seed, "omp").omp.leadLine;
  assert.equal(handoff.stripHandoffLead(`${lead}\n\nCarry on where we left off.`), "Carry on where we left off.");
  assert.equal(handoff.stripHandoffLead("An ordinary message"), "An ordinary message");
});

test("the prompt parts: omp gets one visible line, any other engine gets the file as a resource", async () => {
  const seed = write([textUser("hi")]);
  assert.deepEqual(handoff.handoffPromptParts(seed, "omp"), {
    omp: { leadLine: `This chat was continued from another engine: read ${seed.file} first, it holds the conversation so far.` },
  });
  const parts = handoff.handoffPromptParts(seed, "antigravity");
  assert.equal(parts.omp, undefined);
  assert.deepEqual(parts.acp.resource, {
    uri: `file://${seed.file}`,
    name: `Earlier chat: ${seed.title}.md`,
    mimeType: "text/markdown",
    text: fs.readFileSync(seed.file, "utf8"),
  });
});

test("pruning removes handoff files older than 14 days and nothing else", async () => {
  const dir = store.handoffDir();
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, "old-2026.md");
  const fresh = path.join(dir, "fresh-2026.md");
  const other = path.join(dir, "notes.txt");
  for (const file of [old, fresh, other]) fs.writeFileSync(file, "12345");
  const now = Date.now();
  const days = (n) => new Date(now - n * 86_400_000);
  fs.utimesSync(old, days(15), days(15));
  fs.utimesSync(other, days(30), days(30));
  fs.utimesSync(fresh, days(13), days(13));

  const result = await store.pruneHandoffFiles(store.HANDOFF_MAX_AGE_MS, now);
  assert.deepEqual(result, { removed: 1, bytes: 5 });
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(other), true, "only .md handoff files are ours to remove");
});
