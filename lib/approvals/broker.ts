import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { APPROVAL_KINDS, type ApprovalCard, type ApprovalKind } from "./card";
import type { PushClaim } from "./own-words";

/**
 * The one-tap approvals waiting on a person (docs/agents/safety.md
 * "Approvals"). Something running inside a chat (the git guard) asks through
 * /api/internal/approvals and its call stays open; the card in that chat's
 * input dock answers it. Nothing is stored: a restart of Cody ends every
 * waiting call, and the guard then refuses.
 *
 * A request belongs to a chat by the scratch folder name its token names, never
 * by anything the caller sends. It is answered exactly once, by whichever of
 * these comes first: the person's tap, the timeout, or the caller hanging up
 * (an engine that dies drops its connection, which is the same thing).
 */

/** How long a card waits for a tap. */
export const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
/** Cards one chat may have open at once; a runaway loop asking again and again is refused rather than piled up. */
export const MAX_PENDING_PER_CHAT = 5;
const TITLE_MAX = 160;
const DETAIL_MAX = 1200;
const WORDS_MAX = 500;

export type ApprovalOutcome = { approved: boolean; reason?: "denied" | "timeout" | "client_gone" | "too_many" };

/** Frames the chat's event stream carries; `cody_approval_request` is also replayed to a page that attaches later. */
export type ApprovalEvent = { type: "cody_approval_request"; approval: ApprovalCard } | { type: "cody_approval_resolved"; id: string };

export interface ApprovalInput {
  kind: ApprovalKind;
  title: string;
  detail: string;
}

/** A request body read as an approval, or why not. Text is clipped, never rejected for length. `claim`: the caller says the person allowed it already. */
export function parseApprovalInput(body: unknown): { input: ApprovalInput; claim?: PushClaim } | { error: string } {
  if (typeof body !== "object" || body === null) return { error: "A JSON object is required" };
  const record = body as Record<string, unknown>;
  const kind = APPROVAL_KINDS.find((candidate) => candidate === record.kind);
  if (!kind) return { error: `kind must be one of: ${APPROVAL_KINDS.join(", ")}` };
  const title = typeof record.title === "string" ? record.title.trim().slice(0, TITLE_MAX) : "";
  if (!title) return { error: "title is required" };
  const detail = typeof record.detail === "string" ? record.detail.trim().slice(0, DETAIL_MAX) : "";
  const words = typeof record.words === "string" ? record.words.trim().slice(0, WORDS_MAX) : "";
  const project = typeof record.project === "string" ? record.project.trim().slice(0, TITLE_MAX) : "";
  return { input: { kind, title, detail }, ...(words ? { claim: { project, own: record.own === true, words } } : {}) };
}

interface Entry {
  card: ApprovalCard;
  chat: string;
  notify: (event: ApprovalEvent) => void;
  settle: (outcome: ApprovalOutcome) => void;
}

export interface RequestOptions {
  /** Puts a frame on the chat's event stream (every attached page and the notifier see it). */
  notify: (event: ApprovalEvent) => void;
  /** The caller hung up: the card goes away and nobody is waiting any more. */
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class ApprovalBroker {
  private readonly entries = new Map<string, Entry>();

  /** Shows a card in `chat` and resolves with the person's answer. Settles exactly once. */
  request(chat: string, input: ApprovalInput, options: RequestOptions): Promise<ApprovalOutcome> {
    if (this.pending(chat).length >= MAX_PENDING_PER_CHAT) return Promise.resolve({ approved: false, reason: "too_many" });
    const now = Date.now();
    const timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS;
    const card: ApprovalCard = { id: randomUUID(), ...input, createdAt: now, expiresAt: now + timeoutMs };
    return new Promise<ApprovalOutcome>((resolve) => {
      const onAbort = () => entry.settle({ approved: false, reason: "client_gone" });
      const entry: Entry = {
        card,
        chat,
        notify: options.notify,
        settle: (outcome) => {
          // The map is the latch: whoever removes the entry first answers, everyone after finds it gone.
          if (!this.entries.delete(card.id)) return;
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          try {
            options.notify({ type: "cody_approval_resolved", id: card.id });
          } catch {
            // A broken stream must not leave the caller waiting.
          }
          resolve(outcome);
        },
      };
      this.entries.set(card.id, entry);
      // Declared after `entry` on purpose: nothing can call `settle` before this line runs.
      const timer = setTimeout(() => entry.settle({ approved: false, reason: "timeout" }), timeoutMs);
      timer.unref?.();
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        options.notify({ type: "cody_approval_request", approval: card });
      } catch {
        // A page may not be attached or the stream may be broken; the card is replayed to the next one that attaches.
      }
    });
  }

  /** The person's tap. False when the card is gone (answered, expired, never existed) or belongs to another chat. */
  answer(chat: string, id: string, approved: boolean): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.chat !== chat) return false;
    entry.settle(approved ? { approved: true } : { approved: false, reason: "denied" });
    return true;
  }

  /** The cards waiting in `chat`, oldest first. */
  pending(chat: string): ApprovalCard[] {
    const cards: ApprovalCard[] = [];
    for (const entry of this.entries.values()) if (entry.chat === chat) cards.push(entry.card);
    return cards;
  }
}

/** One broker per process: the route and the chat sessions may live in different bundles, so the instance is shared through the global scope. */
export const approvalBroker: ApprovalBroker = ((globalThis as typeof globalThis & { __codyApprovalBroker?: ApprovalBroker }).__codyApprovalBroker ??= new ApprovalBroker());

/** The scratch folder name that identifies a chat to the broker; null for a session with no scratch folder. */
export function approvalChatKey(scratchDir: string | null | undefined): string | null {
  return scratchDir ? basename(scratchDir) : null;
}

/** Shows a page that attaches late the cards still waiting in the chat it attached to (a reload, a second tab, a phone opened later). */
export function replayApprovals(scratchDir: string | null | undefined, listener: (event: ApprovalEvent) => void): void {
  const chat = approvalChatKey(scratchDir);
  if (!chat) return;
  for (const approval of approvalBroker.pending(chat)) listener({ type: "cody_approval_request", approval });
}
