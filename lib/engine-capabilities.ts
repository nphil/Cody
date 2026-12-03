"use client";

/**
 * The ONE client-side read of `/api/info`: what the active engine can serve,
 * who it is, and which version of it is installed.
 *
 * `/api/info` answers the same three facts for the whole page load, so asking
 * for them is memoized here and every caller shares one request. AppShell
 * loads the snapshot on mount and threads `capabilities` / `engine` down as
 * props — that remains the way any component with a props path should get
 * them, because a prop is synchronous and testable where a promise is
 * neither. This module is what the props are made of, and the escape hatch
 * for the few callers with no props path at all.
 *
 * The default is permissive: an unreachable or older `/api/info` must not
 * strip the UI down to the smallest engine's surface, so only an explicit
 * `false` gates anything and a failed load reports no engine rather than a
 * wrong one.
 */

/** Identity of the active engine, mirroring `InfoResponse["engine"]`. */
export interface EngineIdentity {
  id: string;
  displayName: string;
  shortName: string;
  experimental: boolean;
}

/** One model a per-chat engine offers, as `/api/info` lists it. */
export interface SecondaryEngineModel {
  id: string;
  name: string;
  thinkingLevels: string[];
}

/** A per-chat engine that runs beside the active one (Antigravity), from `/api/info` `secondaryEngines`. */
export interface SecondaryEngineInfo {
  id: string;
  name: string;
  installed: boolean;
  signedIn: boolean;
  interactiveOnly: boolean;
  /** The engine's own capability flags: what its chats can serve (an Antigravity chat has no omp shell, goals or Smart). */
  capabilities: Record<string, unknown>;
  models: SecondaryEngineModel[];
}

export interface EngineInfoSnapshot {
  /** Raw capability flags; absent keys mean "not reported", never "false". */
  capabilities: Record<string, unknown>;
  /** Null when `/api/info` could not be read or reported no engine. */
  engine: EngineIdentity | null;
  /** Runtime probe of the ACTIVE engine's binary; null when it is absent. */
  version: string | null;
  /** Per-chat engines installed beside the active one; empty on an install without any. */
  secondaryEngines: SecondaryEngineInfo[];
}

const NO_SECONDARY: SecondaryEngineInfo[] = [];
const NO_FLAGS: Record<string, unknown> = {};
const EMPTY: EngineInfoSnapshot = { capabilities: {}, engine: null, version: null, secondaryEngines: NO_SECONDARY };

interface InfoPayload {
  capabilities?: unknown;
  engine?: Partial<EngineIdentity> | null;
  ompVersion?: unknown;
  secondaryEngines?: unknown;
}

function readSecondaryEngines(raw: unknown): SecondaryEngineInfo[] {
  if (!Array.isArray(raw) || raw.length === 0) return NO_SECONDARY;
  const out: SecondaryEngineInfo[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.id !== "string" || e.id === "") continue;
    const models = Array.isArray(e.models)
      ? e.models.flatMap((m): SecondaryEngineModel[] => {
        if (!m || typeof m !== "object") return [];
        const r = m as Record<string, unknown>;
        if (typeof r.id !== "string" || r.id === "") return [];
        return [{
          id: r.id,
          name: typeof r.name === "string" && r.name !== "" ? r.name : r.id,
          thinkingLevels: Array.isArray(r.thinkingLevels) ? r.thinkingLevels.filter((l): l is string => typeof l === "string") : [],
        }];
      })
      : [];
    out.push({
      id: e.id,
      name: typeof e.name === "string" && e.name !== "" ? e.name : e.id,
      installed: e.installed === true,
      signedIn: e.signedIn === true,
      interactiveOnly: e.interactiveOnly === true,
      capabilities: e.capabilities && typeof e.capabilities === "object" && !Array.isArray(e.capabilities) ? e.capabilities as Record<string, unknown> : NO_FLAGS,
      models,
    });
  }
  return out.length > 0 ? out : NO_SECONDARY;
}

function readSnapshot(data: InfoPayload | null): EngineInfoSnapshot {
  if (!data) return EMPTY;
  const capabilities = data.capabilities;
  const engine = data.engine;
  return {
    capabilities: capabilities && typeof capabilities === "object" && !Array.isArray(capabilities)
      ? (capabilities as Record<string, unknown>)
      : {},
    engine: engine && typeof engine.id === "string"
      ? {
        id: engine.id,
        displayName: engine.displayName ?? engine.id,
        shortName: engine.shortName ?? engine.id,
        experimental: engine.experimental === true,
      }
      : null,
    // The field is named for the founding engine but carries whatever
    // `harness.getVersion()` answered, so it is the ACTIVE engine's version.
    version: typeof data.ompVersion === "string" && data.ompVersion !== "" ? data.ompVersion : null,
    secondaryEngines: readSecondaryEngines(data.secondaryEngines),
  };
}

let pending: Promise<EngineInfoSnapshot> | null = null;
const infoListeners = new Set<() => void>();

function fetchEngineInfo(): Promise<EngineInfoSnapshot> {
  return fetch("/api/info", { cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .then((data: InfoPayload | null) => readSnapshot(data))
    .catch(() => EMPTY);
}

/** The active engine's flags, identity and version — fetched once per page, until `refreshEngineInfo` says it changed. */
export function loadEngineInfo(): Promise<EngineInfoSnapshot> {
  pending ??= fetchEngineInfo();
  return pending;
}

/**
 * Something that changes what the pickers offer happened (an engine was
 * installed, signed in, removed, or its model list refreshed): forget the
 * page's `/api/info` answer, read it again, and tell every composer that is
 * watching so it updates without a reload. One request, only when called.
 */
export function refreshEngineInfo(): Promise<EngineInfoSnapshot> {
  const next = fetchEngineInfo();
  pending = next;
  return next.then((snapshot) => {
    if (pending === next) for (const listener of [...infoListeners]) listener();
    return snapshot;
  });
}

/** Run `listener` after each `refreshEngineInfo`; returns the unsubscribe. */
export function subscribeEngineInfo(listener: () => void): () => void {
  infoListeners.add(listener);
  return () => { infoListeners.delete(listener); };
}

/** True unless the server explicitly reported this capability as false. */
export async function engineSupports(flag: string): Promise<boolean> {
  return (await loadEngineInfo()).capabilities[flag] !== false;
}

/* ─────────── per-chat engines: pure UI logic (picker, handoff chip, interactive-only gating) ─────────── */

/**
 * A model pick that belongs to a per-chat engine travels through the composer
 * as an ordinary {provider, modelId} pair whose provider carries this prefix,
 * so no omp provider name can collide with it.
 */
export const ENGINE_PROVIDER_PREFIX = "engine:";

export function enginePickProvider(engineId: string): string {
  return `${ENGINE_PROVIDER_PREFIX}${engineId}`;
}

/** The per-chat engine id a picked provider names, or null for an ordinary provider. */
export function engineIdOfProvider(provider: string | null | undefined): string | null {
  return provider && provider.startsWith(ENGINE_PROVIDER_PREFIX) ? provider.slice(ENGINE_PROVIDER_PREFIX.length) : null;
}

export type EnginePickerGroup =
  | { kind: "models"; engineId: string; name: string; models: SecondaryEngineModel[] }
  | { kind: "signin"; engineId: string; name: string };

export interface EnginePickerLayout {
  /** Groups shown in a NEW chat's picker, after the active engine's own. */
  newChat: EnginePickerGroup[];
  /** Groups under "Continue in a new chat" in an existing chat of the ACTIVE engine. */
  continueFrom: EnginePickerGroup[];
  /** An existing per-chat-engine chat: its "Continue in a new chat" lists the active engine's models. */
  continueOnActive: boolean;
}

const NO_GROUPS: EnginePickerGroup[] = [];

/**
 * Which per-chat-engine rows the model picker shows. Nothing installed → empty
 * everywhere (no trace). Installed but signed out → one sign-in row (new chats
 * only; an existing chat cannot start one). `chatEngineId` is the per-chat
 * engine the open chat runs on, null for a chat on the active engine.
 */
export function layoutEnginePicker(engines: readonly SecondaryEngineInfo[], chatEngineId: string | null, existingChat: boolean): EnginePickerLayout {
  const installed = engines.filter((engine) => engine.installed);
  if (installed.length === 0) return { newChat: NO_GROUPS, continueFrom: NO_GROUPS, continueOnActive: false };
  const groups: EnginePickerGroup[] = [];
  for (const engine of installed) {
    if (engine.signedIn) {
      if (engine.models.length > 0) groups.push({ kind: "models", engineId: engine.id, name: engine.name, models: engine.models });
    } else {
      groups.push({ kind: "signin", engineId: engine.id, name: engine.name });
    }
  }
  if (!existingChat) return { newChat: groups, continueFrom: NO_GROUPS, continueOnActive: false };
  if (chatEngineId !== null) return { newChat: NO_GROUPS, continueFrom: NO_GROUPS, continueOnActive: true };
  return { newChat: NO_GROUPS, continueFrom: groups.filter((group) => group.kind === "models"), continueOnActive: false };
}

/**
 * Every per-chat engine is ONE collapsed row ("Claude Code ›") in the picker,
 * so a second engine that lists the same models never repeats them under the
 * main list. A row the person has not touched is open only while it holds the
 * current model pick; once they toggle it, their choice wins.
 */
export function engineGroupOpen(toggled: Readonly<Record<string, boolean>>, key: string, holdsPick: boolean): boolean {
  return toggled[key] ?? holdsPick;
}

/** What the chat surfaces may offer for the engine a chat runs on. */
export interface EngineGating {
  scheduling: boolean;
  fork: boolean;
  /** Queue a follow-up behind a running turn; false: a message sent mid-turn is a steer. */
  followUpQueue: boolean;
  /** Short engine label for the header/sidebar badge; null for the active engine's own chats. */
  badge: string | null;
  /** Only what a person typed may be sent: no Cody-authored prompts (slash expansion), no automatic resend. */
  interactiveOnly: boolean;
}

export function gatingFor(engine: { name?: string; interactiveOnly?: boolean } | null | undefined): EngineGating {
  if (engine?.interactiveOnly === true) {
    return { scheduling: false, fork: false, followUpQueue: false, badge: engine.name ?? null, interactiveOnly: true };
  }
  return { scheduling: true, fork: true, followUpQueue: true, badge: null, interactiveOnly: false };
}

/** The earlier chat a new chat carries on from: its composer chip and the later "Continued from" link. */
export type HandoffChipState =
  | { status: "loading"; fromId: string; title: null }
  | { status: "ready"; fromId: string; title: string }
  | { status: "failed"; fromId: string; title: null }
  | { status: "removed"; fromId: string; title: null };

export type HandoffChipEvent =
  | { type: "loaded"; title: string }
  | { type: "failed" }
  | { type: "remove" };

export function startHandoffChip(fromId: string): HandoffChipState {
  return { status: "loading", fromId, title: null };
}

export function reduceHandoffChip(state: HandoffChipState, event: HandoffChipEvent): HandoffChipState {
  if (state.status === "removed") return state;
  switch (event.type) {
    case "loaded": return state.status === "loading" ? { status: "ready", fromId: state.fromId, title: event.title } : state;
    case "failed": return state.status === "loading" ? { status: "failed", fromId: state.fromId, title: null } : state;
    case "remove": return { status: "removed", fromId: state.fromId, title: null };
  }
}

/** The `handoffFrom` the first message carries: the earlier chat's id while the chip is still attached. */
export function handoffFromToSend(state: HandoffChipState | null): string | null {
  return state && (state.status === "loading" || state.status === "ready") ? state.fromId : null;
}
