// Loaded by omp itself (Bun), and by pi: keep this file free of Cody imports.
//
// Tells the agent where the person writes from when the chat is embedded in a
// host app (app/embed/chat): one hidden line on the first message, and again
// only when it changes or compaction has folded the last one away.

/** lib/message-display.ts HIDDEN_CUSTOM_TYPES. */
const EMBED_CONTEXT_CUSTOM_TYPE = "cody-embed-context";
/** lib/rpc-manager.ts EMBED_CONTEXT_REQUEST_TITLE: the question Cody answers itself. */
const EMBED_CONTEXT_REQUEST_TITLE = "CODY_EMBED_CONTEXT";
const REPLY_TIMEOUT_MS = 3_000;

type Context = {
  mode?: string;
  agent?: { kind?: string };
  ui: {
    input(title: string, placeholder?: string, options?: { timeout?: number }): Promise<string | undefined>;
  };
  sessionManager: { getBranch(): unknown[] };
};

type OmpApi = {
  on(
    event: "before_agent_start",
    handler: (event: unknown, ctx: Context) => Promise<{ message: { customType: string; content: string; display: false; attribution: "agent" } } | undefined>,
  ): void;
};

/** Whether the model's context still ends with this very line: the newest one on the branch, with no compaction after it. */
function alreadyTold(ctx: Context, line: string): boolean {
  let branch: unknown[];
  try {
    branch = ctx.sessionManager.getBranch();
  } catch {
    return false;
  }
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index] as { type?: unknown; customType?: unknown; content?: unknown } | null;
    if (entry?.type === "compaction" || entry?.type === "reset_boundary") return false;
    if (entry?.type === "custom_message" && entry.customType === EMBED_CONTEXT_CUSTOM_TYPE) return entry.content === line;
  }
  return false;
}

export default function codyEmbedContext(pi: OmpApi): void {
  // A hidden message at the tail, never a system-prompt change: everything
  // before it stays in the provider's prompt cache.
  pi.on("before_agent_start", async (_event, ctx) => {
    // Subagents are briefed by the agent that spawns them; a terminal UI would put the question to a person.
    if ((ctx.agent && ctx.agent.kind !== "main") || ctx.mode === "tui") return undefined;
    let line: string | undefined;
    try {
      line = await ctx.ui.input(EMBED_CONTEXT_REQUEST_TITLE, undefined, { timeout: REPLY_TIMEOUT_MS });
    } catch {
      return undefined;
    }
    if (!line || alreadyTold(ctx, line)) return undefined;
    return { message: { customType: EMBED_CONTEXT_CUSTOM_TYPE, content: line, display: false, attribution: "agent" } };
  });
}
