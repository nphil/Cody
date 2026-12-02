import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * PUT /api/omp-agents: the one write behind Settings › Models › Helper agents. A role or an exact model may end in
 * a reasoning level; the route stores it surgically in config.yml and refuses what is not a choice. The agent folder
 * is redirected before anything imports it, so the real config.yml is never named.
 */
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cody-omp-agents-route-"));
process.env.PI_CODING_AGENT_DIR = scratch;
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const route = await jiti.import("../app/api/omp-agents/route.ts");
const config = path.join(scratch, "config.yml");

const put = (body) => route.PUT(new Request("http://cody.test/api/omp-agents", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

test("a level is stored on the role or the exact model, replaced by the next one, and removed by Auto", async () => {
  fs.writeFileSync(config, "task:\n  maxEffort: high\n");
  assert.equal((await put({ agent: "task", model: "@task:medium" })).status, 200);
  assert.match(fs.readFileSync(config, "utf8"), /task: "@task:medium"/);
  assert.equal((await put({ agent: "task", model: "anthropic/claude-sonnet-5-5:low" })).status, 200);
  assert.match(fs.readFileSync(config, "utf8"), /task: "anthropic\/claude-sonnet-5-5:low"/);
  assert.equal((await put({ agent: "task", model: "anthropic/claude-sonnet-5-5" })).status, 200);
  const text = fs.readFileSync(config, "utf8");
  assert.match(text, /task: "anthropic\/claude-sonnet-5-5"$/m);
  assert.match(text, /maxEffort: high/, "the ceiling is not touched");
});

test("a value that is not a role or an exact model, with or without a level, is refused and writes nothing", async () => {
  fs.writeFileSync(config, "task:\n  agentModelOverrides:\n    task: \"@task\"\n");
  for (const model of ["@task:bogus", "@task:inherit", "opus:high", "", 4, undefined]) {
    const res = await put({ agent: "task", model });
    assert.equal(res.status, 400, JSON.stringify(model));
    assert.equal((await res.json()).code, "model_invalid");
  }
  assert.equal((await put({ agent: "../x", model: "@task:low" })).status, 400);
  assert.equal(fs.readFileSync(config, "utf8"), "task:\n  agentModelOverrides:\n    task: \"@task\"\n");
});
