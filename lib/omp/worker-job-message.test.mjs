import assert from "node:assert/strict";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { ompTestPackageBin, ompTestPackageSkip } from "./omp-test-package.mjs";
import { ompVersionOf, startLab } from "./fixtures/model-controls/rpc-lab.mjs";

/**
 * A person writes while `run_on_worker` runs, on a REAL omp child against a fake Anthropic server and a stand-in for
 * Cody's /api/internal/workers: the message is read at once, the job is not touched, and its result starts a run of
 * its own when it ends.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { versionAtLeast } = await jiti.import("./omp-cli.ts");
const bin = ompTestPackageBin();
const version = ompTestPackageSkip() ? null : ompVersionOf(bin);
const skip = ompTestPackageSkip() || (version && !versionAtLeast(version, [19, 8, 0]) ? "this proof covers omp 19.8 and later" : false);
const here = path.dirname(new URL(import.meta.url).pathname);

test("a message during a worker job is read at once, and the job's result follows by itself", { skip, timeout: 120_000 }, async () => {
  let job;
  let hungUp = false;
  const route = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (!JSON.parse(body).arguments.command) return void response.end(JSON.stringify({ text: "No worker is switched on" }));
    response.on("close", () => { hungUp ||= !response.writableEnded; });
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    response.write(`${JSON.stringify({ type: "progress", text: "Running on Alpha" })}\n`);
    job = response;
  });
  await new Promise((resolve) => route.listen(0, "127.0.0.1", resolve));
  const lab = await startLab(bin, {
    args: ["--extension", path.join(here, "extensions", "cody-run-on-worker.ts")],
    env: { CODY_WORKERS_ENDPOINT: `http://127.0.0.1:${route.address().port}/w`, CODY_WORKERS_SESSION: "scratch:lab", CODY_WORKERS_TOKEN: "lab" },
  });
  try {
    lab.mock.setReply((request) => (JSON.stringify(request.messages).includes("toolu_job") ? [{ type: "text", text: "OK" }] : [{ type: "tool_use", id: "toolu_job", name: "run_on_worker", input: { command: "make all", i: "Building all" } }]));
    await lab.send({ type: "prompt", message: "BUILD-IT" });
    await lab.until((frame) => frame.type === "tool_execution_update" && JSON.stringify(frame).includes("Running on Alpha"));
    const asked = Date.now();
    await lab.send({ type: "prompt", message: "HOW-IS-IT-GOING", streamingBehavior: "steer" });
    const seen = (text) => lab.mock.requests.some((entry) => JSON.stringify(entry.body.messages).includes(text));
    const until = async (check, ms) => { const end = Date.now() + ms; while (!check()) { assert.ok(Date.now() < end, "in time"); await new Promise((resolve) => setTimeout(resolve, 50)); } };
    await until(() => seen("HOW-IS-IT-GOING"), 10_000);
    assert.ok(Date.now() - asked < 5_000, `read after ${Date.now() - asked} ms`);
    assert.ok(seen("goes on in the background"), "the call said where its job went");
    await lab.until((frame) => frame.type === "agent_end");
    assert.equal(hungUp, false, "the job was not touched");
    assert.equal(job.writableEnded, false);

    job.end(`${JSON.stringify({ type: "result", text: "Exit code 0: THE-RESULT", isError: false })}\n`);
    await until(() => seen("THE-RESULT"), 15_000);
    await lab.until((frame) => frame.type === "agent_end" && frame.isTerminal !== false, { timeoutMs: 15_000 });
  } finally {
    await lab.stop();
    route.closeAllConnections();
    await new Promise((resolve) => route.close(resolve));
  }
});

/** The page of Cody's /api/internal/workers this needs: every job's stream, kept open and written to by the test. */
async function stubRoute() {
  const jobs = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const call = JSON.parse(body);
    if (!call.arguments.command) return void response.end(JSON.stringify({ text: "No worker is switched on" }));
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    const say = (line) => response.write(`${JSON.stringify(line)}\n`);
    say({ type: "log", path: "/scratch/workers/j-1.log" });
    say({ type: "progress", text: "Running on Alpha" });
    jobs.push({ call, say, end: (text) => response.end(`${JSON.stringify({ type: "result", text, isError: false })}\n`) });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    jobs,
    env: { CODY_WORKERS_ENDPOINT: `http://127.0.0.1:${server.address().port}/w`, CODY_WORKERS_SESSION: "scratch:lab", CODY_WORKERS_TOKEN: "lab" },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const untilTrue = async (check, what, ms = 20_000) => {
  for (const end = Date.now() + ms; !check(); await new Promise((resolve) => setTimeout(resolve, 50))) assert.ok(Date.now() < end, `${what} in time`);
};
const called = (request) => request.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_use").map((block) => block.name.replace(/^_/, ""));

test("an overdue job asks the agent that waits for it, in the call and later in `wait`, and goes on", { skip, timeout: 120_000 }, async () => {
  const route = await stubRoute();
  const lab = await startLab(bin, { args: ["--extension", path.join(here, "extensions", "cody-run-on-worker.ts")], env: route.env });
  const seen = (text) => lab.mock.requests.some((entry) => JSON.stringify(entry.body.messages).includes(text));
  try {
    lab.mock.setReply((request) => {
      const names = called(request);
      if (!names.includes("run_on_worker")) return [{ type: "tool_use", id: "toolu_job", name: "run_on_worker", input: { command: "make all", i: "Building all" } }];
      // Told once: it goes on waiting, as a helper with nothing else to do would.
      return names.includes("wait") ? [{ type: "text", text: "OK" }] : [{ type: "tool_use", id: "toolu_wait", name: "wait", input: { i: "Waiting for the build" } }];
    });
    await lab.send({ type: "prompt", message: "BUILD-IT" });
    await untilTrue(() => route.jobs.length === 1, "the job started");
    assert.equal(route.jobs[0].call.agent, undefined, "the chat's own agent has no name");
    await lab.until((frame) => frame.type === "tool_execution_update" && JSON.stringify(frame).includes("Running on Alpha"));
    route.jobs[0].say({ type: "question", text: "FIRST-QUESTION is it stuck?" });
    await untilTrue(() => seen("FIRST-QUESTION"), "the call gave way");
    assert.ok(seen("It goes on in the background as"), "it says where the job went");
    assert.ok(seen("/kill"), "and how to end it");
    await lab.until((frame) => frame.type === "tool_execution_start" && JSON.stringify(frame).includes("toolu_wait"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const asked = Date.now();
    route.jobs[0].say({ type: "question", text: "SECOND-QUESTION is it stuck?" });
    await untilTrue(() => seen("SECOND-QUESTION"), "the second question reached an agent that waits");
    assert.ok(Date.now() - asked < 5_000, `read after ${Date.now() - asked} ms, not when \`wait\` ran out`);
    route.jobs[0].end("Exit code 0: THE-RESULT");
    await untilTrue(() => seen("THE-RESULT"), "the result");
  } finally {
    await lab.stop();
    await route.close();
  }
});

test("a helper's overdue job asks the helper, under the name omp gave it, and not the main agent", { skip, timeout: 120_000 }, async () => {
  const route = await stubRoute();
  const lab = await startLab(bin, { args: ["--extension", path.join(here, "extensions", "cody-run-on-worker.ts")], env: route.env });
  try {
    lab.mock.setReply((request) => {
      const names = called(request);
      const helper = JSON.stringify(request.messages).includes("BAKE THE BREAD") && !JSON.stringify(request.messages).includes("ASK-A-HELPER");
      if (helper) return names.includes("run_on_worker") ? [{ type: "text", text: "HELPER-READ-IT" }] : [{ type: "tool_use", id: "toolu_bake", name: "run_on_worker", input: { command: "make bread", i: "Baking" } }];
      if (names.includes("task")) return [{ type: "tool_use", id: "toolu_wait", name: "wait", input: { i: "Waiting for the baker" } }];
      return [{ type: "tool_use", id: "toolu_task", name: "task", input: { name: "Baker", task: "BAKE THE BREAD", solutionSpace: "one fix", i: "Sending a baker" } }];
    });
    await lab.send({ type: "prompt", message: "ASK-A-HELPER" });
    await untilTrue(() => route.jobs.length === 1, "the helper's job started", 60_000);
    assert.equal(route.jobs[0].call.agent, "Baker");
    route.jobs[0].say({ type: "question", text: "THE-QUESTION is it stuck?" });
    const readers = () => lab.mock.requests.filter((entry) => JSON.stringify(entry.body.messages).includes("THE-QUESTION"));
    await untilTrue(() => readers().length > 0, "the helper read it");
    assert.ok(readers().every((entry) => !JSON.stringify(entry.body.messages).includes("ASK-A-HELPER")), "nobody else was asked");
  } finally {
    await lab.stop();
    await route.close();
  }
});
