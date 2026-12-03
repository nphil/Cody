import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { perChatActions, parsePerChatLine, perChatSearchEntries, runPerChatAction } = await jiti.import("./per-chat-engines.ts");

const row = (patch = {}) => ({ id: "antigravity", name: "Antigravity", installed: false, version: null, signedIn: false, account: null, interactiveOnly: true, tagline: "t", removable: true, loginProviderId: "antigravity", models: [], ...patch });

test("only an admin gets buttons; install and update/remove never show together", () => {
  assert.deepEqual(perChatActions(row(), true), { install: true, update: false, remove: false });
  assert.deepEqual(perChatActions(row({ installed: true }), true), { install: false, update: true, remove: true });
  assert.deepEqual(perChatActions(row({ installed: true }), false), { install: false, update: false, remove: false });
});

test("an npm engine Cody did not install offers Update but no Remove, and search names Claude Code and Codex", () => {
  const claude = row({ id: "claude", name: "Claude Code", installed: true, removable: false, loginProviderId: "claude" });
  assert.deepEqual(perChatActions(claude, true), { install: false, update: true, remove: false });
  const entries = perChatSearchEntries([claude, row({ id: "codex", name: "Codex" })]);
  assert.deepEqual(entries.map((entry) => entry.label), ["Claude Code", "Claude Code sign-in", "Codex"]);
});

test("NDJSON lines: progress, result and error parse; junk is skipped", () => {
  assert.deepEqual(parsePerChatLine('{"type":"progress","line":"downloading"}'), { type: "progress", line: "downloading" });
  assert.deepEqual(parsePerChatLine('{"type":"result","ok":true,"version":"1.5.22"}'), { type: "result", version: "1.5.22" });
  assert.deepEqual(parsePerChatLine('{"type":"error","error":"no network"}'), { type: "error", error: "no network" });
  assert.equal(parsePerChatLine(""), null);
  assert.equal(parsePerChatLine("not json"), null);
});

test("search: nothing when switched off, install row only when not installed, sign-in row once installed", () => {
  assert.deepEqual(perChatSearchEntries([]), []);
  assert.deepEqual(perChatSearchEntries(null), []);
  assert.deepEqual(perChatSearchEntries([row()]).map((entry) => entry.tab), ["system"]);
  const installed = perChatSearchEntries([row({ installed: true, version: "1.5.22", signedIn: true, account: "a@b.c" })]);
  assert.deepEqual(installed.map((entry) => entry.tab), ["system", "providers"]);
  assert.match(installed[1].description, /a@b\.c/);
});

function streamResponse(chunks, init = { status: 200, headers: { "content-type": "application/x-ndjson" } }) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), init);
}

test("runPerChatAction reassembles lines split across chunks and returns the result", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => streamResponse(['{"type":"progress","li', 'ne":"one"}\n{"type":"result","ok":true,"version":"2"}\n']);
  const lines = [];
  const result = await runPerChatAction("antigravity", "install", (line) => lines.push(line));
  assert.deepEqual(lines, ["one"]);
  assert.equal(result.version, "2");
});

test("runPerChatAction throws the server's words for a streamed error and for a plain refusal", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => streamResponse(['{"type":"error","error":"disk full"}\n']);
  await assert.rejects(runPerChatAction("antigravity", "install", () => {}), /disk full/);
  globalThis.fetch = async () => Response.json({ error: "Admin only" }, { status: 403 });
  await assert.rejects(runPerChatAction("antigravity", "install", () => {}), /Admin only/);
  globalThis.fetch = async () => streamResponse(['{"type":"progress","line":"x"}\n']);
  await assert.rejects(runPerChatAction("antigravity", "install", () => {}), /stopped before/);
});
