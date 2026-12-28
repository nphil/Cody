import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { buildTranscriptUnits } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./transcript-units.ts");

const user = (content) => ({ role: "user", content });
const think = (thinking = "hm") => ({ type: "thinking", thinking });
const say = (text) => ({ type: "text", text });
const call = (id) => ({ type: "toolCall", toolCallId: id, toolName: "bash", input: {} });
/** A message of the agent: with a tool call the run goes on. */
const agent = (...content) => ({ role: "assistant", content, stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop", usage: { output: 9 } });
const result = (id) => ({ role: "toolResult", toolCallId: id, content: [] });

/** The plan in words: what stands in the chat, and what is inside each fold. */
function plan(messages, { live = false, keepWords = true } = {}) {
  const lastAnchor = messages.findLastIndex((message) => message.role === "user");
  const words = (message) => (typeof message.content === "string" ? message.content : message.content.map((block) => block.text || (block.type === "toolCall" ? block.toolCallId : block.thinking ? "(thinking)" : "")).filter(Boolean).join(" "));
  const units = buildTranscriptUnits(messages, lastAnchor, live, keepWords).filter((unit) => messages[unit.idx]?.role !== "toolResult"); // draws nothing by itself
  return units.map((unit) => {
    if (unit.kind === "process") return { fold: unit.steps.map((step) => words(step.message)) };
    return words(unit.kind === "answer" ? unit.message : messages[unit.idx]);
  });
}

test("a finished run shows the question and the answer; everything between folds", () => {
  assert.deepEqual(plan([
    user("Fix it"),
    agent(think(), say("I look first."), call("c1")), result("c1"),
    agent(think(), say("Now the fix."), call("c2")), result("c2"),
    agent(think(), say("Fixed.")),
  ]), ["Fix it", { fold: ["(thinking) I look first. c1", "(thinking) Now the fix. c2", "(thinking)"] }, "Fixed."]);
});

/** What happened on 2026-12-28: a question in the middle of work, answered in front of the next tool call, and asked again. */
const interrupted = [
  user("Test the alarm"),
  agent(say("Testing."), call("c1")), result("c1"),
  user("Can I put the tablet back down"),
  agent(think(), say("Yes, put it down."), call("c2")), result("c2"),
  agent(think(), call("c3")), result("c3"),
  agent(say("Reading the log."), call("c4")), result("c4"),
  user("??????"),
];

test("an answer given in the middle of work stays when the next message comes", () => {
  assert.deepEqual(plan(interrupted), [
    "Test the alarm", "Testing.", { fold: ["c1"] },
    "Can I put the tablet back down", "Yes, put it down.", { fold: ["(thinking) c2", "(thinking) c3", "c4"] }, "Reading the log.",
    "??????",
  ]);
});

test("it also stays when the run ends in an answer later on", () => {
  assert.deepEqual(plan([
    ...interrupted,
    agent(think(), say("You can, sorry."), call("c5")), result("c5"),
    agent(say("Working line."), call("c6")), result("c6"),
    agent(say("All tests passed.")),
  ]).slice(-4), ["??????", "You can, sorry.", { fold: ["(thinking) c5", "Working line. c6"] }, "All tests passed."]);
});

test("nothing folds while the run is on, and groups that are open anyway keep their texts", () => {
  assert.deepEqual(plan(interrupted.slice(0, -1), { live: true }).slice(-4), ["Can I put the tablet back down", "(thinking) Yes, put it down. c2", "(thinking) c3", "Reading the log. c4"]);
  assert.deepEqual(plan(interrupted, { keepWords: false }).slice(2, 4), ["Can I put the tablet back down", { fold: ["(thinking) Yes, put it down. c2", "(thinking) c3", "Reading the log. c4"] }]);
});

test("a run that was stopped shows what was written last", () => {
  assert.deepEqual(plan([
    user("Go"), agent(call("c1")), result("c1"), agent(say("Halfway there."), call("c2")), { ...agent(think()), stopReason: "aborted" },
    user("Why did you stop?"), agent(say("Because you pressed Stop.")),
  ]), ["Go", "Halfway there.", { fold: ["c1", "c2", "(thinking)"] }, "Why did you stop?", "Because you pressed Stop."]);
});

test("a folded message keeps the numbers of its blocks, and its text is not in both places", () => {
  const units = buildTranscriptUnits(interrupted, 10, false, true);
  const step = units.find((unit) => unit.kind === "process" && unit.userIdx === 3).steps[0];
  assert.equal(step.partial, true);
  assert.equal(step.message.content[2].toolCallId, "c2", "its details are asked for by this number");
  assert.equal(JSON.stringify(step.message).includes("put it down"), false);
  assert.equal(interrupted[4].content[1].text, "Yes, put it down.", "the chat's own message is not changed");
});
