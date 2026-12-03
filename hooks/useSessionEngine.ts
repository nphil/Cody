"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { engineIdOfProvider, engineSupports, gatingFor, loadEngineInfo, subscribeEngineInfo, type EngineGating, type EngineInfoSnapshot, type SecondaryEngineInfo } from "@/lib/engine-capabilities";

/** Who runs one chat: what `GET /api/agent/[id]` and `GET /api/sessions/[id]` answer under `engine`. */
export interface SessionEngineFacts {
  id: string;
  name: string;
  interactiveOnly: boolean;
  /** The engine's own capability flags, as the chat's server answer reported them. */
  capabilities?: Record<string, unknown>;
}

const facts = new Map<string, SessionEngineFacts>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function sameFlags(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/** Record the engine a chat's server answer named. Unchanged facts keep their identity, so nothing re-renders. */
export function noteSessionEngine(sessionId: string, engine: unknown): void {
  if (!engine || typeof engine !== "object") return;
  const e = engine as Record<string, unknown>;
  if (typeof e.id !== "string" || e.id === "") return;
  const capabilities = e.capabilities && typeof e.capabilities === "object" && !Array.isArray(e.capabilities) ? e.capabilities as Record<string, unknown> : undefined;
  const next: SessionEngineFacts = { id: e.id, name: typeof e.name === "string" && e.name !== "" ? e.name : e.id, interactiveOnly: e.interactiveOnly === true, ...(capabilities ? { capabilities } : {}) };
  const prev = facts.get(sessionId);
  if (prev && prev.id === next.id && prev.name === next.name && prev.interactiveOnly === next.interactiveOnly && sameFlags(prev.capabilities, next.capabilities)) return;
  facts.set(sessionId, next);
  for (const listener of [...listeners]) listener();
}

/** Non-hook read of a chat's recorded engine, for send paths that run outside render. */
export function getSessionEngineFacts(sessionId: string | null | undefined): SessionEngineFacts | null {
  return sessionId ? facts.get(sessionId) ?? null : null;
}

/** A chat just created on a per-chat engine: its facts come from the app-wide list until the server's own answer arrives. */
export async function noteNewChatEngine(sessionId: string, engineId: string): Promise<void> {
  const snapshot = await loadEngineInfo();
  const engine = snapshot.secondaryEngines.find((candidate) => candidate.id === engineId);
  if (engine) noteSessionEngine(sessionId, { id: engine.id, name: engine.name, interactiveOnly: engine.interactiveOnly, capabilities: engine.capabilities });
}

export interface SessionEngineView {
  /** The chat's engine; the app-wide one until the chat's own answer is in; null before `/api/info` answers. */
  engine: SessionEngineFacts | null;
  /** The chat runs on a per-chat engine beside the active one. */
  isSecondary: boolean;
  /** What that per-chat engine can serve (null for a chat on the active engine: the page's own flags apply). */
  capabilities: Record<string, unknown> | null;
  gating: EngineGating;
  /** Per-chat engines installed on this server (empty when none). */
  secondaryEngines: SecondaryEngineInfo[];
}

/** One extra field read of the page's single `/api/info` answer; never a request of its own. */
function useEngineInfo(): EngineInfoSnapshot | null {
  const [info, setInfo] = useState<EngineInfoSnapshot | null>(null);
  useEffect(() => {
    let alive = true;
    const read = () => { void loadEngineInfo().then((snapshot) => { if (alive) setInfo(snapshot); }); };
    read();
    const unsubscribe = subscribeEngineInfo(read);
    return () => { alive = false; unsubscribe(); };
  }, []);
  return info;
}

/**
 * The engine facts of one chat, falling back to the app-wide `/api/info`
 * answer. `listedEngine` is the engine id a session-list row carried: it names
 * the chat's engine on first paint, before the chat's own state is read.
 */
export function useSessionEngine(sessionId: string | null | undefined, listedEngine?: string | null): SessionEngineView {
  const info = useEngineInfo();
  const own = useSyncExternalStore(
    subscribe,
    () => (sessionId ? facts.get(sessionId) ?? null : null),
    () => null,
  );
  const secondaryEngines = info?.secondaryEngines ?? NO_ENGINES;
  let engine: SessionEngineFacts | null = own;
  if (!engine && listedEngine) {
    const listed = secondaryEngines.find((candidate) => candidate.id === listedEngine);
    if (listed) engine = { id: listed.id, name: listed.name, interactiveOnly: listed.interactiveOnly };
  }
  if (!engine && info?.engine) engine = { id: info.engine.id, name: info.engine.displayName, interactiveOnly: false };
  const engineId = engine?.id;
  const isSecondary = engineId !== undefined && secondaryEngines.some((candidate) => candidate.id === engineId);
  const secondaryCapabilities = isSecondary
    ? own?.capabilities ?? secondaryEngines.find((candidate) => candidate.id === engineId)?.capabilities ?? null
    : null;
  return { engine, isSecondary, capabilities: secondaryCapabilities, gating: gatingFor(engine), secondaryEngines };
}

const NO_ENGINES: SecondaryEngineInfo[] = [];

/** The display name of the per-chat engine a session-list row names (null for an ordinary row, which costs nothing). */
export function useListedEngineName(engineId: string | null | undefined): string | null {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    if (!engineId) { setName(null); return; }
    let alive = true;
    const read = () => {
      void loadEngineInfo().then((snapshot) => {
        if (alive) setName(snapshot.secondaryEngines.find((candidate) => candidate.id === engineId)?.name ?? null);
      });
    };
    read();
    const unsubscribe = subscribeEngineInfo(read);
    return () => { alive = false; unsubscribe(); };
  }, [engineId]);
  return engineId ? name : null;
}

/**
 * One capability flag of the engine a send goes to: the chat's own engine when
 * its server answer named one, else the per-chat engine a new chat's model pick
 * points at, else the page's active engine. Lets the send path skip omp-only
 * behaviour (the `!` shell) in an Antigravity chat.
 */
export async function engineFlagFor(sessionId: string | null | undefined, pickedProvider: string | null | undefined, listedEngine: string | null | undefined, flag: string): Promise<boolean> {
  const own = getSessionEngineFacts(sessionId);
  if (own?.capabilities) return own.capabilities[flag] !== false;
  const engineId = own ? null : listedEngine || engineIdOfProvider(pickedProvider);
  if (engineId) {
    const found = (await loadEngineInfo()).secondaryEngines.find((candidate) => candidate.id === engineId);
    if (found) return found.capabilities[flag] !== false;
  }
  return engineSupports(flag);
}

/** True when the chat (or the engine a new chat was pointed at) accepts only what a person typed. */
export async function isInteractiveOnlyChat(sessionId: string | null | undefined, pickedProvider: string | null | undefined, listedEngine: string | null | undefined): Promise<boolean> {
  const own = getSessionEngineFacts(sessionId);
  if (own) return own.interactiveOnly;
  const engineId = listedEngine || engineIdOfProvider(pickedProvider);
  if (!engineId) return false;
  return (await loadEngineInfo()).secondaryEngines.find((candidate) => candidate.id === engineId)?.interactiveOnly === true;
}
