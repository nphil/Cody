import type { ServerToolContext, ServerToolResult } from "../server-host-tools";
import { isRecord } from "../type-guards";
import { callMemory, MemoryUnavailableError } from "./client";

/** What a failed memory call says: plain text, not a tool error, so an engine does not retry or stop on it. */
function unavailable(error: unknown): ServerToolResult {
  const reason = error instanceof MemoryUnavailableError ? error.message : error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text", text: `Memory unavailable: ${reason}. Carry on without it.` }] };
}

function text(value: string): ServerToolResult {
  return { content: [{ type: "text", text: value }] };
}

export async function runRecall(args: unknown, context: ServerToolContext): Promise<ServerToolResult> {
  const query = isRecord(args) && typeof args.query === "string" ? args.query.trim() : "";
  if (!query) return { content: [{ type: "text", text: "recall needs a query." }], isError: true };
  try {
    const found = await callMemory({ op: "recall", query, cwd: context.cwd });
    const count = typeof found.count === "number" ? found.count : 0;
    if (count === 0) return text("No relevant memories found.");
    return text(`Found ${count} relevant ${count === 1 ? "memory" : "memories"}:\n\n${String(found.text)}`);
  } catch (error) {
    return unavailable(error);
  }
}

export async function runRetain(args: unknown, context: ServerToolContext): Promise<ServerToolResult> {
  const input = isRecord(args) ? args : {};
  const content = typeof input.content === "string" ? input.content.trim() : "";
  if (!content) return { content: [{ type: "text", text: "retain needs content." }], isError: true };
  try {
    await callMemory({
      op: "retain",
      content,
      context: typeof input.context === "string" && input.context.trim() ? input.context.trim() : undefined,
      cwd: context.cwd,
      sessionId: context.sessionId,
    });
    return text("1 memory stored.");
  } catch (error) {
    return unavailable(error);
  }
}
