import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/**
 * A person can always interject: whatever tool runs, the agent reads the message at once and the work goes on.
 * Tools that run as shell commands get that from omp's `bash`; a tool the model calls directly has to be wrapped in
 * stepsAside (lib/omp/step-aside.ts). This runs every extension Cody ships, so a new one cannot forget it. What the
 * wrapper does is tested with run_on_worker (cody-run-on-worker.test.mjs, worker-job-message.test.mjs).
 */
const agentDir = mkdtempSync(join(tmpdir(), "cody-step-aside-"));
after(() => rmSync(agentDir, { recursive: true, force: true }));
writeFileSync(join(agentDir, "cody-on-demand-mcp.json"), JSON.stringify({ version: 1, servers: { demo: { purpose: "a toolset", config: { command: "true" } } } }));
// Set before the import: an extension offers its tools only inside a Cody chat.
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: agentDir,
  CODY_WORKERS_ENDPOINT: "http://127.0.0.1:1/w", CODY_WORKERS_SESSION: "s", CODY_WORKERS_TOKEN: "t",
  CODY_SHARED_BROWSER_ENDPOINT: "http://127.0.0.1:1/b", CODY_SHARED_BROWSER_TOKEN: "t",
});

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { isStepAside } = await jiti.import("./step-aside.ts");
const folder = new URL("./extensions/", import.meta.url).pathname;

test("every tool an agent calls directly gives way when a person writes", async () => {
  const direct = [];
  for (const file of readdirSync(folder).filter((name) => name.endsWith(".ts"))) {
    const extension = (await jiti.import(join(folder, file))).default;
    assert.equal(typeof extension, "function", `${file} is an extension`);
    const tools = [];
    const known = { registerTool: (tool) => tools.push(tool), getActiveTools: () => ["bash"], pi: { VERSION: "19.8.14" } };
    await extension(new Proxy(known, { get: (target, key) => target[key] ?? (() => undefined) }));
    for (const tool of tools.filter((entry) => entry.loadMode === "essential")) {
      direct.push(tool.name);
      assert.ok(isStepAside(tool.execute), `${tool.name} (${file}) would hold a message back while it runs: make its execute with stepsAside() from lib/omp/step-aside.ts`);
    }
  }
  assert.deepEqual(direct.sort(), ["load_tools", "run_on_worker"], "the tools this test is about were really offered");
});
