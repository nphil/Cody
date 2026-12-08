import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * Server-originated prompts never reach a chat that takes only typed messages
 * (Antigravity). The predicate is injected: the engine session index needs a
 * registered per-chat adapter, which belongs to the engine slice's own tests.
 */
const root = mkdtempSync(join(tmpdir(), "cody-interactive-only-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.CODY_ACCOUNTS_DIR = join(root, "accounts");
delete process.env.CODY_PASSWORD;
delete process.env.OMP_WEB_PASSWORD;
process.env.CODY_INTERNAL_DISPLAY_ORIGIN = "http://127.0.0.1:1";
process.env.CODY_INTERNAL_DISPLAY_SECRET = "test-secret";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { INTERACTIVE_ONLY_MESSAGE, interactiveOnlyRefusal } = await jiti.import("./interactive-only.ts");
const { createScheduled } = await jiti.import("./scheduled/service.ts");
const { listItemsForSession } = await jiti.import("./scheduled/store.ts");
const { upsertEngineSession } = await jiti.import("./harness/engine-sessions.ts");
const { deliveryRefusal } = await jiti.import("./chat-messages/delivery.ts");
const { openChat } = await jiti.import("./model-switch/switch.ts");

const only = (id) => id === "agy-chat";

test("the refusal is the contract's sentence for an interactive-only chat and nothing for any other", () => {
  assert.equal(INTERACTIVE_ONLY_MESSAGE, "This chat runs on Antigravity, which only takes messages you type yourself.");
  assert.equal(interactiveOnlyRefusal("agy-chat", only), INTERACTIVE_ONLY_MESSAGE);
  assert.equal(interactiveOnlyRefusal("omp-chat", only), null);
  assert.equal(interactiveOnlyRefusal("omp-chat"), null, "an ordinary chat is never refused by the real predicate");
});

test("scheduling is refused at creation for such a chat, stores nothing, and still works for others", async () => {
  const reading = { zone: "UTC", requireOffset: false };
  const by = { source: "user", user: null };
  const deps = { now: () => Date.parse("2026-10-05T23:00:00Z"), engineId: () => "omp", planQuota: async () => ({ ok: false, code: "no_model" }), interactiveOnly: only };
  await assert.rejects(
    createScheduled("agy-chat", { message: "hi", at: "2026-10-06T09:00:00Z" }, reading, by, deps),
    (error) => error.code === "interactive_only" && error.status === 409 && error.message === INTERACTIVE_ONLY_MESSAGE,
  );
  assert.equal(listItemsForSession("agy-chat").length, 0);
  const item = await createScheduled("omp-chat", { message: "hi", at: "2026-10-06T09:00:00Z" }, reading, by, deps);
  assert.equal(item.sessionId, "omp-chat");
});

test("a chat message aimed at an Antigravity chat is refused where it is delivered, whatever tool carried it", () => {
  upsertEngineSession("agy-chat", { engine: "antigravity", cwd: "/tmp", title: "t" });
  assert.equal(deliveryRefusal("agy-chat", "next_step"), INTERACTIVE_ONLY_MESSAGE);
  assert.equal(deliveryRefusal("agy-chat", "after_turn"), INTERACTIVE_ONLY_MESSAGE);
  assert.notEqual(deliveryRefusal("omp-chat", "next_step"), INTERACTIVE_ONLY_MESSAGE);
});

test("switch_model refuses an Antigravity chat before opening its engine, so no model replay can follow", async () => {
  upsertEngineSession("agy-chat", { engine: "antigravity", cwd: "/tmp", title: "t" });
  const opened = await openChat("agy-chat");
  assert.equal(opened.ok, false);
  assert.equal(opened.result.status, "refused");
  assert.equal(opened.result.message, INTERACTIVE_ONLY_MESSAGE);
});
