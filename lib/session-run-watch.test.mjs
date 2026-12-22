import assert from "node:assert/strict";
import test from "node:test";
import { publishRunningSessions, watchSessionRun } from "./session-run-watch.ts";

test("the open chat hears its own run start and end, and nothing else", () => {
  publishRunningSessions([]);
  let changes = 0;
  const unwatch = watchSessionRun("mine", () => { changes += 1; });
  publishRunningSessions(["other"]);
  assert.equal(changes, 0, "another chat's run is not this one's");
  publishRunningSessions(["other", "mine"]);
  assert.equal(changes, 1, "started elsewhere");
  publishRunningSessions(["mine"]);
  assert.equal(changes, 1, "a repeated snapshot is not a change");
  publishRunningSessions([]);
  assert.equal(changes, 2, "and it ended");
  unwatch();
  publishRunningSessions(["mine"]);
  assert.equal(changes, 2);
});
