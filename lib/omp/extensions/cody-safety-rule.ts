// Loaded by omp for the main session and inherited by its delegated sessions.
// This is guidance, not authority to perform an otherwise prohibited action.
//
// Tells every agent, in ONE hidden message, the short standing rule for risky work on other machines. Like the
// HomeLabber gate and the disk rule it is a message, never a system-prompt change: omp reads any
// `before_agent_start` result that carries a `systemPrompt` as a replaced prompt and answers by re-announcing its
// whole tool list. The text is a constant, so it is the same at every spawn (the provider's prompt cache sees one
// prefix) and it is added once per live context: a conversation that already holds it, back to its last compaction
// or `/clear`, gets nothing. No `tool_call` / `tool_result` handler is registered here (omp turns off
// `task.speculativeLaunch` while any extension has one).
export const SAFETY_RULE = "Safety (every session and subagent): before a destructive action on another machine (Unraid host, Home Assistant, Proxmox, any device over SSH or Tailscale), or before installing or changing anything on the Unraid host, ask the person once with the `ask` tool: one question for the whole change, not one per command. A force-push that could overwrite a main branch, release, tag or whole repository asks by a one-tap card, unless the person allowed it in this chat: `CODY_OWNER_OK='<their exact words>' git push …`; side branches do not. Delete outside this chat's workspace with plain `rm`: it goes to trash (undo: `cody-trash restore <id>`); `find -delete` and `rsync --delete` do not. Nothing else needs asking.";

/** The type of the hidden message; lib/message-display.ts HIDDEN_CUSTOM_TYPES keeps it out of the transcript. */
export const SAFETY_RULE_CUSTOM_TYPE = "cody-safety-rule";

type Session = { sessionManager?: { getBranch?: () => unknown } };

type HiddenMessage = { customType: string; content: string; display: false; attribution: "agent" };

type Api = { on(event: "before_agent_start", handler: (event: unknown, ctx: Session) => { message?: HiddenMessage }): void };

/**
 * Whether the conversation the model will read already holds `content` as its newest `customType` note (see the
 * identical helper in cody-homelabber-gate.ts; omp loads each extension with no Cody imports, so it is copied, and
 * lib/omp/cody-disk-budget.test.mjs pins the copies together).
 */
export function noteIsLive(ctx: Session, customType: string, content: string): boolean {
  let branch: unknown;
  try {
    branch = ctx.sessionManager?.getBranch?.();
  } catch {
    return false;
  }
  if (!Array.isArray(branch)) return false;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry: unknown = branch[index];
    if (typeof entry !== "object" || entry === null || !("type" in entry)) continue;
    if (entry.type === "compaction" || entry.type === "reset_boundary") return false;
    if (entry.type === "custom_message" && "customType" in entry && entry.customType === customType) return "content" in entry && entry.content === content;
  }
  return false;
}

export default function codySafetyRule(api: Api): void {
  api.on("before_agent_start", (_event, ctx) => {
    if (noteIsLive(ctx, SAFETY_RULE_CUSTOM_TYPE, SAFETY_RULE)) return {};
    return { message: { customType: SAFETY_RULE_CUSTOM_TYPE, content: SAFETY_RULE, display: false, attribution: "agent" } };
  });
}
