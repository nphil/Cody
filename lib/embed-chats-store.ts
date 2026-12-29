// Which chats belong to which part of a host app: `<agent dir>/cody-embed-chats.json`,
// Cody state (not the engine's). One record per (app panel, key, owner). The
// chats themselves are ordinary ones; this file only says where they were
// started, what the host last said about that thing, and what an ACP engine was
// last told about it. Relative imports only (lib/rpc-manager reads it).
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { AppPanel } from "./app-panels";
import { readAppPanels } from "./app-panels-store";
import type { EmbedThing } from "./embed-chats";
import { COMPUTER_SERVER, parseRegistry } from "./on-demand-mcp/registry";
import { getOnDemandRegistryPath } from "./omp/on-demand-mcp";
import { getAgentDir } from "./omp/paths";
import { currentSegmentId, threadSessionIds } from "./threads/store";
import { isRecord } from "./type-guards";

const MAX_THINGS = 2_000;
const MAX_CHATS = 200;
/** A new chat has no transcript until its first message: it is not "gone" before this. */
const PRUNE_GRACE_MS = 24 * 60 * 60 * 1000;

/** A chat under one thing. One chat may be filed under several (`open` with `same`). */
interface EmbedChat {
  id: string;
  at: number;
  /** When this thing was last opened with the chat on screen: the newest is the one its agent is told about. */
  seen: number;
  /** The context line an ACP engine's session was last sent. */
  told?: string;
}

interface EmbedRecord extends EmbedThing {
  app: string;
  /** The account the record belongs to; null on an instance without accounts. */
  owner: string | null;
  /** Newest first. */
  chats: EmbedChat[];
  updated: number;
}

interface EmbedFile {
  version: 1;
  things: EmbedRecord[];
}

export function embedChatsPath(): string {
  return path.join(getAgentDir(), "cody-embed-chats.json");
}

function isThing(value: unknown): value is EmbedRecord {
  return isRecord(value) && typeof value.app === "string" && typeof value.key === "string" && Array.isArray(value.chats)
    && typeof value.title === "string" && typeof value.note === "string" && (value.owner === null || typeof value.owner === "string");
}

let cache: { path: string; stamp: string; file: EmbedFile } | null = null;

/** The file as written, an empty one when absent, or null when it is not ours to rewrite. */
function load(): EmbedFile | null {
  const target = embedChatsPath();
  let stamp: string;
  try {
    const stat = statSync(target);
    stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { version: 1, things: [] } : null;
  }
  if (cache?.path === target && cache.stamp === stamp) return cache.file;
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, "utf8"));
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.things)) return null;
    const file: EmbedFile = { version: 1, things: parsed.things.filter(isThing) };
    cache = { path: target, stamp, file };
    return file;
  } catch {
    return null;
  }
}

/** Read, change, write. `change` returns false to leave the file alone. A file Cody cannot read is never overwritten. */
function update(change: (file: EmbedFile) => boolean): void {
  const file = load();
  if (!file) return;
  if (!change(file)) return;
  if (file.things.length > MAX_THINGS) file.things = [...file.things].sort((a, b) => b.updated - a.updated).slice(0, MAX_THINGS);
  const target = embedChatsPath();
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
  renameSync(temp, target);
  cache = null;
}

/** The registered panel allowed to show Cody's chat, or null. */
export function chatPanel(id: string | null | undefined): AppPanel | null {
  return (id && readAppPanels().find((panel) => panel.id === id && panel.chat)) || null;
}

export function embedChatCwd(panel: AppPanel): string {
  return panel.chatCwd ?? path.join(homedir(), "apps", panel.id);
}

/** The names in a panel's `tools` that are not in the on-demand registry. */
export function unknownPanelTools(panel: unknown): string[] {
  if (!isRecord(panel) || !Array.isArray(panel.tools) || panel.tools.length === 0) return [];
  const known = registeredToolsets();
  return panel.tools.filter((name): name is string => typeof name === "string" && !known.has(name));
}

function registeredToolsets(): Set<string> {
  try {
    const { registry } = parseRegistry(JSON.parse(readFileSync(getOnDemandRegistryPath(), "utf8")));
    return new Set(Object.keys(registry.servers).filter((name) => name !== COMPUTER_SERVER));
  } catch {
    return new Set();
  }
}

/** Record what the host says about a thing and, with `sessionId`, that this chat belongs to it. */
export function noteEmbedThing(input: EmbedThing & { app: string; owner: string | null; sessionId?: string }): void {
  const { app, key, owner, title, note, sessionId } = input;
  update((file) => {
    let thing = file.things.find((entry) => entry.app === app && entry.key === key && entry.owner === owner);
    if (!thing) {
      thing = { app, key, owner, title, note, chats: [], updated: 0 };
      file.things.push(thing);
    } else if (!sessionId && thing.title === title && thing.note === note) {
      return false;
    }
    thing.title = title;
    thing.note = note;
    thing.updated = Date.now();
    if (sessionId) {
      const entries = file.things.flatMap((entry) => entry.chats).filter((chat) => chat.id === sessionId);
      // Later than every earlier mark, also within one millisecond.
      const seen = entries.reduce((latest, chat) => Math.max(latest, chat.seen + 1), Date.now());
      const chat = { id: sessionId, at: entries[0]?.at ?? Date.now(), told: entries[0]?.told, seen };
      thing.chats = [chat, ...thing.chats.filter((entry) => entry.id !== sessionId)].slice(0, MAX_CHATS);
    }
    return true;
  });
}

/** Remove a session from whatever holds it, returning its entry. */
/** This thing's chats, each as the session it runs on now. Access to each session is still the caller's check. */
export function embedThingChats(app: string, key: string, userId: string | null): string[] {
  // A person sees their own records, and unowned ones (as with sessions themselves).
  const ids = (load()?.things ?? [])
    .filter((thing) => thing.app === app && thing.key === key && (userId === null || thing.owner === null || thing.owner === userId))
    .flatMap((thing) => thing.chats)
    .sort((a, b) => b.at - a.at)
    .map((chat) => currentSegmentId(chat.id));
  return [...new Set(ids)];
}

function locate(sessionId: string): { thing: EmbedRecord; chat: EmbedChat } | null {
  const file = load();
  if (!file || file.things.length === 0) return null;
  // A chat moved to another engine in place keeps its place: any of its sessions finds it.
  const ids = new Set([sessionId, ...threadSessionIds(sessionId)]);
  let found: { thing: EmbedRecord; chat: EmbedChat } | null = null;
  for (const thing of file.things) {
    for (const chat of thing.chats) {
      if (ids.has(chat.id) && (!found || chat.seen > found.chat.seen)) found = { thing, chat };
    }
  }
  return found;
}

/** Change every filing of one chat. */
function updateChat(sessionId: string, change: (chat: EmbedChat) => void): void {
  update((file) => {
    const entries = file.things.flatMap((thing) => thing.chats).filter((chat) => chat.id === sessionId);
    entries.forEach(change);
    return entries.length > 0;
  });
}

function contextLine(thing: EmbedRecord): string | null {
  const panel = chatPanel(thing.app);
  if (!panel) return null;
  if (!thing.key) return `The person writes from ${panel.name}.${thing.note ? ` ${thing.note}` : ""}`;
  return `The person writes from ${panel.name}, with ${thing.title || thing.key} (${thing.key}) open.${thing.note ? ` ${thing.note}` : ""}`;
}

/** What the agent of this session should know about where the person writes from, or null. */
export function embedContextFor(sessionId: string): string | null {
  const found = locate(sessionId);
  return found ? contextLine(found.thing) : null;
}

/** The context line when this session's engine has not been sent it yet (ACP engines, which keep no
 *  branch Cody can read), with `sent` to record that it was. */
export function untoldEmbedContext(sessionId: string): { line: string; sent: () => void } | null {
  const found = locate(sessionId);
  const line = found ? contextLine(found.thing) : null;
  // The session, not the chat entry, is what was told: a moved chat's new engine knows nothing yet.
  const told = `${sessionId}\n${line}`;
  if (!found || !line || found.chat.told === told) return null;
  const chatId = found.chat.id;
  return { line, sent: () => updateChat(chatId, (chat) => { chat.told = told; }) };
}

/** Toolsets to mount from the start of this session (the panel's `tools`). */
export function embedPreloadTools(sessionId: string): string[] {
  const found = locate(sessionId);
  const tools = found ? chatPanel(found.thing.app)?.tools : undefined;
  if (!tools) return [];
  const known = registeredToolsets();
  return tools.filter((name) => known.has(name));
}

/** The engine announced a chat's real id (or the spawn key became the session). */
export function renameEmbedChat(fromId: string, toId: string): void {
  if (fromId !== toId) updateChat(fromId, (chat) => { chat.id = toId; });
}

/** A chat that never started. */
export function forgetEmbedChat(sessionId: string): void {
  update((file) => {
    let found = false;
    for (const thing of file.things) {
      const kept = thing.chats.filter((chat) => chat.id !== sessionId);
      found ||= kept.length !== thing.chats.length;
      thing.chats = kept;
    }
    return found;
  });
}

/** Drop chats that are gone, and records left with none. Returns how many chats went. */
export async function pruneEmbedChats(exists: (sessionId: string) => Promise<boolean>, now = Date.now()): Promise<number> {
  const gone = new Set<string>();
  for (const chat of (load()?.things ?? []).flatMap((thing) => thing.chats)) {
    if (now - chat.at >= PRUNE_GRACE_MS && !(await exists(currentSegmentId(chat.id)))) gone.add(chat.id);
  }
  update((file) => {
    for (const thing of file.things) thing.chats = thing.chats.filter((chat) => !gone.has(chat.id));
    const kept = file.things.filter((thing) => thing.chats.length > 0 || now - thing.updated < PRUNE_GRACE_MS);
    const changed = gone.size > 0 || kept.length !== file.things.length;
    file.things = kept;
    return changed;
  });
  return gone.size;
}
