import test from "node:test";
import assert from "node:assert/strict";
import {
  enginePickProvider, engineGroupOpen, engineIdOfProvider, layoutEnginePicker, gatingFor,
  startHandoffChip, reduceHandoffChip, handoffFromToSend, loadEngineInfo, refreshEngineInfo, subscribeEngineInfo,
} from "./engine-capabilities.ts";

const model = (id) => ({ id, name: id.toUpperCase(), thinkingLevels: ["low", "high"] });
const agy = (over = {}) => ({ id: "antigravity", name: "Antigravity", installed: true, signedIn: true, interactiveOnly: true, capabilities: {}, models: [model("flash")], ...over });

test("nothing installed leaves no trace in any picker", () => {
  for (const engines of [[], [agy({ installed: false })]]) {
    for (const [chatEngine, existing] of [[null, false], [null, true], ["antigravity", true]]) {
      const layout = layoutEnginePicker(engines, chatEngine, existing);
      assert.deepEqual(layout, { newChat: [], continueFrom: [], continueOnActive: false });
    }
  }
});

test("a new chat gets a models group when signed in and one sign-in row when signed out", () => {
  assert.deepEqual(layoutEnginePicker([agy()], null, false).newChat.map((g) => [g.kind, g.engineId]), [["models", "antigravity"]]);
  const out = layoutEnginePicker([agy({ signedIn: false, models: [] })], null, false).newChat;
  assert.deepEqual(out, [{ kind: "signin", engineId: "antigravity", name: "Antigravity" }]);
});

test("an existing chat offers the other engine family only under Continue in a new chat", () => {
  const onActive = layoutEnginePicker([agy()], null, true);
  assert.equal(onActive.newChat.length, 0);
  assert.equal(onActive.continueFrom.length, 1);
  const signedOut = layoutEnginePicker([agy({ signedIn: false })], null, true);
  assert.equal(signedOut.continueFrom.length, 0);
  const onAgy = layoutEnginePicker([agy()], "antigravity", true);
  assert.deepEqual([onAgy.continueFrom.length, onAgy.continueOnActive], [0, true]);
});

test("each per-chat engine is ONE group with its own models, so shared model names never repeat under the main list", () => {
  const claude = { ...agy({ id: "claude", name: "Claude Code", interactiveOnly: false, models: [model("opus"), model("sonnet")] }) };
  const codex = { ...agy({ id: "codex", name: "Codex", interactiveOnly: false, models: [model("gpt")] }) };
  const both = [claude, codex, agy({ models: [model("opus")] })];
  const fresh = layoutEnginePicker(both, null, false).newChat;
  assert.deepEqual(fresh.map((g) => [g.engineId, g.kind, g.models.length]), [["claude", "models", 2], ["codex", "models", 1], ["antigravity", "models", 1]]);
  const cont = layoutEnginePicker(both, null, true).continueFrom;
  assert.deepEqual(cont.map((g) => g.engineId), ["claude", "codex", "antigravity"]);
});

test("an engine row is collapsed until it holds the current pick, and a toggle wins either way", () => {
  assert.equal(engineGroupOpen({}, "new:claude", false), false);
  assert.equal(engineGroupOpen({}, "new:claude", true), true);
  assert.equal(engineGroupOpen({ "new:claude": true }, "new:claude", false), true);
  assert.equal(engineGroupOpen({ "new:claude": false }, "new:claude", true), false);
});

test("engine picks round-trip through the provider field and never collide with ordinary providers", () => {
  assert.equal(engineIdOfProvider(enginePickProvider("antigravity")), "antigravity");
  assert.equal(engineIdOfProvider("anthropic"), null);
  assert.equal(engineIdOfProvider(undefined), null);
});

test("interactive-only chats lose scheduling, fork and the follow-up queue and carry a badge", () => {
  assert.deepEqual(gatingFor({ name: "Antigravity", interactiveOnly: true }), { scheduling: false, fork: false, followUpQueue: false, badge: "Antigravity", interactiveOnly: true });
  for (const engine of [null, undefined, { name: "omp", interactiveOnly: false }]) {
    assert.deepEqual(gatingFor(engine), { scheduling: true, fork: true, followUpQueue: true, badge: null, interactiveOnly: false });
  }
});

test("the handoff chip is sent while loading or ready and not once removed or failed", () => {
  let chip = startHandoffChip("s1");
  assert.equal(handoffFromToSend(chip), "s1");
  chip = reduceHandoffChip(chip, { type: "loaded", title: "Fix login" });
  assert.deepEqual([chip.status, chip.title, handoffFromToSend(chip)], ["ready", "Fix login", "s1"]);
  chip = reduceHandoffChip(chip, { type: "remove" });
  assert.equal(handoffFromToSend(chip), null);
  // A late answer cannot bring a removed chip back.
  assert.equal(reduceHandoffChip(chip, { type: "loaded", title: "x" }).status, "removed");
  assert.equal(handoffFromToSend(reduceHandoffChip(startHandoffChip("s2"), { type: "failed" })), null);
  assert.equal(handoffFromToSend(null), null);
});

test("refreshEngineInfo re-reads /api/info once and tells watchers; a plain load never refetches", async () => {
  let calls = 0;
  let installed = false;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ engine: { id: "omp" }, secondaryEngines: installed ? [{ id: "antigravity", installed: true, signedIn: true, capabilities: { chatExtras: false } }] : [] }) };
  };
  assert.equal((await loadEngineInfo()).secondaryEngines.length, 0);
  await loadEngineInfo();
  assert.equal(calls, 1);
  let told = 0;
  const off = subscribeEngineInfo(() => { told += 1; });
  installed = true;
  const next = await refreshEngineInfo();
  off();
  assert.equal(calls, 2);
  assert.equal(told, 1);
  assert.equal(next.secondaryEngines[0].capabilities.chatExtras, false);
  assert.equal((await loadEngineInfo()).secondaryEngines.length, 1);
  assert.equal(calls, 2);
});
