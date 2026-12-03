import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

// The data dir must be set before any module that reads it loads.
const scratch = mkdtempSync(join(tmpdir(), "cody-session-engine-test-"));
process.env.PI_CODING_AGENT_DIR = scratch;
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
delete process.env.OMP_PROFILE;
delete process.env.PI_PROFILE;
delete process.env.CODY_HARNESS;
delete process.env.OMP_WEB_HARNESS;
delete process.env.CODY_SECONDARY_ENGINES;

const state = await jiti.import("./state.ts");
const sessions = await jiti.import("./engine-sessions.ts");
const index = await jiti.import("./index.ts");
const sessionEngine = await jiti.import("./session-engine.ts");

const fake = {
  id: "antigravity",
  displayName: "Antigravity",
  capabilities: {},
  perChat: { interactiveOnly: true, install: async () => ({ version: "0" }), signInStatus: async () => ({ signedIn: false }), cachedModels: () => [] },
  resolveBinary: () => "/bin/true",
};
let indexReads = 0;
const rowsOf = (id) => {
  indexReads += 1;
  return sessions.getEngineSession(id)?.engine;
};
const seam = { list: () => [fake], rowEngine: rowsOf };
const noneInstalled = { list: () => [], rowEngine: rowsOf };

function reset() {
  sessionEngine.invalidatePerChatEngines();
  indexReads = 0;
  sessions.clearEngineSessionsCache();
  rmSync(sessions.getEngineSessionsPath(), { force: true });
  delete process.env.CODY_SECONDARY_ENGINES;
}

test("chats without a per-chat row resolve to the active engine, whichever it is", () => {
  for (const active of ["omp", "claude", "codex"]) {
    reset();
    state.writeEngineState({ activeEngine: active });
    assert.equal(sessionEngine.engineForSession("none"), index.getHarness());
    assert.equal(index.getHarness().id, active);
    for (const engine of ["claude", "codex", "omp"]) {
      sessions.upsertEngineSession(`row-${engine}`, { engine, cwd: "/tmp", title: "t" });
      assert.equal(sessionEngine.engineForSession(`row-${engine}`, seam), index.getHarness());
    }
  }
});

test("an antigravity row resolves to the per-chat adapter only when that adapter exists", () => {
  reset();
  state.writeEngineState({ activeEngine: "omp" });
  sessions.upsertEngineSession("ag", { engine: "antigravity", cwd: "/tmp", title: "t" });
  // No adapter registered under that id: the chat falls back to the active engine.
  assert.equal(sessionEngine.engineForSession("ag", noneInstalled), index.getHarness());
  // An engine that is not installed owns nothing, and the index is not even read.
  assert.equal(indexReads, 0);
  assert.equal(sessionEngine.engineForSession("ag", seam), fake);
  assert.equal(sessionEngine.perChatEngineOf("ag", seam), fake);
  assert.equal(sessionEngine.perChatEngineOf("other", seam), null);
  // Only the row's own chat is affected.
  assert.equal(sessionEngine.engineForSession("other", seam), index.getHarness());
});

test("CODY_SECONDARY_ENGINES=0 switches per-chat resolution off", () => {
  reset();
  state.writeEngineState({ activeEngine: "omp" });
  sessions.upsertEngineSession("ag", { engine: "antigravity", cwd: "/tmp", title: "t" });
  assert.equal(sessionEngine.engineForSession("ag", seam), fake);
  process.env.CODY_SECONDARY_ENGINES = "0";
  assert.equal(sessionEngine.secondaryEnginesEnabled(), false);
  assert.equal(sessionEngine.engineForSession("ag", seam), index.getHarness());
  assert.deepEqual(sessionEngine.perChatEngines(), []);
  assert.equal(sessionEngine.engineForNewChat("antigravity"), null);
  // The real (unseamed) path: nothing is read from the index while off.
  assert.equal(sessionEngine.perChatEngineOf("ag"), null);
  delete process.env.CODY_SECONDARY_ENGINES;
});

test("engineForNewChat refuses ids that are not an available per-chat engine", () => {
  reset();
  state.writeEngineState({ activeEngine: "omp" });
  assert.equal(sessionEngine.engineForNewChat(undefined), index.getHarness());
  assert.equal(sessionEngine.engineForNewChat(""), index.getHarness());
  assert.equal(sessionEngine.engineForNewChat("nonsense"), null);
  // Claude Code and Codex are app-wide engines, never per-chat ones.
  assert.equal(sessionEngine.engineForNewChat("claude"), null);
  assert.equal(sessionEngine.engineForNewChat("codex"), null);
});

test("with nothing installed the real path is the active engine and the list is cached", () => {
  reset();
  state.writeEngineState({ activeEngine: "omp" });
  const first = sessionEngine.perChatEngines();
  assert.equal(sessionEngine.perChatEngines(), first);
  sessionEngine.invalidatePerChatEngines();
  assert.notEqual(sessionEngine.perChatEngines(), first);
  if (first.length === 0) {
    sessions.upsertEngineSession("ag", { engine: "antigravity", cwd: "/tmp", title: "t" });
    assert.equal(sessionEngine.engineForSession("ag"), index.getHarness());
  }
});

test("interactive-only follows the row's engine, not install state or the kill switch", () => {
  reset();
  const real = index.listHarnesses().find((adapter) => adapter.perChat);
  if (!real) return; // adapter not registered in this build
  sessions.upsertEngineSession("ag-io", { engine: real.id, cwd: "/tmp", title: "t" });
  sessions.upsertEngineSession("omp-io", { engine: "claude", cwd: "/tmp", title: "t" });
  process.env.CODY_SECONDARY_ENGINES = "0";
  assert.equal(sessionEngine.isInteractiveOnlySession("ag-io"), real.perChat.interactiveOnly === true);
  assert.equal(sessionEngine.isInteractiveOnlySession("omp-io"), false);
  assert.equal(sessionEngine.isInteractiveOnlySession("unknown"), false);
  delete process.env.CODY_SECONDARY_ENGINES;
});

test("a per-chat engine never becomes the app-wide engine", () => {
  reset();
  const real = index.listHarnesses().find((adapter) => adapter.perChat);
  if (!real) return;
  state.writeEngineState({ activeEngine: real.id });
  assert.equal(index.getHarness().perChat, undefined);
  state.writeEngineState({ activeEngine: null });
  process.env.CODY_HARNESS = real.id;
  assert.throws(() => index.getHarness(), /Unknown CODY_HARNESS/);
  delete process.env.CODY_HARNESS;
});
