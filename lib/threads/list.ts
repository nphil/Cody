import type { SessionInfo } from "../types";
import { currentSegment, listThreads } from "./store";

/**
 * The session list as the sidebar shows it once chats that moved between
 * engines are one row each (see store.ts). The row is the CURRENT session, so
 * everything the list says about a chat (running, last activity, engine badge)
 * is that session's. What it takes from the chat's first session is the
 * chat's identity: its name (or the one the person gave the chat since), its
 * created time and its place in the fork tree. `standsInFor` lists the
 * earlier sessions of the chat, so a page that still holds one of those ids (an
 * old link, another device's selection) knows which row it now is.
 *
 * A thread whose current session is not in `sessions` (filtered out, or
 * removed from disk by hand) is left alone: its earlier sessions stay listed
 * rather than the chat vanishing.
 */
export function collapseThreadSessions<T extends SessionInfo>(sessions: T[]): T[] {
  const threads = listThreads();
  if (threads.length === 0) return sessions;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const hidden = new Map<string, string>();
  const replacements = new Map<string, T>();
  for (const thread of threads) {
    const current = currentSegment(thread).sessionId;
    const row = byId.get(current);
    if (!row) continue;
    const earlier = [...new Set(thread.segments.map((segment) => segment.sessionId))].filter((id) => id !== current);
    const head = byId.get(thread.id);
    for (const id of earlier) hidden.set(id, current);
    replacements.set(current, {
      ...row,
      name: thread.title || head?.name || row.name,
      created: head?.created ?? row.created,
      firstMessage: head?.firstMessage ?? row.firstMessage,
      parentSessionId: head?.parentSessionId ?? row.parentSessionId,
      standsInFor: earlier,
    });
  }
  if (hidden.size === 0) return sessions;
  return sessions
    .filter((session) => !hidden.has(session.id))
    .map((session) => {
      const replaced = replacements.get(session.id) ?? session;
      const parent = replaced.parentSessionId ? hidden.get(replaced.parentSessionId) : undefined;
      // A fork of an earlier session hangs from the row that stands in for it.
      return parent && parent !== replaced.id ? { ...replaced, parentSessionId: parent } : replaced;
    });
}
