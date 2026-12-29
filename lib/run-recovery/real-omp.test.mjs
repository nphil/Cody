import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { ompTestPackageBin, ompTestPackageSkip } from "../omp/omp-test-package.mjs";
import { startAnthropicMock, stopDaemonsOf } from "../omp/fixtures/model-controls/rpc-lab.mjs";

/**
 * A server killed while a REAL omp chat works, and the next one picking it up, against a fake model.
 *
 * What the agent is told it lost is read from the lines omp writes for itself, which no protocol promises.
 * The first version of the reader passed every test with a stand-in engine and named nothing with the real
 * one: omp answers every open call when it opens a chat again, before it says it did. Run on every omp update.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const bin = ompTestPackageBin();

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
const CONFIG_YML = `advisor:
  enabled: false
modelRoles:
  default: mock/claude-opus-5-5
  smol: mock/claude-opus-5-5
  task: mock/claude-opus-5-5
`;

/** A Cody server of its own, as far as run recovery is concerned: it starts one chat and is killed in the middle of it. */
const SERVER = String.raw`
import { createJiti } from "jiti";
const jiti = createJiti(process.env.TEST_FILE, { tsconfigPaths: true });
const { startRunRecovery } = await jiti.import("./supervisor.ts");
const { startRpcSession } = await jiti.import("../rpc-manager.ts");
startRunRecovery({ send: () => {}, limits: { bootDelayMs: 600_000 } });
const { session } = await startRpcSession("__new__lab", "", process.env.WORK);
await session.send({ type: "prompt", message: "THE JOB" });
console.log("session " + session.sessionId);
setInterval(() => {}, 1_000);
`;

const texts = (message) => (typeof message.content === "string" ? [message.content] : (message.content ?? []).filter((block) => block.type === "text").map((block) => block.text));
const allText = (request) => request.messages.flatMap(texts).join("\n");
/** The tools the chat has called so far; omp sends their names back with a leading underscore. */
const usedTools = (request) => request.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_use").map((block) => block.name.replace(/^_/, ""));

for (const signal of ["SIGKILL", "SIGTERM"]) {
  test(`the real engine, its server ended by ${signal}: the chat is told what it had running, by name`, { skip: ompTestPackageSkip(), timeout: 120_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "cody-recovery-omp-"));
    const agentDir = path.join(root, "agent");
    const work = path.join(root, "work");
    for (const dir of [agentDir, work]) mkdirSync(dir, { recursive: true });
    const mock = await startAnthropicMock();
    writeFileSync(path.join(agentDir, "models.yml"), MODELS_YML(mock.port));
    writeFileSync(path.join(agentDir, "config.yml"), CONFIG_YML);
    let calls = 0;
    const use = (name, input) => [{ type: "tool_use", id: `toolu_${(calls += 1)}`, name, input }];
    let news = null;
    mock.setReply((request) => {
      const text = allText(request);
      if (!text.includes("THE JOB")) return text.includes("DIG HERE") ? use("bash", { command: "sleep 600", timeout: 700, i: "Digging" }) : [{ type: "text", text: "OK" }];
      news = request.messages.filter((message) => message.role === "user").flatMap(texts).find((part) => part.startsWith("This is an automatic message from Cody")) ?? news;
      if (news) return [{ type: "text", text: "Carrying on." }];
      return usedTools(request).includes("task")
        ? use("bash", { command: "sleep 600", timeout: 700, i: "Waiting for the oven" })
        : use("task", { name: "Digger", task: "DIG HERE", solutionSpace: "one fix", i: "Sending a digger" });
    });
    const saved = { ...process.env };
    Object.assign(process.env, { HOME: root, PI_CODING_AGENT_DIR: agentDir, CODY_ACCOUNTS_DIR: path.join(root, "accounts"), CODY_SCRATCH_ROOT: path.join(root, "scratch"), CODY_OMP_BIN: bin, PI_CONFIG_FILES: "", WORK: work, TEST_FILE: import.meta.filename });
    delete process.env.CODY_RUN_RECOVERY;
    const { invalidateOmpCliCache } = await jiti.import("../omp/omp-cli.ts");
    const { getRpcSession } = await jiti.import("../rpc-manager.ts");
    const { createRunRecovery } = await jiti.import("./supervisor.ts");
    const { turnWasLost } = await jiti.import("../stream-recovery.ts");
    invalidateOmpCliCache();
    let server;
    let sessionId;
    try {
      server = spawn(process.execPath, ["--input-type=module", "-e", SERVER], { cwd: path.resolve(import.meta.dirname, "../.."), stdio: ["ignore", "pipe", "inherit"], detached: true });
      const gone = new Promise((resolve) => server.once("exit", resolve));
      sessionId = await new Promise((resolve, reject) => {
        let out = "";
        server.stdout.on("data", (chunk) => {
          out += chunk;
          const found = /^session (\S+)$/m.exec(out)?.[1];
          if (found) resolve(found);
        });
        void gone.then(() => reject(new Error(`the server ended early: ${out}`)));
      });
      const working = () => mock.requests.some(({ body }) => usedTools(body).includes("task") && allText(body).includes("THE JOB")) && mock.requests.some(({ body }) => allText(body).includes("DIG HERE") && !allText(body).includes("THE JOB"));
      for (const until = Date.now() + 60_000; !working(); await new Promise((resolve) => setTimeout(resolve, 100))) assert.ok(Date.now() < until, `the chat never got to work; the model was asked: ${JSON.stringify(mock.requests.map(({ body }) => [usedTools(body), allText(body).slice(-160)]))}`);
      // The call it is in has to be on disk, as it is within the first moments of any real one.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      // An orderly stop is what Docker does: the server alone is told, closes its engines, and everything is killed a while later.
      if (signal === "SIGTERM") {
        process.kill(server.pid, signal);
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
      process.kill(-server.pid, "SIGKILL");
      await gone;

      assert.equal(await createRunRecovery({ send: () => {}, pressureReason: () => null, diskRefusal: () => null }).resume(), 1);
      for (const until = Date.now() + 30_000; !news; await new Promise((resolve) => setTimeout(resolve, 100))) assert.ok(Date.now() < until, "the message never reached the model");
      assert.match(news, /\nCut off: `bash` \(Waiting for the oven\)\.\n/);
      assert.match(news, /\nHelpers that were working: `Digger`\. They are stopped, not lost/);
      const written = readFileSync(getRpcSession(sessionId).sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(written.filter((entry) => entry.customType === "session_activation").length, 2, "the same chat, opened again");
      // What a page that waited reads before anybody picks the chat up again: however omp closed the turn, it did not end.
      const messages = written.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
      const cut = messages.slice(0, messages.findIndex((message) => texts(message).some((text) => text.startsWith("This is an automatic message from Cody"))));
      assert.equal(turnWasLost([messages[0]], cut), true, JSON.stringify(cut.at(-1)));
    } finally {
      try { process.kill(-server.pid, "SIGKILL"); } catch { /* gone */ }
      if (sessionId) await getRpcSession(sessionId)?.destroyAndWait();
      await mock.close();
      await stopDaemonsOf(root);
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      invalidateOmpCliCache();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
}
