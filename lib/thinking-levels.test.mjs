import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { engineThinkingLevels, resolveAvailableThinkingLevels, selectableThinkingLevels, thinkingLevelsForMeta } = await jiti.import("./thinking-levels.ts");

test("an engine that names its levels offers exactly those: the running report, else its model list, else none", () => {
  const model = { provider: "antigravity", modelId: "gemini" };
  assert.deepEqual(engineThinkingLevels(model, { ...model, engineLevels: ["low", "high"] }, ["low", "medium"]), ["low", "high"]);
  assert.deepEqual(engineThinkingLevels(model, { provider: "antigravity", modelId: "other", engineLevels: ["low"] }, ["medium"]), ["medium"]);
  // A running model with no thought option (Antigravity's Orchestrator) has none, whatever a stale list says.
  assert.deepEqual(engineThinkingLevels(model, model, ["low"]), []);
  assert.deepEqual(engineThinkingLevels(model, null, undefined), []);
  assert.deepEqual(selectableThinkingLevels(["high", "low"], { auto: false }), ["low", "high"]);
});

const LUNA = { provider: "openai", modelId: "gpt-5.6-luna" };
const LIVE_LUNA = { provider: "openai", modelId: "gpt-5.6-luna", reasoning: true, thinking: { efforts: ["low", "medium", "high", "xhigh", "max"] } };
const LIVE_NON_REASONING = { provider: "openai", modelId: "gpt-4", reasoning: false };

test("catalog ladder wins for a known model", () => {
  assert.deepEqual(
    resolveAvailableThinkingLevels(["off", "low", "medium", "high"], LUNA, LIVE_LUNA),
    ["off", "low", "medium", "high"],
  );
});

test("catalog wins even when the live model differs (user just picked a model)", () => {
  const picked = { provider: "google", modelId: "gemini-4-neon" };
  assert.deepEqual(
    resolveAvailableThinkingLevels(["off", "low", "medium", "high", "xhigh"], picked, LIVE_LUNA),
    ["off", "low", "medium", "high", "xhigh"],
  );
});

test("live model ladder backs a non-catalog model", () => {
  assert.deepEqual(
    resolveAvailableThinkingLevels(undefined, LUNA, LIVE_LUNA),
    ["off", "low", "medium", "high", "xhigh", "max"],
  );
});

test("live non-reasoning model offers only off", () => {
  assert.deepEqual(
    resolveAvailableThinkingLevels(undefined, { provider: "openai", modelId: "gpt-4" }, LIVE_NON_REASONING),
    ["off"],
  );
});

test("live model with no efforts resolves to off only", () => {
  const live = { provider: "custom", modelId: "m", reasoning: true, thinking: {} };
  assert.deepEqual(resolveAvailableThinkingLevels(undefined, { provider: "custom", modelId: "m" }, live), ["off"]);
});

test("null when the live model does not match the current model", () => {
  assert.equal(
    resolveAvailableThinkingLevels(undefined, { provider: "openai-codex", modelId: "gpt-5.6-sol" }, LIVE_LUNA),
    null,
  );
});

test("null when there is no live model", () => {
  assert.equal(resolveAvailableThinkingLevels(undefined, LUNA, null), null);
});

test("null when there is no model at all", () => {
  assert.equal(resolveAvailableThinkingLevels(undefined, null, LIVE_LUNA), null);
});

test("empty catalog array is treated as a miss (no levels)", () => {
  assert.deepEqual(resolveAvailableThinkingLevels([], LUNA, LIVE_LUNA), ["off", "low", "medium", "high", "xhigh", "max"]);
});

test("thinkingLevelsForMeta mirrors the models route ladder", () => {
  assert.deepEqual(thinkingLevelsForMeta({ provider: "x", modelId: "y", reasoning: true, thinking: { efforts: ["minimal", "low"] } }), ["off", "minimal", "low"]);
  assert.deepEqual(thinkingLevelsForMeta({ provider: "x", modelId: "y", reasoning: false }), ["off"]);
  assert.deepEqual(thinkingLevelsForMeta({ provider: "x", modelId: "y" }), ["off"]);
});

test("selectable levels preserve provider-defined efforts outside the built-in UI ladder", () => {
  assert.deepEqual(
    selectableThinkingLevels(["off", "low", "ultra", "provider-max", "ultra"]),
    ["auto", "off", "low", "ultra", "provider-max"],
  );
});

// Fable (Anthropic's tier above Opus) bakes exactly this five-level adaptive
// ladder. Every one of "xhigh" and "max" already has a fixed slot in the
// built-in ordering, so a model whose efforts stop at "max" needs no ladder
// change here — this pins that rather than assuming it.
const FABLE = { provider: "anthropic", modelId: "claude-fable-5-1", reasoning: true, thinking: { efforts: ["low", "medium", "high", "xhigh", "max"] } };

test("a model whose efforts run through xhigh and max keeps the built-in ordering", () => {
  assert.deepEqual(thinkingLevelsForMeta(FABLE), ["off", "low", "medium", "high", "xhigh", "max"]);
  // The composer's actual call: the model-metadata ladder (which already
  // includes "off") run through the same reordering the dropdown renders.
  assert.deepEqual(
    selectableThinkingLevels(thinkingLevelsForMeta(FABLE)),
    ["auto", "off", "low", "medium", "high", "xhigh", "max"],
  );
  assert.deepEqual(resolveAvailableThinkingLevels(undefined, { provider: "anthropic", modelId: "claude-fable-5-1" }, FABLE), [
    "off", "low", "medium", "high", "xhigh", "max",
  ]);
});

// omp 18.10.3+: a model with no capability data has reasoning:false and an
// opt-in ladder marked `unverified`. The ladder must still be offered; an
// older engine never sends the marker, so a non-reasoning model stays off-only.
test("an unverified ladder is offered even though reasoning is false", () => {
  const unverified = { provider: "meta", modelId: "muse-code", reasoning: false, thinking: { unverified: true, efforts: ["low", "medium", "high"] } };
  assert.deepEqual(thinkingLevelsForMeta(unverified), ["off", "low", "medium", "high"]);
  assert.deepEqual(resolveAvailableThinkingLevels(undefined, { provider: "meta", modelId: "muse-code" }, unverified), ["off", "low", "medium", "high"]);
});

// omp 19.8.8+: a model that requires an effort no longer offers "off" (unless it only suppresses it).
test("a model that cannot turn thinking off offers no off", () => {
  const mandatory = { provider: "p", modelId: "m", reasoning: true, thinking: { efforts: ["low", "high"], requiresEffort: true } };
  assert.deepEqual(thinkingLevelsForMeta(mandatory), ["low", "high"]);
  assert.deepEqual(thinkingLevelsForMeta({ ...mandatory, thinking: { ...mandatory.thinking, suppressWhenOff: true } }), ["off", "low", "high"]);
});

test("the unverified marker without a ladder, or a non-reasoning model without it, stays off-only", () => {
  assert.deepEqual(thinkingLevelsForMeta({ provider: "m", modelId: "x", reasoning: false, thinking: { unverified: true, efforts: [] } }), ["off"]);
  assert.deepEqual(thinkingLevelsForMeta({ provider: "m", modelId: "x", reasoning: false, thinking: { efforts: ["low"] } }), ["off"]);
});
