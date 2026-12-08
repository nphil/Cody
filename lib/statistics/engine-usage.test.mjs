import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { IDLE, NOW, allRows, assistantLine, configFor, headerLine, layout, load, scratch, sumRows, writeChat } from "./test-helpers.mjs";

// The session writes its usage log under the agent dir: keep it private (see acp-session.test.mjs).
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "cody-engine-usage-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => fs.rmSync(agentDir, { recursive: true, force: true }));

const { runIndexPass } = await load("./indexer.ts");
const { StatsStore } = await load("./store.ts");
const { recordEngineChatUsage } = await load("./engine-usage.ts");
const { jobLogName, pruneJobLogFiles, ENGINE_CHAT_PURPOSE } = await load("./joblog.ts");
const { buildStatistics, buildDeepDive } = await load("./query.ts");
const { customPeriod } = await load("./days.ts");
const { statisticsProviderFor } = await load("../usage/provider-map.ts");
const { AcpEngineSession } = await load("../harness/acp-session.ts");

const STUB = fileURLToPath(new URL("../harness/acp-agent-stub.mjs", import.meta.url));
const TURN = { input: 100, output: 20, cacheRead: 300, cacheWrite: 0 };
const T = Date.parse("2026-11-10T08:00:00Z");

function setup(t) {
  const dirs = layout(scratch(t));
  return { dirs, store: StatsStore.open(dirs.index, "UTC"), config: configFor(dirs) };
}

const tag = (over = {}) => ({ chat: "claude-abc", provider: "anthropic", model: "claude-x", cwd: "/proj/a", ...over });

test("an engine chat's turns are indexed as that chat's own work, in its project, never as a background job", async (t) => {
  const { dirs, store, config } = setup(t);
  recordEngineChatUsage(tag(), TURN, { dir: dirs.logs, now: T });
  recordEngineChatUsage(tag(), { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 }, { dir: dirs.logs, now: T + 1000 });
  const pass = await runIndexPass(store, config);
  assert.equal(pass.records, 2);
  const rows = allRows(store);
  assert.deepEqual([...new Set(rows.map((r) => r.worker))], ["main"]);
  assert.equal(sumRows(store, "input"), 105);
  const file = [...store.files.values()][0];
  assert.deepEqual([file.kind, file.chat, file.cwd], ["engine", "claude-abc", "/proj/a"]);

  const stats = buildStatistics({
    store,
    now: NOW,
    period: customPeriod("2026-11-01", "2026-11-12"),
    groupBy: "project",
    visible: () => true,
    labels: { titles: new Map([["claude-abc", "Fix the build"]]), projectOf: new Map() },
    status: IDLE,
  });
  assert.equal(stats.totals.messages, 2);
  assert.equal(stats.totals.tokens, 430);
  assert.equal(stats.tree.children[0].key, "/proj/a", "the chat's directory names its project");

  const deep = buildDeepDive({ store, chat: "claude-abc", period: null, labels: { titles: new Map([["claude-abc", "Fix the build"]]), projectOf: new Map() }, status: IDLE });
  assert.equal(deep.title, "Fix the build");
  assert.equal(deep.openable, true, "an engine chat can be opened from the page");
  assert.equal(deep.cwd, "/proj/a");

  // A later pass and a reopened store neither lose the bucket nor double-count it.
  await runIndexPass(store, config);
  const reopened = StatsStore.open(dirs.index, "UTC");
  assert.equal((await runIndexPass(reopened, config)).records, 0);
  assert.equal(sumRows(reopened, "n"), 2);
  assert.equal([...reopened.files.values()].every((f) => !f.gone), true);
});

test("a price is never invented: plan logins stay unpriced until a rate was learnt, unknown providers always do", async (t) => {
  const { dirs, store, config } = setup(t);
  recordEngineChatUsage(tag({ chat: "a", provider: statisticsProviderFor("antigravity"), model: "gemini-x" }), TURN, { dir: dirs.logs, now: T });
  recordEngineChatUsage(tag({ chat: "b", provider: statisticsProviderFor("mystery"), model: "m" }), TURN, { dir: dirs.logs, now: T });
  await runIndexPass(store, config);
  const rows = allRows(store);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.cost, 0);
    assert.equal(row.unpriced, 420, "the tokens are counted as 'price unknown', not as $0");
  }
  assert.equal(store.billingOf("antigravity"), "subscription");
  assert.equal(store.billingOf("mystery"), "unknown");

  // The same model on the same plan, priced in an omp transcript, gives the engine turns a plan estimate.
  const priced = setup(t);
  writeChat(priced.dirs.sessions, "-proj-a", "ompchat", [
    headerLine("ompchat", "/proj/a", "2026-11-10T00:00:00.000Z"),
    assistantLine("m1", "2026-11-10T01:00:00Z", { input: 1000, output: 100, cacheRead: 1000, costParts: { input: 0.1, output: 0.2, cacheRead: 0.05, total: 0.35 }, provider: "anthropic", model: "claude-x" }),
  ]);
  recordEngineChatUsage(tag({ chat: "c" }), TURN, { dir: priced.dirs.logs, now: T });
  await runIndexPass(priced.store, priced.config);
  const engineRow = allRows(priced.store).find((r) => priced.store.files.get(r.file).kind === "engine");
  assert.ok(engineRow.cost > 0, "a learnt rate prices the plan login as an estimate");
  assert.equal(engineRow.unpriced, 0);
});

test("only a person's chats are counted: usage the engine did not report writes nothing, and the log never throws", async (t) => {
  const { dirs } = setup(t);
  recordEngineChatUsage(tag(), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { dir: dirs.logs, now: T });
  recordEngineChatUsage(tag({ chat: "" }), TURN, { dir: dirs.logs, now: T });
  assert.deepEqual(fs.readdirSync(dirs.logs), []);
  const notADirectory = path.join(dirs.index, "file");
  fs.writeFileSync(notADirectory, "x");
  assert.doesNotThrow(() => recordEngineChatUsage(tag(), TURN, { dir: path.join(notADirectory, "sub"), now: T }));
});

test("the usage log is pruned past retention by the same function the indexer and housekeeping call", (t) => {
  const { dirs } = setup(t);
  const old = Date.parse("2024-01-10T00:00:00Z");
  recordEngineChatUsage(tag(), TURN, { dir: dirs.logs, now: old });
  recordEngineChatUsage(tag(), TURN, { dir: dirs.logs, now: T });
  assert.deepEqual(pruneJobLogFiles(dirs.logs, "2026-11-12"), [jobLogName(old)]);
  assert.deepEqual(fs.readdirSync(dirs.logs), [jobLogName(T)]);
  assert.deepEqual(pruneJobLogFiles(path.join(dirs.logs, "missing"), "2026-11-12"), []);
  assert.equal(ENGINE_CHAT_PURPOSE, "engine-chat");
});

test("a finished turn on an engine chat is logged once, under the chat's id, project and the engine's billing provider", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cody-engine-usage-cwd-"));
  const sessionId = `stubengine-${randomUUID()}`;
  const session = new AcpEngineSession(
    {
      id: "claude",
      name: "StubEngine",
      binaryPath: process.execPath,
      args: [STUB],
      env: { ACP_STUB_PROMPT_USAGE: JSON.stringify({ inputTokens: 100, outputTokens: 20, cachedReadTokens: 300 }) },
      setupHint: "",
    },
    { cwd, sessionId },
  );
  const events = [];
  session.onEvent((event) => events.push(event));
  t.after(async () => {
    await session.destroyAndWait();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  await session.waitUntilReady();
  await session.send({ type: "prompt", message: "hi" });
  const deadline = Date.now() + 10_000;
  while (!events.some((event) => event.type === "agent_end")) {
    assert.ok(Date.now() < deadline, "the turn ended");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const dir = path.join(agentDir, "cody-statistics");
  const lines = fs.readdirSync(dir).flatMap((name) => fs.readFileSync(path.join(dir, name), "utf8").split("\n").filter(Boolean));
  const mine = lines.map((line) => JSON.parse(line)).filter((entry) => entry.chat === sessionId);
  assert.equal(mine.length, 1, "one turn, one line");
  assert.equal(mine[0].purpose, ENGINE_CHAT_PURPOSE);
  assert.equal(mine[0].provider, "anthropic", "the claude engine is billed under the plan omp calls anthropic");
  assert.equal(mine[0].cwd, cwd);
  assert.deepEqual([mine[0].usage.input, mine[0].usage.output, mine[0].usage.cacheRead], [100, 20, 300]);
  assert.equal(mine[0].usage.cost.total, 0, "the engine reports no price and none is invented");
  assert.equal(events.filter((event) => event.type === "usage_event").length, 1);
});
