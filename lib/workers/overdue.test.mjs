import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { shouldAsk, isLate, lateSuffix, questionText } = await jiti.import("./overdue.ts");

/**
 * When a running job is worth a question to its agent. The case behind it: a
 * test usually done in 10 min 30 s ran for 1 h 56 min without printing a line,
 * and nobody heard of it. The rule must catch that within half an hour or so
 * and leave alone the long builds that make up most of the work.
 */

const MIN = 60_000;
const job = (ran, quiet, usual, asked = null) => ({ ranMs: ran * MIN, quietMs: quiet * MIN, usual: usual && { typicalMs: usual[0] * MIN, longestMs: usual[1] * MIN }, askedAtMs: asked === null ? null : asked * MIN });

test("the test that hung for two hours is asked about after half an hour, and again after an hour", () => {
  const usual = [10.5, 12];
  assert.equal(shouldAsk(job(31, 31, usual)), false);
  assert.equal(shouldAsk(job(32, 32, usual)), true);
  assert.equal(shouldAsk(job(33, 33, usual, 32)), false, "asked once, not every half minute");
  assert.equal(shouldAsk(job(64, 64, usual, 32)), true);
});

test("a job is not overdue while another like it took nearly as long, is young, or still prints", () => {
  assert.equal(shouldAsk(job(32, 32, [10, 30])), false, "one like it took 30 min");
  assert.equal(shouldAsk(job(46, 46, [10, 30])), true);
  assert.equal(shouldAsk(job(14, 14, [0.2, 0.3])), false, "nobody is asked about a job of 14 minutes");
  assert.equal(shouldAsk(job(32, 2, [10, 12])), false, "it printed two minutes ago");
  assert.equal(shouldAsk(job(60, 0, [10, 12])), true, "one that prints for ever is asked about later");
});

test("a job nothing is known about is asked about only when it is silent", () => {
  assert.equal(shouldAsk(job(14, 14, null)), false);
  assert.equal(shouldAsk(job(15, 15, null)), true);
  assert.equal(shouldAsk(job(110, 3, null)), false);
});

test("the status line says what is usual once a job is late, long before anybody is asked", () => {
  assert.equal(lateSuffix(job(12, 12, [10, 12])), "");
  assert.equal(lateSuffix(job(70, 40, [10, 12])), " (usually 10 min 00 s, no output for 40 min 00 s)");
  assert.equal(lateSuffix(job(16, 16, [10, 12])), " (usually 10 min 00 s, no output yet)");
  assert.equal(lateSuffix(job(16, 1, [10, 12])), " (usually 10 min 00 s)");
  assert.equal(lateSuffix(job(4, 4, [0.1, 0.1])), "", "too young to be called late");
  assert.equal(isLate(job(30, 9, null)), false);
  assert.equal(lateSuffix(job(30, 12, null)), " (no output for 12 min 00 s)");
});

test("the question gives the agent what it needs to judge, and is no verdict", () => {
  const asked = { ...job(70, 40, [10, 12]), where: 'worker "Gaming PC"', limitMs: 120 * MIN, lines: 3, lastLine: "case 2 of 7", logPath: "/scratch/workers/j-1.log" };
  const text = questionText({ ...asked, activity: { cores: 0.01, processes: [{ name: "python3 wait.py", cores: 0 }] } });
  for (const part of ['1 h 10 min on worker "Gaming PC"', "Is it stuck?", "took 10 min 00 s there, the longest 12 min 00 s", '40 min 00 s ago: "case 2 of 7"', "no processor time", "python3 wait.py 0%", "/scratch/workers/j-1.log", "before its limit (2 h 00 min)"]) {
    assert.ok(text.includes(part), `${part}\n${text}`);
  }
  assert.match(questionText({ ...asked, lines: 0, lastLine: null, usual: null, activity: { cores: 2.5, processes: [{ name: "rustc", cores: 2.5 }] } }), /printed nothing so far\. It uses 250% of one core \(rustc 250%\)/);
});
