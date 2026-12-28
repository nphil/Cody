import { existsSync, statSync } from "fs";
import { normalize as normalizePath, sep } from "path";
import { getHarness } from "./harness";
import { getAgentDir, getSidebarChatsDir } from "./omp/paths";
import {
  invalidateSessionFileListCache,
  listAllSessionInfos,
  extendLoadedSession,
  loadSessionFile,
  loadSessionFileWithCursor,
  readSessionHeaderSync,
  resolveSessionLeafId,
  findRecordInTail,
  resolveBlobRefsInEntries,
  type CursoredSessionLoad,
  type LoadedSession,
  type LoadSessionOptions,
  type OmpSessionInfo,
} from "./omp/session-files";
import type {
  AgentMessage,
  AssistantMessage,
  CompactionEntry,
  CustomMessage,
  SessionContext,
  SessionEntry,
  SessionHeader,
  SessionMessageEntry,
  SessionInfo,
} from "./types";
import { normalizeToolCalls, showableResultBlocks } from "./normalize";
import { isRecord } from "./type-guards";
import { WeightedLru } from "./session-parse-cache";
import { goalFromPersistedMode } from "./goal-state";
import { taskResultRetryFailure, taskResultStructuredOutput, taskResultUsageCost } from "./task-result-details";
import { isAskXdevDetails, keepAskToolResultDetails } from "./ask-result";
import { toolCommandRecords } from "./tool-command";
import type { TodoPhase } from "./pi-types";
import { sessionPathKey } from "./session-path";
import { foldSystemReminder } from "./system-reminder";
import { isHiddenFromTranscript } from "./message-display";
import { projectLazyBlocks } from "./lazy-blocks";
import { resolveProject, type ProjectInfo } from "./worktree";
import { displaySessionTitle } from "./session-title";
import { lastActiveMs } from "./project-ordering";

export { getAgentDir };

/**
 * `header.parentSession` has two forms in omp: a session FILE PATH (branch /
 * createBranchedSession, the RPC path Cody drives) and a bare SESSION ID
 * (SessionManager.fork, reached from the TUI /fork, `omp --fork` and /tan).
 * Resolve the path form first, then fall back to an id match, so TUI-forked
 * sessions are not rendered as unrelated roots.
 */
function matchParentSessionId(
  parentSession: string,
  pathToId: Map<string, string>,
  knownIds: Set<string>,
): string | undefined {
  const byPath = pathToId.get(sessionPathKey(parentSession));
  if (byPath) return byPath;
  return knownIds.has(parentSession) ? parentSession : undefined;
}

async function loadAllSessions(): Promise<SessionInfo[]> {
  // The active engine decides where session transcripts live: omp and pi
  // write the same .jsonl format into different roots (~/.omp/agent/sessions
  // vs ~/.pi/agent/sessions). Turn-based engines (createSession) never reach
  // this walk through the sessions route, but other callers (file-access
  // roots) still get omp's root as the default.
  const harness = getHarness();
  const sessionsRoot = harness.rpcUi ? harness.getSessionsDir() : undefined;
  const ompSessions: OmpSessionInfo[] = await listAllSessionInfos(sessionsRoot);
  const pathToId = new Map<string, string>();
  const knownIds = new Set<string>();
  for (const s of ompSessions) {
    pathToId.set(sessionPathKey(s.path), s.id);
    knownIds.add(s.id);
  }

  // Resolve each unique cwd to its project root (main repo shared by all
  // worktrees). resolveProject caches per-cwd, so this is cheap after warmup.
  const uniqueCwds = [...new Set(ompSessions.map((s) => s.cwd).filter(Boolean))];
  const projectByCwd = new Map<string, ProjectInfo>();
  await Promise.all(uniqueCwds.map(async (cwd) => {
    projectByCwd.set(cwd, await resolveProject(cwd));
  }));

  return ompSessions.map((s) => {
    cacheSessionPath(s.id, s.path);
    const project = s.cwd ? projectByCwd.get(s.cwd) : undefined;
    return {
      path: s.path,
      id: s.id,
      cwd: s.cwd,
      // omp renamed the display field to `title`; the internal shape keeps `name`.
      name: displaySessionTitle(s.title),
      created: s.created instanceof Date && !Number.isNaN(s.created.getTime())
        ? s.created.toISOString()
        : s.modified.toISOString(),
      modified: s.modified.toISOString(),
      ...(s.lastActiveAt ? { lastActiveAt: s.lastActiveAt.toISOString() } : {}),
      messageCount: s.messageCount,
      firstMessage: s.firstMessage || "(no messages)",
      parentSessionId: s.parentSessionPath
        ? matchParentSessionId(s.parentSessionPath, pathToId, knownIds)
        : undefined,
      ...(s.continuationOf ? { continuationOf: s.continuationOf } : {}),
      projectRoot: project?.projectRoot ?? s.cwd,
      ...(project?.isWorktree && project.branch ? { worktreeBranch: project.branch } : {}),
    };
  });
}

export async function listAllSessions(): Promise<SessionInfo[]> {
  const generation = globalThis.__piSessionListGeneration ?? 0;
  // Part of the key, not just a filter. The engine-switch route does call
  // invalidateSessionListCache(), but a snapshot that silently answers for
  // whichever engine asks next is one missed invalidation away from showing a
  // user another engine's conversations — so the cache refuses to answer
  // across roots on its own.
  const root = activeSessionsRootKey();

  // Return cached result if still fresh (avoids re-scanning session files
  // and re-spawning git processes on every page load).
  if (
    globalThis.__piSessionListCache
    && globalThis.__piSessionListCache.root === root
    && Date.now() - globalThis.__piSessionListCache.ts < SESSION_LIST_CACHE_TTL_MS
  ) {
    return globalThis.__piSessionListCache.data;
  }

  // Coalescing dedup: concurrent callers share the same in-flight promise
  // only while it belongs to the current cache generation AND is scanning the
  // same root.
  if (
    globalThis.__piSessionListPromise
    && globalThis.__piSessionListPromiseGeneration === generation
    && globalThis.__piSessionListPromiseRoot === root
  ) {
    return globalThis.__piSessionListPromise;
  }

  const loadPromise = loadAllSessions().then((data) => {
    // An invalidation may happen while the scan is in flight. Do not let that
    // older result repopulate the cache after a session mutation.
    if ((globalThis.__piSessionListGeneration ?? 0) === generation) {
      globalThis.__piSessionListCache = { data, ts: Date.now(), root };
    }
    return data;
  });
  const trackedPromise = loadPromise.finally(() => {
    if (globalThis.__piSessionListPromise === trackedPromise) {
      globalThis.__piSessionListPromise = undefined;
      globalThis.__piSessionListPromiseGeneration = undefined;
      globalThis.__piSessionListPromiseRoot = undefined;
    }
  });

  globalThis.__piSessionListPromise = trackedPromise;
  globalThis.__piSessionListPromiseGeneration = generation;
  globalThis.__piSessionListPromiseRoot = root;
  return trackedPromise;
}

/**
 * The chats whose row another copy has taken over. omp 18.13.2+ moves a chat to
 * a sibling file when it cannot keep writing the first (another process holds
 * it, or the file changed underneath): the new file holds the whole transcript
 * again and names the old session in its header (`continuationOf`), so a list
 * that shows both shows one chat twice, the older row frozen at the move.
 *
 * A copy is superseded when a listed session continues it and nothing was said
 * in it after that session began. One that went on afterwards holds turns the
 * other lacks (two processes kept writing), so both stay chats of their own.
 * That is also when omp's own resume leaves the older copy alone.
 *
 * Maps each superseded id to the id of the copy shown in its place: the last
 * copy of a chain that moved more than once, and, when several copies took
 * over from one, the one with the newest turn.
 */
function findSupersededSessions(sessions: readonly SessionInfo[]): Map<string, string> {
  const byId = new Map<string, SessionInfo>();
  for (const session of sessions) byId.set(session.id, session);
  const successor = new Map<string, SessionInfo>();
  for (const copy of sessions) {
    const earlier = copy.continuationOf ? byId.get(copy.continuationOf) : undefined;
    if (!earlier || earlier === copy) continue;
    if (earlier.lastActiveAt && Date.parse(earlier.lastActiveAt) > Date.parse(copy.created)) continue;
    const rival = successor.get(earlier.id);
    if (!rival || lastActiveMs(copy) > lastActiveMs(rival)) successor.set(earlier.id, copy);
  }
  const standsIn = new Map<string, string>();
  for (const [id, copy] of successor) {
    let shown = copy;
    for (let hops = 0; hops < successor.size; hops++) {
      const next = successor.get(shown.id);
      if (!next) break;
      shown = next;
    }
    // A chain that closes on itself (never written by omp) leaves its rows alone.
    if (!successor.has(shown.id)) standsIn.set(id, shown.id);
  }
  return standsIn;
}

/**
 * The list as the sidebar shows it: one row per chat. Rows another copy has
 * taken over from are dropped (see findSupersededSessions) and the tree hangs
 * from the copy shown instead: it takes the place of the chat it continues,
 * and forks of a dropped copy hang from it.
 */
export function collapseContinuedSessions(sessions: SessionInfo[]): SessionInfo[] {
  const superseded = findSupersededSessions(sessions);
  if (superseded.size === 0) return sessions;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  return sessions
    .filter((session) => !superseded.has(session.id))
    .map((session) => {
      let parent = session.parentSessionId;
      for (let hops = 0; parent && superseded.has(parent) && hops <= superseded.size; hops++) {
        parent = superseded.get(parent) === session.id ? byId.get(parent)?.parentSessionId : superseded.get(parent);
      }
      return parent === session.parentSessionId ? session : { ...session, parentSessionId: parent };
    });
}

/**
 * The earlier copies a chat's row stands in for, newest first: what Delete and
 * Archive of that row take along, so none of them reappears in the list once
 * the row is gone.
 */
export async function listSupersededCopies(sessionId: string): Promise<SessionInfo[]> {
  const sessions = await listAllSessions();
  const standsIn = findSupersededSessions(sessions);
  return sessions
    .filter((session) => standsIn.get(session.id) === sessionId)
    .sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
declare global {
  var __piSessionPathCache: Map<string, string> | undefined;
  var __piPathToSessionIdCache: Map<string, string> | undefined;
  var __piSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __piSessionListPromiseGeneration: number | undefined;
  var __piSessionListGeneration: number | undefined;
  var __piSessionListCache: { data: SessionInfo[]; ts: number; root: string } | undefined;
  var __piSessionListPromiseRoot: string | undefined;
}

const SESSION_LIST_CACHE_TTL_MS = 30_000;

export function invalidateSessionListCache(): void {
  globalThis.__piSessionListGeneration = (globalThis.__piSessionListGeneration ?? 0) + 1;
  globalThis.__piSessionListCache = undefined;
  // The session-file walk cache keys on the sessions-root mtime, which does
  // not change when a file is added inside an existing project subdirectory
  // (Windows/NTFS). Clear it too so new sessions appear immediately.
  invalidateSessionFileListCache();
}

/**
 * Which transcript root the ACTIVE engine reads, as a cache key.
 *
 * omp and pi write the same .jsonl format into DIFFERENT roots, so a snapshot
 * scanned under one is not an answer for the other. Keying on the root rather
 * than the engine id is deliberate: it also separates two omp profiles, and it
 * correctly SHARES a cache between engines genuinely reading the same
 * directory — which is what the shipped container does, where
 * PI_CODING_AGENT_DIR points omp and pi at one place.
 *
 * The engines with no root of their own (the ACP three) collapse to one key,
 * matching loadAllSessions, which lets them fall back to omp's root for
 * file-access callers.
 */
function activeSessionsRootKey(): string {
  const harness = getHarness();
  return harness.rpcUi ? sessionPathKey(harness.getSessionsDir()) : "\u0000no-own-sessions-root";
}

function getPathCache(): Map<string, string> {
  if (!globalThis.__piSessionPathCache) globalThis.__piSessionPathCache = new Map();
  return globalThis.__piSessionPathCache;
}

function getPathToIdCache(): Map<string, string> {
  if (!globalThis.__piPathToSessionIdCache) globalThis.__piPathToSessionIdCache = new Map();
  return globalThis.__piPathToSessionIdCache;
}

/**
 * Is this transcript one the ACTIVE engine owns?
 *
 * The path cache is keyed by session id alone and outlives an engine switch,
 * so an id minted while omp was active still resolved to `~/.omp/agent/...`
 * after switching to pi. Nothing downstream re-checked: the file-based send
 * path hands the resolved path straight to `--session`, so pi would open and
 * APPEND to omp's transcript — a turn written into a file pi's own sidebar
 * never lists. `resolveEngineSessionOr404` already applies this check to
 * index rows for the ACP engines; the file-based path had no equivalent.
 *
 * Scoped to the rpc-dialect engines because they are the ones with a sessions
 * root of their own. For the others `loadAllSessions` deliberately falls back
 * to omp's root for file-access callers, and narrowing that here would take
 * away something that works.
 */
function isActiveEngineTranscript(filePath: string): boolean {
  const harness = getHarness();
  if (!harness.rpcUi) return true;
  const root = activeSessionsRootKey();
  const candidate = sessionPathKey(filePath);
  // The separator matters: without it a sibling root sharing a prefix
  // (`/data/agent/sessions-old`) would read as inside `/data/agent/sessions`.
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Check if a resolved session path is in the sidebar chats tree. */
export function isSidebarSessionPath(filePath: string): boolean {
  const sidebarRoot = getSidebarChatsDir();
  const normalized = normalizePath(filePath);
  const sidebarNormalized = normalizePath(sidebarRoot);
  return normalized === sidebarNormalized || normalized.startsWith(sidebarNormalized + sep);
}

/** Scan the sidebar chats tree for a session by id (fallback resolver when not
 * found in the main sessions tree). Used by resolveSessionPath as a fallback. */
async function resolveSidebarSessionPath(sessionId: string): Promise<string | null> {
  try {
    const sidebarSessions = await listAllSessionInfos(getSidebarChatsDir());
    const session = sidebarSessions.find((s) => s.id === sessionId);
    if (session && existsSync(session.path)) {
      // Cache this path so subsequent resolves are fast.
      cacheSessionPath(sessionId, session.path);
      return session.path;
    }
  } catch {
    // Sidebar tree might not exist yet (new install), or scan failed — just return null.
  }
  return null;
}

export async function resolveSessionPath(sessionId: string): Promise<string | null> {
  const cached = getPathCache().get(sessionId);
  if (cached) {
    if (existsSync(cached) && isActiveEngineTranscript(cached)) return cached;
    // A deleted session must never resolve: callers spawn omp with --resume
    // against the path, and omp silently creates a NEW session when the file
    // is gone. Drop the stale entry (and the list snapshot that produced it).
    invalidateSessionPathCache(sessionId);
    invalidateSessionListCache();
  }

  // Cache miss: scan all sessions to populate cache, then retry
  await listAllSessions();
  const resolved = getPathCache().get(sessionId);
  if (!resolved) {
    // Sidebar sessions are not included in listAllSessions, so check sidebar
    // tree as a fallback for sidebar chat sessions.
    return await resolveSidebarSessionPath(sessionId);
  }
  if (!existsSync(resolved)) {
    invalidateSessionPathCache(sessionId);
    return null;
  }
  return resolved;
}

export async function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  const pathKey = sessionPathKey(filePath);
  const cached = getPathToIdCache().get(pathKey);
  if (cached) return cached;

  await listAllSessions();
  return getPathToIdCache().get(pathKey);
}

/**
 * Resolve a `header.parentSession` value (either a session file path or a bare
 * session id — see matchParentSessionId) to the parent's session id.
 */
export async function resolveParentSessionId(parentSession: string): Promise<string | undefined> {
  if (!parentSession) return undefined;
  const byPath = await resolveSessionIdByPath(parentSession);
  if (byPath) return byPath;
  // Id form: only accept it when a session file with that id still exists.
  return (await resolveSessionPath(parentSession)) ? parentSession : undefined;
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const previousPath = pathCache.get(sessionId);
  const previousPathKey = previousPath ? sessionPathKey(previousPath) : undefined;
  const previousSessionId = reverseCache.get(pathKey);
  const previousOwnerPath = previousSessionId ? pathCache.get(previousSessionId) : undefined;
  if (previousPathKey && previousPathKey !== pathKey && reverseCache.get(previousPathKey) === sessionId) {
    reverseCache.delete(previousPathKey);
  }
  if (
    previousSessionId &&
    previousSessionId !== sessionId &&
    previousOwnerPath &&
    sessionPathKey(previousOwnerPath) === pathKey
  ) {
    pathCache.delete(previousSessionId);
  }
  pathCache.set(sessionId, normalizedPath);
  reverseCache.set(pathKey, sessionId);
}

export function invalidateSessionPathCache(sessionId: string): void {
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const filePath = pathCache.get(sessionId);
  pathCache.delete(sessionId);
  const pathKey = filePath ? sessionPathKey(filePath) : undefined;
  if (pathKey && reverseCache.get(pathKey) === sessionId) {
    reverseCache.delete(pathKey);
  }
}

/** Bounded, title-slot-aware header read (never loads message bodies). */
export function readSessionHeader(filePath: string): SessionHeader | null {
  return readSessionHeaderSync(filePath);
}

/** A parse-cache slot: what the file held when it was (size, mtimeMs). */
interface SessionParseCacheEntry {
  size: number;
  mtimeMs: number;
  parsed: CursoredSessionLoad;
  /** Results built from this exact parse (see memoizeForHistoryPage). They live and die with the slot: a grown or rewritten file makes a new slot, so nothing here is ever stale. */
  derived?: Map<string, { value: unknown; weight: number }>;
}

/** One memory budget for every parsed session the server keeps, across chats
 * and across the three caches below, counted in characters of session text
 * held (the file's lines, less what a pruned load dropped, plus the inline media
 * blob resolution added), plus a fixed charge per entry (see
 * SESSION_ENTRY_OVERHEAD_BYTES). The heap behind a parse is a small
 * multiple of that (about 2-3x for JSON-shaped text), so this holds the parses
 * to about 1-1.5 GB of heap however many long chats are open. The budget must
 * hold the long chats a person moves between TOGETHER: at 128 MiB the longest
 * chat alone (134 MB pruned) filled it, so every switch between two long chats
 * parsed 1-3 s on the one thread. A session bigger than the whole budget is
 * parsed again on every read, not kept. */
export const SESSION_PARSE_CACHE_BYTES = 512 * 1024 * 1024;
/** What one parsed entry costs beyond its text: the objects, keys and strings a JSON row becomes. A short row (a bare tool result, a status line) is about 100 bytes of file and about 700 of heap, so counting the text alone would let millions of them far exceed the estimate. */
const SESSION_ENTRY_OVERHEAD_BYTES = 256;

const ENTRIES_GROUP = "entries";
const LOADED_GROUP = "loaded";
const HISTORY_GROUP = "history";
// Count caps inside the shared budget. The loaded cache is the smaller one: an
// entry there can hold blob-resolved (base64-inflated) content.
const SESSION_PARSE_GROUP_CAPS = { [ENTRIES_GROUP]: 32, [LOADED_GROUP]: 8, [HISTORY_GROUP]: 8 };

declare global {
  var __ompSessionParseCache: WeightedLru<SessionParseCacheEntry> | undefined;
}

function parseCache(): WeightedLru<SessionParseCacheEntry> {
  return (globalThis.__ompSessionParseCache ??= new WeightedLru(SESSION_PARSE_CACHE_BYTES, SESSION_PARSE_GROUP_CAPS));
}

/** Test-only: empty the parse caches, optionally under a smaller budget. */
export function __resetSessionParseCacheForTests(budget: number = SESSION_PARSE_CACHE_BYTES): void {
  globalThis.__ompSessionParseCache = new WeightedLru(budget, SESSION_PARSE_GROUP_CAPS);
}

/** Test-only: what the parse caches hold right now. */
export function __sessionParseCacheStatsForTests(): { weight: number; size: number } {
  const cache = parseCache();
  return { weight: cache.weight, size: cache.size };
}

/** Bring a session file's cached parse up to date and return it. An
 * unchanged file (same size and mtime) costs one stat. A file that only grew
 * (omp appends every entry) costs a parse of the appended lines alone, so a
 * running chat's transcript no longer re-parses tens of MB on every switch and
 * reconcile poll while blocking the server's one thread. Anything else (a
 * rewritten, shrunk or replaced file) is parsed again in full, after the stale
 * parse is released so the two never sit in memory together. Entries are
 * SHARED with earlier results: callers must treat them as immutable. */
function loadThroughParseCache(
  group: string,
  key: string,
  filePath: string,
  options: LoadSessionOptions,
): LoadedSession {
  const cache = parseCache();
  let size: number;
  let mtimeMs: number;
  try {
    const stat = statSync(filePath);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    // Missing/unreadable file — mirror loadSessionFile's lenient empty result.
    cache.delete(key);
    return loadSessionFile(filePath, options);
  }
  const cached = cache.get(key);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.parsed.loaded;
  let parsed = cached ? extendLoadedSession(filePath, cached.parsed, options) : null;
  if (!parsed) {
    if (cached) cache.delete(key);
    parsed = loadSessionFileWithCursor(filePath, options);
  }
  // Only cache a successfully parsed session: a too-large/malformed result is
  // cheap to reproduce, and pinning it would waste a slot forever if the
  // underlying condition was transient (e.g. a torn concurrent write).
  if (!parsed.loaded.header) {
    cache.delete(key);
    return parsed.loaded;
  }
  // A cursor knows the size and mtime its parse reached. Without one, the stat
  // taken before the parse is the safe key: a write during the parse changes
  // the file's stat, so the next read parses again.
  const reached = parsed.cursor
    ? { size: parsed.cursor.size, mtimeMs: parsed.cursor.mtimeMs }
    : { size, mtimeMs };
  cache.set(key, group, { ...reached, parsed }, parsed.heldChars + SESSION_ENTRY_OVERHEAD_BYTES * parsed.loaded.entries.length);
  return parsed.loaded;
}

/** Session entries without blob resolution, through a parse cache (see
 * loadThroughParseCache) for read-only scans (file-reference checks, thinking
 * routes, delivery checks, replay of a message the stream no longer holds)
 * that run on every reconcile poll and at run end. Stored on globalThis for
 * hot-reload safety and LRU-bounded by the shared parse budget. */
export function getSessionEntries(filePath: string): SessionEntry[] {
  return loadThroughParseCache(ENTRIES_GROUP, `${ENTRIES_GROUP}\u0000${filePath}`, filePath, {}).entries;
}

/** loadSessionFile() through a parse cache (see loadThroughParseCache) keyed
 * on (path, resolveBlobs, skipToolResultImages). The main transcript route
 * (GET /api/sessions/[id]) reads every session switch through it. A SEPARATE
 * cache from getSessionEntries': that one never resolves blobs, and is shared
 * with read-only scans that must not receive blob-inflated content by
 * accident. The options are part of the key because deferMedia
 * (skipToolResultImages) changes what gets parsed into the result, not just
 * how it is rendered afterward.
 *
 * Callers must treat the returned LoadedSession as immutable — entries are
 * SHARED across cache hits and extends. Every caller downstream
 * (buildSessionTree, buildSessionContext, entryToUiMessage,
 * normalizeToolCalls, …) only reads entries and returns new objects.
 */
function loadedSessionCacheKey(filePath: string, options: LoadSessionOptions): string {
  return `${LOADED_GROUP}\u0000${filePath}\u0000${options.resolveBlobs ? "1" : "0"}\u0000${options.skipToolResultImages ? "1" : "0"}`;
}

export function loadSessionFileCached(filePath: string, options: LoadSessionOptions = {}): LoadedSession {
  return loadThroughParseCache(LOADED_GROUP, loadedSessionCacheKey(filePath, options), filePath, options);
}

/** A session as the history page routes read it (GET /api/sessions/[id] and
 * /context with `page`, the detail and media routes): the same parse the
 * deferMedia transcript always read (blobs inlined except tool-result images),
 * with what no page shows left out of every entry (pruneEntryForHistoryPage).
 * A real long chat is mostly such engine-only data, so this is what keeps a
 * 150 MB session inside the parse budget, append-aware, where the raw parse is
 * not. A SEPARATE cache from the raw ones: raw consumers (getSessionEntries,
 * loadSessionFileCached) still see every field. Entries are shared and
 * immutable, as there. */
export function loadSessionForHistoryPage(filePath: string): LoadedSession {
  return loadThroughParseCache(HISTORY_GROUP, `${HISTORY_GROUP}\u0000${filePath}`, filePath, HISTORY_PAGE_LOAD);
}

/** Most results one parse keeps: the tail plus a few branches a reader hopped to. */
const MAX_DERIVED_PER_PARSE = 4;
/** What a built page result costs beyond the objects it shares with the parse. */
export const HISTORY_PAGE_PARTS_BASE_BYTES = 64 * 1024;
export const HISTORY_PAGE_PARTS_MESSAGE_BYTES = 1024;

/**
 * `build()`'s result for a history-page parse, kept with that parse. Building a
 * page's tree, branch context and usage walks every entry (80-180 ms on the
 * 50 MB-250 MB chats, on the one thread) and the answer only changes when the
 * file does, so a second switch, a reload or a branch hop on an unchanged file
 * reuses it. The result is stored in the parse's own cache slot and charged to
 * the shared parse budget (`weight`, in the same units as a parse); an append
 * or rewrite replaces the slot, which drops it. `loaded` must be the value
 * `loadSessionForHistoryPage(filePath)` just returned: when that parse is no
 * longer the cached one the result is built and not kept. The result is shared
 * between requests, so callers must not mutate it.
 */
export function memoizeForHistoryPage<T>(
  filePath: string,
  loaded: LoadedSession,
  name: string,
  build: () => T,
  weigh: (value: T) => number,
): T {
  const cache = parseCache();
  const key = `${HISTORY_GROUP}\u0000${filePath}`;
  const slot = cache.get(key);
  if (!slot || slot.parsed.loaded !== loaded) return build();
  const hit = slot.derived?.get(name);
  if (hit) {
    // Refresh recency inside the slot.
    slot.derived!.delete(name);
    slot.derived!.set(name, hit);
    return hit.value as T;
  }
  const value = build();
  const weight = weigh(value);
  const derived = (slot.derived ??= new Map());
  derived.set(name, { value, weight });
  while (derived.size > MAX_DERIVED_PER_PARSE) {
    const oldest = derived.keys().next().value;
    if (oldest === undefined) break;
    derived.delete(oldest);
  }
  let derivedWeight = 0;
  for (const entry of derived.values()) derivedWeight += entry.weight;
  cache.reweigh(key, slot.parsed.heldChars + SESSION_ENTRY_OVERHEAD_BYTES * slot.parsed.loaded.entries.length + derivedWeight);
  return value;
}

/** A message as it sits in the session file, named the way the stream and the
 * page name it (see lib/attach-replay.ts messageReplayKey). */
export interface PersistedMessageRef {
  role: string;
  timestamp: number;
  toolCallId?: string;
}

// A message the stream just delivered is at the very end of the file, so these
// read backward from the end (see findRecordInTail) and never parse the file:
// a 185 MB session costs about the size of the message and what followed it.
// The reach scales with the frame (its line is about as long, plus JSON
// escaping), and a check made on a timer or per message is kept short; the one
// made when a page attaches may reach further, because a run can write a lot
// after a frame it has already reduced. Beyond its reach a message reads as
// absent: its frame then stays in memory, or is left out of the replay.
const HAS_REACH_BASE_BYTES = 1024 * 1024;
const HAS_REACH_MAX_BYTES = 16 * 1024 * 1024;
const READ_REACH_BASE_BYTES = 16 * 1024 * 1024;
const READ_REACH_MAX_BYTES = 64 * 1024 * 1024;

function findPersistedMessageEntry(filePath: string, ref: PersistedMessageRef, reachBytes: number): SessionMessageEntry | undefined {
  if (!filePath) return undefined;
  const needles = [String(ref.timestamp)];
  if (ref.role === "toolResult" && ref.toolCallId) needles.push(ref.toolCallId);
  const record = findRecordInTail(filePath, needles, (candidate) => {
    const message = candidate.message;
    return candidate.type === "message" && isRecord(message)
      && message.role === ref.role && message.timestamp === ref.timestamp
      && (ref.role !== "toolResult" || message.toolCallId === ref.toolCallId);
  }, reachBytes);
  return record as unknown as SessionMessageEntry | undefined;
}

/** Whether the session file already holds this message. `frameBytes` is the
 * frame's size, which sets how far back the file is searched. */
export function hasPersistedMessage(filePath: string, ref: PersistedMessageRef, frameBytes: number): boolean {
  const reach = Math.min(HAS_REACH_MAX_BYTES, HAS_REACH_BASE_BYTES + 2 * frameBytes);
  return findPersistedMessageEntry(filePath, ref, reach) !== undefined;
}

/** The message from the session file with its media blobs resolved, shaped as
 * the engine's own `message_end` carried it; null when the file does not hold
 * it within reach. It is parsed fresh from the file, so nothing shared is
 * modified, and only this one message has its blobs resolved. */
export function readPersistedMessage(filePath: string, ref: PersistedMessageRef, frameBytes: number): AgentMessage | null {
  const reach = Math.min(READ_REACH_MAX_BYTES, READ_REACH_BASE_BYTES + 2 * frameBytes);
  const entry = findPersistedMessageEntry(filePath, ref, reach);
  if (!entry) return null;
  resolveBlobRefsInEntries([entry]);
  return entry.message;
}

function parseTodoPhases(value: unknown): TodoPhase[] | null {
  if (!Array.isArray(value)) return null;
  const statuses = new Set(["pending", "in_progress", "completed", "blocked", "abandoned"]);
  const phases: TodoPhase[] = [];
  for (const phase of value) {
    if (!isRecord(phase) || typeof phase.name !== "string" || !Array.isArray(phase.tasks)) return null;
    const tasks = [];
    for (const task of phase.tasks) {
      if (!isRecord(task) || typeof task.content !== "string" || typeof task.status !== "string" || !statuses.has(task.status)) return null;
      if (task.blocker !== undefined && typeof task.blocker !== "string") return null;
      tasks.push({
        content: task.content,
        status: task.status as TodoPhase["tasks"][number]["status"],
        ...(typeof task.blocker === "string" ? { blocker: task.blocker } : {}),
      });
    }
    phases.push({ name: phase.name, tasks });
  }
  return phases;
}

/** Latest valid todo snapshot on the selected branch, without exposing tool metadata to the client.
 *  No leaf means the one omp resumes at (see `resolveSessionLeafId`), not blindly the last entry. */
export function getTodoPhasesFromEntries(entries: SessionEntry[], leafId?: string | null): TodoPhase[] {
  if (leafId === null || entries.length === 0) return [];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const startId = leafId || resolveSessionLeafId(entries);
  let entry = startId ? byId.get(startId) : undefined;
  const path: SessionEntry[] = [];
  const seen = new Set<string>();
  while (entry && !seen.has(entry.id)) {
    seen.add(entry.id);
    path.push(entry);
    entry = entry.parentId ? byId.get(entry.parentId) : undefined;
  }

  // `path` is leaf-first, so index 0 is the newest entry: the first hit wins.
  for (let index = 0; index < path.length; index++) {
    const current = path[index];
    if (current.type === "custom" && current.customType === "user_todo_edit") {
      const phases = isRecord(current.data) ? parseTodoPhases(current.data.phases) : null;
      if (phases) return phases;
    }
    if (current.type === "message" && isRecord(current.message) && current.message.role === "toolResult") {
      const message = current.message as { role?: string; toolName?: string; isError?: boolean; details?: unknown };
      if (message.toolName !== "todo" || message.isError) continue;
      const phases = isRecord(message.details) ? parseTodoPhases(message.details.phases) : null;
      if (phases) return phases;
    }
  }
  return [];
}

const SUPERSEDED_COMPACTION_SUMMARY = "[Superseded compaction summary elided after a newer compaction]";

/**
 * Build the display context for a leaf. Port of oh-my-pi's buildSessionContext
 * (session/session-context.ts) path-walk semantics — leaf→root walk with a
 * cycle guard, firstKeptEntryId compaction collapsing, role-based model
 * tracking with legacy assistant-message inference — combined with pi-web's
 * UI message conversion: messages/entryIds stay parallel so fork/navigation
 * targets remain aligned, and the active compaction summary is emitted first
 * (the collapsed view the pi-web UI is built around).
 */
export function buildSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  options: {
    deferThinking?: boolean;
    deferToolResultImages?: boolean;
    /** Replace every oversized tool-result text, thinking block and tool-call argument string with a stub the
     *  detail route can expand (lib/lazy-blocks.ts). Only for callers whose renderer is MessageView with a
     *  session id. */
    deferOversizedBlocks?: boolean;
    /** With deferToolResultImages: replace each deferred image with a
     *  url-source block minted by this factory (entry id + image index)
     *  instead of a text placeholder. */
    toolResultImageUrl?: (entryId: string, index: number) => string;
  } = {},
): SessionContext {
  const emptyContext: SessionContext = { messages: [], entryIds: [], thinkingLevel: "off", model: null, todoPhases: [], goal: null };
  const byId = new Map<string, SessionEntry>();
  for (const e of entries) byId.set(e.id, e);

  // Explicitly null — navigated to before the first entry.
  if (leafId === null) return emptyContext;

  // No leaf (or an unknown one) means the leaf omp itself resumes at, not
  // blindly the last entry: a late `model_usage` or background result at the
  // tail names the leaf it interrupted. A cleared leaf selects no branch.
  let leaf = leafId ? byId.get(leafId) : undefined;
  if (!leaf) {
    const replayedLeafId = resolveSessionLeafId(entries);
    leaf = replayedLeafId === null ? undefined : byId.get(replayedLeafId);
  }
  if (!leaf) return emptyContext;

  // Walk leaf → root. Corrupt files can contain parent cycles; stop at the
  // first repeat so the walk stays bounded.
  const path: SessionEntry[] = [];
  const seen = new Set<string>();
  let current: SessionEntry | undefined = leaf;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  path.reverse();

  // Settings scan along the path: thinking level, model roles, last compaction,
  // and the last mode change (omp records a goal as `goal` / `goal_paused` /
  // `none` entries, so the newest one on the path is the goal the chat is in).
  let thinkingLevel = "off";
  const models: Record<string, string> = {};
  // Once an explicit default model_change is on the path, assistant-message
  // inference must not overwrite it (temporary fallbacks carry the wrong id).
  let hasExplicitDefaultModel = false;
  let compaction: CompactionEntry | null = null;
  let mode = "none";
  let modeData: Record<string, unknown> | undefined;
  // What a shake credited to the newest answered turn's prompt size: omp journals
  // it beside the turn instead of rewriting the turn's own row.
  const shakenSnapshots = new Map<string, AssistantMessage["contextSnapshot"]>();
  for (const entry of path) {
    if (entry.type === "thinking_level_change") {
      thinkingLevel = entry.thinkingLevel ?? "off";
    } else if (entry.type === "model_change") {
      if (entry.model) {
        const role = entry.role ?? "default";
        models[role] = entry.model;
        if (role === "default") hasExplicitDefaultModel = true;
      } else if (entry.provider && entry.modelId) {
        // Legacy pi entry shape.
        models.default = `${entry.provider}/${entry.modelId}`;
        hasExplicitDefaultModel = true;
      }
    } else if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "assistant") {
      if (!hasExplicitDefaultModel && entry.message.provider && entry.message.model) {
        models.default = `${entry.message.provider}/${entry.message.model}`;
      }
    } else if (entry.type === "compaction") {
      compaction = entry;
    } else if (entry.type === "custom" && entry.customType === "shake-delta-v1") {
      const anchor = isRecord(entry.data) && isRecord(entry.data.anchor) ? entry.data.anchor : null;
      if (anchor && typeof anchor.entryId === "string" && isRecord(anchor.contextSnapshot)) {
        shakenSnapshots.set(anchor.entryId, anchor.contextSnapshot as AssistantMessage["contextSnapshot"]);
      }
    } else if (entry.type === "mode_change") {
      mode = entry.mode;
      modeData = entry.data;
    }
  }

  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  // Oldest message first: assistant entries record their generic tool calls here so the results that follow can
  // be stubbed only when a card with a "show full" control is there to draw them (lib/lazy-blocks.ts).
  const genericCalls = options.deferOversizedBlocks ? new Set<string>() : undefined;
  const appendEntry = (entry: SessionEntry, precedesCompaction = false) => {
    let message = entry.type === "compaction"
      ? compactionUiMessage(entry, entry.id === compaction?.id)
      : entryToUiMessage(entry, options, genericCalls);
    if (message) {
      const shaken = shakenSnapshots.get(entry.id);
      // A copy: the converted message can be the cached parse's own object.
      if (message.role === "assistant" && (precedesCompaction || shaken)) {
        message = { ...message, ...(shaken ? { contextSnapshot: shaken } : {}), ...(precedesCompaction ? { precedesCompaction } : {}) };
      }
      messages.push(message);
      entryIds.push(entry.id);
    }
  };

  if (compaction) {
    const activeCompaction = compaction;
    // Collapsed view: active summary first, then entries kept from
    // firstKeptEntryId up to the compaction, then everything after it.
    appendEntry(activeCompaction);
    const compactionIdx = path.findIndex((e) => e.type === "compaction" && e.id === activeCompaction.id);
    let foundFirstKept = false;
    for (let i = 0; i < compactionIdx; i++) {
      const entry = path[i];
      if (entry.id === activeCompaction.firstKeptEntryId) foundFirstKept = true;
      if (foundFirstKept) appendEntry(entry, true);
    }
    for (let i = compactionIdx + 1; i < path.length; i++) {
      appendEntry(path[i]);
    }
  } else {
    for (const entry of path) appendEntry(entry);
  }

  // Effective model: the "default" role, as "provider/modelId" (modelId may
  // itself contain slashes, e.g. openrouter ids).
  let model: SessionContext["model"] = null;
  const defaultModel = models.default;
  if (defaultModel) {
    const separator = defaultModel.indexOf("/");
    model = separator > 0
      ? { provider: defaultModel.slice(0, separator), modelId: defaultModel.slice(separator + 1) }
      : { provider: "", modelId: defaultModel };
  }

  return { messages, entryIds, thinkingLevel, model, todoPhases: getTodoPhasesFromEntries(entries, leaf.id), goal: goalFromPersistedMode(mode, modeData) };
}

function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function base64ImageInfo(block: unknown): { bytes: number; mime?: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  let data: string | undefined;
  let mime: string | undefined;
  if (typeof block.data === "string") {
    data = block.data;
    mime = typeof block.mimeType === "string" ? block.mimeType : undefined;
  } else if (isRecord(block.source) && block.source.type === "base64" && typeof block.source.data === "string") {
    data = block.source.data;
    mime = typeof block.source.media_type === "string" ? block.source.media_type : undefined;
  }
  if (!data) return null;

  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return { bytes: Math.max(0, Math.floor(data.length * 3 / 4) - padding), mime };
}

/**
 * toolResult `details` is provider/tool-internal metadata that dominates real
 * history payloads (measured 643KB of a 1.34MB context on a 533-entry session),
 * and the history UI reads a handful of keys from it: details.patch and
 * details.diff (components/MessageView.tsx getResultDiff), plus the failed-edit
 * reason details.errorKind (omp >= 18.13: the session stats panel counts them
 * and the edit card names the reason). Serialization allowlists those keys —
 * extend the allowlist if MessageView ever reads more.
 * Ask toolResults keep a BOUNDED projection (lib/ask-result.ts
 * keepAskToolResultDetails: answers/notes/timedOut, plus the omp 18.8
 * question/selectedOptions/customInput/note/results) that AskResultPanel
 * renders. An ask that ran as `write xd://ask` (omp 18.19+) is a `write`
 * result; its details say so (`xdev.tool === "ask"`) and keep the same bounded
 * subset under `xdev.inner`.
 * A `bash` result that ran a tool as a command (omp 19.1) keeps `details.toolCommands` as
 * `{tool, mode, exitCode}` only (lib/tool-command.ts), so a reloaded card still names the tool.
 * Task toolResults additionally keep a SIZE-BOUNDED subset of their
 * results/progress (telemetry, no full output) so the message flow can render
 * a per-subagent summary. On-disk parsing (loadSessionFile/getSessionEntries)
 * keeps full details.
 */
const TASK_DETAIL_MAX_TEXT = 240;
const TASK_DETAIL_MAX_ROWS = 50;

function truncateTaskDetailText(value: string): string {
  if (value.length <= TASK_DETAIL_MAX_TEXT) return value;
  // Cut by code point so a boundary can never split a surrogate pair.
  return `${[...value].slice(0, TASK_DETAIL_MAX_TEXT).join("")}…`;
}

function taskDetailAsync(value: unknown): Record<string, string> | undefined {
  // Project async to its documented fields only (state/jobId/type) — extra
  // payload fields must not ride the bounded history response.
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const key of ["state", "jobId", "type"] as const) {
    if (typeof value[key] === "string") out[key] = truncateTaskDetailText(value[key]);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const TASK_DETAIL_PROGRESS_KEYS = [
  "index", "id", "agent", "agentSource", "status", "task", "assignment", "lastIntent",
  "toolCount", "requests", "tokens", "contextTokens", "contextWindow", "cost", "durationMs",
  "modelRole", "resolvedModel", "resolvedModelIsFallback", "retryFailure",
] as const;

const TASK_DETAIL_RESULT_KEYS = [
  "index", "id", "agent", "agentSource", "status", "task", "assignment", "exitCode",
  "truncated", "structuredOutput", "durationMs", "tokens", "requests", "contextTokens",
  "contextWindow", "modelRole", "resolvedModel", "resolvedModelIsFallback", "error",
  "aborted", "abortReason", "outputPath", "patchPath", "branchName", "retryFailure",
] as const;

function keepTaskToolResultDetails(details: Record<string, unknown>): Record<string, unknown> | null {
  const kept: Record<string, unknown> = {};
  const results = Array.isArray(details.results) ? details.results : [];
  const progress = Array.isArray(details.progress) ? details.progress : [];
  if (results.length === 0 && progress.length === 0 && !isRecord(details.async)) return null;

  if (typeof details.totalDurationMs === "number") kept.totalDurationMs = details.totalDurationMs;
  if (isRecord(details.async)) {
    const asyncInfo = taskDetailAsync(details.async);
    if (asyncInfo) kept.async = asyncInfo;
  }

  const pickRecord = (raw: unknown, keys: readonly string[]): Record<string, unknown> | null => {
    if (!isRecord(raw)) return null;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (raw[key] !== undefined) out[key] = raw[key];
    }
    // Bound every string field that rides the history payload.
    for (const key of ["task", "assignment", "error", "abortReason", "lastIntent", "agent", "modelRole", "resolvedModel", "outputPath", "patchPath", "branchName"] as const) {
      if (typeof out[key] === "string") out[key] = truncateTaskDetailText(out[key]);
    }
    // Settled results carry cost in `usage.cost`, not top-level `cost`.
    if (typeof out.cost !== "number") {
      const usageCost = taskResultUsageCost(raw.usage);
      if (usageCost !== undefined) out.cost = usageCost;
    }
    // Project nested objects to bounded, UI-only shapes.
    if (raw.retryFailure !== undefined) {
      const retryFailure = taskResultRetryFailure(raw.retryFailure, truncateTaskDetailText);
      if (retryFailure) out.retryFailure = retryFailure;
      else delete out.retryFailure;
    }
    if (raw.structuredOutput !== undefined) {
      const structuredOutput = taskResultStructuredOutput(raw.structuredOutput, truncateTaskDetailText);
      if (structuredOutput) out.structuredOutput = structuredOutput;
      else delete out.structuredOutput;
    }
    return out;
  };

  if (progress.length > 0) {
    kept.progress = progress
      .slice(0, TASK_DETAIL_MAX_ROWS)
      .map((raw) => pickRecord(raw, TASK_DETAIL_PROGRESS_KEYS))
      .filter((entry): entry is Record<string, unknown> => entry !== null);
  }
  if (results.length > 0) {
    kept.results = results
      .slice(0, TASK_DETAIL_MAX_ROWS)
      .map((raw) => pickRecord(raw, TASK_DETAIL_RESULT_KEYS))
      .filter((entry): entry is Record<string, unknown> => entry !== null);
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

function stripToolResultDetails(message: AgentMessage): AgentMessage {
  if (message.role !== "toolResult" || message.details === undefined) return message;
  const { details, ...rest } = message;
  if (isRecord(details) && PRUNED_RESULT_DETAILS.has(details)) {
    const shown = PRUNED_RESULT_DETAILS.get(details);
    return shown === undefined ? rest : { ...rest, details: shown };
  }
  if (isRecord(details)) {
    const kept: Record<string, unknown> = {};
    if (typeof details.patch === "string") kept.patch = details.patch;
    if (typeof details.diff === "string") kept.diff = details.diff;
    // A failed edit's machine-readable reason (a short snake_case word such as
    // stale_tag). Bounded so a hostile or future payload cannot ride along.
    if (message.toolName === "edit" && message.isError && typeof details.errorKind === "string" && details.errorKind.length <= 64) {
      kept.errorKind = details.errorKind;
    }
    if (message.toolName === "task") {
      const taskDetails = keepTaskToolResultDetails(details);
      if (taskDetails) Object.assign(kept, taskDetails);
    }
    if (message.toolName === "ask" || isAskXdevDetails(details)) {
      const askDetails = keepAskToolResultDetails(details);
      if (askDetails) Object.assign(kept, askDetails);
    }
    // omp 19.1 ran a tool as a command in `bash`: keep WHICH tool and how it went (never its arguments or the
    // MCP payload nested under `inner`), so a reloaded card still names the tool.
    if (message.toolName === "bash") {
      const commands = toolCommandRecords(details).map(({ tool, mode, exitCode }) => ({ tool, mode, exitCode }));
      if (commands.length > 0) kept.toolCommands = commands;
    }
    if (Object.keys(kept).length > 0) return { ...rest, details: kept };
  }
  return rest;
}

/** The `details` a pruned load (pruneEntryForHistoryPage) already reduced to
 * what stripToolResultDetails would send, each mapped to what it sends: that
 * projection is not idempotent (a task result's `usage` is dropped once its
 * cost is read), so it must run once, not again at output. */
const PRUNED_RESULT_DETAILS = new WeakMap<object, Record<string, unknown> | undefined>();

/** What a history page never reads from an assistant message: the engine's
 * own record of the request it made (the provider payload it replays, the
 * input transformations and the request controls). A real long chat holds tens
 * of MB of them. `contextSnapshot` stays: the context meter reads it. */
const ENGINE_ONLY_ASSISTANT_KEYS = ["providerPayload", "inputTransformations", "requestControls"] as const;

/** A compaction entry's `preserveData` is engine-only state (omp 18.10+ keeps
 * its snapcompact archive there, up to 12 MB a copy); the page never reads it. */
const ENGINE_ONLY_COMPACTION_KEYS = ["preserveData"] as const;

/**
 * LoadSessionOptions.prune for the history page: delete from a freshly parsed
 * entry what no page response carries, and return the characters of JSON that
 * removed.
 *  - compaction `preserveData` and an assistant message's engine-only request
 *    records, never read by the page;
 *  - a toolResult's `details`, reduced to what stripToolResultDetails sends
 *    (the response does that anyway) plus a todo result's `phases`, which the
 *    branch's todo state is read from (buildSessionContext).
 * Message text, thinking, tool arguments and images stay whole: the detail and
 * media routes read them from this same parse.
 */
function pruneEntryForHistoryPage(record: Record<string, unknown>): number {
  const message = record.type === "message" && isRecord(record.message) ? record.message : null;
  let holder: Record<string, unknown> | null = null;
  let keys: readonly string[] = [];
  if (record.type === "compaction") {
    holder = record;
    keys = ENGINE_ONLY_COMPACTION_KEYS;
  } else if (message?.role === "assistant") {
    holder = message;
    keys = ENGINE_ONLY_ASSISTANT_KEYS;
  }
  let dropped = 0;
  if (holder) {
    for (const key of keys) {
      if (holder[key] === undefined) continue;
      dropped += JSON.stringify(holder[key]).length;
      delete holder[key];
    }
  }
  if (message?.role !== "toolResult" || message.details === undefined) return dropped;

  const original = message.details;
  const stripped = stripToolResultDetails(message as unknown as AgentMessage);
  const shown = stripped.role === "toolResult" && isRecord(stripped.details) ? stripped.details : undefined;
  const phases = message.toolName === "todo" && !message.isError && isRecord(original) ? original.phases : undefined;
  const kept = phases === undefined ? shown : { ...shown, phases };
  dropped += JSON.stringify(original).length - (kept === undefined ? 0 : JSON.stringify(kept).length);
  if (kept === undefined) {
    delete message.details;
  } else {
    message.details = kept;
    PRUNED_RESULT_DETAILS.set(kept, shown);
  }
  return dropped;
}

const HISTORY_PAGE_LOAD: LoadSessionOptions = { resolveBlobs: true, skipToolResultImages: true, prune: pruneEntryForHistoryPage };

/** The blocks the deferral machinery counts as tool-result images: image
 * blocks carrying data (inline base64, or a blob ref when resolution was
 * skipped). */
export function isDeferrableToolResultImage(block: unknown): boolean {
  return base64ImageInfo(block) !== null;
}

/** The pictures of a stored tool result, numbered the way their deferred urls
 * are: a media route MUST look its `index` up in this list, or it serves a
 * different block than the url was minted for. */
export function deferrableToolResultImages(content: unknown[]): unknown[] {
  return showableResultBlocks(content).filter(isDeferrableToolResultImage);
}

/** A toolResult message with its base64 images deferred behind `imageUrl` (or omitted without one). Shared with the turn-based engines' transcripts (lib/engine-transcript.ts). */
export function omitToolResultBase64Images(
  message: AgentMessage,
  imageUrl?: (index: number) => string,
): AgentMessage {
  if (message.role !== "toolResult") return message;
  // Shape-malformed-but-JSON-valid files can carry a string content here
  // (import accepts arbitrary content); the loader tolerates such lines, so
  // the converter must too instead of crashing the whole session view.
  if (!Array.isArray(message.content)) return message;

  let omitted = 0;
  let bytes = 0;
  const mimes = new Set<string>();
  let imageIndex = -1;
  const content: typeof message.content = [];
  for (const block of message.content) {
    const image = base64ImageInfo(block);
    if (!image) {
      content.push(block);
      continue;
    }
    imageIndex += 1;
    if (imageUrl) {
      // Deferred images stay addressable: a url-source block pointing at the
      // per-entry media route, so the transcript shows the real image (the
      // browser fetches and caches it lazily) without the initial context
      // payload carrying megabytes of base64.
      content.push({ type: "image", source: { type: "url", url: imageUrl(imageIndex) } });
      continue;
    }
    omitted += 1;
    bytes += image.bytes;
    if (image.mime) mimes.add(image.mime);
  }
  if (imageIndex === -1) return message;

  if (omitted > 0) {
    const mimeText = mimes.size > 0 ? `: ${[...mimes].join(", ")}` : "";
    content.push({
      type: "text",
      text: `[${omitted} tool result image${omitted === 1 ? "" : "s"} omitted from initial history payload${mimeText}, ~${bytes} bytes]`,
    });
  }
  return { ...message, content };
}

function compactionUiMessage(entry: CompactionEntry, active: boolean): CustomMessage {
  return {
    role: "custom",
    customType: "compaction",
    content: active ? entry.summary : SUPERSEDED_COMPACTION_SUMMARY,
    display: true,
    details: {
      tokensBefore: entry.tokensBefore,
      firstKeptEntryId: entry.firstKeptEntryId,
    },
    timestamp: parseEntryTimestamp(entry.timestamp),
  };
}

/** Whether an assistant message's `usage` records any tokens or cost. */
function hasUsage(usage: unknown): boolean {
  if (!isRecord(usage)) return false;
  const spent = (value: unknown): boolean => typeof value === "number" && value > 0;
  return spent(usage.input) || spent(usage.output) || spent(usage.cacheRead) || spent(usage.cacheWrite) || (isRecord(usage.cost) && spent(usage.cost.total));
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
export function entryToUiMessage(
  entry: SessionEntry,
  options: {
    deferThinking?: boolean;
    deferToolResultImages?: boolean;
    deferOversizedBlocks?: boolean;
    toolResultImageUrl?: (entryId: string, index: number) => string;
  },
  /** The pairing state of one oldest-first walk (see projectLazyBlocks); omit it for an entry read alone. */
  genericCalls?: Set<string>,
): AgentMessage | null {
  switch (entry.type) {
    case "message": {
      // Imports and hand-edits can produce message entries whose `message`
      // object is missing; skip them like any other unmappable entry instead
      // of crashing every reader of the file.
      if (!isRecord(entry.message)) return null;
      const raw = entry.message;
      if (isHiddenFromTranscript(raw as { role?: string; customType?: string })) return null;
      // A failed attempt omp's retry saga accounted for (`retryRecovery`, written when the
      // saga settles) is not the turn's outcome: omp's own transcript hides it too. Only one
      // that cost nothing (the provider refused before answering) is dropped here, because
      // the UI's cost total sums the messages this builds (hooks/useAgentSession.ts).
      if (raw.role === "assistant" && isRecord(raw.retryRecovery) && !hasUsage(raw.usage)) return null;
      // omp-only roles are folded into displayable custom messages so the
      // existing role-keyed UI renders them without new components.
      if (raw.role === "developer") {
        // omp's own `<system-reminder>` nudges become slim collapsed rows;
        // any other developer instruction keeps its labelled bubble.
        const reminder = foldSystemReminder({ content: raw.content, timestamp: raw.timestamp as number | undefined });
        if (reminder) return reminder;
        return {
          role: "custom",
          customType: "developer",
          content: raw.content,
          display: true,
          timestamp: raw.timestamp,
        };
      }
      if (raw.role === "pythonExecution") {
        const output = raw.output ? `\n\`\`\`\n${raw.output}\n\`\`\`` : "\n(no output)";
        const status = raw.cancelled
          ? "\n(execution cancelled)"
          : raw.exitCode ? `\nExecution failed with code ${raw.exitCode}` : "";
        return {
          role: "custom",
          customType: "python-execution",
          content: `Ran Python:\n\`\`\`python\n${raw.code}\n\`\`\`${output}${status}`,
          display: true,
          timestamp: raw.timestamp,
        };
      }
      if (raw.role === "fileMention") {
        // Guard against shape-malformed entries (missing/non-array `files`)
        // the same way the loader tolerates bad lines: one bad entry must not
        // 500 the entire session view.
        const files = Array.isArray(raw.files)
          ? (raw.files as unknown[]).filter((f): f is { path: string } =>
              !!f && typeof f === "object" && typeof (f as { path?: unknown }).path === "string")
          : [];
        return {
          role: "custom",
          customType: "file-mention",
          content: `Attached file${files.length === 1 ? "" : "s"}:\n${files.map((f) => `- ${f.path}`).join("\n")}`,
          display: true,
          timestamp: raw.timestamp,
        };
      }
      const normalized = options.deferToolResultImages
        ? omitToolResultBase64Images(
            normalizeToolCalls(raw),
            options.toolResultImageUrl ? (index) => options.toolResultImageUrl!(entry.id, index) : undefined,
          )
        : normalizeToolCalls(raw);
      const message = options.deferOversizedBlocks ? projectLazyBlocks(stripToolResultDetails(normalized), entry.id, genericCalls) : stripToolResultDetails(normalized);
      if (!options.deferThinking || message.role !== "assistant") return message;
      // Guard like the loader does for bad lines: normalizeToolCalls passes
      // non-array content through unchanged, so a string-content assistant
      // entry must not 500 the whole context route.
      if (!Array.isArray(message.content)) return message;
      return {
        ...message,
        content: message.content.map((block) => (
          block.type === "thinking" && !block.deferred && typeof block.thinking === "string" && block.thinking.trim() !== ""
            ? { ...block, thinking: "", deferred: true }
            : block
        )),
      };
    }
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*The conversation briefly explored another branch and returned with this summary:*\n\n${entry.summary}`,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message":
      if (isHiddenFromTranscript({ role: "custom", customType: entry.customType })) return null;
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        details: entry.details,
        ...(entry.attribution !== undefined ? { attribution: entry.attribution } : {}),
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    default:
      // model_change, thinking_level_change, service_tier_change, label,
      // title_change, session_init, ttsr_injection, mode_change, custom,
      // session_info, model_usage, model_preset (omp 19.6.1): metadata entries with no chat rendering
      // (a model_usage is spend, counted by lib/session-usage.ts).
      return null;
  }
}
