import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

/** What a chat hears of its worker jobs besides their results (lib/workers/chat-notes.ts), and how its page reads it. */

const home = mkdtempSync(join(tmpdir(), "cody-chat-notes-"));
process.env.PI_CODING_AGENT_DIR = home;
process.env.CODY_ACCOUNTS_DIR = join(home, "accounts");
after(() => rmSync(home, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { lateJobsFrame, startLateJobs, tellMainAgent } = await jiti.import("./chat-notes.ts");
const { pageBoard } = await jiti.import("./page-board.ts");
const { lateTime, readLateJobs } = await jiti.import("./late-jobs.ts");

function chat(sessionId, running = true) {
  const session = { sessionId, frames: [], sent: [], isAlive: () => true, isRunning: () => running, announce: (frame) => session.frames.push(frame), send: async (command) => void session.sent.push(command) };
  (globalThis.__ompSessions ??= new Map()).set(sessionId, session);
  return session;
}

const open = (id, sessionId, agent) => {
  const ticket = pageBoard().open({ id, sessionId, agent, what: "Rescue test", usualMs: null, stop() {}, output: () => "" });
  ticket.place("w1");
  ticket.running();
  return ticket;
};

test("a chat's pages hear of its late jobs, of no other chat's, only when something changes, and when it is over", () => {
  const [one, two] = [chat("one"), chat("two")];
  startLateJobs();
  startLateJobs();
  const ticket = open("j-1", "one", "RescueRead");
  const other = open("j-2", "two", null);
  assert.deepEqual([one.frames.length, two.frames.length], [0, 0], "a job in its usual time is no news");
  const quietSince = Date.now() - 40 * 60_000;
  ticket.late({ usualMs: 600_000, quietSince });
  ticket.late({ usualMs: 600_000, quietSince: quietSince + 3 });
  assert.equal(one.frames.length, 1);
  assert.deepEqual(one.frames[0].jobs.map(({ agent, what, usualMs }) => ({ agent, what, usualMs })), [{ agent: "RescueRead", what: "Rescue test", usualMs: 600_000 }]);
  assert.deepEqual(lateJobsFrame("one").jobs, one.frames[0].jobs, "a page that attaches meanwhile gets the same");
  assert.deepEqual(lateJobsFrame("two").jobs, []);
  ticket.end("ok");
  other.end("ok");
  assert.deepEqual(one.frames.at(-1).jobs, []);
  assert.equal(one.frames.length, 2);
  assert.equal(two.frames.length, 0);
});

test("the page shows times by its own clock, and drops what it cannot read", () => {
  const frame = { type: "cody_late_jobs", now: 1_000_000, jobs: [{ id: "j", agent: "A", what: "Test", startedAt: 400_000, quietSince: 700_000, usualMs: null }, { id: 3 }, null] };
  assert.deepEqual(readLateJobs(frame, 5_000_000), [{ id: "j", agent: "A", what: "Test", startedAt: 4_400_000, quietSince: 4_700_000, usualMs: null }]);
  assert.deepEqual(readLateJobs({ type: "cody_late_jobs" }, 1), []);
  assert.deepEqual([20_000, 110_000, 12 * 60_000, 70 * 60_000].map(lateTime), ["<1m", "2m", "12m", "1h 10m"]);
});

test("the main agent is told about its helper's job while it works, and never woken for it", async () => {
  const busy = chat("busy");
  const resting = chat("resting", false);
  await tellMainAgent("busy", "RescueRead", "This job has run for 1 h. Is it stuck?");
  await tellMainAgent("resting", "RescueRead", "x");
  await tellMainAgent("nobody", "RescueRead", "x");
  assert.equal(busy.sent.length, 1);
  const { type, message, streamingBehavior } = busy.sent[0];
  assert.deepEqual([type, streamingBehavior], ["prompt", "steer"]);
  for (const part of ["not from the user", "`RescueRead`", "Is it stuck?", "agent://RescueRead"]) assert.ok(message.includes(part), message);
  assert.equal(resting.sent.length, 0);
});
