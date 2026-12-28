import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The words Cody says when it picks a run up again. The agent reads the
 * prompt and acts on it, the owner reads the push on a phone: both are pinned
 * here, with times in the zone of the person they are for.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { describeCause, describeDuration, noticeBody, recoveryPrompt, serverBackBody } = await jiti.import("./text.ts");
const { nothingCutOff } = await jiti.import("./cut-off.ts");

const ZONE = "America/New_York";
const at = (iso) => Date.parse(iso);
// 2026-10-09 is daylight time in New York: 06:31 UTC is 02:31 EDT.
const STARTED = at("2026-10-09T06:31:00Z");
const RESTARTED = at("2026-10-09T06:51:00Z");

const UPDATE = { kind: "restart", stop: { why: "update", at: at("2026-10-09T08:40:00Z"), from: "0.109.1", to: "0.110.0" }, restartedAt: at("2026-10-09T08:41:00Z"), lastActivityAt: at("2026-10-09T08:39:00Z") };
const stopped = (why) => ({ ...UPDATE, stop: { why, at: UPDATE.stop.at } });
const prompt = (cause, more = {}) => recoveryPrompt({ cause, zone: ZONE, at: RESTARTED, lost: nothingCutOff(), busy: false, ...more });

const toolCause = { kind: "tool", tool: "edit", startedAt: STARTED, quietSince: STARTED, sinceMs: 20 * 60_000 };

test("durations read the way a person says them", () => {
  assert.equal(describeDuration(30_000), "1 minute");
  assert.equal(describeDuration(20 * 60_000), "20 minutes");
  assert.equal(describeDuration(60 * 60_000), "60 minutes");
  assert.equal(describeDuration(89 * 60_000), "89 minutes");
  assert.equal(describeDuration(90 * 60_000), "1.5 hours");
  assert.equal(describeDuration(3_600_000 * 7), "7 hours");
  assert.equal(describeDuration(100 * 60_000), "1.7 hours");
});

test("each cause names what went wrong, and a tool names itself and when it started", () => {
  assert.equal(describeCause(toolCause, ZONE), "`edit` had not answered for 20 minutes (it started at 2026-10-09 02:31 EDT)");
  assert.equal(describeCause({ kind: "engine_silent", quietSince: STARTED, sinceMs: 20 * 60_000 }, ZONE), "the engine had stopped answering for 20 minutes");
  assert.equal(describeCause({ kind: "quiet", quietSince: STARTED, sinceMs: 60 * 60_000 }, ZONE), "nothing had happened for 60 minutes");
  assert.equal(describeCause({ kind: "crash", exitedAt: at("2026-10-09T07:12:00Z") }, ZONE), "the engine process exited unexpectedly at 2026-10-09 03:12 EDT");
  assert.equal(describeCause({ kind: "crash", exitedAt: at("2026-10-09T07:12:00Z"), reason: "out_of_memory" }, ZONE), "the server ran out of memory and stopped the engine process at 2026-10-09 03:12 EDT");
  assert.equal(
    describeCause(UPDATE, ZONE),
    "Cody was updated from 0.109.1 to 0.110.0, which restarted its server at 2026-10-09 04:41 EDT, while this chat was working (last activity 2026-10-09 04:39 EDT)",
  );
  assert.deepEqual(["restart", "memory", "frozen", "machine", "crash"].map((why) => describeCause(stopped(why), ZONE).split(" at 2026")[0]), [
    "Cody's server was restarted",
    "Cody's server ran out of memory and was restarted",
    "Cody's server stopped responding and was restarted",
    "the machine Cody runs on went down and came back",
    "Cody's server stopped without warning and came back",
  ]);
});

test("the recovery prompt says it is automatic, what happened, what was lost and what to do", () => {
  assert.equal(
    prompt(toolCause),
    "This is an automatic message from Cody, not from the user. Your run was cut off: `edit` had not answered for 20 minutes (it started at 2026-10-09 02:31 EDT). Cody started this chat again at 2026-10-09 02:51 EDT.\n\n"
      + "Tool calls that were still running have unknown results, and this chat's helpers and background jobs were stopped.\n\n"
      + "First re-check your environment variables (for example `echo \"${CODY_SCRATCH:?}\"`) and the real state of your work (git status, files, running jobs), then carry on with the task you were working on. If it was already finished, say so in one line. "
      + "Never repeat a destructive command from before the restart (rm, git reset, a delete or overwrite) without first checking what its paths and variables resolve to now.",
  );
  assert.doesNotMatch(prompt(UPDATE), /away for|Memory is what ran out/);
  assert.match(prompt({ ...stopped("machine"), stop: { why: "machine", at: at("2026-10-09T01:41:00Z") } }), /It was away for about 7 hours\./);
  assert.match(prompt(stopped("memory")), /Memory is what ran out: run builds, .* on a worker/);
});

test("what was lost is named: helpers and how to wake one, jobs, services, calls, and a question nobody answered", () => {
  const text = prompt(UPDATE, {
    lost: {
      helpers: ["StockDay", "StockOut"],
      jobs: [{ name: "sed-crackle", what: "Looking for the point where crackle begins" }],
      services: ["memrec"],
      calls: [{ name: "run_on_worker", what: null }],
      asked: true,
      read: new Map(),
    },
  });
  assert.match(text, /\nCut off: `run_on_worker`, background job `sed-crackle` \(Looking for the point where crackle begins\), service `memrec`\.\n/);
  assert.match(text, /\nHelpers that were working: `StockDay`, `StockOut`\. They are stopped, not lost: `read history:\/\/<name>` shows .* a message written to `agent:\/\/<name>` wakes it/);
  assert.match(text, /Your question to the user was still open and is gone from their screen\. Ask it again/);

  const many = prompt(UPDATE, { lost: { ...nothingCutOff(), helpers: Array.from({ length: 15 }, (_, n) => `H${n}`) } });
  assert.match(many, /`H11` and 3 more\. They are stopped/);
});

test("a chat that is already answering something is told to finish that first", () => {
  const text = prompt(UPDATE, { busy: true });
  assert.match(text, /^This is an automatic message from Cody, not from the user\. Before the message you are answering now, this chat's run was cut off: Cody was updated/);
  assert.doesNotMatch(text, /started this chat again/);
  assert.match(text, /\n\nAnswer that message first\. Then re-check .*, and carry on with the interrupted work as far as it is still wanted\. Never repeat/);
});

test("a recovery push says when it was stuck, what stuck, and that the agent was asked to carry on", () => {
  const done = "Cody restarted the engine at 2026-10-09 02:51 EDT and asked the agent to carry on.";
  assert.equal(noticeBody({ kind: "recovered", cause: toolCause, at: RESTARTED }, ZONE), `Stuck since 2026-10-09 02:31 EDT: \`edit\` never answered. ${done}`);
  assert.equal(
    noticeBody({ kind: "recovered", cause: { kind: "engine_silent", quietSince: STARTED, sinceMs: 20 * 60_000 }, at: RESTARTED }, ZONE),
    `Stuck since 2026-10-09 02:31 EDT: the engine stopped answering. ${done}`,
  );
  assert.equal(
    noticeBody({ kind: "recovered", cause: { kind: "quiet", quietSince: STARTED, sinceMs: 60 * 60_000 }, at: RESTARTED }, ZONE),
    `Stuck since 2026-10-09 02:31 EDT: nothing happened for 60 minutes. ${done}`,
  );
  assert.equal(
    noticeBody({ kind: "recovered", cause: { kind: "crash", exitedAt: at("2026-10-09T06:50:00Z") }, at: RESTARTED }, ZONE),
    `The engine process exited unexpectedly at 2026-10-09 02:50 EDT. ${done}`,
  );
});

test("after a restart one push names every chat that goes on", () => {
  assert.equal(
    serverBackBody(UPDATE.stop, UPDATE.restartedAt, ["LumaWall", "Garmin Notch"], ZONE),
    "Cody was updated from 0.109.1 to 0.110.0, which restarted its server at 2026-10-09 04:41 EDT. 2 chats were working and carry on by themselves: LumaWall, Garmin Notch.",
  );
  assert.equal(
    serverBackBody({ why: "machine", at: 0 }, UPDATE.restartedAt, ["LumaWall"], ZONE),
    "The machine Cody runs on went down and came back at 2026-10-09 04:41 EDT. 1 chat was working and carries on by itself: LumaWall.",
  );
});

test("giving up and not resuming each say why, and tell the person what to do", () => {
  assert.equal(
    noticeBody({ kind: "gave_up", of: "engine", count: 3, windowMs: 12 * 3_600_000 }, ZONE),
    "Cody restarted this chat's engine 3 times in 12 hours and stopped trying. Open the chat to continue.",
  );
  assert.equal(
    noticeBody({ kind: "gave_up", of: "server", count: 3, windowMs: 2 * 3_600_000 }, ZONE),
    "Cody's server went down 3 times in 2 hours while this chat was working, so Cody did not start it again. Send it a message to continue.",
  );
  assert.equal(noticeBody({ kind: "could_not_start", error: "omp is not installed." }, ZONE), "Cody could not start this chat again: omp is not installed. Open the chat to continue.");
  assert.equal(
    noticeBody({ kind: "not_resumed", lastActivityAt: STARTED, at: STARTED + 7 * 3_600_000 }, ZONE),
    "Not resumed: Cody restarted 7 hours after this chat last did anything (2026-10-09 02:31 EDT).",
  );
});

test("a time in a zone with no abbreviation is still spelled with its offset, never a bare UTC string", () => {
  assert.match(describeCause({ kind: "crash", exitedAt: at("2026-10-09T07:12:00Z") }, "Asia/Tokyo"), /at 2026-10-09 16:12 (JST|UTC\+09:00)$/);
});
