import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/**
 * What was still going when an engine died, read from the lines omp 19.8 writes
 * (their shapes are copied from real transcripts; the 28 December stop is what
 * this was checked against).
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { cutOffWork, readCutOffWork } = await jiti.import("./cut-off.ts");
const root = mkdtempSync(join(tmpdir(), "cody-cut-off-"));
after(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
const CUT = Date.parse("2026-12-28T19:28:00Z");
const BEFORE = "2026-12-28T19:26:35.000Z";
const AFTER = "2026-12-28T19:36:00.000Z";
/** omp writes a message's time before the message, and any other entry's after its data. */
const entry = ({ message, ...fields }, timestamp = BEFORE) => JSON.stringify(message ? { ...fields, id: `e${(n += 1)}`, parentId: null, timestamp, message } : { ...fields, id: `e${(n += 1)}`, parentId: null, timestamp, runtime: { version: "19.8.15" } });
const custom = (customType, data, at) => entry({ type: "custom", customType, data }, at);
const note = (customType, details, at) => entry({ type: "custom_message", customType, content: "…", display: true, details }, at);
const start = (toolCallId, toolName, intent, at) => custom("tool_execution_start", { toolCallId, toolName, startedAt: BEFORE, args: { command: "x".repeat(900) }, ...(intent ? { intent } : {}) }, at);
const result = (toolCallId, toolName, details, text = "ok", at) => entry({ type: "message", message: { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], details, isError: false } }, at);
const user = (text, at) => entry({ type: "message", message: { role: "user", content: [{ type: "text", text }] } }, at);
const opened = (at) => entry({ type: "custom", customType: "session_activation" }, at);
const named = ({ helpers, jobs, services, calls, asked }) => ({ helpers, jobs, services, calls, asked });

test("work with a beginning and no end is what was cut off", () => {
  const work = cutOffWork([
    start("c1", "bash", "Reading the notes"),
    result("c1", "bash", {}),
    start("c2", "task", "Measuring every page"),
    result("c2", "task", { async: { state: "running", jobId: "SmoothEdges", type: "task" } }),
    start("c3", "bash", "Looking for the crackle"),
    result("c3", "bash", { async: { state: "running", jobId: "sed-crackle", type: "bash" } }),
    start("c4", "bash", "Recording the memory"),
    result("c4", "bash", { service: { name: "memrec", state: "ready", ready: true } }),
    start("c5", "run_on_worker", "Building   the\napp"),
    start("c6", "ask", "Asking which colour"),
    start("c7", "wait", "Waiting for the numbers"),
  ], CUT);
  assert.deepEqual(named(work), {
    helpers: ["SmoothEdges"],
    jobs: [{ name: "sed-crackle", what: "Looking for the crackle" }],
    services: ["memrec"],
    calls: [{ name: "run_on_worker", what: "Building the app" }],
    asked: true,
  }, "a `wait` only waited: what it waited for is named");
});

test("a job left behind with `&` is named by what it was for, until its end is written", () => {
  const lines = [
    start("c1", "bash", "Running the screen tests"),
    result("c1", "bash", { backgroundJobs: [{ id: "bash-5", token: 1, label: "bash uisuite.sh", observeOnly: true }] }),
    result("c2", "bash", { backgroundJobs: [{ id: "bash-6", token: 2, label: "bash  watch.sh", observeOnly: true }] }),
  ];
  assert.deepEqual(cutOffWork(lines, CUT).jobs, [{ name: "bash-5", what: "Running the screen tests" }, { name: "bash-6", what: "bash watch.sh" }]);
  lines.push(note("async-result", { jobs: [{ jobId: "bash-5", type: "bash", status: "completed" }] }));
  assert.deepEqual(cutOffWork(lines, CUT).jobs.map((job) => job.name), ["bash-6"]);
});

test("work that ended is not named, whichever way its end was written", () => {
  const work = cutOffWork([
    start("c1", "bash"),
    result("c1", "bash", { async: { state: "running", jobId: "one", type: "bash" } }),
    custom("job_result", { toolCallId: "c1", toolName: "bash", result: {} }),
    result("c2", "eval", { async: { state: "running", jobId: "two", type: "eval" } }),
    note("async-result", { jobs: [{ jobId: "two", type: "eval", status: "completed" }] }),
    result("c3", "task", { async: { state: "running", jobId: "Helper", type: "task" } }),
    result("c4", "wait", { op: "wait", jobs: [{ id: "Helper", type: "task", status: "completed" }] }),
    result("c5", "bash", { service: { name: "demo", state: "starting" } }),
    note("launch-completion", { daemons: [{ key: "demo", state: "exited" }] }),
  ], CUT);
  assert.deepEqual(named(work), { helpers: [], jobs: [], services: [], calls: [], asked: false });
});

test("a service its agent ended is not named; one started again under its name is, though the old one's end arrives later", () => {
  const work = cutOffWork([
    start("c1", "bash"),
    result("c1", "bash", { service: { name: "look", state: "running", ready: true } }),
    start("c2", "bash"),
    result("c2", "bash", { service: { name: "recorder", state: "running", ready: true } }),
    start("c3", "bash"),
    result("c3", "bash", { access: "execute" }, "46 removed\n[proc://look/kill: Stopped look [service] — exited — up 11m1s — persistent]"),
    note("launch-completion", { daemons: [{ key: "recorder", state: "exited", startedAt: Date.parse(BEFORE) - 60_000 }] }),
  ], CUT);
  assert.deepEqual(work.services, ["recorder"]);
});

test("a wait names jobs that began before the part that is read", () => {
  const jobs = [
    { id: "AreasNext", type: "task", status: "running", label: "AreasNext" },
    { id: "bash-2", type: "bash", status: "running", label: "( bash rel.sh )", intent: "Releasing the iPhone version" },
  ];
  assert.deepEqual(named(cutOffWork([result("c1", "wait", { op: "wait", jobs })], CUT)), {
    helpers: ["AreasNext"], jobs: [{ name: "bash-2", what: "Releasing the iPhone version" }], services: [], calls: [], asked: false,
  });
});

test("an engine that opened the chat before the cut ended what came before it", () => {
  const helper = result("c1", "task", { async: { state: "running", jobId: "Digger", type: "task" } });
  assert.deepEqual(named(cutOffWork([helper, start("c2", "bash"), opened(BEFORE)], CUT)), { helpers: [], jobs: [], services: [], calls: [], asked: false });
});

test("what the next engine wrote when it opened the chat again does not hide what was cut off", () => {
  const work = cutOffWork([
    result("c1", "task", { async: { state: "running", jobId: "Digger", type: "task" } }),
    start("c2", "bash", "Sleeping for job 1"),
    // omp 19.8.15, in this order: every open call is answered first, then the opening itself.
    result("c2", "bash", undefined, "Previous OMP process exited before this tool returned; its outcome is unknown.", AFTER),
    opened(AFTER),
    start("c3", "bash", "New work", AFTER),
    note("async-result", { jobs: [{ jobId: "Digger", status: "completed" }] }, AFTER),
    user("written since", AFTER),
  ], CUT);
  assert.deepEqual(named(work), { helpers: ["Digger"], jobs: [], services: [], calls: [{ name: "bash", what: "Sleeping for job 1" }], asked: false }, "whoever opened it, a page or Cody");
  assert.deepEqual([...work.read], [["written since", Date.parse(AFTER)]], "what was read since is still read");
});

test("an engine that was told to close calls its open work aborted: it was cut off all the same", () => {
  const work = cutOffWork([
    start("c1", "bash", "Sleeping for job 6"),
    result("c2", "bash", { async: { state: "running", jobId: "watch", type: "bash" } }),
    // omp 19.8.15 on SIGTERM, in this order.
    custom("session_exit", { reason: "dispose", kind: "normal", pendingToolCalls: [{ toolName: "bash", toolCallId: "c1" }] }),
    result("c1", "bash", undefined, "[aborted]"),
    note("async-result", { jobs: [{ jobId: "watch", type: "bash", status: "cancelled" }] }),
  ], CUT);
  assert.deepEqual(named(work), { helpers: [], jobs: [{ name: "watch", what: null }], services: [], calls: [{ name: "bash", what: "Sleeping for job 6" }], asked: false });
});

test("text that only talks about jobs is not one, and what was read is remembered", () => {
  const work = cutOffWork([
    result("c1", "read", {}, `"async":{"state":"running","jobId":"ghost","type":"task"} "service":{"name":"ghost"}`),
    "",
    "{ half a li",
    user("  use the blue one "),
    user("go"),
    user("go", AFTER),
    entry({ type: "message", message: { role: "user", content: "as plain text" } }),
  ], CUT);
  assert.deepEqual(work.helpers, []);
  assert.deepEqual(work.services, []);
  assert.deepEqual([...work.read], [["use the blue one", Date.parse(BEFORE)], ["go", Date.parse(AFTER)], ["as plain text", Date.parse(BEFORE)]]);
});

test("an engine that keeps its own transcript, or a file that is gone, names nothing", async () => {
  assert.deepEqual(named(await readCutOffWork("", CUT)), { helpers: [], jobs: [], services: [], calls: [], asked: false });
  assert.deepEqual(named(await readCutOffWork(join(root, "gone.jsonl"), CUT)), { helpers: [], jobs: [], services: [], calls: [], asked: false });
  const file = join(root, "chat.jsonl");
  writeFileSync(file, `${start("c1", "eval", "Testing")}\n`);
  assert.deepEqual((await readCutOffWork(file, CUT)).calls, [{ name: "eval", what: "Testing" }]);
});
