import { getEngineSession } from "../harness/engine-sessions";
import { readSessionHeader } from "../session-reader";
import { displaySessionTitle } from "../session-title";
import { projectTag } from "./compose";

/** What a notification needs to know about a chat; read afresh each time, since ids change on fork and move. */
export interface ObservedSession {
  readonly sessionId: string;
  readonly sessionFile: string;
  readonly cwd: string;
}

const UNTITLED = "Untitled chat";

/**
 * The chat's name: the live title, the file's, the engine index's — and for a
 * chat so new it has not been named yet (the namer runs after the first reply),
 * the opening words of the first message, so the notification still says
 * WHICH chat rather than "Untitled chat".
 */
export function describeSession(session: ObservedSession, liveTitle: string | null = null, firstPrompt: string | null = null): { chatTitle: string; project: string | null } {
  let chatTitle = displaySessionTitle(liveTitle ?? undefined) ?? null;
  try {
    if (!chatTitle && session.sessionFile) chatTitle = displaySessionTitle(readSessionHeader(session.sessionFile)?.title) ?? null;
    if (!chatTitle) chatTitle = displaySessionTitle(getEngineSession(session.sessionId)?.title) ?? null;
  } catch {
    // A title is a nicety; a notification without one is still a notification.
  }
  return { chatTitle: chatTitle ?? firstPrompt ?? UNTITLED, project: projectTag(session.cwd) };
}
