import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The session index lands in the agent dir; keep it private (see acp-session.test.mjs).
const agentDir = mkdtempSync(join(tmpdir(), "cody-acp-commands-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AcpEngineSession } = await jiti.import("./acp-session.ts");
const { readAvailableCommands } = await jiti.import("./acp-translate.ts");

const STUB = fileURLToPath(new URL("./acp-agent-stub.mjs", import.meta.url));

test("the agent's command list reaches the menu without slashes, repeats or junk", () => {
  const commands = readAvailableCommands([
    { name: "/plan", description: "Plan before editing", input: { hint: "what to plan" } },
    { name: "compact" },
    { name: "plan", description: "a repeat" },
    { name: "  " },
    { description: "no name" },
    "nonsense",
  ]);
  assert.deepEqual(commands, [
    { name: "plan", source: "engine", description: "Plan before editing", input: { hint: "what to plan" } },
    { name: "compact", source: "engine" },
  ]);
  assert.deepEqual(readAvailableCommands(undefined), []);
});

async function withSession(env, body) {
  const dir = mkdtempSync(join(tmpdir(), "cody-acp-commands-"));
  const session = new AcpEngineSession(
    { id: "stubengine", name: "StubEngine", binaryPath: process.execPath, args: [STUB], env, setupHint: "" },
    { cwd: dir, sessionId: `acp-commands-${randomUUID()}` },
  );
  const events = [];
  session.onEvent((event) => events.push(event));
  try {
    await session.waitUntilReady();
    return await body(session, events);
  } finally {
    await session.destroyAndWait();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function until(check) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = check();
    if (found) return found;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("an agent's own commands are offered to the page and answered on get_commands", async () => {
  const listed = [{ name: "plan", description: "Plan first" }, { name: "compact", description: "Free up context" }];
  await withSession({ ACP_STUB_COMMANDS: JSON.stringify(listed) }, async (session, events) => {
    const update = await until(() => events.find((event) => event.type === "available_commands_update"));
    assert.deepEqual(update.commands.map((command) => [command.name, command.source]), [["plan", "engine"], ["compact", "engine"]]);
    const answer = await session.send({ type: "get_commands" });
    assert.deepEqual(answer.commands.map((command) => command.name), ["plan", "compact"]);
    // The page's copy is its own: changing it never reaches the session's list.
    answer.commands[0].name = "changed";
    assert.equal((await session.send({ type: "get_commands" })).commands[0].name, "plan");
  });
});

test("an agent that lists no commands answers with an empty list, not an error", async () => {
  await withSession({}, async (session) => {
    assert.deepEqual(await session.send({ type: "get_commands" }), { commands: [] });
  });
});
