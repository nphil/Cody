import { versionBelow } from "./omp-cli";

/**
 * The first omp that no longer reads other tools' configuration. Its changelog
 * (19.3.0, Breaking) says omp stopped importing other agents' user
 * configuration automatically; read in the 19.4.0 package (src/discovery,
 * src/session/context-settings.ts):
 *
 * - USER-level `~/.claude`, `~/.codex` and `~/.config/opencode` are read by
 *   nothing, not even for a user who opted in through `enabledProviders`,
 *   `CLAUDE_CONFIG_DIR` or the old `skills|commands.enable*User` switches. An
 *   interactive first launch offers to copy them into the agent directory
 *   instead (src/modes/foreign-config-migration.ts); `--mode rpc-ui` never
 *   asks.
 * - The Gemini CLI, Copilot (`.github`), Cursor, Windsurf, VS Code and Cline
 *   providers are gone: no `.github/skills`, no GEMINI.md or
 *   copilot-instructions.md, no `.cursor`/`.vscode`/`.gemini`/`.windsurf` MCP
 *   files.
 * - PROJECT-level `.claude`, `.codex`, `.opencode`, standalone `mcp.json` and
 *   `.agent(s)` (user and project) still load.
 */
export const FOREIGN_CONFIG_REMOVED_IN = [19, 3, 0] as const;

/**
 * Whether an omp of this version still reads another tool's user-level
 * configuration. An unreadable version says no: it is the current engine that
 * is assumed, the same way `versionBelow` treats it.
 */
export function readsForeignConfig(version: string | null | undefined): boolean {
  return versionBelow(version, FOREIGN_CONFIG_REMOVED_IN);
}
