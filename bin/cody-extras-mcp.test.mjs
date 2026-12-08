import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

/**
 * The cody_extras bridge run for real over stdio against a stand-in for Cody's
 * /api/internal/extras: what an engine sees, when its tool list changes, and
 * what reaches the server.
 */
const DEMO_TOOL = {
  name: "mcp__demo_ping",
  server: "demo",
  tool: "ping",
  description: "Ping the demo server",
  inputSchema: { type: "object", properties: { count: { type: "number" } }, required: ["count"] },
};

async function withBridge(run, { start = {}, port: fixedPort } = {}) {
  const requests = [];
  const endpoint = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const body = JSON.parse(raw);
      requests.push({ authorization: request.headers.authorization, body });
      response.setHeader("content-type", "application/json");
      switch (body.op) {
        case "start": return response.end(JSON.stringify(start));
        case "load": return response.end(JSON.stringify({ text: "Loaded demo", tools: [DEMO_TOOL] }));
        case "unload": return response.end(JSON.stringify({ text: "Stopped demo", removed: [DEMO_TOOL.name] }));
        case "call": return response.end(JSON.stringify({ result: { content: [{ type: "text", text: "pong" }], structuredContent: { ok: true } } }));
        case "skill": return response.end(JSON.stringify({ text: `skill ${body.name}` }));
        case "list": return response.end(JSON.stringify({ text: "On-demand toolsets:\n- demo" }));
        default: return response.end(JSON.stringify({ text: "ok" }));
      }
    });
  });
  await new Promise((resolve) => endpoint.listen(fixedPort ?? 0, "127.0.0.1", resolve));
  const { port } = endpoint.address();
  const client = new Client({ name: "extras-test", version: "1.0.0" });
  let changed = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    changed += 1;
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("./cody-extras-mcp.js", import.meta.url))],
    env: {
      PATH: process.env.PATH ?? "",
      CODY_EXTRAS_ENDPOINT: `http://127.0.0.1:${port}/extras`,
      CODY_EXTRAS_CAPABILITY: "capability-token",
      CODY_EXTRAS_SESSION_ID: "session-1",
    },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    return await run({ client, requests, changes: () => changed });
  } finally {
    await client.close().catch(() => undefined);
    await new Promise((resolve) => endpoint.close(resolve));
  }
}

const names = async (client) => (await client.listTools()).tools.map((tool) => tool.name);
const until = async (check) => {
  for (let waited = 0; waited < 100 && !check(); waited += 1) await new Promise((resolve) => setTimeout(resolve, 20));
};

test("with nothing to offer the bridge registers no tools at all", async () => {
  await withBridge(async ({ client }) => {
    assert.deepEqual(await names(client), []);
  });
});

test("load_tools and skill carry the description and schema Cody's server gave, and nothing is registered that it did not", async () => {
  const start = {
    loadTools: { description: "Mount a toolset.\n- demo: pings", inputSchema: { type: "object", properties: { server: { type: "string" }, unload: { type: "boolean" } } } },
  };
  await withBridge(async ({ client }) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["load_tools"]);
    assert.equal(tools[0].description, "Mount a toolset.\n- demo: pings");
    assert.equal(tools[0].inputSchema.properties.unload.type, "boolean");
  }, { start });
});

test("loading a toolset adds its tools with their own schema and tells the engine the list changed; unloading takes them away", async () => {
  const start = { loadTools: { description: "d", inputSchema: { type: "object", properties: {} } }, skill: { description: "s" } };
  await withBridge(async ({ client, requests, changes }) => {
    const loaded = await client.callTool({ name: "load_tools", arguments: { server: "demo" } });
    assert.equal(loaded.content[0].text, "Loaded demo");
    await until(() => changes() > 0);
    assert.equal(changes(), 1);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["load_tools", "skill", "mcp__demo_ping"]);
    assert.deepEqual(tools.at(-1).inputSchema.required, ["count"], "the server's own JSON Schema passes through");

    const pong = await client.callTool({ name: "mcp__demo_ping", arguments: { count: 3 } });
    assert.equal(pong.content[0].text, "pong");
    assert.deepEqual(pong.structuredContent, { ok: true });
    const call = requests.find((request) => request.body.op === "call");
    assert.deepEqual(call.body, { sessionId: "session-1", op: "call", server: "demo", tool: "ping", arguments: { count: 3 } }, "the server's own tool name, not the minted one");
    assert.equal(call.authorization, "Bearer capability-token");

    await client.callTool({ name: "load_tools", arguments: { server: "demo", unload: true } });
    await until(() => changes() > 1);
    assert.equal(changes(), 2);
    assert.deepEqual(await names(client), ["load_tools", "skill"]);
    const gone = await client.callTool({ name: "mcp__demo_ping", arguments: { count: 1 } });
    assert.equal(gone.isError, true);
  }, { start });
});

test("a chat that resumes lists the toolsets it had loaded from the start; load_tools with no server lists what exists; skill relays its name", async () => {
  const start = { loadTools: { description: "d", inputSchema: { type: "object", properties: {} } }, skill: { description: "s" }, tools: [DEMO_TOOL] };
  await withBridge(async ({ client, requests }) => {
    assert.deepEqual(await names(client), ["load_tools", "skill", "mcp__demo_ping"]);
    assert.match((await client.callTool({ name: "load_tools", arguments: {} })).content[0].text, /On-demand toolsets/);
    assert.equal((await client.callTool({ name: "skill", arguments: { name: "design" } })).content[0].text, "skill design");
    assert.deepEqual(requests.find((request) => request.body.op === "skill").body, { sessionId: "session-1", op: "skill", name: "design" });
  }, { start });
});

test("when the engine goes away the bridge tells Cody, so the servers it started are stopped", async () => {
  const seen = [];
  await withBridge(async ({ requests }) => {
    seen.push(requests);
  });
  assert.ok(seen[0].some((request) => request.body.op === "close"), "a close request was sent on exit");
});

test("Cody's server not answering leaves the engine a working server with no tools, not a failed session", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("./cody-extras-mcp.js", import.meta.url))],
    env: { PATH: process.env.PATH ?? "", CODY_EXTRAS_ENDPOINT: "http://127.0.0.1:1/extras", CODY_EXTRAS_CAPABILITY: "c", CODY_EXTRAS_SESSION_ID: "s" },
    stderr: "pipe",
  });
  const client = new Client({ name: "extras-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    assert.deepEqual(await names(client), []);
  } finally {
    await client.close().catch(() => undefined);
  }
});
