import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { ompTestPackageBin, ompTestPackageSkip } from "./omp-test-package.mjs";
import { ompVersionOf, startLab } from "./fixtures/model-controls/rpc-lab.mjs";

/**
 * How omp stores a helper agent's reasoning level, proved on a REAL omp child against a fake Anthropic server
 * (no real model call): the level is the `:level` suffix of `task.agentModelOverrides.<agent>`, on a role alias
 * or an exact model, and the helper's own session records the level it started at. What this fixes in
 * Settings › Models › Helper agents is written down in docs/agents/subagents.md (Reasoning level).
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { versionAtLeast } = await jiti.import("./omp-cli.ts");

const bin = ompTestPackageBin();
const version = ompTestPackageSkip() ? null : ompVersionOf(bin);
// omp 19.8.5+ holds a helper at its parent's level (19.8.7+ can turn that off); 19.8.8+ turns "off" into the lowest
// effort on a model that cannot turn thinking off.
const parentCaps = Boolean(version && versionAtLeast(version, [19, 8, 5]));
const offLevel = version && versionAtLeast(version, [19, 8, 8]) ? "minimal" : "off";
const realSkip = ompTestPackageSkip() || (version && !versionAtLeast(version, [19, 0, 0]) ? "these proofs cover omp 19.0 and later" : false);

const files = (dir) => readdirSync(dir).flatMap((name) => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? files(full) : [full];
});

/** The level and model entries of the helper's own session file (a child lives in a folder named after its parent session). */
function helperSession(agentDir) {
  const sessions = path.join(agentDir, "sessions");
  const child = files(sessions).find((file) => file.endsWith(".jsonl") && path.relative(sessions, file).split(path.sep).length === 3);
  assert.ok(child, "the helper wrote a session file");
  const entries = readFileSync(child, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return {
    levels: entries.filter((entry) => entry.type === "thinking_level_change").map((entry) => entry.thinkingLevel),
    models: entries.filter((entry) => entry.type === "model_change").map((entry) => entry.model),
  };
}

/** Run one `task` helper under `config` and report what it started on. */
async function spawnHelper(config, call = {}) {
  const lab = await startLab(bin, {
    configYml: `advisor:\n  enabled: false\nmodelRoles:\n  default: mock/claude-opus-5-5\n  smol: mock/claude-haiku-5-5\n  slow: mock/claude-opus-5-6:high\n  task: mock/claude-opus-5-6\n${config}`,
  });
  try {
    let spawned = false;
    lab.mock.setReply((request) => {
      const last = request.messages?.at(-1);
      const text = typeof last?.content === "string" ? last.content : (last?.content ?? []).map((block) => block.text ?? "").join("");
      if (text.includes("SPAWN") && !spawned) {
        spawned = true;
        return [{ type: "tool_use", id: "toolu_lab", name: "task", input: { agent: "task", task: "do the thing", solutionSpace: "none", ...call } }];
      }
      return [{ type: "text", text: "OK" }];
    });
    const from = lab.frames.length;
    await lab.send({ type: "prompt", message: "SPAWN a helper" });
    await lab.settled({ from, timeoutMs: 60_000 });
    return helperSession(lab.agentDir);
  } finally {
    await lab.stop();
  }
}

const overrides = (value, extra = "") => `task:\n${extra}  agentModelOverrides:\n    task: '${value}'\n`;

test("a level on a role alias or an exact model is what a helper started without an effort runs at", { skip: realSkip, timeout: 120_000 }, async () => {
  assert.deepEqual(await spawnHelper(overrides("@task")), { levels: [], models: ["mock/claude-opus-5-6"] }, "no level stored: omp's own choice, nothing recorded");
  assert.deepEqual(await spawnHelper(overrides("@task:low")), { levels: ["low"], models: ["mock/claude-opus-5-6"] });
  assert.deepEqual(await spawnHelper(overrides("mock/claude-opus-5-6:low")), { levels: ["low"], models: ["mock/claude-opus-5-6"] });
  assert.deepEqual(await spawnHelper(overrides("mock/claude-opus-5-6:off")), { levels: [offLevel], models: ["mock/claude-opus-5-6"] });
});

test("a role's own level is what Auto means for it, and a level stored on the override replaces it", { skip: realSkip, timeout: 120_000 }, async () => {
  assert.deepEqual((await spawnHelper(overrides("@slow"))).levels, ["high"], "slow carries :high itself");
  assert.deepEqual((await spawnHelper(overrides("@slow:low"))).levels, ["low"]);
});

test("task.maxEffort caps an agent's own effort request but not the level stored for it", { skip: realSkip, timeout: 120_000 }, async () => {
  assert.deepEqual((await spawnHelper(overrides("@task:xhigh", "  maxEffort: high\n"))).levels, [parentCaps ? "high" : "xhigh"], "maxEffort does not clamp the stored level; the chat's own level does");
  if (version && versionAtLeast(version, [19, 8, 7])) {
    assert.deepEqual((await spawnHelper(overrides("@task:xhigh", "  maxEffort: high\n  capEffortAtParent: false\n"))).levels, ["xhigh"], "with the parent cap off the stored level is kept");
  }
  const asked = overrides("@task:low", "  maxEffort: high\n  enableEffort: true\n");
  assert.deepEqual((await spawnHelper(asked, { effort: "hi" })).levels, ["high"], "the agent's own effort beats the stored level, and the ceiling caps it");
});
