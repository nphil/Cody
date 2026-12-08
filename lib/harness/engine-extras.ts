import { readFile } from "node:fs/promises";
import { Mounts } from "../engine-extras/mounts";
import type { ExtrasDeps } from "../engine-extras/service";
import { gapSkills } from "../engine-extras/skills";
import { readOnDemandServers } from "../omp/on-demand-mcp";
import { connectMcp } from "../on-demand-mcp/mcp-client";
import type { OnDemandRegistry } from "../on-demand-mcp/registry";
import { discoverSkills } from "../skills-service";
import { getEngineSession } from "./engine-sessions";
import { getHarnessById } from "./index";
import { engineChildEnv } from "./provider-keys";

/**
 * Cody's server side of the `cody_extras` bridge (lib/engine-extras/): the
 * on-demand MCP servers and skills an ACP engine cannot load itself. This is
 * the one place that knows where they come from (the user's on-demand
 * registry, Cody's skill roots) and which engine a chat runs on, so the
 * route and the neutral modules stay free of both.
 */

function registry(): OnDemandRegistry {
  const servers: OnDemandRegistry["servers"] = {};
  for (const { name, config, purpose } of readOnDemandServers().servers) servers[name] = { purpose, config };
  return { version: 1, servers };
}

const mountHost = globalThis as typeof globalThis & { __codyExtrasMounts?: Mounts };

/** One store per server process, whichever route bundle asks; its connections are closed when the process exits. */
export function extrasMounts(): Mounts {
  if (!mountHost.__codyExtrasMounts) {
    const mounts = new Mounts({
      registry,
      // The environment an engine child gets, not Cody's own: servers that Cody starts for a chat see what the chat's engine would.
      env: () => engineChildEnv(),
      connect: connectMcp,
    });
    mountHost.__codyExtrasMounts = mounts;
    process.once("exit", () => void mounts.closeAll());
  }
  return mountHost.__codyExtrasMounts;
}

function chatCwd(sessionId: string): string {
  return getEngineSession(sessionId)?.cwd || process.cwd();
}

async function skillsFor(sessionId: string) {
  const row = getEngineSession(sessionId);
  const roots = row ? getHarnessById(row.engine)?.perChat?.nativeSkillRoots?.(chatCwd(sessionId)) : undefined;
  // An engine that cannot say what it lists itself gets no skill tool rather than duplicates.
  if (!roots) return [];
  return gapSkills((await discoverSkills(chatCwd(sessionId))).skills, roots);
}

export function extrasDeps(): ExtrasDeps {
  return {
    mounts: extrasMounts(),
    registry,
    cwd: chatCwd,
    skills: skillsFor,
    readFile: (file) => readFile(file, "utf8"),
  };
}
