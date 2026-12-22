import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * Which MCP servers an ACP chat is offered (lib/harness/engine-mcp.ts): Cody's
 * two bridges plus the user's switched-on servers, as ACP descriptors. Nothing
 * secret is written anywhere; it only travels in the descriptor.
 */
const root = mkdtempSync(join(tmpdir(), "cody-engine-mcp-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const agentDir = join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.CODY_PACKAGE_DIR = fileURLToPath(new URL("../../", import.meta.url));
process.env.CODY_INTERNAL_DISPLAY_ORIGIN = "http://127.0.0.1:1";
process.env.CODY_INTERNAL_DISPLAY_SECRET = "test-secret";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { codyAcpMcpServers, planUserMcpServers } = await jiti.import("./engine-mcp.ts");
const { upsertEngineSession } = await jiti.import("./engine-sessions.ts");
const { mkdirSync } = await import("node:fs");
mkdirSync(agentDir, { recursive: true });

function writeMcp(mcpServers, disabledServers = []) {
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers, disabledServers }));
}

const SERVERS = {
  local: { command: "node", args: ["serve.js", "${ROOT_X}"], env: { TOKEN: "${SECRET_T}", PLAIN: "a" } },
  remote: { type: "http", url: "https://x.example/mcp", headers: { Authorization: "Bearer ${SECRET_T}" } },
  legacy: { type: "sse", url: "https://x.example/sse" },
  paused: { command: "node", enabled: false },
  muted: { command: "node" },
  elsewhere: { command: "node", cwd: "/srv" },
  cody_display: { command: "node" },
};

test("the user's switched-on servers become ACP descriptors, and the rest are left out with a reason", () => {
  writeMcp(SERVERS, ["muted"]);
  const { servers, skipped } = planUserMcpServers({ SECRET_T: "s3cret", ROOT_X: "/work" });
  assert.deepEqual(servers, [
    { name: "local", command: "node", args: ["serve.js", "/work"], env: [{ name: "TOKEN", value: "s3cret" }, { name: "PLAIN", value: "a" }] },
    { type: "http", name: "remote", url: "https://x.example/mcp", headers: [{ name: "Authorization", value: "Bearer s3cret" }] },
  ]);
  assert.ok(!("type" in servers[0]), "a stdio descriptor carries no type: ACP adapters tell it apart by that absence");
  assert.deepEqual(skipped.map((entry) => entry.name).sort(), ["cody_display", "elsewhere", "legacy"]);
  assert.match(skipped.find((entry) => entry.name === "legacy").reason, /SSE/);
  assert.match(skipped.find((entry) => entry.name === "elsewhere").reason, /working directory/);
});

test("an agent with Cody's bridges gets them first, then the user's servers; building writes no file", () => {
  writeMcp({ local: SERVERS.local });
  const before = readdirSync(agentDir).sort();
  const servers = codyAcpMcpServers("chat-1", { engineLabel: "Antigravity", extras: true, lazyDeviceTools: true });
  assert.deepEqual(servers.map((server) => server.name), ["cody_display", "cody_extras", "local"]);
  const display = servers[0];
  assert.equal(display.env.find((entry) => entry.name === "CODY_DISPLAY_DEVICE_TOOLS")?.value, "when-attached");
  assert.ok(!display.env.some((entry) => entry.name === "CODY_DISPLAY_TOOL_ALLOWLIST"), "no tool of the display bridge is withheld");
  const extras = servers[1];
  assert.ok(existsSync(extras.args[0]), "the extras bridge script exists");
  assert.equal(extras.env.find((entry) => entry.name === "CODY_EXTRAS_SESSION_ID")?.value, "chat-1");
  assert.deepEqual(readdirSync(agentDir).sort(), before);
});

test("the second bridge and lazy hardware are opt-in, so an engine that does not ask gets the plain bridge", () => {
  writeMcp({});
  const servers = codyAcpMcpServers("chat-1", { engineLabel: "Codex" });
  assert.deepEqual(servers.map((server) => server.name), ["cody_display"]);
  assert.ok(!servers[0].env.some((entry) => entry.name === "CODY_DISPLAY_DEVICE_TOOLS"));
});

const STUB = fileURLToPath(new URL("./acp-agent-stub.mjs", import.meta.url));

for (const [env, adapter, create] of [["CODY_CLAUDE_BIN", "./claude.ts", "createClaudeSession"], ["CODY_CODEX_BIN", "./codex.ts", "createCodexSession"]]) {
  test(`a chat on ${create.slice(6, -7)} is offered the same servers as any other, new and resumed`, async () => {
    writeMcp({ local: SERVERS.local });
    const bin = join(root, `${env}-agent`);
    writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${STUB}'\n`, { mode: 0o755 });
    const record = join(root, `${env}.jsonl`);
    const saved = { [env]: process.env[env], ACP_STUB_RECORD: process.env.ACP_STUB_RECORD, ACP_STUB_REPLAY: process.env.ACP_STUB_REPLAY };
    Object.assign(process.env, { [env]: bin, ACP_STUB_RECORD: record, ACP_STUB_REPLAY: "1" });
    try {
      const factory = (await jiti.import(adapter))[create];
      const offered = [];
      for (const resume of [false, true]) {
        const sessionId = `mcp-${env}-${resume}`;
        if (resume) upsertEngineSession(sessionId, { engine: create.slice(6, -7).toLowerCase(), engineSessionId: "old-session", cwd: root, title: "old" });
        const session = factory({ cwd: root, sessionId });
        try {
          await session.waitUntilReady();
        } finally {
          await session.destroyAndWait();
        }
        const request = readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).findLast((entry) => entry.method === (resume ? "session/load" : "session/new"));
        offered.push(request.params.mcpServers.map((server) => server.name));
      }
      assert.deepEqual(offered, [["cody_display", "cody_extras", "local"], ["cody_display", "cody_extras", "local"]]);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

test("a part that cannot be built costs the chat that part only", () => {
  writeMcp({ local: SERVERS.local });
  const secret = process.env.CODY_INTERNAL_DISPLAY_SECRET;
  delete process.env.CODY_INTERNAL_DISPLAY_SECRET;
  try {
    const servers = codyAcpMcpServers("chat-1", { engineLabel: "Antigravity", extras: true });
    assert.deepEqual(servers.map((server) => server.name), ["local"]);
  } finally {
    process.env.CODY_INTERNAL_DISPLAY_SECRET = secret;
  }
});
