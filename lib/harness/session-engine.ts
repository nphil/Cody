import { readEnv } from "../env";
import { currentSegmentId } from "../threads/store";
import { getEngineSession } from "./engine-sessions";
import { getHarness, getHarnessById, listHarnesses } from "./index";
import type { HarnessAdapter, HarnessCapabilities, PerChatModel } from "./types";

/** Test seam: a fake registry and index. Production callers never pass one. */
export interface SessionEngineSeam {
  /** The per-chat adapters that are installed (default: the real, cached list). */
  list(): HarnessAdapter[];
  /** The owning engine id of a chat's index row (default: the real index). */
  rowEngine(sessionId: string): string | undefined;
}

type PerChatCache = { list: HarnessAdapter[] };
const cacheHost = globalThis as typeof globalThis & { __codyPerChatEngines?: PerChatCache };

/** Forget the cached installed-engine list (after an install, update, removal or engine switch). */
export function invalidatePerChatEngines(): void {
  delete cacheHost.__codyPerChatEngines;
}

/**
 * Which engine runs ONE chat.
 *
 * The app has one active engine (`getHarness()`, normally omp). A per-chat
 * engine (`HarnessAdapter.perChat`, e.g. Antigravity) runs single chats beside
 * it: its chats are rows in the engine session index whose `engine` names it.
 * Every other chat — every omp chat, and Claude Code / Codex rows, which stay
 * addressable only while their engine is the active one — resolves to
 * `getHarness()` exactly as before this file existed. That equivalence is the
 * safety property of the whole feature (lib/harness/session-engine.test.mjs).
 *
 * Cost when no per-chat engine is installed (or it is switched off): one env
 * read and one cached-list check; the session index is never touched.
 */
export function engineForSession(sessionId: string, seam?: SessionEngineSeam): HarnessAdapter {
  return perChatEngineOf(sessionId, seam) ?? getHarness();
}

/** The per-chat engine that owns this chat, or null for every ordinary chat. */
export function perChatEngineOf(sessionId: string, seam?: SessionEngineSeam): HarnessAdapter | null {
  if (!sessionId || !secondaryEnginesEnabled()) return null;
  const installed = seam ? seam.list() : perChatEngines();
  if (installed.length === 0) return null;
  const engine = seam ? seam.rowEngine(sessionId) : getEngineSession(sessionId)?.engine;
  if (!engine) return null;
  return installed.find((adapter) => adapter.id === engine) ?? null;
}

/**
 * True when this chat may receive only prompts a person sent (no automation).
 * Classified by the row's durable engine id, NOT by install state or the kill
 * switch: removing the engine or switching the feature off must never turn its
 * chats into ones automation may prompt. Called only on automation paths.
 *
 * A chat that moved between engines (lib/threads) is judged by the session it
 * runs on NOW, whichever of its sessions the caller still holds the id of: an
 * old id of a chat now on Antigravity stays refused, one now back on omp is open.
 */
export function isInteractiveOnlySession(sessionId: string): boolean {
  if (!sessionId) return false;
  const engine = getEngineSession(currentSegmentId(sessionId))?.engine;
  return engine ? getHarnessById(engine)?.perChat?.interactiveOnly === true : false;
}

/**
 * Per-chat engines that are switched on and installed, for pickers, /api/info
 * and chat ownership. Computed once per process (the binary probe is disk
 * work and every request asks) and refreshed only by `invalidatePerChatEngines()`.
 * Switched off: `[]` without touching anything.
 */
export function perChatEngines(): HarnessAdapter[] {
  if (!secondaryEnginesEnabled()) return [];
  const cached = cacheHost.__codyPerChatEngines;
  if (cached) return cached.list;
  const list = listHarnesses().filter((adapter) => adapter.perChat && adapter.id !== getHarness().id && adapter.resolveBinary() !== null);
  cacheHost.__codyPerChatEngines = { list };
  return list;
}

/**
 * The engine a NEW chat starts on: the requested per-chat engine when it is
 * available, otherwise the active engine. An unknown or unavailable request
 * returns null so the route can refuse it instead of silently using omp.
 */
export function engineForNewChat(requested: string | null | undefined): HarnessAdapter | null {
  if (!requested) return getHarness();
  const match = perChatEngines().find((adapter) => adapter.id === requested.trim().toLowerCase());
  return match ?? null;
}

/** omp's own provider for Google's Antigravity; it may not be used outside Antigravity chats. */
export const OMP_ANTIGRAVITY_PROVIDER = "antigravity-cli";
/** The per-chat engine that provider belongs to. */
export const ANTIGRAVITY_ENGINE_ID = "antigravity";
export const OMP_ANTIGRAVITY_REFUSAL = "Antigravity runs only in Antigravity chats.";

/** `CODY_SECONDARY_ENGINES=0` switches every per-chat engine off. */
export function secondaryEnginesEnabled(): boolean {
  return readEnv("SECONDARY_ENGINES") !== "0";
}

/** What pickers and /api/info show about one per-chat engine. */
export interface PerChatEngineFacts {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  signedIn: boolean;
  account: string | null;
  interactiveOnly: boolean;
  capabilities: HarnessCapabilities;
  models: PerChatModel[];
}

/**
 * Facts for one per-chat adapter. Every probe is best effort: a failing one
 * costs its own field (safe default), never the whole answer.
 */
export async function perChatEngineFacts(adapter: HarnessAdapter): Promise<PerChatEngineFacts> {
  const perChat = adapter.perChat;
  const [version, signIn] = await Promise.all([
    adapter.getVersion().catch(() => null),
    perChat?.signInStatus().catch(() => null) ?? Promise.resolve(null),
  ]);
  let models: PerChatModel[] = [];
  try {
    models = perChat ? perChat.cachedModels().map((m) => ({ ...m })) : [];
  } catch {
    models = [];
  }
  let installed = false;
  try {
    installed = adapter.resolveBinary() !== null;
  } catch {
    installed = false;
  }
  return {
    id: adapter.id,
    name: adapter.displayName,
    installed,
    version: version ?? null,
    signedIn: signIn?.signedIn === true,
    account: signIn?.account ?? null,
    interactiveOnly: perChat?.interactiveOnly === true,
    capabilities: adapter.capabilities,
    models,
  };
}
