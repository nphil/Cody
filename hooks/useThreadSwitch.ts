"use client";

import { useSyncExternalStore } from "react";

/**
 * "Switch this chat to another engine": the pick the person made in the model
 * menu of an OPEN chat, kept until they send or cancel. Nothing is asked of the
 * server and nothing is created until the person sends; the pick lives only in
 * this tab (a reload or another device simply shows the chat as it is).
 *
 * `inFlight` marks a send that carries a switch and has not been answered yet,
 * so the sidebar does not move this page onto the new session before the send
 * that made it has handed over this page's own unsent state.
 */

/** What the server's `switchTo` takes (lib/threads/switch.ts SwitchTarget), plus what the composer shows. */
export interface PendingSwitch {
  engine: string;
  provider?: string;
  modelId: string;
  /** Display names for the chip. */
  engineName: string;
  modelName: string;
  thinkingLevel?: string;
  /** The engine takes only messages a person sent (no resend of an attempt that may have landed). */
  interactiveOnly: boolean;
  /** The text the composer was filled with; cancelling removes it only if it is still there untouched. */
  prefill: string;
}

const pending = new Map<string, PendingSwitch>();
const inFlight = new Set<string>();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function beginSwitch(sessionId: string, target: PendingSwitch): void {
  pending.set(sessionId, target);
  emit();
}

/** Drop the pick; returns it so the caller can take back what it pre-filled. */
export function cancelSwitch(sessionId: string): PendingSwitch | null {
  const had = pending.get(sessionId) ?? null;
  if (had) { pending.delete(sessionId); emit(); }
  return had;
}

/** Non-hook read, for the send path. */
export function getPendingSwitch(sessionId: string | null | undefined): PendingSwitch | null {
  return sessionId ? pending.get(sessionId) ?? null : null;
}

/** The send took the pick: it travels with the message from here. */
export function consumeSwitch(sessionId: string): PendingSwitch | null {
  const taken = cancelSwitch(sessionId);
  if (taken) { inFlight.add(sessionId); emit(); }
  return taken;
}

export function settleSwitch(sessionId: string): void {
  if (inFlight.delete(sessionId)) emit();
}

export function isSwitchInFlight(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId && inFlight.has(sessionId));
}

/** The pick of the open chat, re-read when it changes. */
export function usePendingSwitch(sessionId: string | null | undefined): PendingSwitch | null {
  return useSyncExternalStore(subscribe, () => getPendingSwitch(sessionId), () => null);
}

/** True while a send that moves this chat is still unanswered. */
export function useSwitchInFlight(sessionId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => isSwitchInFlight(sessionId), () => false);
}

/** Test seam. */
export function resetThreadSwitchForTests(): void {
  pending.clear();
  inFlight.clear();
  emit();
}
