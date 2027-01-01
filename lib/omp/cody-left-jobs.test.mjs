import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { ompTestPackageBin, ompTestPackageSkip } from "./omp-test-package.mjs";
import { startAnthropicMock, stopDaemonsOf } from "./fixtures/model-controls/rpc-lab.mjs";

/**
 * A job an agent started with `&` and left running when its turn ended: it must
 * live on, and its end must reach the agent. First the extension's own rules
 * against a stand-in for omp, then the whole way with the REAL omp, a fake model
 * and Cody's own session wrapper. omp promises none of what the second part
 * relies on (which jobs hold a turn, what its job list holds after one), so it
 * belongs to every omp update.
 */
const root = mkdtempSync(path.join(tmpdir(), "cody-left-jobs-"));
const agentDir = path.join(root, "agent");
const work = path.join(root, "work");
for (const dir of [agentDir, work]) mkdirSync(dir, { recursive: true });
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: agentDir,
  CODY_ACCOUNTS_DIR: path.join(root, "accounts"),
  CODY_PACKAGE_DIR: fileURLToPath(new URL("../..", import.meta.url)),
  HOME: root,
});
delete process.env.CODY_PASSWORD;
after(async () => {
  await stopDaemonsOf(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { default: install, LEFT_JOBS_STATUS } = await jiti.import("./extensions/cody-left-jobs.ts");

const HOUR = 60 * 60_000;
const MAIN = { kind: "main" };
const bash = (id, intent, startTime = 1) => ({ id, type: "bash", status: "running", label: `run ${id}`, intent, startTime });

/** omp as the extension sees it: a job list a test fills, the status line, and what the agent is told. */
function stage(t) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  const handlers = {};
  const jobs = { running: [], recent: [] };
  const s = { jobs, status: undefined, told: [] };
  install({
    on: (event, handler) => { handlers[event] = handler; },
    sendMessage: (message, options) => { s.told.push({ ...message, options }); },
  });
  const ctx = { agent: MAIN, ui: { setStatus: (key, text) => { assert.equal(key, LEFT_JOBS_STATUS); s.status = text; } }, getAsyncJobSnapshot: () => jobs };
  s.end = (event = {}, over = {}) => handlers.agent_end({ messages: [{ role: "assistant", stopReason: "stop" }], ...event }, { ...ctx, ...over });
  s.fire = (event) => handlers[event]();
  s.finish = (id, status = "completed") => {
    const job = jobs.running.find((item) => item.id === id);
    jobs.running = jobs.running.filter((item) => item !== job);
    jobs.recent = [{ ...job, status, endTime: Date.now() }, ...jobs.recent];
  };
  s.pass = (ms) => t.mock.timers.tick(ms);
  return s;
}

test("a job that outlives the turn is shown, and its end starts a turn that says which, how it went and where its output is", (t) => {
  const s = stage(t);
  s.jobs.running = [bash("bash-5", "Running all iPhone screen tests"), bash("bash-6", "Watching Android's release run")];
  s.end();
  assert.equal(s.status, "Running all iPhone screen tests, and 1 more");
  s.pass(HOUR);
  assert.deepEqual(s.told, [], "nothing ended, nothing is said");

  s.finish("bash-5");
  s.pass(5_000);
  assert.equal(s.told.length, 1);
  const [{ customType, content, details, options }] = s.told;
  assert.equal(customType, "async-result", "the chat shows it as any other background result");
  assert.deepEqual(options, { triggerTurn: true }, "an aside would start no turn after a cancelled one");
  assert.match(content, /^This is an automatic message from Cody, not from the user\. A background job you left running has ended:\n- `bash-5` \(Running all iPhone screen tests\): completed after 1 h 0 min\n/);
  assert.match(content, /Still going: `bash-6` \(Watching Android's release run\)\./);
  assert.match(content, /`proc:\/\/bash-5`/);
  assert.deepEqual(details.jobs.map((job) => [job.jobId, job.status]), [["bash-5", "completed"]]);
  assert.equal(s.status, "Watching Android's release run");

  s.finish("bash-6", "failed");
  s.pass(5_000);
  assert.match(s.told[1].content, /`bash-6` \(Watching Android's release run\): failed/);
  assert.equal(s.status, undefined, "nothing is left to wait for");
  s.pass(24 * HOUR);
  assert.equal(s.told.length, 2);
});

test("what ends while the agent works is omp's to tell; what ended just before is not lost", (t) => {
  const s = stage(t);
  s.jobs.running = [bash("one", "First"), bash("two", "Second")];
  s.end();
  s.finish("one");
  s.fire("agent_start"); // the person wrote, before the next look
  assert.deepEqual(s.told.map((message) => message.details.jobs[0].jobId), ["one"]);
  assert.deepEqual(s.told[0].options, { triggerTurn: true, deliverAs: "aside" }, "it does not cut into the work that just began");
  assert.equal(s.status, undefined);
  s.finish("two");
  s.pass(HOUR);
  assert.equal(s.told.length, 1);
});

test("no watch when there is nothing to wait for: no job, a turn that goes on, a helper's turn, a turn the person stopped, a job somebody cancelled", (t) => {
  const s = stage(t);
  s.end();
  assert.equal(s.status, undefined);
  s.jobs.running = [bash("one", "First")];
  s.end({ willContinue: true });
  assert.equal(s.status, undefined);
  s.end({}, { agent: { kind: "sub" } });
  assert.equal(s.status, undefined);
  const stopped = { role: "assistant", stopReason: "aborted", content: [] };
  s.end({ messages: [{ role: "assistant", stopReason: "stop" }, stopped] });
  assert.equal(s.status, undefined);
  s.end({ messages: [{ role: "user" }, stopped] });
  assert.equal(s.status, undefined, "stopped before the first word");
  s.end({ messages: [{ role: "developer" }, { ...stopped, content: [{ type: "text", text: "I go on with" }] }] });
  assert.equal(s.status, undefined, "stopped in the work after a reminder");
  s.end();
  assert.equal(s.status, "First");
  s.finish("one", "cancelled");
  s.pass(5_000);
  assert.equal(s.status, undefined);
  assert.deepEqual(s.told, []);
});

test("after twelve hours the agent is asked whether it still needs the job, and again after twelve more", (t) => {
  const s = stage(t);
  s.jobs.running = [bash("server", "Serving the preview")];
  s.end();
  s.pass(12 * HOUR - 5_000);
  assert.deepEqual(s.told, []);
  s.pass(5_000);
  assert.match(s.told[0].content, /still going after 12 h 0 min.*\n- `server` \(Serving the preview\)\nEnd what is no longer needed\./);
  assert.equal(s.told[0].details.jobs[0].status, "running");
  s.pass(12 * HOUR);
  assert.equal(s.told.length, 2);
});

// ---------------------------------------------------------------------------
// The real engine
// ---------------------------------------------------------------------------

const MODELS_YML = (port) => `providers:
  mock:
    baseUrl: http://127.0.0.1:${port}
    api: anthropic-messages
    apiKey: placeholder-not-a-real-key
    models:
      - id: claude-opus-5-5
        name: Mock Opus
        contextWindow: 1000000
        maxTokens: 32000
        input:
          - text
`;

const blocks = (message) => (typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content ?? []);
const textOf = (block) => (block.type === "tool_result" ? blocks({ content: block.content }).map(textOf).join("\n") : block.text ?? "");
const allText = (request) => request.messages.flatMap(blocks).map(textOf).join("\n");

/** How the turn ends with the job behind it: with a plain word, or with a question that is not its last line while to-dos are open. Then omp reminds the agent of them and Cody cancels
 *  that turn itself, which once passed for the person's Stop: the chat was closed 15 minutes later and its job with it (2026-12-31). */
const ENDINGS = [
  { name: "the turn ends", reply: "I wait for the oven." },
  { name: "the turn ends with a question and open to-dos", reply: "Shall I make the icing too?\n\nThe cake needs a few more minutes in the oven.", todo: true },
];

for (const ending of ENDINGS) test(`the real engine: ${ending.name}, the job goes on, a settings change does not touch it, and the chat is woken with its result`, { skip: ompTestPackageSkip(), timeout: 120_000 }, async () => {
  process.env.CODY_OMP_BIN = ompTestPackageBin();
  const mock = await startAnthropicMock();
  writeFileSync(path.join(agentDir, "models.yml"), MODELS_YML(mock.port));
  writeFileSync(path.join(agentDir, "config.yml"), "advisor:\n  enabled: false\nmodelRoles:\n  default: mock/claude-opus-5-5\n  smol: mock/claude-opus-5-5\n");
  let calls = 0;
  let planned = false;
  const use = (name, input) => [{ type: "tool_use", id: `toolu_${(calls += 1)}`, name, input }];
  const seen = { started: null, news: null, output: null };
  mock.setReply((request) => {
    const text = allText(request);
    if (!text.includes("BAKE THE CAKE")) return [{ type: "text", text: "OK" }];
    if (ending.todo && !planned) {
      planned = true;
      return [{ type: "tool_use", id: "toolu_plan", name: "todo", input: { op: "init", items: ["Bake the cake", "Make the icing"], i: "Planning" } }];
    }
    if (calls === 0) return use("bash", { command: "sh -c 'sleep 9; echo THE CAKE IS READY' &", timeout: 0, i: "Waiting for the oven" });
    seen.started ??= /proc:\/\/([\w.-]+)/.exec(text)?.[1] ?? null;
    seen.news ??= /This is an automatic message from Cody[^]*/.exec(text)?.[0] ?? null;
    if (!seen.news) return [{ type: "text", text: ending.reply }];
    if (calls === 1) return use("read", { path: `proc://${seen.started}`, i: "Looking at the cake" });
    seen.output ??= textOf(blocks(request.messages.at(-1))[0]);
    return [{ type: "text", text: "It is done." }];
  });

  const { startRpcSession, restartIdleRpcSessions, getLiveSessionPhases } = await jiti.import("../rpc-manager.ts");
  const { session } = await startRpcSession(`__new__left${ENDINGS.indexOf(ending)}`, "", work);
  const notices = [];
  session.observeEvents((event) => { if (event.type === "notice" && event.reason) notices.push(event.reason); });
  const until = async (what, check) => {
    for (const end = Date.now() + 40_000; !check();) {
      assert.ok(Date.now() < end, `${what} did not happen; the chat's state: ${JSON.stringify(session.livePhase())}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  try {
    await session.send({ type: "prompt", message: "BAKE THE CAKE" });
    await until("the turn's end with its job left behind", () => !session.isRunning() && session.hasLeftJobs());
    assert.equal(getLiveSessionPhases().get(session.sessionId).leftJobs, "Waiting for the oven");
    assert.equal(seen.news, null, "the job is still going");
    assert.deepEqual(notices, ending.todo ? ["awaiting_reply"] : [], "Cody put the to-do reminder on hold, and only then");

    assert.deepEqual(await restartIdleRpcSessions(), { restarted: 0, active: 1 }, "a saved setting restarts idle engines, not this one");
    assert.equal(session.isAlive(), true);

    await until("the news", () => seen.output !== null);
    assert.ok(seen.started, "omp names the job when the command returns");
    assert.match(seen.news, new RegExp(`- \`${seen.started}\` \\(Waiting for the oven\\): completed after \\d+ s`));
    assert.match(seen.output, /THE CAKE IS READY/, "its output is still there to read");
    await until("the end of the second turn", () => !session.isRunning());
    assert.equal(session.hasLeftJobs(), false);
    assert.deepEqual(await restartIdleRpcSessions(), { restarted: 1, active: 0 }, "with nothing left behind it is an idle chat like any other");
  } finally {
    await session.destroyAndWait();
    await mock.close();
  }
});
