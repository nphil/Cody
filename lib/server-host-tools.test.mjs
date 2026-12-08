import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { SERVER_TOOLS, findServerTool } = await jiti.import("./server-host-tools.ts");
const { BROWSER_HOST_TOOLS } = await jiti.import("./browser-host-tools.ts");
const { recordAppLog, resetAppLogsForTests, appLogNotice } = await jiti.import("./logs/ring.ts");
const { MEMORY_TOOL_NAMES } = await jiti.import("./memory/definition.ts");
const { resolveMemoryRuntime } = await jiti.import("./memory/client.ts");
const { displayMcpAcpServer, claudeDisplayMcpConfig } = await jiti.import("./display/engine-tools.ts");

process.env.CODY_INTERNAL_DISPLAY_ORIGIN = "http://127.0.0.1:3000";
process.env.CODY_INTERNAL_DISPLAY_SECRET = "test-secret";

const context = { sessionId: "chat-1", cwd: process.cwd(), timeZone: "UTC" };

test("read_app_logs answers from the chat's own ring and reading clears the new-errors notice", async () => {
  resetAppLogsForTests();
  recordAppLog("chat-1", { level: "error", source: "exception", text: "TypeError: boom" });
  recordAppLog("chat-2", { level: "error", source: "exception", text: "another chat's error" });
  assert.ok(appLogNotice("chat-1"));
  const result = await findServerTool("read_app_logs").run({ level: "error" }, context);
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /TypeError: boom/);
  assert.doesNotMatch(result.content[0].text, /another chat/);
  assert.equal(appLogNotice("chat-1"), null);
});

test("preview_screenshot refuses a URL that is not loopback with an error result, not a throw", async () => {
  const result = await findServerTool("preview_screenshot").run({ url: "https://example.com" }, context);
  assert.equal(result.isError, true);
  assert.equal(result.content[0].type, "text");
});

test("forge with no arguments is an error result that says what to pass", async () => {
  const result = await findServerTool("forge").run({}, context);
  assert.equal(result.isError, true);
  assert.ok(result.content[0].text.length > 0);
});

test("every ACP launch carries the definitions the server answers and the ones the browser window answers, and nothing else", () => {
  // recall and retain ride along only while omp's memory is on, so the expectation is derived from that one switch,
  // for both states, on a config of the test's own and never the machine's.
  const saved = { agent: process.env.PI_CODING_AGENT_DIR, config: process.env.PI_CONFIG_DIR };
  const dir = mkdtempSync(join(tmpdir(), "cody-host-tools-"));
  try {
    process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
    process.env.PI_CONFIG_DIR = dir;
    mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
    const memoryNames = new Set(MEMORY_TOOL_NAMES);
    const expected = (withMemory) =>
      JSON.stringify([...SERVER_TOOLS.map((tool) => tool.definition).filter((definition) => withMemory || !memoryNames.has(definition.name)), ...BROWSER_HOST_TOOLS]);
    for (const withMemory of [false, true]) {
      writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "config.yml"), `memory:\n  backend: ${withMemory ? "mnemopi" : "off"}\n`);
      // Memory counts as on only when Bun and omp's package are found too; otherwise the launch is the off one.
      const on = withMemory && resolveMemoryRuntime().ok;
      const definitions = expected(on);
      const acp = displayMcpAcpServer("chat-1", "Antigravity");
      assert.equal(acp.env.find((entry) => entry.name === "CODY_SERVER_TOOLS").value, definitions);
      assert.match(acp.env.find((entry) => entry.name === "CODY_SERVER_TOOLS_ENDPOINT").value, /\/api\/internal\/server-tools$/);
      assert.equal(JSON.parse(claudeDisplayMcpConfig("chat-1")).mcpServers.cody_display.env.CODY_SERVER_TOOLS, definitions);
      assert.equal(definitions.includes('"name":"recall"'), on);
    }
  } finally {
    for (const [key, value] of [["PI_CODING_AGENT_DIR", saved.agent], ["PI_CONFIG_DIR", saved.config]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(findServerTool("device_list"), undefined);
});
