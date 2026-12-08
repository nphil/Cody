import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { helperCallOf, rowToMessage } = await jiti.import("./antigravity-helpers.ts");

const FIXTURE = fileURLToPath(new URL("../fixtures/antigravity-helpers/child-transcript.jsonl", import.meta.url));
const rows = readFileSync(FIXTURE, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const roster = [{ id: "c1", agent: "research", description: "BLE Auditor", status: "completed" }];

test("a helper's log rows become Cody messages with each result paired to its call, in order", () => {
  const state = { waiting: [], idle: false };
  const messages = rows.slice(0, 4).map((row) => rowToMessage(row, state, "agy")?.message);
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "toolResult", "toolResult"]);
  const calls = messages[1].content.filter((block) => block.type === "toolCall");
  assert.equal(calls.length, 2);
  assert.deepEqual(messages.slice(2).map((m) => m.toolCallId), calls.map((c) => c.toolCallId));
  assert.deepEqual(messages.slice(2).map((m) => m.toolName), calls.map((c) => c.toolName));
  // agy writes each argument as a JSON-encoded string; the call's input is the decoded value.
  assert.ok(calls.some((c) => Object.values(c.input).some((v) => typeof v === "string" && !v.startsWith('"'))));
  assert.equal(state.waiting.length, 0);
  assert.equal(state.idle, false);
});

test("a helper is idle only after a closing answer with no tool calls, and an ERROR row is an error result", () => {
  const state = { waiting: [], idle: false };
  rowToMessage(rows[1], state, "agy");
  rowToMessage({ ...rows[2], status: "ERROR" }, state, "agy");
  const failed = rowToMessage({ ...rows[2], status: "ERROR" }, state, "agy").message;
  assert.equal(failed.isError, true);
  assert.equal(state.idle, false);
  rowToMessage(rows.at(-1), state, "agy");
  assert.equal(state.idle, true);
  rowToMessage({ ...rows[0], step_index: 9 }, state, "agy");
  assert.equal(state.idle, false, "a new message to an idle helper makes it work again");
  assert.equal(rowToMessage({ type: "CHECKPOINT", status: "DONE", content: "x" }, state, "agy"), null);
});

test("the parent's helper tool calls are recognised from their recorded inputs and described when the engine says nothing", () => {
  const spawn = helperCallOf({ name: "invoke_subagent", rawInput: { Prompt: "audit", Role: "BLE Auditor", TypeName: "research" } });
  assert.deepEqual(spawn.spawn, { agent: "research", description: "BLE Auditor", task: "audit" });
  assert.match(spawn.result([]), /Started helper BLE Auditor \(research\)/);
  assert.equal(helperCallOf({ name: "read_file", rawInput: { Path: "/x" } }), null);
  const list = helperCallOf({ name: "manage_subagents", rawInput: { Action: "list" } });
  assert.equal(list.spawn, undefined);
  assert.equal(list.result(roster), "BLE Auditor (research): idle");
  assert.equal(list.result([]), "No helpers.");
  assert.equal(helperCallOf({ name: "manage_subagents", rawInput: { Action: "kill", ConversationIds: ["c1"] } }).result(roster), "Stopped: BLE Auditor (research).");
  assert.equal(helperCallOf({ name: "send_message", rawInput: { Message: "hi", Recipient: "c1" } }).result(roster), "Message sent to BLE Auditor (research).");
});
