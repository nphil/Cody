import * as path from "node:path";
import { BROWSER_HOST_TOOLS } from "../browser-host-tools";
import { MEMORY_TOOL_NAMES } from "../memory/definition";
import { resolveMemoryRuntime } from "../memory/client";
import { SERVER_TOOLS } from "../server-host-tools";
import { devicesInternalEndpoint, displayInternalEndpoint, extrasInternalEndpoint, issueDisplayCapability, messagingInternalEndpoint, modelSwitchInternalEndpoint, scheduledInternalEndpoint, serverToolsInternalEndpoint, sessionsInternalEndpoint, workersInternalEndpoint } from "./capability";

export interface DisplayMcpLaunch {
  serverPath: string;
  endpoint: string;
  sessionsEndpoint: string;
  devicesEndpoint: string;
  scheduledEndpoint: string;
  messagingEndpoint: string;
  modelSwitchEndpoint: string;
  workersEndpoint: string;
  serverToolsEndpoint: string;
  /** JSON of the definitions of the tools the server settles (lib/server-host-tools.ts) and of the ones the chat's browser window answers (lib/browser-host-tools.ts); the bridge registers exactly these. */
  serverTools: string;
  capability: string;
  engineLabel: string;
}

export function createDisplayMcpLaunch(sessionId: string, engineLabel = "Cody"): DisplayMcpLaunch {
  const packageRoot = process.env.CODY_PACKAGE_DIR || process.cwd();
  // recall and retain are offered only while omp's memory is on and runnable, so a chat without it carries no extra schema.
  const memoryOffered = resolveMemoryRuntime().ok;
  return {
    serverPath: path.join(packageRoot, "bin", "cody-display-mcp.js"),
    endpoint: displayInternalEndpoint(),
    sessionsEndpoint: sessionsInternalEndpoint(),
    devicesEndpoint: devicesInternalEndpoint(),
    scheduledEndpoint: scheduledInternalEndpoint(),
    messagingEndpoint: messagingInternalEndpoint(),
    modelSwitchEndpoint: modelSwitchInternalEndpoint(),
    workersEndpoint: workersInternalEndpoint(),
    serverToolsEndpoint: serverToolsInternalEndpoint(),
    serverTools: JSON.stringify([...SERVER_TOOLS.map((tool) => tool.definition).filter((definition) => memoryOffered || !MEMORY_TOOL_NAMES.includes(definition.name)), ...BROWSER_HOST_TOOLS]),
    capability: issueDisplayCapability(sessionId),
    engineLabel,
  };
}

export function claudeDisplayMcpConfig(sessionId: string): string {
  const launch = createDisplayMcpLaunch(sessionId, "Claude Code");
  return JSON.stringify({
    mcpServers: {
      cody_display: {
        type: "stdio",
        command: process.execPath,
        args: [launch.serverPath],
        env: {
          CODY_DISPLAY_SESSION_ID: sessionId,
          CODY_DISPLAY_CAPABILITY: launch.capability,
          CODY_DISPLAY_ENDPOINT: launch.endpoint,
          CODY_SESSIONS_ENDPOINT: launch.sessionsEndpoint,
          CODY_DEVICES_ENDPOINT: launch.devicesEndpoint,
          CODY_SCHEDULED_ENDPOINT: launch.scheduledEndpoint,
          CODY_MESSAGING_ENDPOINT: launch.messagingEndpoint,
          CODY_MODEL_SWITCH_ENDPOINT: launch.modelSwitchEndpoint,
          CODY_WORKERS_ENDPOINT: launch.workersEndpoint,
          CODY_SERVER_TOOLS_ENDPOINT: launch.serverToolsEndpoint,
          CODY_SERVER_TOOLS: launch.serverTools,
          CODY_ENGINE_LABEL: launch.engineLabel,
        },
      },
    },
  });
}

/**
 * An ACP `McpServerStdio`. The environment is a LIST of {name, value} pairs,
 * not an object: the protocol requires that shape, and an object reaches the
 * server with no capability token.
 *
 * No type field: ACP discriminates a stdio server by its absence. Some
 * adapters silently drop a descriptor that carries type: "stdio".
 */
export interface StdioMcpDescriptor {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

/**
 * The same MCP bridge as an ACP stdio descriptor, for engines Cody drives over
 * ACP rather than by building a per-turn CLI argv.
 *
 * `lazyDeviceTools`: an ACP tool list is fixed per session unless the engine
 * honours `tools/list_changed`, so the hardware tools (10k+ tokens of schemas)
 * are offered at start only to an engine that does. Antigravity does (probed);
 * the bridge then lists `device_list` alone until Cody reports hardware, the
 * same rule an omp chat follows.
 */
export function displayMcpAcpServer(sessionId: string, engineLabel = "Cody", options: { lazyDeviceTools?: boolean; callLimitSeconds?: number } = {}): StdioMcpDescriptor {
  const launch = createDisplayMcpLaunch(sessionId, engineLabel);
  return {
    name: "cody_display",
    command: process.execPath,
    args: [launch.serverPath],
    env: [
      { name: "CODY_DISPLAY_SESSION_ID", value: sessionId },
      { name: "CODY_DISPLAY_CAPABILITY", value: launch.capability },
      { name: "CODY_DISPLAY_ENDPOINT", value: launch.endpoint },
      { name: "CODY_SESSIONS_ENDPOINT", value: launch.sessionsEndpoint },
      { name: "CODY_DEVICES_ENDPOINT", value: launch.devicesEndpoint },
      { name: "CODY_SCHEDULED_ENDPOINT", value: launch.scheduledEndpoint },
      { name: "CODY_MESSAGING_ENDPOINT", value: launch.messagingEndpoint },
      { name: "CODY_MODEL_SWITCH_ENDPOINT", value: launch.modelSwitchEndpoint },
      { name: "CODY_WORKERS_ENDPOINT", value: launch.workersEndpoint },
      { name: "CODY_SERVER_TOOLS_ENDPOINT", value: launch.serverToolsEndpoint },
      { name: "CODY_SERVER_TOOLS", value: launch.serverTools },
      { name: "CODY_ENGINE_LABEL", value: launch.engineLabel },
      ...(options.callLimitSeconds ? [{ name: "CODY_MCP_CALL_LIMIT_SECONDS", value: String(options.callLimitSeconds) }] : []),
      ...(options.lazyDeviceTools ? [{ name: "CODY_DISPLAY_DEVICE_TOOLS", value: "when-attached" }] : []),
    ],
  };
}

/**
 * The second bridge: what an omp chat has that an ACP engine does not discover
 * itself, answered by Cody's server so credentials never leave it. It offers
 * `load_tools` (the on-demand MCP servers of Settings > Extensions > MCP,
 * mounted into the live session) and `skill` (Cody's skills the engine's own
 * folders do not cover). Which of the two exist is decided when it starts, by
 * asking the server; with neither on offer it registers nothing.
 */
export function extrasMcpAcpServer(sessionId: string): StdioMcpDescriptor {
  const packageRoot = process.env.CODY_PACKAGE_DIR || process.cwd();
  return {
    name: "cody_extras",
    command: process.execPath,
    args: [path.join(packageRoot, "bin", "cody-extras-mcp.js")],
    env: [
      { name: "CODY_EXTRAS_SESSION_ID", value: sessionId },
      { name: "CODY_EXTRAS_CAPABILITY", value: issueDisplayCapability(sessionId) },
      { name: "CODY_EXTRAS_ENDPOINT", value: extrasInternalEndpoint() },
    ],
  };
}
