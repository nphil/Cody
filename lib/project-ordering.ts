import { comparableProjectPath } from "./comparable-path";
import type { ManagedProject, SessionInfo } from "./types";

// ============================================================================
// Pure ordering/grouping helpers shared between the sidebar and unit tests.
// All keys are canonical projectRoot paths (worktrees collapse into their main
// repo via resolveProject), so worktree sessions group under their project.
//
// The project list is ordered by when each project was added (addedAt desc =
// most recently added first), NOT by session activity: activity changes on
// every session refresh (agent runs, message edits, unread transitions) and
// would make project rows jump around constantly. Registration order is
// stable — it only changes when the user explicitly adds a project.
// Session-discovered projects (no addedAt) follow the registered ones in
// path order, which is also stable.
// ============================================================================

/** Sort projects by most-recently-added (addedAt desc), then by path for a
 *  deterministic order. Projects without addedAt (session-discovered) always
 *  sort below registered ones. The order never depends on session activity,
 *  so project rows stay put while sessions refresh. */
export function sortManagedProjects(projects: ManagedProject[]): ManagedProject[] {
  return [...projects].sort((a, b) => {
    const aHas = a.addedAt !== undefined;
    const bHas = b.addedAt !== undefined;
    if (aHas !== bHas) return aHas ? -1 : 1;
    if (aHas && bHas) {
      const byAdded = b.addedAt!.localeCompare(a.addedAt!);
      if (byAdded !== 0) return byAdded;
    }
    return a.path.localeCompare(b.path);
  });
}

/** Running/unread session counts per project, for the activity indicators on
 *  project rows. Keys are the case-folded comparable form of the projectRoot
 *  so casing-only differences (Windows/NTFS) still resolve — callers must
 *  look up with comparableProjectPath(project.path). */
export function projectActivityCounts(
  sessions: SessionInfo[],
  runningIds: Iterable<string>,
  unreadIds: Iterable<string>,
  awaitingInputIds: Iterable<string> = [],
): Map<string, { running: number; unread: number; awaitingInput: number }> {
  const running = new Set(runningIds);
  const unread = new Set(unreadIds);
  const awaitingInput = new Set(awaitingInputIds);
  const result = new Map<string, { running: number; unread: number; awaitingInput: number }>();
  for (const session of sessions) {
    const key = session.projectRoot ?? session.cwd;
    if (!key) continue;
    const folded = comparableProjectPath(key);
    const current = result.get(folded) ?? { running: 0, unread: 0, awaitingInput: 0 };
    if (running.has(session.id)) current.running += 1;
    if (unread.has(session.id)) current.unread += 1;
    if (awaitingInput.has(session.id)) current.awaitingInput += 1;
    result.set(folded, current);
  }
  return result;
}

/** Group sessions under their project. Every project in `projects` gets an
 *  entry (possibly empty) so empty managed projects render their empty state.
 *  Buckets are keyed by the exact project path for callers; sessions are
 *  matched through a case-folded lookup (Windows/NTFS is case-insensitive and
 *  session-file cwds can carry different casing than the registered path), so
 *  casing-only differences land in the right bucket instead of silently
 *  dropping the session from the sidebar. */
export function groupSessionsByProject(
  projects: ManagedProject[],
  sessions: SessionInfo[],
): Map<string, SessionInfo[]> {
  const grouped = new Map<string, SessionInfo[]>();
  const bucketByKey = new Map<string, SessionInfo[]>();
  for (const project of projects) {
    const bucket: SessionInfo[] = [];
    grouped.set(project.path, bucket);
    bucketByKey.set(comparableProjectPath(project.path), bucket);
  }
  for (const session of sessions) {
    const key = session.projectRoot ?? session.cwd;
    if (!key) continue;
    const bucket = bucketByKey.get(comparableProjectPath(key)) ?? grouped.get(key);
    if (bucket) bucket.push(session);
  }
  return grouped;
}

/** The just-created sessions that must stay listed even though the server
 *  cannot report them yet. A new session has no transcript file until its
 *  first message is persisted (seconds after the run starts, and unbounded in
 *  principle), so until then it exists only in the client's hands.
 *
 *  `incoming` is the session the shell currently knows about — only ever the
 *  selected one. Retaining it here is what makes the row survive switching to
 *  another session mid-run: without accumulation the row vanished the moment
 *  it stopped being selected, and came back only when the run ended and the
 *  session-list invalidation finally saw the file.
 *
 *  The server list is authoritative: an id it reports is dropped from the
 *  pending set. Returns `pending` unchanged (same identity) when nothing
 *  moved, so callers can store this in state without looping — the session
 *  list is replaced on every refresh. */
/** Every id the server list accounts for: each row's own id plus the earlier chat ids it stands in for (lib/threads). */
export function reportedSessionIds(sessions: readonly SessionInfo[]): Set<string> {
  const known = new Set<string>();
  for (const session of sessions) {
    known.add(session.id);
    for (const earlier of session.standsInFor ?? []) known.add(earlier);
  }
  return known;
}

export function retainPendingSessions(
  pending: readonly SessionInfo[],
  incoming: SessionInfo | null | undefined,
  sessions: readonly SessionInfo[],
): readonly SessionInfo[] {
  const known = reportedSessionIds(sessions);
  const next = pending.filter((session) => !known.has(session.id));
  if (incoming && !known.has(incoming.id) && !next.some((session) => session.id === incoming.id)) {
    next.push(incoming);
  }
  return next.length === pending.length && next.every((session, i) => session === pending[i]) ? pending : next;
}

// ============================================================================
// "Last active" ordering (the sidebar's Recent view and per-project lists).
//
// lastActiveAt is the time of the newest user message or assistant reply, so
// renames and other file rewrites do not move a chat. Servers that cannot
// read it (older list, non-omp engines) leave it unset and `modified` stands
// in. The sort only ever runs when the session list itself changes — never
// per frame — so rows do not shuffle while the user is looking at them.
// ============================================================================

export type SidebarView = "recent" | "projects";

export const DEFAULT_SIDEBAR_VIEW: SidebarView = "recent";

export function parseSidebarView(raw: string | null | undefined): SidebarView {
  return raw === "projects" || raw === "recent" ? raw : DEFAULT_SIDEBAR_VIEW;
}

/** Epoch ms of the chat's last activity: lastActiveAt, else modified, else 0. */
export function lastActiveMs(session: Pick<SessionInfo, "lastActiveAt" | "modified">): number {
  for (const value of [session.lastActiveAt, session.modified]) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return ms;
  }
  return 0;
}

/** Newest activity first. Equal times compare equal so Array#sort (stable)
 *  keeps the incoming order. */
export function compareByLastActive(
  a: Pick<SessionInfo, "lastActiveAt" | "modified">,
  b: Pick<SessionInfo, "lastActiveAt" | "modified">,
): number {
  return lastActiveMs(b) - lastActiveMs(a);
}

/** One combined list for the Recent view: not-yet-persisted (pending) chats
 *  first, in the order given, then every other chat by last activity, newest
 *  first. A pending chat is the one the user just started; it must stay at
 *  the top until the server reports it and its real activity time takes over.
 *  A pending id that the server list already reports is treated as an
 *  ordinary chat. Neither input is mutated. */
export function sortRecentSessions(
  sessions: readonly SessionInfo[],
  pending: readonly SessionInfo[] = [],
): SessionInfo[] {
  const known = new Set<string>();
  for (const session of sessions) known.add(session.id);
  const pendingOnly = pending.filter((session) => !known.has(session.id));
  const pendingIds = new Set(pendingOnly.map((session) => session.id));
  const rest = sessions.filter((session) => !pendingIds.has(session.id));
  return [...pendingOnly, ...rest.sort(compareByLastActive)];
}
