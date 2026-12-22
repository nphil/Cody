import assert from "node:assert/strict";
import test from "node:test";
import { derivePersistedContextUsage, readLiveContextUsage } from "./context-usage.ts";
import { ReadOrder } from "./read-order.ts";
import { compactionRewroteContext } from "./compaction-status.ts";
import { createTrailingRunner } from "./trailing-run.ts";

const activeModel = { provider: "provider-a", modelId: "model-a" };
const modelList = [{ id: "model-a", provider: "provider-a", contextWindow: 200 }];

function assistant(overrides = {}) {
  return {
    role: "assistant",
    content: [],
    model: "model-a",
    provider: "provider-a",
    ...overrides,
  };
}

function usage(input, cacheRead, cacheWrite) {
  return {
    input,
    output: 99,
    cacheRead,
    cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

test("prefers the latest assistant snapshot regardless of message model", () => {
  const messages = [
    assistant({ contextSnapshot: { promptTokens: 20 } }),
    { role: "user", content: "continue" },
    assistant({
      model: "another-model",
      provider: "another-provider",
      contextSnapshot: { promptTokens: 50 },
      usage: usage(180, 10, 10),
    }),
  ];
  const before = structuredClone(messages);

  assert.deepEqual(derivePersistedContextUsage(messages, activeModel, modelList), {
    percent: 25,
    contextWindow: 200,
    tokens: 50,
  });
  assert.deepEqual(messages, before);
});

test("falls back to prompt-side usage totals", () => {
  const messages = [assistant({ usage: usage(30, 10, 5) })];

  assert.deepEqual(derivePersistedContextUsage(messages, activeModel, modelList), {
    percent: 22.5,
    contextWindow: 200,
    tokens: 45,
  });
});

test("requires a matching positive model window and an assistant estimate", () => {
  const messages = [assistant({ contextSnapshot: { promptTokens: 10 } })];

  assert.equal(derivePersistedContextUsage([], activeModel, modelList), null);
  assert.equal(derivePersistedContextUsage([{ role: "user", content: "hello" }], activeModel, modelList), null);
  assert.equal(derivePersistedContextUsage(messages, null, modelList), null);
  assert.equal(derivePersistedContextUsage(messages, activeModel, []), null);
  assert.equal(derivePersistedContextUsage(messages, activeModel, [{ ...modelList[0], contextWindow: 0 }]), null);
  assert.equal(derivePersistedContextUsage(messages, activeModel, [{ ...modelList[0], contextWindow: -1 }]), null);
  assert.equal(derivePersistedContextUsage(messages, activeModel, [{ ...modelList[0], contextWindow: Number.NaN }]), null);
  assert.equal(derivePersistedContextUsage(messages, activeModel, [{ ...modelList[0], contextWindow: Infinity }]), null);
});

test("rejects non-finite and negative token estimates", () => {
  assert.equal(
    derivePersistedContextUsage(
      [assistant({ contextSnapshot: { promptTokens: -1 }, usage: usage(12, 3, 5) })],
      activeModel,
      modelList,
    )?.tokens,
    20,
  );
  assert.equal(
    derivePersistedContextUsage([assistant({ usage: usage(12, -1, 5) })], activeModel, modelList),
    null,
  );
  assert.equal(
    derivePersistedContextUsage([assistant({ usage: usage(Number.NaN, 3, 5) })], activeModel, modelList),
    null,
  );
  assert.equal(
    derivePersistedContextUsage([assistant({ contextSnapshot: { promptTokens: Infinity } })], activeModel, modelList),
    null,
  );
  assert.equal(
    derivePersistedContextUsage(
      [assistant({ contextSnapshot: { promptTokens: 20 } }), assistant({ contextSnapshot: { promptTokens: -1 } })],
      activeModel,
      modelList,
    ),
    null,
  );
});

test("preserves percentages above one hundred", () => {
  assert.deepEqual(
    derivePersistedContextUsage(
      [assistant({ contextSnapshot: { promptTokens: 250 } })],
      activeModel,
      [{ ...modelList[0], contextWindow: 100 }],
    ),
    { percent: 250, contextWindow: 100, tokens: 250 },
  );
});

test("an engine that knows the window but not the fill reads as unknown, not as no answer", () => {
  assert.deepEqual(readLiveContextUsage({ percent: null, tokens: null, contextWindow: 200 }), { percent: null, tokens: null, contextWindow: 200 });
  assert.deepEqual(readLiveContextUsage({ percent: null, tokens: 50, contextWindow: 200 }), { percent: 25, tokens: 50, contextWindow: 200 });
  assert.equal(readLiveContextUsage({ percent: 1, tokens: 2, contextWindow: 0 }), null);
  assert.equal(readLiveContextUsage(null), null);
});

test("an older answer that arrives late never replaces a newer one", () => {
  const order = new ReadOrder();
  const turnEnd = order.ask();
  const modelSwitch = order.ask();
  assert.equal(order.accept(modelSwitch), true);
  assert.equal(order.accept(turnEnd), false);
});

test("nothing asked before a compaction is believed after it", () => {
  const order = new ReadOrder();
  const before = order.ask();
  order.supersede();
  assert.equal(order.accept(before), false);
  assert.equal(order.accept(order.ask()), true);
});

test("a burst of changes costs one read out and one after it, never one each", async () => {
  const releases = [];
  const run = createTrailingRunner(() => new Promise((resolve) => releases.push(resolve)));
  const done = [run("s"), run("s"), run("s")];
  assert.equal(releases.length, 1);
  releases[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(releases.length, 2, "what was asked while the read was out is read again after it");
  releases[1]();
  await Promise.all(done);
  assert.equal(releases.length, 2);
  // Another chat is its own key, and a finished key starts afresh.
  void run("s");
  void run("other");
  assert.equal(releases.length, 4);
  releases[2]();
  releases[3]();
});

test("only a skipped, aborted or failed compaction leaves the context alone", () => {
  assert.equal(compactionRewroteContext({ result: { summary: "s" }, skipped: false, aborted: false }), true);
  // omp's shake and spotlight: no result, no session entry, the context still changed.
  assert.equal(compactionRewroteContext({ action: "shake", skipped: false, aborted: false }), true);
  assert.equal(compactionRewroteContext({ skipped: true, errorMessage: "Auto-shake found nothing eligible" }), false);
  assert.equal(compactionRewroteContext({ aborted: true }), false);
  assert.equal(compactionRewroteContext({ aborted: false, errorMessage: "summary failed" }), false);
});
