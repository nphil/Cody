import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const sw = await jiti.import("./useThreadSwitch.ts");

const pick = (over = {}) => ({ engine: "antigravity", modelId: "flash", engineName: "Antigravity", modelName: "Flash", interactiveOnly: true, prefill: "Carry on where we left off.", ...over });

test.beforeEach(() => sw.resetThreadSwitchForTests());

// Behaviour 1: picking creates nothing; cancelling leaves no trace.
test("a pick lives only in the open chat, and cancelling hands back what it pre-filled and leaves nothing", () => {
  sw.beginSwitch("s1", pick());
  assert.equal(sw.getPendingSwitch("s1").modelName, "Flash");
  assert.equal(sw.getPendingSwitch("s2"), null, "another chat is not switching");
  assert.equal(sw.cancelSwitch("s1").prefill, "Carry on where we left off.");
  assert.equal(sw.getPendingSwitch("s1"), null);
  assert.equal(sw.cancelSwitch("s1"), null, "cancelling twice is harmless");
});

test("picking again replaces the pick: one switch per chat", () => {
  sw.beginSwitch("s1", pick());
  sw.beginSwitch("s1", pick({ engine: "claude", engineName: "Claude Code", modelId: "opus", modelName: "Opus" }));
  assert.equal(sw.getPendingSwitch("s1").engine, "claude");
});

// Behaviour 4: the send owns the pick from the moment it leaves the composer.
test("a send takes the pick; the chat is marked in flight until the answer settles it", () => {
  sw.beginSwitch("s1", pick());
  const taken = sw.consumeSwitch("s1");
  assert.equal(taken.engine, "antigravity");
  assert.equal(sw.getPendingSwitch("s1"), null, "the composer no longer shows it");
  assert.equal(sw.isSwitchInFlight("s1"), true);
  sw.settleSwitch("s1");
  assert.equal(sw.isSwitchInFlight("s1"), false);
  assert.equal(sw.consumeSwitch("s1"), null, "nothing to take twice");
  assert.equal(sw.isSwitchInFlight("s1"), false);
});

