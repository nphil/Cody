/**
 * The one-line preview a tool card shows next to the tool's name. Pure, so the
 * rules are tested on their own (lib/tool-preview.test.mjs).
 */

/** One short line for a value: text as is, anything structured as compact JSON (never "[object Object]"). */
export function previewValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return String(value);
}

/**
 * The common shapes of a tool's input. An engine that calls MCP tools through one
 * relay tool (Antigravity's `call_mcp_tool {ServerName, ToolName, Arguments}`) is
 * shown as "server · tool" plus the main argument of the call it relays.
 */
export function plainToolPreview(input: Record<string, unknown>): string {
  if (typeof input.ServerName === "string" && typeof input.ToolName === "string") {
    const relayed = input.Arguments && typeof input.Arguments === "object" ? plainToolPreview(input.Arguments as Record<string, unknown>) : "";
    return `${input.ServerName} · ${input.ToolName}${relayed ? `  ${relayed}` : ""}`;
  }
  for (const key of ["command", "path", "file_path", "pattern", "query", "url"]) {
    if (key in input) return previewValue(input[key]);
  }
  const keys = Object.keys(input);
  return keys.length > 0 ? previewValue(input[keys[0]!]) : "";
}
