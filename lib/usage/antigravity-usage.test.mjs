import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { parseAgyUsage, fetchAntigravityUsage } = await jiti.import("./antigravity-usage.ts");
const { constrainingWindows } = await jiti.import("./quota-tiers.ts");
const { usageProviderFor, usageDisplayProviderFor } = await jiti.import("./provider-map.ts");

const FIXTURE = readFileSync(new URL("../fixtures/agy-1.5.25-usage.json", import.meta.url), "utf8");
const NOW = Date.parse("2026-12-06T00:00:00Z");

test("agy's groups become one Antigravity account with used percentages and real reset times", () => {
  const account = parseAgyUsage(FIXTURE, NOW, "me@example.com");
  assert.equal(account.provider, "antigravity");
  assert.equal(account.label, "Antigravity");
  assert.equal(account.identity, "me@example.com");
  assert.equal(account.windows.length, 4);
  const gemini5h = account.windows.find((w) => w.id === "antigravity:gemini-5h");
  assert.equal(gemini5h.label, "Gemini Models · 5-hour");
  assert.equal(gemini5h.utilization, 1.2, "used = 1 - remaining");
  assert.equal(gemini5h.resetsAt, "2026-12-06T03:33:33.000Z");
  assert.equal(gemini5h.windowMs, 5 * 3600_000);
  assert.equal(account.windows.find((w) => w.id === "antigravity:gemini-weekly").windowMs, 7 * 86_400_000);
  assert.equal(account.measuredAt, new Date(NOW).toISOString());
});

test("a 1970 reset time means unused or unknown, not a reset in the past", () => {
  const account = parseAgyUsage(FIXTURE, NOW);
  const claude = account.windows.filter((w) => w.label.startsWith("Claude and GPT models"));
  assert.equal(claude.length, 2);
  for (const window of claude) {
    assert.equal(window.resetsAt, null);
    assert.equal(window.utilization, 0);
  }
});

test("a bucket without a usable fraction is skipped, never shown as 0% used; nothing measurable is no account", () => {
  const broken = JSON.stringify({ command: { data: { groups: [{ name: "G", buckets: [{ id: "a", window: "5h" }, { id: "b", window: "weekly", remaining_fraction: "lots" }] }] } } });
  assert.equal(parseAgyUsage(broken, NOW), null);
  assert.equal(parseAgyUsage("not json", NOW), null);
  assert.equal(parseAgyUsage("{}", NOW), null);
});

test("the composer shows the group that matches the chat's model", () => {
  const { windows } = parseAgyUsage(FIXTURE, NOW);
  const labelsFor = (id) => constrainingWindows(windows, "antigravity", id).map((w) => w.label.split(" · ")[0]);
  assert.deepEqual([...new Set(labelsFor("gemini-4-neon"))], ["Gemini Models"]);
  assert.deepEqual([...new Set(labelsFor("Claude Opus 5.5"))], ["Claude and GPT models"]);
  assert.deepEqual(labelsFor("some-unlisted-model"), [], "an unmatched model borrows no group");
  assert.equal(labelsFor("").length, 4, "no model named: every group");
});

test("Orchestrator chats find their quota group, though agy's id shares no words with the group's display name", () => {
  const known = [
    { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
    { id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  ];
  const { windows } = parseAgyUsage(FIXTURE, NOW, null, known);
  const labelsFor = (id) => [...new Set(constrainingWindows(windows, "antigravity", id).map((w) => w.label.split(" · ")[0]))];
  assert.deepEqual(labelsFor("gemini-pro-orchestrator-neon"), ["Gemini Models"]);
  assert.deepEqual(labelsFor("gemini-pro-orchestrator"), ["Gemini Models"], "Orchestrator (Carbon) runs as plain gemini-pro-orchestrator");
  assert.deepEqual(labelsFor("gemini-pro-orchestrator-argon"), ["Gemini Models"]);
  assert.deepEqual(labelsFor("claude-opus-5-5"), ["Claude and GPT models"]);
  // Without the model list the old behaviour stands: names still match.
  assert.deepEqual([...new Set(constrainingWindows(parseAgyUsage(FIXTURE, NOW).windows, "antigravity", "gemini-4-neon").map((w) => w.label.split(" · ")[0]))], ["Gemini Models"]);
});

test("these numbers are display only: routing's provider map never returns Antigravity", () => {
  assert.equal(usageProviderFor("antigravity", "antigravity"), null);
  assert.equal(usageDisplayProviderFor("antigravity", "antigravity"), "antigravity");
  assert.equal(usageDisplayProviderFor("claude", "claude"), "anthropic");
  assert.equal(usageDisplayProviderFor("codex", "other"), null);
});

test("with agy not installed nothing is read at all", async () => {
  const saved = process.env.CODY_AGY_BIN;
  process.env.CODY_AGY_BIN = "/nonexistent/agy";
  try {
    assert.equal(await fetchAntigravityUsage(NOW), null);
  } finally {
    if (saved === undefined) delete process.env.CODY_AGY_BIN;
    else process.env.CODY_AGY_BIN = saved;
  }
});
