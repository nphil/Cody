import { displayMcpAcpServer, extrasMcpAcpServer } from "../display/engine-tools";
import { expandConfigTable, expandEnvVars } from "../on-demand-mcp/mcp-client";
import { readUserMcpConfig, type McpServer } from "../omp/mcp-config";
import { isRecord } from "../type-guards";
import type { AcpMcpServer } from "./acp-session";

/**
 * The MCP servers a Cody chat gets on an engine Cody drives over ACP, built in
 * ONE place from Cody's own configuration so every ACP engine can use it:
 *
 *  1. `cody_display`: Cody's host tools (preview, sessions, scheduling, chat
 *     messages, devices, workers), answered by Cody's server.
 *  2. `cody_extras`: what the engine does not discover itself: Cody's on-demand
 *     MCP servers (`load_tools`) and the skills its own folders miss.
 *  3. The servers of Settings > Extensions > MCP (`<agent dir>/mcp.json`) that
 *     are switched on, as ACP descriptors. The engine starts or contacts them
 *     itself, so their credentials travel only over the ACP pipe to the engine
 *     Nitin chose to run; they are never written to a file the engine reads.
 *
 * Project-level `mcp.json` files are not carried: a repository would choose
 * which commands start when a chat opens. On-demand servers are not listed
 * here: their credentials stay in Cody's server, which connects for the chat
 * (lib/engine-extras/).
 *
 * A part that cannot be built (no capability issuer in a bare dev server)
 * costs the chat that part only.
 */
export interface CodyMcpOptions {
  engineLabel: string;
  /** Offer the second bridge (`load_tools`, `skill`). */
  extras?: boolean;
  /** List the hardware tools only once hardware exists (needs an engine that honours tools/list_changed). */
  lazyDeviceTools?: boolean;
  /** The longest this engine lets one tool call run (seconds); a worker job answers "still running" before it. Unset: no limit. */
  callLimitSeconds?: number;
}

/** Names the two Cody bridges answer to; a user server must not shadow them. */
const RESERVED_NAMES: readonly string[] = ["cody_display", "cody_extras"];

export interface UserMcpPlan {
  servers: AcpMcpServer[];
  /** Servers left out, with why. */
  skipped: Array<{ name: string; reason: string }>;
}

function pairs(table: Record<string, string>): Array<{ name: string; value: string }> {
  return Object.entries(table).map(([name, value]) => ({ name, value }));
}

function convert(name: string, config: McpServer, env: Record<string, string | undefined>): AcpMcpServer | string {
  const kind = config.type;
  if (kind === "http") {
    if (typeof config.url !== "string" || !config.url) return "it has no URL";
    return { type: "http", name, url: expandEnvVars(config.url, env), headers: pairs(expandConfigTable(config.headers, env)) };
  }
  if (kind === "sse") return "it uses the legacy SSE transport, which ACP engines do not take";
  if (typeof config.command !== "string" || !config.command) return "it has no command";
  // ACP has no working directory for a stdio server, and a wrapper would be a shell command per platform.
  if (typeof config.cwd === "string" && config.cwd) return "it sets a working directory, which ACP cannot carry";
  const serverEnv = { ...env, ...expandConfigTable(config.env, env) };
  const args = Array.isArray(config.args) ? config.args.filter((arg): arg is string => typeof arg === "string").map((arg) => expandEnvVars(arg, serverEnv)) : [];
  return { name, command: expandEnvVars(config.command, serverEnv), args, env: pairs(expandConfigTable(config.env, env)) };
}

/** The switched-on servers of Cody's user-level `mcp.json`, as ACP descriptors. `disabledServers` always wins over `enabled`, as in omp. */
export function planUserMcpServers(env: Record<string, string | undefined> = process.env): UserMcpPlan {
  const plan: UserMcpPlan = { servers: [], skipped: [] };
  const { servers, disabledServers } = readUserMcpConfig();
  const off = new Set(disabledServers);
  for (const { name, config } of servers) {
    if (off.has(name) || (isRecord(config) && config.enabled === false)) continue;
    if (RESERVED_NAMES.includes(name)) {
      plan.skipped.push({ name, reason: "its name is taken by a Cody bridge" });
      continue;
    }
    const built = convert(name, config, env);
    if (typeof built === "string") plan.skipped.push({ name, reason: built });
    else plan.servers.push(built);
  }
  return plan;
}

export function codyAcpMcpServers(sessionId: string, options: CodyMcpOptions): AcpMcpServer[] {
  const servers: AcpMcpServer[] = [];
  const add = (build: () => AcpMcpServer[]): void => {
    try {
      servers.push(...build());
    } catch {
      // This part is unavailable; the chat and the other parts are not.
    }
  };
  add(() => [displayMcpAcpServer(sessionId, options.engineLabel, { lazyDeviceTools: options.lazyDeviceTools, callLimitSeconds: options.callLimitSeconds })]);
  if (options.extras) add(() => [extrasMcpAcpServer(sessionId)]);
  add(() => planUserMcpServers().servers);
  return servers;
}
