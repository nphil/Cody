import { randomBytes } from "crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import path from "path";
import { getAgentDir } from "../omp/paths";
import { isRecord } from "../type-guards";

/**
 * Cody's record of chats that moved to another engine in place ("threads").
 *
 * A thread is one chat the person sees as one row. Underneath, each stretch of
 * it ran on a real session of its own (an omp file, or a row of
 * cody-engine-sessions.json): a *segment*. Switching engine starts (or resumes)
 * the next segment and appends it here; the earlier sessions stay valid on disk.
 *
 * Cody keeps every per-session fact (running state, recent order, usage,
 * model, scheduled messages, statistics) keyed by the real session id, so
 * they follow whichever segment is CURRENT for free. This file only says
 * which sessions make one chat, in what order, and the one name the row keeps.
 *
 * Same durability rules as the other Cody stores: instance data dir (never
 * under the engine's own), atomic temp+rename, 0600, mtime-keyed read cache.
 * A chat that never switched has no record: with no per-chat engine installed
 * the file never exists and every lookup is one failed `stat`.
 */

export interface ThreadSegment {
  /** The real session this stretch ran on. The same id can appear twice (omp, Antigravity, omp again resumes the first). */
  sessionId: string;
  /** Engine id that owns the session. */
  engine: string;
  /** The model's display name when the chat moved here ("" for the first segment, whose model the session itself knows). */
  model: string;
  /** Epoch ms the chat began running on this segment. */
  startedAt: number;
  /** Epoch ms the chat moved off it; absent on the current segment. */
  endedAt?: number;
  /** How many of the session's own messages it held when the chat moved off it (tells its stretches apart when its stamps cannot). */
  endedCount?: number;
  /** The send that moved the chat here: a retry of it is answered with this segment instead of switching twice. */
  clientMessageId?: string;
}

export interface ThreadRecord {
  /** The first segment's session id: the id the chat had before it ever switched, and what an old link still carries. */
  id: string;
  /** The row's name. "" means the first segment's own name. */
  title: string;
  createdAt: number;
  /** Oldest first; the last one is current. */
  segments: ThreadSegment[];
}

/**
 * A switch whose message is being sent. Written BEFORE the send and committed
 * (or dropped) after it, so a crash or a failed write between "delivered" and
 * "recorded" leaves this behind for `settlePendingSwitches` to finish, never a
 * delivered message on a session no chat owns.
 */
export interface PendingSwitch extends SwitchRecord {
  /** Epoch ms the switch began. */
  at: number;
  /** The target session was created for this switch (it is removed if the switch is dropped), not resumed. */
  fresh: boolean;
  /** The target is an engine-owned session (an index row), not an omp file. */
  engineMode: boolean;
}

interface ThreadsFile {
  version: 1;
  threads: Record<string, ThreadRecord>;
  /** Keyed by the target session id. */
  pending: Record<string, PendingSwitch>;
}

const EMPTY: ThreadsFile = { version: 1, threads: {}, pending: {} };

let cache: { file: ThreadsFile; mtimeMs: number; bySession: Map<string, string> } | null = null;

export function getThreadsPath(): string {
  return path.join(getAgentDir(), "cody-threads.json");
}

function asSegment(value: unknown): ThreadSegment | null {
  if (!isRecord(value)) return null;
  const sessionId = typeof value.sessionId === "string" ? value.sessionId : "";
  const engine = typeof value.engine === "string" ? value.engine : "";
  if (!sessionId || !engine) return null;
  const startedAt = typeof value.startedAt === "number" && Number.isFinite(value.startedAt) ? value.startedAt : 0;
  return {
    sessionId,
    engine,
    model: typeof value.model === "string" ? value.model : "",
    startedAt,
    ...(typeof value.endedAt === "number" && Number.isFinite(value.endedAt) ? { endedAt: value.endedAt } : {}),
    ...(typeof value.endedCount === "number" && Number.isInteger(value.endedCount) && value.endedCount >= 0 ? { endedCount: value.endedCount } : {}),
    ...(typeof value.clientMessageId === "string" && value.clientMessageId ? { clientMessageId: value.clientMessageId } : {}),
  };
}

function asThread(id: string, value: unknown): ThreadRecord | null {
  if (!isRecord(value) || !Array.isArray(value.segments)) return null;
  const segments = value.segments.map(asSegment).filter((segment): segment is ThreadSegment => segment !== null);
  if (segments.length < 2) return null;
  return {
    id,
    title: typeof value.title === "string" ? value.title : "",
    createdAt: typeof value.createdAt === "number" && Number.isFinite(value.createdAt) ? value.createdAt : segments[0]!.startedAt,
    segments,
  };
}

function asPending(value: unknown): PendingSwitch | null {
  if (!isRecord(value) || !isRecord(value.to)) return null;
  const to = value.to;
  if (typeof value.fromId !== "string" || !value.fromId || typeof to.sessionId !== "string" || !to.sessionId || typeof to.engine !== "string") return null;
  return {
    fromId: value.fromId,
    fromEngine: typeof value.fromEngine === "string" ? value.fromEngine : "",
    title: typeof value.title === "string" ? value.title : "",
    ...(typeof value.leftMessages === "number" && Number.isInteger(value.leftMessages) && value.leftMessages >= 0 ? { leftMessages: value.leftMessages } : {}),
    to: {
      sessionId: to.sessionId,
      engine: to.engine,
      model: typeof to.model === "string" ? to.model : "",
      ...(typeof to.clientMessageId === "string" && to.clientMessageId ? { clientMessageId: to.clientMessageId } : {}),
    },
    at: typeof value.at === "number" && Number.isFinite(value.at) ? value.at : 0,
    fresh: value.fresh === true,
    engineMode: value.engineMode === true,
  };
}

function indexOf(file: ThreadsFile): Map<string, string> {
  const bySession = new Map<string, string>();
  for (const thread of Object.values(file.threads)) {
    for (const segment of thread.segments) bySession.set(segment.sessionId, thread.id);
  }
  return bySession;
}

function load(): { file: ThreadsFile; bySession: Map<string, string> } {
  const target = getThreadsPath();
  let mtimeMs = -1;
  try {
    mtimeMs = statSync(target).mtimeMs;
  } catch {
    cache = null;
    return { file: EMPTY, bySession: new Map() };
  }
  if (cache && cache.mtimeMs === mtimeMs) return cache;
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, "utf8"));
    const threads: Record<string, ThreadRecord> = {};
    if (isRecord(parsed) && isRecord(parsed.threads)) {
      for (const [id, value] of Object.entries(parsed.threads)) {
        const thread = id ? asThread(id, value) : null;
        if (thread) threads[id] = thread;
      }
    }
    const pending: Record<string, PendingSwitch> = {};
    if (isRecord(parsed) && isRecord(parsed.pending)) {
      for (const [id, value] of Object.entries(parsed.pending)) {
        const entry = asPending(value);
        if (entry) pending[id] = entry;
      }
    }
    const file: ThreadsFile = { version: 1, threads, pending };
    cache = { file, mtimeMs, bySession: indexOf(file) };
    return cache;
  } catch {
    // A broken sidecar only costs the grouping: every session still opens on its own.
    return { file: EMPTY, bySession: new Map() };
  }
}

function write(file: ThreadsFile): void {
  const target = getThreadsPath();
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, target);
  cache = null;
}

/** Every thread. */
export function listThreads(): ThreadRecord[] {
  return Object.values(load().file.threads);
}

/** The thread a session belongs to (any of its segments), or null for a chat that never switched. */
export function getThreadOf(sessionId: string): ThreadRecord | null {
  if (!sessionId) return null;
  const { file, bySession } = load();
  const id = bySession.get(sessionId);
  return id ? (file.threads[id] ?? null) : null;
}

export function currentSegment(thread: ThreadRecord): ThreadSegment {
  return thread.segments[thread.segments.length - 1]!;
}

/** The session the chat runs on now: `sessionId` itself unless it belongs to a thread. */
export function currentSegmentId(sessionId: string): string {
  const thread = getThreadOf(sessionId);
  return thread ? currentSegment(thread).sessionId : sessionId;
}

/** True for a session that was left behind: a segment of a thread whose current one is another session. */
export function isSupersededSegment(sessionId: string): boolean {
  const thread = getThreadOf(sessionId);
  return thread !== null && currentSegment(thread).sessionId !== sessionId;
}

/** Every distinct session of the thread `sessionId` belongs to, newest activation first; [] for a chat that never switched. */
export function threadSessionIds(sessionId: string): string[] {
  const thread = getThreadOf(sessionId);
  if (!thread) return [];
  return [...new Set([...thread.segments].reverse().map((segment) => segment.sessionId))];
}

export interface SwitchRecord {
  /** The session the chat is leaving. */
  fromId: string;
  fromEngine: string;
  /** Name for the row: kept for the thread's life (renamed by a rename). */
  title: string;
  to: { sessionId: string; engine: string; model: string; clientMessageId?: string };
  /** How many of its own messages `fromId` held when the chat left it. */
  leftMessages?: number;
  /** Epoch ms of the move; defaults to now. */
  at?: number;
}

/** The thread with `record` applied: the first switch of a chat creates it (under the id the chat has had until now). */
function applySwitch(file: ThreadsFile, record: SwitchRecord): ThreadRecord {
  const at = record.at ?? Date.now();
  const existing = getThreadOf(record.fromId);
  const base: ThreadRecord = existing ?? {
    id: record.fromId,
    title: record.title,
    createdAt: at,
    segments: [{ sessionId: record.fromId, engine: record.fromEngine, model: "", startedAt: at }],
  };
  const current = currentSegment(base);
  if (current.sessionId !== record.fromId) throw new Error(`session ${record.fromId} is not the current segment of its thread`);
  return {
    ...base,
    title: base.title || record.title,
    segments: [
      ...base.segments.slice(0, -1),
      { ...current, endedAt: at, ...(record.leftMessages !== undefined ? { endedCount: record.leftMessages } : {}) },
      {
        sessionId: record.to.sessionId,
        engine: record.to.engine,
        model: record.to.model,
        startedAt: at,
        ...(record.to.clientMessageId ? { clientMessageId: record.to.clientMessageId } : {}),
      },
    ],
  };
}

/**
 * Note that `record`'s message is about to be sent. Nothing about the chat
 * changes yet: the chat is still on `fromId`. Throws when the note cannot be
 * written, so the caller sends nothing.
 */
export function beginSwitch(record: SwitchRecord, how: { fresh: boolean; engineMode: boolean }): void {
  const file = load().file;
  applySwitch(file, record); // refuses a stale `fromId` before anything is written
  write({ ...file, pending: { ...file.pending, [record.to.sessionId]: { ...record, at: record.at ?? Date.now(), ...how } } });
}

/**
 * The message was delivered: move the chat onto the new segment and clear the
 * note, in one atomic write. `fromId` must be the current segment; a stale id
 * throws rather than fork the chain. Returns the thread.
 */
export function commitSwitch(record: SwitchRecord): ThreadRecord {
  const file = load().file;
  const next = applySwitch(file, record);
  const pending = { ...file.pending };
  delete pending[record.to.sessionId];
  write({ ...file, threads: { ...file.threads, [next.id]: next }, pending });
  return next;
}

/** The send failed (or never happened): forget the note. */
export function abandonSwitch(toSessionId: string): void {
  const file = load().file;
  if (!file.pending[toSessionId]) return;
  const pending = { ...file.pending };
  delete pending[toSessionId];
  write({ ...file, pending });
}

/** Switches noted and not yet committed or abandoned. */
export function listPendingSwitches(): PendingSwitch[] {
  return Object.values(load().file.pending);
}

/** True while a switch of this chat (from this session) is being sent. */
export function hasPendingSwitchFrom(sessionId: string): boolean {
  return listPendingSwitches().some((entry) => entry.fromId === sessionId);
}

/** Give the row a new name. A no-op for a chat that never switched (its session carries the name). Returns whether a thread took it. */
export function renameThread(sessionId: string, title: string): boolean {
  const thread = getThreadOf(sessionId);
  if (!thread) return false;
  const file = load().file;
  write({ ...file, threads: { ...file.threads, [thread.id]: { ...thread, title } } });
  return true;
}

/** Forget the thread `sessionId` belongs to (the chat was deleted). Returns the session ids it covered. */
export function removeThread(sessionId: string): string[] {
  const thread = getThreadOf(sessionId);
  if (!thread) return [];
  const file = load().file;
  const rest = { ...file.threads };
  delete rest[thread.id];
  write({ ...file, threads: rest });
  return [...new Set(thread.segments.map((segment) => segment.sessionId))];
}

/**
 * Drop the threads none of whose sessions exist any more (the files were removed
 * by hand, or the chat was deleted before this record was). `exists` is asked per
 * distinct session; a thread with at least one live session is kept whole so the
 * remaining ones still read as one chat. Returns how many were dropped.
 */
export async function pruneThreads(exists: (sessionId: string) => Promise<boolean> | boolean): Promise<number> {
  const file = load().file;
  const kept: Record<string, ThreadRecord> = {};
  let dropped = 0;
  for (const thread of Object.values(file.threads)) {
    let alive = false;
    for (const sessionId of new Set(thread.segments.map((segment) => segment.sessionId))) {
      if (await exists(sessionId)) { alive = true; break; }
    }
    if (alive) kept[thread.id] = thread;
    else dropped += 1;
  }
  // Re-read after the awaits: a switch that landed meanwhile must not be overwritten.
  if (dropped > 0 && load().file === file) write({ ...file, threads: kept });
  return dropped;
}

/** Test seam: forget the in-memory copy. */
export function clearThreadsCache(): void {
  cache = null;
}
