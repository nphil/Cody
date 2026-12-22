import * as path from "node:path";
import type { EngineSession } from "../harness/types";

/** The chats whose engines are running now. */
export interface LiveSessions {
  /** Every id a running chat is known by. */
  ids: Set<string>;
  /** The folders they work in (their undo snapshots are kept). */
  cwds: Set<string>;
  /** The scratch dirs their engines run in. A chat continued under an id its
   *  index entry never learned is still found by the dir it uses. */
  dirs: Set<string>;
}

declare global {
  /** The live-session registry lib/rpc-manager.ts keeps; read here without importing that module. */
  var __ompSessions: Map<string, EngineSession> | undefined;
}

/**
 * The chats whose engines are running, read from the registry
 * lib/rpc-manager.ts keeps on `globalThis` (as lib/notifications/quota-watch.ts
 * does): loading that module into the custom server's own copy just to read a
 * Map would drag in the biggest import graph there is. A registry that was
 * never created means no chat was ever started; one that is not a Map is
 * unknown, and unknown means "everything is running".
 */
export function readLiveSessions(): LiveSessions | null {
  const registry = globalThis.__ompSessions;
  const live: LiveSessions = { ids: new Set(), cwds: new Set(), dirs: new Set() };
  if (registry === undefined) return live;
  if (!(registry instanceof Map)) return null;
  for (const [key, session] of registry) {
    if (typeof key === "string") live.ids.add(key);
    if (typeof session?.sessionId === "string" && session.sessionId !== "") live.ids.add(session.sessionId);
    if (typeof session?.cwd === "string" && session.cwd !== "") live.cwds.add(path.resolve(session.cwd));
    if (typeof session?.scratchDir === "string" && session.scratchDir !== "") live.dirs.add(path.resolve(session.scratchDir));
  }
  return live;
}
