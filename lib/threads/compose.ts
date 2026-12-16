import type { ThreadSegment } from "./store";

/**
 * Laying a thread's segments out as one transcript. Pure: no I/O, so the rules
 * are testable on their own and the browser can import the divider's type and
 * wording (components/MessageView.tsx).
 */

/** The custom message that marks where a chat moved to another engine. */
export const THREAD_DIVIDER_CUSTOM_TYPE = "cody-thread-divider";

/** Entry id prefix of a message that is not the current session's own (it has no omp entry to fork from). */
export const THREAD_ENTRY_PREFIX = "thread:";

export interface ThreadDividerDetails {
  engine: string;
  engineName: string;
  /** The model's display name, "" when not known. */
  model: string;
}

/** A divider's details as the viewer reads them; null for anything that is not one. */
export function readThreadDividerDetails(details: unknown): ThreadDividerDetails | null {
  const value = details as Partial<ThreadDividerDetails> | null | undefined;
  if (!value || typeof value.engineName !== "string" || !value.engineName) return null;
  return { engine: typeof value.engine === "string" ? value.engine : "", engineName: value.engineName, model: typeof value.model === "string" ? value.model : "" };
}

/** The English fallback for a divider; the viewer renders from `details`. */
export function threadDividerSentence(details: ThreadDividerDetails): string {
  return details.model ? `Continued on ${details.engineName} · ${details.model}` : `Continued on ${details.engineName}`;
}

export function threadDividerEntryId(segmentIndex: number): string {
  return `${THREAD_ENTRY_PREFIX}divider:${segmentIndex}`;
}

type Stamped = { timestamp?: unknown };

/**
 * Which segment of `segments` owns each message of `sessionId`'s own list.
 *
 * A session that was left and later resumed (omp, Antigravity, omp) holds the
 * messages of all its stretches in one list. They are told apart by time: a
 * message belongs to the first of the session's segments that ended at or
 * after it, the last one taking the rest. A message with no stamp (a
 * compaction summary) stays with the one before it, as crash rows do.
 *
 * An engine that replays its history when a session is resumed (Antigravity)
 * stamps every replayed message with the moment of the replay, so no message
 * would predate the first stretch's end. Such a list is told apart by count
 * instead: each segment kept how many messages the session held when the chat
 * left it.
 *
 * Counting is for those engines ONLY (`replaysHistory`, the engine's own
 * declaration). Every other list keeps true stamps but may SHRINK: omp's
 * compaction replaces the older messages with one summary, so no message
 * predates the first stretch's end there either, and counting would hand the
 * whole current stretch to the first segment. The chat then showed its newest
 * replies above the other engine's part and nothing after the last divider
 * (2026-12-16).
 */
export function segmentOwners(
  segments: readonly ThreadSegment[],
  sessionId: string,
  messages: readonly Stamped[],
  replaysHistory: (engine: string) => boolean,
): number[] {
  const mine = segments
    .map((segment, index) => ({ segment, index }))
    .filter((entry) => entry.segment.sessionId === sessionId);
  if (mine.length === 0) return messages.map(() => -1);
  const first = mine[0]!.segment;
  // One session belongs to one engine, so its first segment names it.
  const stampsHold =
    !replaysHistory(first.engine) ||
    first.endedAt === undefined ||
    !first.endedCount ||
    messages.some((message) => typeof message.timestamp === "number" && message.timestamp <= first.endedAt!);
  if (!stampsHold && mine.every((entry) => entry.segment.endedAt === undefined || entry.segment.endedCount !== undefined)) {
    return messages.map((_, at) => (mine.find((entry) => entry.segment.endedCount === undefined || at < entry.segment.endedCount!) ?? mine[mine.length - 1]!).index);
  }
  const owners: number[] = [];
  let previous = mine[0]!.index;
  for (const message of messages) {
    const stamp = typeof message.timestamp === "number" ? message.timestamp : null;
    if (stamp !== null) {
      const owner = mine.find((entry) => entry.segment.endedAt === undefined || entry.segment.endedAt >= stamp) ?? mine[mine.length - 1]!;
      previous = owner.index;
    }
    owners.push(previous);
  }
  return owners;
}

export interface ComposeInput<M extends Stamped> {
  segments: readonly ThreadSegment[];
  /** The session the chat runs on now, and its own list (ids parallel to it, or [] when the engine has none). */
  currentSessionId: string;
  currentMessages: readonly M[];
  currentIds: readonly string[];
  /** Another segment's own list. */
  messagesOf: (sessionId: string) => readonly M[];
  divider: (segment: ThreadSegment, index: number) => M;
  /** Whether the output keeps an id for every message (omp's entry ids), or leaves ids out (engine transcripts). */
  withIds: boolean;
  /** Whether an engine replays a session's history with fresh stamps on resume (HarnessAdapter.replaysHistory); see segmentOwners. */
  replaysHistory: (engine: string) => boolean;
}

export interface Composed<M> {
  messages: M[];
  entryIds: string[];
  /** For each segment, the range of `messages` it owns (the divider before it excluded). */
  parts: Array<{ start: number; end: number }>;
}

/** The thread as one list: each segment's own messages in turn, a divider before every move. */
export function composeSegments<M extends Stamped>(input: ComposeInput<M>): Composed<M> {
  const { segments, currentSessionId } = input;
  const lists = new Map<string, readonly M[]>();
  const ownersBySession = new Map<string, number[]>();
  const listOf = (sessionId: string): readonly M[] => {
    let list = lists.get(sessionId);
    if (!list) {
      list = sessionId === currentSessionId ? input.currentMessages : input.messagesOf(sessionId);
      lists.set(sessionId, list);
      ownersBySession.set(sessionId, segmentOwners(segments, sessionId, list, input.replaysHistory));
    }
    return list;
  };
  const messages: M[] = [];
  const entryIds: string[] = [];
  const parts: Array<{ start: number; end: number }> = [];
  segments.forEach((segment, index) => {
    if (index > 0) {
      messages.push(input.divider(segment, index));
      if (input.withIds) entryIds.push(threadDividerEntryId(index));
    }
    const start = messages.length;
    const list = listOf(segment.sessionId);
    const owners = ownersBySession.get(segment.sessionId)!;
    list.forEach((message, at) => {
      if (owners[at] !== index) return;
      messages.push(message);
      if (input.withIds) {
        entryIds.push(segment.sessionId === currentSessionId && input.currentIds[at] !== undefined ? input.currentIds[at]! : `${THREAD_ENTRY_PREFIX}${index}:${at}`);
      }
    });
    parts.push({ start, end: messages.length });
  });
  return { messages, entryIds, parts };
}
