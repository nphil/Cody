import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { homedir } from "os";
import path from "path";

/**
 * How much Antigravity asks before it acts, as the person's own agy setting.
 * agy keeps it in `~/.gemini/antigravity-cli/settings.json` under two keys,
 * `agentMode` and `toolPermission` (Google's settings reference). This reads
 * and writes ONLY those two keys; every other key (trusted folders, theme,
 * permission rules, a `$schema`) is kept as it was, and the file stays 0600.
 * It is the person's own setting on their own machine, which Google's rules
 * allow; Cody never edits it on its own.
 */

export type AntigravityApprovals = "ask" | "accept-edits" | "auto" | "never";

export const ANTIGRAVITY_APPROVAL_LEVELS: readonly AntigravityApprovals[] = ["ask", "accept-edits", "auto", "never"];

export function antigravitySettingsPath(): string {
  return path.join(homedir(), ".gemini", "antigravity-cli", "settings.json");
}

function readSettings(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Antigravity's settings.json is not a JSON object");
  return parsed as Record<string, unknown>;
}

/** The level the two keys add up to. `toolPermission: always-proceed` overrides every mode. */
export function approvalsOf(settings: Record<string, unknown>): AntigravityApprovals {
  if (settings.toolPermission === "always-proceed") return "never";
  if (settings.agentMode === "accept-edits") return "accept-edits";
  if (settings.agentMode === "" || settings.agentMode === "default") return "ask";
  return "auto";
}

export function readAntigravityApprovals(file: string = antigravitySettingsPath()): AntigravityApprovals {
  try {
    return approvalsOf(readSettings(file));
  } catch {
    return "auto";
  }
}

/**
 * Write the level, leaving the file's other keys alone. A file that exists but
 * is not valid JSON is refused rather than overwritten: it is the person's.
 */
export function writeAntigravityApprovals(level: AntigravityApprovals, file: string = antigravitySettingsPath()): void {
  const settings = readSettings(file);
  // agy defaults to `auto` mode and `request-review` permission, and saves only
  // values that differ. An empty agentMode is the explicit "default" (ask) mode.
  settings.agentMode = level === "ask" ? "" : level === "accept-edits" ? "accept-edits" : "auto";
  if (level === "never") settings.toolPermission = "always-proceed";
  else if (settings.toolPermission === "always-proceed") delete settings.toolPermission;
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.cody-${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
}
