import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { WorkerJobs, startJobCall, waitJobCall } = await jiti.import("./jobs.ts");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const idOf = (text) => /"jobId":"([^"]+)"/.exec(text)[1];

/** A job that finishes after `ms`, reports progress, and ends early with `stopped` when aborted. */
function job(ms, { text = "done" } = {}) {
  const seen = { aborted: false };
  const run = (signal, { onProgress }) =>
    new Promise((resolve) => {
      setTimeout(() => onProgress("Building crate 3 of 9\nmore output"), 5);
      const timer = setTimeout(() => resolve({ text, isError: false }), ms);
      signal.addEventListener("abort", () => {
        seen.aborted = true;
        clearTimeout(timer);
        resolve({ text: "stopped", isError: true });
      });
    });
  return { run, seen };
}

test("a job that ends inside the yield time answers with its own result", async () => {
  const jobs = new WorkerJobs();
  const result = await startJobCall(jobs, { owner: "chat", yieldMs: 500 }, job(20).run);
  assert.deepEqual(result, { text: "done", isError: false });
  jobs.clear();
});

test("a job longer than the engine's call limit is handed back and collected across several calls", async () => {
  // The real limit is 180 s and the yield 150 s; the same shape at 1:1000: a 450 ms job, 150 ms calls.
  const jobs = new WorkerJobs();
  const { run, seen } = job(450, { text: "exit 0 after a long build" });
  const progress = [];
  const first = await startJobCall(jobs, { owner: "chat", yieldMs: 150, onProgress: (text) => progress.push(text) }, run);
  assert.equal(first.isError, false);
  assert.match(first.text, /still running/);
  assert.match(first.text, /last status: Building crate 3 of 9/);
  const id = idOf(first.text);
  assert.deepEqual(progress, ["Building crate 3 of 9\nmore output"]);
  let result = await waitJobCall(jobs, { owner: "chat", yieldMs: 150 }, id, false);
  let calls = 1;
  while (/still running/.test(result.text) && calls < 10) {
    result = await waitJobCall(jobs, { owner: "chat", yieldMs: 150 }, id, false);
    calls += 1;
  }
  assert.deepEqual(result, { text: "exit 0 after a long build", isError: false });
  assert.ok(calls >= 2, "the job needed more than one extra call");
  assert.equal(seen.aborted, false, "handing the job back never stops it");
  // The result is kept, so asking again after it ended still answers.
  assert.deepEqual(await waitJobCall(jobs, { owner: "chat", yieldMs: 150 }, id, false), { text: "exit 0 after a long build", isError: false });
  jobs.clear();
});

test("the still-running note says how long it has been, past three minutes too", async () => {
  let clock = 0;
  const jobs = new WorkerJobs({ now: () => clock });
  const first = await startJobCall(jobs, { owner: "chat", yieldMs: 10 }, job(10_000).run);
  clock = 200_000;
  const again = await waitJobCall(jobs, { owner: "chat", yieldMs: 10 }, idOf(first.text), false);
  assert.match(again.text, /3 min 20 s so far/);
  jobs.clear();
});

test("cancelling the call that is attached stops the job, as a cancelled call always has", async () => {
  const jobs = new WorkerJobs();
  const { run, seen } = job(10_000);
  const cancel = new AbortController();
  const pending = startJobCall(jobs, { owner: "chat", yieldMs: 5_000, signal: cancel.signal }, run);
  await sleep(30);
  cancel.abort();
  const result = await pending;
  assert.match(result.text, /was cancelled and job .* was stopped/);
  await sleep(10);
  assert.equal(seen.aborted, true);
  jobs.clear();
});

test("cancel on wait stops a handed-back job and reports how it ended", async () => {
  const jobs = new WorkerJobs();
  const { run, seen } = job(10_000);
  const first = await startJobCall(jobs, { owner: "chat", yieldMs: 20 }, run);
  const result = await waitJobCall(jobs, { owner: "chat", yieldMs: 20 }, idOf(first.text), true);
  assert.deepEqual(result, { text: "stopped", isError: true });
  assert.equal(seen.aborted, true);
  jobs.clear();
});

test("a handed-back job nobody collects is stopped after the orphan time", async () => {
  const jobs = new WorkerJobs({ orphanMs: 60 });
  const { run, seen } = job(10_000);
  await startJobCall(jobs, { owner: "chat", yieldMs: 10 }, run);
  assert.equal(seen.aborted, false);
  await sleep(150);
  assert.equal(seen.aborted, true);
  jobs.clear();
});

test("a chat cannot reach another chat's job, and an unknown id is explained", async () => {
  const jobs = new WorkerJobs();
  const { run, seen } = job(10_000);
  const first = await startJobCall(jobs, { owner: "chat-a", yieldMs: 20 }, run);
  const id = idOf(first.text);
  for (const [owner, jobId] of [["chat-b", id], ["chat-a", "job-nope"]]) {
    const result = await waitJobCall(jobs, { owner, yieldMs: 20 }, jobId, true);
    assert.equal(result.isError, true);
    assert.match(result.text, /No worker job/);
  }
  assert.equal(seen.aborted, false, "another chat's cancel did not reach the job");
  jobs.clear();
});

test("one chat may hold only so many jobs, and is told what to do", async () => {
  const jobs = new WorkerJobs({ maxPerOwner: 2 });
  await startJobCall(jobs, { owner: "chat", yieldMs: 10 }, job(10_000).run);
  await startJobCall(jobs, { owner: "chat", yieldMs: 10 }, job(10_000).run);
  const third = await startJobCall(jobs, { owner: "chat", yieldMs: 10 }, job(10_000).run);
  assert.equal(third.isError, true);
  assert.match(third.text, /wait_for_worker_job/);
  const other = await startJobCall(jobs, { owner: "other", yieldMs: 10 }, job(10_000).run);
  assert.equal(other.isError, false);
  jobs.clear();
});

test("an overdue job answers the waiting call at once with the question, tells it once, and names its log", async () => {
  const jobs = new WorkerJobs();
  let voice;
  const { run, seen } = job(10_000);
  const pending = startJobCall(jobs, { owner: "chat", yieldMs: 9_000 }, (signal, given) => {
    voice = given;
    return run(signal, given);
  });
  await sleep(20);
  voice.onLog("/scratch/workers/j-1.log");
  const asked = Date.now();
  voice.onQuestion("Is it stuck?");
  const first = await pending;
  assert.ok(Date.now() - asked < 1_000, "not after the nine seconds the call may take");
  assert.equal(first.isError, false);
  assert.ok(first.text.startsWith("Is it stuck?\nThe job is still running"), first.text);
  assert.ok(first.text.includes("/scratch/workers/j-1.log"));
  const id = idOf(first.text);
  assert.ok(!(await waitJobCall(jobs, { owner: "chat", yieldMs: 20 }, id, false)).text.includes("Is it stuck?"), "read once");
  // Asked while nobody waits: the next call has it.
  voice.onQuestion("Still going after an hour?");
  assert.ok((await waitJobCall(jobs, { owner: "chat", yieldMs: 9_000 }, id, false)).text.startsWith("Still going after an hour?"));
  assert.equal(seen.aborted, false, "nobody ended it");
  jobs.clear();
});

test("finished jobs do not count towards the most a chat may have, and the refusal names the ones that run", async () => {
  const jobs = new WorkerJobs({ maxPerOwner: 2 });
  for (let n = 0; n < 5; n += 1) assert.equal((await startJobCall(jobs, { owner: "chat", yieldMs: 500 }, job(1).run)).text, "done", `short job ${n + 1}`);
  const long = [];
  for (let n = 0; n < 2; n += 1) long.push(idOf((await startJobCall(jobs, { owner: "chat", yieldMs: 20 }, job(10_000).run)).text));
  const refused = await startJobCall(jobs, { owner: "chat", yieldMs: 20 }, job(1).run);
  assert.equal(refused.isError, true);
  for (const id of long) assert.ok(refused.text.includes(id), refused.text);
  assert.match(refused.text, /Building crate 3 of 9/);
  await waitJobCall(jobs, { owner: "chat", yieldMs: 500 }, long[0], true);
  assert.equal((await startJobCall(jobs, { owner: "chat", yieldMs: 500 }, job(1).run)).text, "done", "a stopped job makes room at once");
  jobs.clear();
});

test("a result nobody has read yet outlives one that was read", async () => {
  const jobs = new WorkerJobs({ keepMs: 40, unreadMs: 400 });
  const id = idOf((await startJobCall(jobs, { owner: "chat", yieldMs: 5 }, job(20).run)).text);
  await sleep(150);
  assert.equal((await waitJobCall(jobs, { owner: "chat", yieldMs: 5 }, id, false)).text, "done", "kept until the chat comes for it");
  await sleep(80);
  assert.match((await waitJobCall(jobs, { owner: "chat", yieldMs: 5 }, id, false)).text, /No worker job/);
  jobs.clear();
});
