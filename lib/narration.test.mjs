import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * What the agent writes to the person between two steps, as Anthropic returned it to a real omp 19.8.15 in each of
 * its thinking displays (lib/fixtures/omp-19.8.15-narration.json: one short run per display, signatures removed).
 */
const recorded = JSON.parse(readFileSync(new URL("./fixtures/omp-19.8.15-narration.json", import.meta.url), "utf8"));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { normalizeToolCalls } = await jiti.import("./normalize.ts");
const { entryToUiMessage, buildSessionContext } = await jiti.import("./session-reader.ts");
const { assistantReplyText } = await jiti.import("./reply-question.ts");

const kinds = (message) => message.content.map((block) => block.type);

test("a text the provider returned as thinking is text for every reader, in the same place", () => {
  const raw = recorded.default[1];
  assert.deepEqual(kinds(raw), ["thinking", "thinking", "toolCall"], "as recorded");
  const words = raw.content[1].thinking;
  assert.match(words, /^The command's sum of 304 matched my own count/);

  const live = normalizeToolCalls(raw);
  assert.deepEqual(kinds(live), ["thinking", "text", "toolCall"]);
  assert.deepEqual(live.content[1], { type: "text", text: words });
  assert.equal(raw.content[1].type, "thinking", "the engine's own message is not changed");

  // After a reload: the thinking waits for a click, the text does not.
  const entries = [
    { type: "message", id: "u1", parentId: null, message: { role: "user", content: "go" } },
    { type: "message", id: "a1", parentId: "u1", message: raw },
  ];
  const [, reloaded] = buildSessionContext(entries, undefined, { deferThinking: true, deferOversizedBlocks: true }).messages;
  assert.equal(reloaded.content[0].deferred, true);
  assert.deepEqual(reloaded.content[1], { type: "text", text: words });

  // What a notification, the plan keeper and the "did it ask something" check read.
  assert.equal(assistantReplyText({ type: "message_end", message: raw }), words);
});

test("a text of a thousand characters in front of a tool call arrives whole", () => {
  const words = "Yes, put the tablet down. ".repeat(40);
  const entry = { type: "message", id: "a1", parentId: null, message: { role: "assistant", content: [{ type: "thinking", thinking: words, narration: true }, { type: "toolCall", id: "c", name: "bash", arguments: {} }] } };
  assert.equal(entryToUiMessage(entry, { deferThinking: true, deferOversizedBlocks: true }).content[0].text, words);
});

test("why a chat never runs with titles or omitted thinking: the same text is gone there", () => {
  assert.match(recorded.updates[1].content[1].thinking, /^The command's sum of 304 matches/);
  assert.equal(recorded.updates[1].content[1].narration, true);
  assert.equal(recorded.titles[1].content[1].thinking, "Confirming the count and listing the struck numbers for review\n");
  assert.equal(recorded.omitted[1].content[1].thinking, "");
});
