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
