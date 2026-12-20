/**
 * The page's half of one-tap approvals (lib/approvals/broker.ts holds the server's): what a card is, how a frame
 * is read into one, and how the list of open cards changes. Pure, no server imports.
 */

export type ApprovalKind = "force_push";
export const APPROVAL_KINDS: readonly ApprovalKind[] = ["force_push"];

/** What the page draws. */
export interface ApprovalCard {
  id: string;
  kind: ApprovalKind;
  title: string;
  detail: string;
  createdAt: number;
  expiresAt: number;
}

/** A `cody_approval_request` frame's `approval`, or null for anything that is not a card the person could answer. */
export function readApprovalCard(value: unknown): ApprovalCard | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const kind = APPROVAL_KINDS.find((candidate) => candidate === record.kind);
  if (!kind || typeof record.id !== "string" || !record.id || typeof record.title !== "string" || !record.title) return null;
  if (typeof record.createdAt !== "number" || typeof record.expiresAt !== "number") return null;
  return { id: record.id, kind, title: record.title, detail: typeof record.detail === "string" ? record.detail : "", createdAt: record.createdAt, expiresAt: record.expiresAt };
}

/** The list with `card` added once: a replay of a card already shown (every reconnect sends them again) changes nothing, and the same array comes back. */
export function addApproval(cards: readonly ApprovalCard[], card: ApprovalCard): readonly ApprovalCard[] {
  return cards.some((existing) => existing.id === card.id) ? cards : [...cards, card];
}

/** The list without card `id`; the same array when it was not there. */
export function removeApproval(cards: readonly ApprovalCard[], id: string): readonly ApprovalCard[] {
  return cards.some((existing) => existing.id === id) ? cards.filter((existing) => existing.id !== id) : cards;
}

/** The cards still inside their window. The server settles an expired card too, but a page whose stream dropped at that moment would keep showing it. */
export function liveApprovals(cards: readonly ApprovalCard[], now: number): readonly ApprovalCard[] {
  return cards.some((card) => card.expiresAt <= now) ? cards.filter((card) => card.expiresAt > now) : cards;
}
