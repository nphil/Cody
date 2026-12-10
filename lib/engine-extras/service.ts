import type { McpCallResult } from "../on-demand-mcp/mcp-client";
import { LOAD_TOOLS_SCHEMA, type OnDemandRegistry, describeLoadTools, registryNames, serverLine } from "../on-demand-mcp/registry";
import { isRecord } from "../type-guards";
import type { Mounts, MountedTool } from "./mounts";
import { type GapSkill, describeSkillTool, listSkills, readSkill } from "./skills";

/**
 * What the `cody_extras` bridge may ask Cody's server, one verb each. The
 * route (app/api/internal/extras/route.ts) authenticates the chat; everything
 * else is here so it can be tested without a server.
 */

export interface ExtrasDeps {
  mounts: Mounts;
  registry(): OnDemandRegistry;
  /** The chat's working directory (servers started for it begin there). */
  cwd(sessionId: string): string;
  /** Skills the chat's engine does not list itself; empty when it lists every one or Cody cannot tell. */
  skills(sessionId: string): Promise<GapSkill[]>;
  readFile(file: string): Promise<string>;
}

export interface ExtrasReply {
  text?: string;
  isError?: boolean;
  /** Tools to add to the engine's list (`load`, `start`). */
  tools?: MountedTool[];
  /** Names to take away (`unload`). */
  removed?: string[];
  /** A relayed tool result (`call`). */
  result?: McpCallResult;
  /** `start` only: what to register. */
  loadTools?: { description: string; inputSchema: Record<string, unknown> };
  skill?: { description: string };
}

/** The name engines know the bridge by (bin/cody-extras-mcp.js; lib/harness/engine-mcp.ts launches it under this name). */
export const EXTRAS_SERVER_NAME = "cody_extras";

const MAX_NOTES_CHARS = 1_500;

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function listing(deps: ExtrasDeps, sessionId: string): string {
  const { available } = deps.mounts.state(sessionId);
  const registry = deps.registry();
  const lines = available.map((entry) => {
    const state = entry.loaded ? " [loaded]" : entry.stopped ? ` [stopped: ${entry.stopped}]` : "";
    return `- ${serverLine(entry.name, registry.servers[entry.name].purpose, 400)}${state}`;
  });
  return lines.length > 0 ? `On-demand toolsets:\n${lines.join("\n")}` : "There are no on-demand toolsets.";
}

function fail(text: string): ExtrasReply {
  return { text, isError: true };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function handleExtras(sessionId: string, body: unknown, deps: ExtrasDeps, signal?: AbortSignal): Promise<ExtrasReply> {
  const request = isRecord(body) ? body : {};
  switch (request.op) {
    case "start": {
      const registry = deps.registry();
      const skills = await deps.skills(sessionId);
      return {
        ...(registryNames(registry).length > 0 ? { loadTools: { description: describeLoadTools(registry), inputSchema: LOAD_TOOLS_SCHEMA } } : {}),
        ...(skills.length > 0 ? { skill: { description: describeSkillTool(skills) } } : {}),
        tools: deps.mounts.state(sessionId).loaded.flatMap((view) => view.tools),
      };
    }
    case "list":
      return { text: listing(deps, sessionId) };
    case "load": {
      const server = str(request.server);
      if (!server) return fail(listing(deps, sessionId));
      try {
        const view = await deps.mounts.load(sessionId, server, deps.cwd(sessionId), signal);
        // Some engines never put MCP tools in the model's own tool list and call them by server and tool name instead
        // (Antigravity). There the server is this bridge and the tool keeps its whole prefixed name: an agent that
        // split "mcp__homelabber_list_exposures" into server "homelabber" and tool "list_exposures" was refused.
        const example = view.tools[0]?.name ?? `mcp__${server}_<tool>`;
        const lines = [
          `Loaded "${server}": ${view.tools.length} tools, for the rest of this chat. They are tools of the MCP server "${EXTRAS_SERVER_NAME}" under the exact names below, and may take a moment to appear.`,
          `If you call MCP tools by server and tool name, the server is "${EXTRAS_SERVER_NAME}" and the tool is the whole name (for example "${example}"), never "${server}" plus a shortened name.`,
          `Tools: ${view.tools.map((tool) => tool.name).join(", ")}`,
        ];
        if (view.instructions) lines.push(`Server notes: ${view.instructions.slice(0, MAX_NOTES_CHARS)}`);
        return { text: lines.join("\n"), tools: view.tools };
      } catch (error) {
        return fail(`Could not load "${server}": ${message(error)}`);
      }
    }
    case "unload": {
      const server = str(request.server);
      const loaded = deps.mounts.state(sessionId).loaded.find((view) => view.server === server);
      if (!loaded) return fail(`"${server}" is not loaded.\n${listing(deps, sessionId)}`);
      await deps.mounts.unload(sessionId, server);
      return { text: `Stopped "${server}"; its ${loaded.tools.length} tools are gone from your list. load_tools starts it again.`, removed: loaded.tools.map((tool) => tool.name) };
    }
    case "call": {
      const server = str(request.server);
      const tool = str(request.tool);
      try {
        return { result: await deps.mounts.call(sessionId, server, tool, isRecord(request.arguments) ? request.arguments : {}, signal) };
      } catch (error) {
        return fail(`MCP failure\nserver: ${server}\ntool: ${tool}\nmessage: ${message(error)}`);
      }
    }
    case "skill": {
      const name = str(request.name);
      const skills = await deps.skills(sessionId);
      if (!name) return { text: listSkills(skills) };
      const read = await readSkill(skills, name, deps.readFile);
      return { text: read.text, ...(read.isError ? { isError: true } : {}) };
    }
    case "close":
      await deps.mounts.closeSession(sessionId);
      return { text: "closed" };
    default:
      return fail("Unknown extras request");
  }
}
