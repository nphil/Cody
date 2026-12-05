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
// A machine with the real agy installed must not change what "installed" means here.
process.env.CODY_AGY_BIN = join(scratch, "no-agy");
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
const interactiveOnly = await jiti.import("../interactive-only.ts");
const engineBin = await jiti.import("./engine-bin.ts");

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
  // Claude Code and Codex are not installed here, so they are not an available per-chat engine.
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
  const real = index.getHarnessById("antigravity");
  sessions.upsertEngineSession("ag-io", { engine: real.id, cwd: "/tmp", title: "t" });
  sessions.upsertEngineSession("omp-io", { engine: "claude", cwd: "/tmp", title: "t" });
  process.env.CODY_SECONDARY_ENGINES = "0";
  assert.equal(sessionEngine.isInteractiveOnlySession("ag-io"), true);
  assert.equal(sessionEngine.isInteractiveOnlySession("omp-io"), false);
  assert.equal(sessionEngine.isInteractiveOnlySession("unknown"), false);
  delete process.env.CODY_SECONDARY_ENGINES;
});

test("a per-chat engine that is not app-wide never becomes the app-wide engine", () => {
  reset();
  const agy = index.getHarnessById("antigravity");
  assert.equal(agy.perChat.appWide, false);
  state.writeEngineState({ activeEngine: "antigravity" });
  assert.equal(index.getHarness().perChat, undefined);
  assert.throws(() => index.selectHarness("antigravity"), /cannot be the app-wide engine/);
  state.writeEngineState({ activeEngine: null });
  process.env.CODY_HARNESS = "antigravity";
  assert.throws(() => index.getHarness(), /Unknown CODY_HARNESS/);
  delete process.env.CODY_HARNESS;
});

test("Claude Code and Codex are per-chat engines that stay selectable as the app-wide engine", () => {
  reset();
  for (const id of ["claude", "codex"]) {
    const adapter = index.getHarnessById(id);
    assert.equal(adapter.perChat.appWide, true);
    assert.equal(adapter.perChat.interactiveOnly, false);
    assert.equal(index.selectHarness(id), adapter);
    assert.equal(index.getHarness(), adapter);
    state.writeEngineState({ activeEngine: null });
    process.env.CODY_HARNESS = id;
    assert.equal(index.getHarness(), adapter);
    delete process.env.CODY_HARNESS;
  }
});

test("the app-wide picker offers omp and pi, plus Claude Code or Codex only while it is the active engine", () => {
  reset();
  state.writeEngineState({ activeEngine: "omp" });
  assert.deepEqual(index.appWideChoices().map((a) => a.id), ["omp", "pi"]);
  state.writeEngineState({ activeEngine: "codex" });
  assert.deepEqual(index.appWideChoices().map((a) => a.id), ["omp", "pi", "codex"]);
  state.writeEngineState({ activeEngine: "claude" });
  assert.deepEqual(index.appWideChoices().map((a) => a.id), ["omp", "pi", "claude"]);
});

test("installed Claude and Codex chats resolve to their adapter beside omp, and are plain active-engine chats otherwise", () => {
  reset();
  const bins = engineBin;
  process.env.CODY_CLAUDE_BIN = "/bin/true";
  process.env.CODY_CODEX_BIN = "/bin/true";
  bins.invalidateEngineBinCache();
  try {
    const claude = index.getHarnessById("claude");
    const codex = index.getHarnessById("codex");
    sessions.upsertEngineSession("c1", { engine: "claude", cwd: "/tmp", title: "t" });
    sessions.upsertEngineSession("x1", { engine: "codex", cwd: "/tmp", title: "t" });
    state.writeEngineState({ activeEngine: "omp" });
    assert.deepEqual(sessionEngine.perChatEngines().map((a) => a.id), ["claude", "codex"]);
    assert.equal(sessionEngine.engineForSession("c1"), claude);
    assert.equal(sessionEngine.engineForSession("x1"), codex);
    assert.equal(sessionEngine.engineForNewChat("codex"), codex);
    // Not interactive-only: automation (scheduling, send_to_chat) is not refused for these chats.
    assert.equal(interactiveOnly.interactiveOnlyRefusal("c1"), null);
    assert.equal(interactiveOnly.interactiveOnlyRefusal("x1"), null);
    assert.equal(sessionEngine.isInteractiveOnlySession("c1"), false);
    // The active engine is simply the active engine, not a second one.
    sessionEngine.invalidatePerChatEngines();
    state.writeEngineState({ activeEngine: "claude" });
    assert.deepEqual(sessionEngine.perChatEngines().map((a) => a.id), ["codex"]);
    assert.equal(sessionEngine.engineForSession("c1"), index.getHarness());
    // Switched off: every chat is on the active engine again.
    sessionEngine.invalidatePerChatEngines();
    state.writeEngineState({ activeEngine: "omp" });
    process.env.CODY_SECONDARY_ENGINES = "0";
    assert.equal(sessionEngine.engineForSession("c1"), index.getHarness());
    assert.deepEqual(sessionEngine.perChatEngines(), []);
  } finally {
    delete process.env.CODY_CLAUDE_BIN;
    delete process.env.CODY_CODEX_BIN;
    delete process.env.CODY_SECONDARY_ENGINES;
    bins.invalidateEngineBinCache();
    sessionEngine.invalidatePerChatEngines();
  }
});

test("roster rows for Claude Code and Codex carry their name, tagline, sign-in id and an npm Remove only for Cody's own copy", async () => {
  reset();
  const bins = engineBin;
  const perChat = await jiti.import("./per-chat.ts");
  process.env.CODY_CLAUDE_BIN = "/bin/true";
  bins.invalidateEngineBinCache();
  try {
    const claude = index.getHarnessById("claude");
    const info = await perChat.describePerChatEngine(claude);
    assert.deepEqual([info.id, info.name, info.interactiveOnly, info.loginProviderId], ["claude", "Claude Code", false, "claude"]);
    assert.equal(info.installed, true);
    assert.equal(info.tagline, claude.tagline);
    // /bin/true is outside Cody's tools folder: Remove is not offered.
    assert.equal(info.removable, false);
    const codex = await perChat.describePerChatEngine(index.getHarnessById("codex"));
    assert.equal(codex.loginProviderId, "chatgpt");
  } finally {
    delete process.env.CODY_CLAUDE_BIN;
    bins.invalidateEngineBinCache();
  }
});
