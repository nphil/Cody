/**
 * Shapes of the disk scan and clean-up shared with the Settings screen. Types
 * only: a client component may import this file, never lib/disk/usage.ts (it
 * reads the file system).
 */

/** `rebuild` and `cache` can be cleared; a `program` (something installed under
 *  `~/.cache`) never is. */
export type UsageKind = "rebuild" | "cache" | "program";

/** Why a path may not be cleared right now. The client translates the code. */
export type ClearRefusalCode =
  | "not-recognised"
  | "outside"
  | "symlink"
  | "missing"
  | "recent"
  | "in-use"
  | "chat-cwd"
  | "unmeasurable"
  | "mount"
  | "process-table"
  | "busy";

export interface ClearRefusal {
  code: ClearRefusalCode;
  /** Minutes, for `recent`; a process or chat hint otherwise. */
  detail?: string | number;
}

export interface UsageScanState {
  running: boolean;
  volume: "data" | null;
  startedAt: number | null;
  /** Entries visited and bytes counted so far (0 when nothing is running). */
  entries: number;
  scannedBytes: number;
}

export interface UsageChat {
  id: string;
  title: string;
  bytes: number;
  modifiedMs: number;
  cwd: string;
}

export interface UsageChatsPayload {
  totalBytes: number;
  count: number;
  /** Capped; sorted as asked. */
  chats: UsageChat[];
}
