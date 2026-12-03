import { perChatAdapterById } from "./per-chat";
import { secondaryEnginesEnabled } from "./session-engine";
import type { HarnessAdapter } from "./types";

/**
 * `?engine=<id>` on the provider sign-in routes: they normally act on the
 * ACTIVE engine; with this parameter they act on a per-chat engine
 * (Antigravity) instead, which is never the active one. Without the
 * parameter this returns `{ perChat: null }` and the routes behave exactly as
 * they always did.
 */
export type AuthEngineChoice = { perChat: null } | { perChat: HarnessAdapter } | { response: Response };

export function resolveAuthEngine(request: Request | undefined): AuthEngineChoice {
  // Callers that pass no request (in-process callers and route tests) mean "the active engine", as before.
  const id = request?.url ? new URL(request.url).searchParams.get("engine") : null;
  if (id === null) return { perChat: null };
  const adapter = perChatAdapterById(id);
  if (!adapter) {
    return { response: Response.json({ error: `"${id}" is not a per-chat engine`, code: "unknown_engine" }, { status: 400 }) };
  }
  if (!secondaryEnginesEnabled()) {
    return { response: Response.json({ error: "Per-chat engines are switched off on this instance", code: "secondary_engines_off" }, { status: 409 }) };
  }
  return { perChat: adapter };
}
