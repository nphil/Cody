import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const agentDir = mkdtempSync(join(tmpdir(), "cody-engine-sessions-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { clearEngineSessionsCache, getEngineSession, listEngineSessions, touchEngineSession, upsertEngineSession } = await jiti.import("./engine-sessions.ts");

const OLD = "2025-01-01T00:00:00.000Z";

test("renaming or retitling a chat does not move it up the recent list", () => {
  clearEngineSessionsCache();
  upsertEngineSession("a", { engine: "claude", title: "first", updatedAt: OLD });
  upsertEngineSession("b", { engine: "claude", title: "second", updatedAt: "2025-06-01T00:00:00.000Z" });

  // The person renames the older chat, and the agent proposes a title for it.
  upsertEngineSession("a", { engine: "claude", title: "renamed" });
  upsertEngineSession("a", { engine: "claude", engineSessionId: "native-1", cwd: "/work" });

  const a = getEngineSession("a");
  assert.equal(a.title, "renamed");
  assert.equal(a.engineSessionId, "native-1");
  assert.equal(a.updatedAt, OLD, "bookkeeping is not activity");
  assert.deepEqual(listEngineSessions("claude").map((entry) => entry.sessionId), ["b", "a"]);
});

test("a new chat is listed from the moment it is created", () => {
  const before = Date.now();
  const row = upsertEngineSession("fresh", { engine: "claude" });
  assert.equal(row.updatedAt, row.createdAt);
  assert.ok(Date.parse(row.updatedAt) >= before);
});

test("activity moves a chat to the top, and only that chat", () => {
  upsertEngineSession("quiet", { engine: "claude", updatedAt: "2025-09-01T00:00:00.000Z" });
  upsertEngineSession("busy", { engine: "claude", updatedAt: OLD });
  const created = getEngineSession("busy").createdAt;

  const touched = touchEngineSession("busy");
  assert.ok(touched.updatedAt > "2025-09-01T00:00:00.000Z");
  assert.equal(getEngineSession("busy").updatedAt, touched.updatedAt);
  assert.equal(touched.createdAt, created, "the creation time stays");
  assert.equal(listEngineSessions("claude")[0].sessionId, "busy");
  assert.equal(getEngineSession("quiet").updatedAt, "2025-09-01T00:00:00.000Z");
});

test("a chat the index does not know is not invented by activity", () => {
  assert.equal(touchEngineSession("ghost"), null);
  assert.equal(getEngineSession("ghost"), null);
  assert.ok(!listEngineSessions().some((entry) => entry.sessionId === "ghost"));
});
