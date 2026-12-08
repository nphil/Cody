#!/usr/bin/env node
"use strict";

/**
 * stdio MCP server `cody_extras`: what an engine reached over ACP cannot load
 * by itself. Cody's server does the work (POST /api/internal/extras); this
 * process only speaks MCP to the engine and keeps its tool list current:
 *
 *  - `load_tools`: mounts one of Cody's on-demand MCP servers for the chat.
 *    The server's tools join this one's list (`tools/list_changed`) under
 *    `mcp__<server>_<tool>` and calls are relayed. Credentials of those
 *    servers stay in Cody's server; nothing of them reaches this process.
 *  - `skill`: the skills the engine's own folders do not cover.
 *
 * Each is registered only when Cody has something to offer, so a chat with no
 * on-demand servers and no extra skills sees no tools from this server. The
 * low-level Server is used because the dynamic tools carry arbitrary JSON
 * Schema, which the high-level registerTool (zod-only) cannot.
 */

/** POST JSON to Cody's server and answer {status, body}. node:http, not fetch: a relayed call may be silent for minutes and fetch gives up on a silent reply after five. */
async function post(endpoint, capability, payload, signal) {
  const [http, https] = await Promise.all([import("node:http"), import("node:https")]);
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    const transport = url.protocol === "https:" ? https : http;
    const data = JSON.stringify(payload);
    const request = transport.request(
      url,
      {
        method: "POST",
        headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
        signal,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          let body = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            // A non-JSON answer is reported by its status alone.
          }
          resolve({ status: response.statusCode ?? 0, body });
        });
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(data);
  });
}

const SKILL_SCHEMA = { type: "object", properties: { name: { type: "string" } }, additionalProperties: false };

async function main() {
  const [{ Server }, { StdioServerTransport }, { ListToolsRequestSchema, CallToolRequestSchema }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/index.js"),
    import("@modelcontextprotocol/sdk/server/stdio.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);
  const endpoint = process.env.CODY_EXTRAS_ENDPOINT;
  const capability = process.env.CODY_EXTRAS_CAPABILITY;
  const sessionId = process.env.CODY_EXTRAS_SESSION_ID;
  if (!endpoint || !capability || !sessionId) throw new Error("Cody extras capability is unavailable");

  async function ask(op, fields, signal) {
    const { status, body } = await post(endpoint, capability, { sessionId, op, ...fields }, signal);
    if (status < 200 || status >= 300) throw new Error(typeof body.error === "string" ? body.error : "HTTP " + status);
    return body;
  }

  /** The tools registered now: `load_tools` and `skill` when offered, then every mounted server's tools. */
  const fixed = new Map();
  const mounted = new Map();

  try {
    const start = await ask("start", {});
    if (start.loadTools) fixed.set("load_tools", { name: "load_tools", description: start.loadTools.description, inputSchema: start.loadTools.inputSchema });
    if (start.skill) fixed.set("skill", { name: "skill", description: start.skill.description, inputSchema: SKILL_SCHEMA });
    // A chat that resumes (or whose bridge restarted) keeps the toolsets it loaded.
    for (const tool of start.tools ?? []) mounted.set(tool.name, tool);
  } catch (error) {
    // Cody's server is not answering: serve no tools rather than fail the engine's session.
    process.stderr.write("cody_extras: " + (error instanceof Error ? error.message : String(error)) + "\n");
  }

  const server = new Server({ name: "cody_extras", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
  const text = (value, isError) => ({ content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...fixed.values(), ...[...mounted.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))],
  }));

  async function loadTools(args, signal) {
    const name = typeof args.server === "string" ? args.server.trim() : "";
    if (!name) return text((await ask("list", {}, signal)).text ?? "", false);
    const reply = await ask(args.unload === true ? "unload" : "load", { server: name }, signal);
    for (const removed of reply.removed ?? []) mounted.delete(removed);
    for (const tool of reply.tools ?? []) mounted.set(tool.name, tool);
    if (reply.removed?.length || reply.tools?.length) await server.sendToolListChanged().catch(() => undefined);
    return text(reply.text ?? "", reply.isError === true);
  }

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    try {
      if (name === "load_tools" && fixed.has(name)) return await loadTools(args, extra.signal);
      if (name === "skill" && fixed.has(name)) {
        const reply = await ask("skill", { name: typeof args.name === "string" ? args.name : "" }, extra.signal);
        return text(reply.text ?? "", reply.isError === true);
      }
      const tool = mounted.get(name);
      if (!tool) return text("Unknown tool: " + name, true);
      const reply = await ask("call", { server: tool.server, tool: tool.tool, arguments: args }, extra.signal);
      if (reply.result) return reply.result;
      return text(reply.text ?? "", reply.isError === true);
    } catch (error) {
      return text(error instanceof Error ? error.message : String(error), true);
    }
  });

  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    // Tell Cody the chat's engine is gone so it stops the servers it started; Cody also stops them when the chat has been quiet.
    await Promise.race([ask("close", {}).catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 1500))]);
    process.exit(0);
  }
  server.onclose = () => void shutdown();
  // The SDK's stdio transport does not notice the engine closing our stdin.
  process.stdin.once("end", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());

  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exit(1);
});
