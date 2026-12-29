// The session list a person sees: the sidebar's (app/api/sessions) and the
// embedded chat's (app/api/embed/chats) are the same rows, so one function.
import { filterSessionsForUser } from "./auth/session-owners";
import type { UserRecord } from "./auth/users";
import { getHarness } from "./harness";
import { listEngineSessions } from "./harness/engine-sessions";
import { perChatEngines } from "./harness/session-engine";
import { collapseContinuedSessions, listAllSessions } from "./session-reader";
import { collapseThreadSessions } from "./threads/list";
import { listPendingSwitches } from "./threads/store";
import { settlePendingSwitches } from "./threads/switch";
import type { SessionInfo } from "./types";

/**
 * Sessions of a non-omp engine, in the shape the sidebar consumes. They are
 * listed strictly for the ACTIVE engine: rows written by another engine (or by
 * omp's own on-disk sessions) never mix into one list, because nothing but the
 * active engine could open them.
 *
 * Fields Cody cannot know without the engine's private transcript — message
 * count, branch parentage, the exact first message — degrade to zero/undefined
 * rather than being guessed; the index title stands in as the label.
 */
function listActiveEngineSessions(engineId: string, tagEngine = false): Array<SessionInfo & { engine?: string }> {
  return listEngineSessions(engineId).map((row) => ({
    ...(tagEngine ? { engine: engineId } : {}),
    path: "",
    id: row.sessionId,
    cwd: row.cwd,
    name: row.title || undefined,
    created: row.createdAt,
    modified: row.updatedAt || row.createdAt,
    messageCount: 0,
    firstMessage: row.title || "(no messages)",
    projectRoot: row.cwd,
  }));
}

/** Ownership filter: each account sees its own sessions plus unowned ones
 *  (pre-account history and terminal-created sessions stay visible to all). */
export async function listVisibleSessions(user: UserRecord | null): Promise<Array<SessionInfo & { engine?: string }>> {
  const harness = getHarness();
  let listed: Array<SessionInfo & { engine?: string }> = harness.createSession
    ? listActiveEngineSessions(harness.id)
    : collapseContinuedSessions(await listAllSessions());
  // Per-chat engines (Antigravity) run beside the active engine, whichever
  // it is: their chats merge into the list, each row naming its engine
  // (absent = the active one). Empty, and free, when none is installed.
  const extra = perChatEngines().flatMap((adapter) => listActiveEngineSessions(adapter.id, true));
  if (extra.length > 0) listed = [...listed, ...extra].sort((a, b) => b.modified.localeCompare(a.modified));
  // A chat that moved to another engine in place is one row: its current session.
  // A switch whose send was never settled (a crash, a failed write) is finished or dropped as the list is read.
  if (listPendingSwitches().length > 0) void settlePendingSwitches();
  return filterSessionsForUser(collapseThreadSessions(listed), user);
}
