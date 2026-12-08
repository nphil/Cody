import { readEngineMessages } from "../engine-transcript";
import { getEngineSession } from "../harness/engine-sessions";
import { readEngineTranscript } from "../harness/engine-transcript-cache";
import { buildSessionContext, getSessionEntries, resolveSessionPath } from "../session-reader";
import type { AgentMessage } from "../types";

/**
 * What a session said, whatever engine ran it: the one reader a chat that moved
 * between engines uses for the segments it is not running on (lib/threads).
 *
 * An engine-owned session answers from its live turn log, else from Cody's
 * saved copy of the last known list. It is never started just to read it: an
 * old segment is history, and waking an engine for that would cost a start for
 * nothing. An omp session is read from its file.
 *
 * `incomplete` is true when nothing could be read for a session that should
 * have messages, so a caller can say so instead of presenting an empty chat.
 */
export async function readSessionMessages(sessionId: string): Promise<{ messages: AgentMessage[]; incomplete: boolean }> {
  if (getEngineSession(sessionId)) {
    const live = await readEngineMessages(sessionId);
    if (live.messages.length > 0) return { messages: live.messages, incomplete: false };
    const saved = readEngineTranscript(sessionId) as AgentMessage[] | null;
    return { messages: saved ?? [], incomplete: !saved || saved.length === 0 };
  }
  const filePath = await resolveSessionPath(sessionId);
  if (!filePath) return { messages: [], incomplete: true };
  return { messages: buildSessionContext(getSessionEntries(filePath)).messages, incomplete: false };
}

/** Whether a session of a chat is still there: its engine index row, or its omp file. */
export async function sessionExists(sessionId: string): Promise<boolean> {
  return getEngineSession(sessionId) !== null || (await resolveSessionPath(sessionId)) !== null;
}
