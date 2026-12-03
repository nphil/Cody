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
const { INTERACTIVE_ONLY_CODE, INTERACTIVE_ONLY_MESSAGE, interactiveOnlyRefusal, interactiveOnlyRouteResponse } = await jiti.import("./interactive-only.ts");
const { createScheduled } = await jiti.import("./scheduled/service.ts");
const { listItemsForSession } = await jiti.import("./scheduled/store.ts");
const { interactiveBridgeServers, displayMcpAcpServer, INTERACTIVE_BRIDGE_TOOLS } = await jiti.import("./display/engine-tools.ts");

const only = (id) => id === "agy-chat";

test("the refusal is the contract's sentence for an interactive-only chat and nothing for any other", () => {
  assert.equal(INTERACTIVE_ONLY_MESSAGE, "This chat runs on Antigravity, which only takes messages you type yourself.");
  assert.equal(interactiveOnlyRefusal("agy-chat", only), INTERACTIVE_ONLY_MESSAGE);
  assert.equal(interactiveOnlyRefusal("omp-chat", only), null);
  assert.equal(interactiveOnlyRefusal("omp-chat"), null, "an ordinary chat is never refused by the real predicate");
});

test("an internal route answers 409 interactive_only for such a chat's capability and lets others through", async () => {
  const response = interactiveOnlyRouteResponse("agy-chat", only);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: INTERACTIVE_ONLY_MESSAGE, code: INTERACTIVE_ONLY_CODE });
  assert.equal(interactiveOnlyRouteResponse("omp-chat", only), null);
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

test("the interactive bridge is the display bridge plus an allow-list of exactly the six tools", () => {
  const [server, ...rest] = interactiveBridgeServers("agy-chat");
  assert.equal(rest.length, 0);
  assert.deepEqual([...INTERACTIVE_BRIDGE_TOOLS], ["open_preview", "shared_browser", "list_sessions", "session_status", "read_session", "run_on_worker"]);
  const plain = displayMcpAcpServer("agy-chat");
  assert.equal(server.command, plain.command);
  assert.deepEqual(server.args, plain.args);
  const allow = server.env.find((entry) => entry.name === "CODY_DISPLAY_TOOL_ALLOWLIST");
  assert.equal(allow?.value, INTERACTIVE_BRIDGE_TOOLS.join(","));
  assert.deepEqual(server.env.filter((entry) => entry.name !== "CODY_DISPLAY_TOOL_ALLOWLIST").map((entry) => entry.name), plain.env.map((entry) => entry.name));
  assert.ok(!plain.env.some((entry) => entry.name === "CODY_DISPLAY_TOOL_ALLOWLIST"), "the default bridge stays unrestricted");
});
