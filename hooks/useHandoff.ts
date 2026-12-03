"use client";

import { useSyncExternalStore } from "react";
import { reduceHandoffChip, startHandoffChip, type HandoffChipState } from "@/lib/engine-capabilities";

/**
 * "Continue in a new chat": the earlier chat a not-yet-created chat will carry
 * on from. It lives only in this browser: the server creates nothing until the
 * person sends, and does not echo the link afterwards, so the "Continued from"
 * line is remembered here (localStorage) under the new chat's id.
 */

export interface HandoffPick {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
}

interface HandoffDraft {
  cwd: string;
  chip: HandoffChipState;
  pick: HandoffPick;
  /** The new chat's composer has taken the pick yet. */
  pickApplied: boolean;
  createdAt: number;
}

/** A draft nobody opened a composer for within this long is forgotten. */
const DRAFT_TTL_MS = 30 * 60_000;
const CONTINUED_KEY = "cody.continuedFrom.v1";
const CONTINUED_MAX = 200;

let draft: HandoffDraft | null = null;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function fresh(value: HandoffDraft | null): HandoffDraft | null {
  return value && Date.now() - value.createdAt < DRAFT_TTL_MS ? value : null;
}

/**
 * Start a handoff to a new chat in `cwd`. Nothing is asked of the server and
 * nothing is written: the chip's title is the earlier chat's own title, already
 * on screen. The earlier chat's condensed copy is made only by the request that
 * creates the new chat, together with its first message.
 */
export function beginHandoff(cwd: string, fromId: string, pick: HandoffPick, title: string | null): void {
  draft = { cwd, chip: reduceHandoffChip(startHandoffChip(fromId), { type: "loaded", title: title?.trim() ?? "" }), pick, pickApplied: false, createdAt: Date.now() };
  emit();
}

export function removeHandoff(): void {
  if (!draft) return;
  draft = { ...draft, chip: reduceHandoffChip(draft.chip, { type: "remove" }) };
  emit();
}

/** The draft that belongs to the new chat open in `cwd`, if any. */
export function useHandoffDraft(cwd: string | null | undefined): { chip: HandoffChipState; pick: HandoffPick; pickApplied: boolean } | null {
  const current = useSyncExternalStore(subscribe, () => draft, () => null);
  const live = fresh(current);
  return live && cwd && live.cwd === cwd ? live : null;
}

/** Non-hook read, for the send path. */
export function currentHandoffFrom(cwd: string | null | undefined): { fromId: string; chip: HandoffChipState } | null {
  const live = fresh(draft);
  if (!live || !cwd || live.cwd !== cwd) return null;
  return { fromId: live.chip.fromId, chip: live.chip };
}

export function markHandoffPickApplied(): void {
  if (!draft || draft.pickApplied) return;
  draft = { ...draft, pickApplied: true };
  emit();
}

/** The new chat exists: the draft is spent and its link is kept for the chat's top line. */
export function commitHandoff(newSessionId: string): void {
  const live = fresh(draft);
  if (!live) return;
  const chip = live.chip;
  draft = null;
  emit();
  if (chip.status !== "ready" && chip.status !== "loading") return;
  const all = readContinued();
  all[newSessionId] = { fromId: chip.fromId, title: chip.title ?? "" };
  const keys = Object.keys(all);
  for (const key of keys.slice(0, Math.max(0, keys.length - CONTINUED_MAX))) delete all[key];
  try { localStorage.setItem(CONTINUED_KEY, JSON.stringify(all)); } catch { /* storage full or blocked: the link is cosmetic */ }
  continuedListeners.forEach((listener) => listener());
}

export interface ContinuedFrom { fromId: string; title: string }

function readContinued(): Record<string, ContinuedFrom> {
  try {
    const parsed = JSON.parse(localStorage.getItem(CONTINUED_KEY) ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, ContinuedFrom> : {};
  } catch {
    return {};
  }
}

const continuedListeners = new Set<() => void>();
let continuedCache: { raw: string | null; all: Record<string, ContinuedFrom> } | null = null;

function continuedSnapshotFor(sessionId: string | null | undefined): ContinuedFrom | null {
  if (!sessionId || typeof localStorage === "undefined") return null;
  const raw = localStorage.getItem(CONTINUED_KEY);
  if (!continuedCache || continuedCache.raw !== raw) continuedCache = { raw, all: readContinued() };
  return continuedCache.all[sessionId] ?? null;
}

/** "Continued from <title>": set for a chat started through a handoff in this browser. */
export function useContinuedFrom(sessionId: string | null | undefined): ContinuedFrom | null {
  return useSyncExternalStore(
    (listener) => { continuedListeners.add(listener); return () => { continuedListeners.delete(listener); }; },
    () => continuedSnapshotFor(sessionId),
    () => null,
  );
}
