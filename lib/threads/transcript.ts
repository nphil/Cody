import { getHarnessById } from "../harness";
import type { AgentMessage, CustomMessage } from "../types";
import { stripHandoffLead } from "../handoff";
import { composeSegments, THREAD_DIVIDER_CUSTOM_TYPE, threadDividerSentence, type ThreadDividerDetails } from "./compose";
import { readSessionMessages } from "./messages";
import { currentSegment, getThreadOf, type ThreadSegment } from "./store";

/** Whether `engine` replays a session's history with fresh stamps when it is resumed (decides how a resumed session is split). */
function replaysHistory(engine: string): boolean {
  return getHarnessById(engine)?.replaysHistory === true;
}

/** The divider row for the chat's move onto `segment`. */
export function threadDividerRow(segment: ThreadSegment): CustomMessage {
  const details: ThreadDividerDetails = {
    engine: segment.engine,
    engineName: getHarnessById(segment.engine)?.displayName ?? segment.engine,
    model: segment.model,
  };
  return {
    role: "custom",
    customType: THREAD_DIVIDER_CUSTOM_TYPE,
    content: threadDividerSentence(details),
    display: true,
    timestamp: segment.startedAt,
    details,
  };
}

/**
 * Read every earlier segment of the chat `sessionId` is the current one of.
 * `null` for a chat that never switched, and for a session that was left
 * behind (an old segment opened on its own shows only itself).
 */
export async function readThreadSegments(sessionId: string): Promise<{ segments: ThreadSegment[]; lists: Map<string, AgentMessage[]>; incomplete: boolean } | null> {
  const thread = getThreadOf(sessionId);
  if (!thread || currentSegment(thread).sessionId !== sessionId) return null;
  const lists = new Map<string, AgentMessage[]>();
  let incomplete = false;
  for (const segment of thread.segments) {
    if (segment.sessionId === sessionId || lists.has(segment.sessionId)) continue;
    const read = await readSessionMessages(segment.sessionId);
    lists.set(segment.sessionId, read.messages);
    incomplete ||= read.incomplete;
  }
  return { segments: thread.segments, lists, incomplete };
}

/** The person's own words: omp's first message on a new engine carries the handoff lead line in front of them (lib/handoff). */
function withoutHandoffLead(message: AgentMessage): AgentMessage {
  if (message.role !== "user") return message;
  if (typeof message.content === "string") {
    const text = stripHandoffLead(message.content);
    return text === message.content ? message : { ...message, content: text };
  }
  const first = message.content[0];
  if (first?.type !== "text") return message;
  const text = stripHandoffLead(first.text);
  return text === first.text ? message : { ...message, content: [{ ...first, text }, ...message.content.slice(1)] };
}

/**
 * A chat that moved between engines, as one transcript: the earlier segments'
 * messages, a divider at every move, then the current session's own. The same
 * for every device, because it is built here and not in the browser. A chat
 * that never switched comes back untouched (the same object).
 *
 * `withIds` says the context carries omp entry ids (one per message); the
 * earlier segments get ids of their own that name no entry, so the viewer
 * offers no fork or branch on them. An engine transcript carries none.
 */
export async function withThreadRows<C extends { messages: AgentMessage[]; entryIds: string[] }>(
  sessionId: string,
  context: C,
  options: { withIds: boolean },
): Promise<C> {
  const read = await readThreadSegments(sessionId);
  if (!read) return context;
  const composed = composeSegments<AgentMessage>({
    segments: read.segments,
    currentSessionId: sessionId,
    currentMessages: context.messages.map(withoutHandoffLead),
    currentIds: context.entryIds,
    messagesOf: (id) => (read.lists.get(id) ?? []).map(withoutHandoffLead),
    divider: threadDividerRow,
    withIds: options.withIds,
    replaysHistory,
  });
  return { ...context, messages: composed.messages, entryIds: options.withIds ? composed.entryIds : context.entryIds };
}

/**
 * Everything said in the chat `sessionId` is the current session of, earlier
 * segments first with a divider at each move, and which range of `messages`
 * each segment owns (dividers excluded). Without ids: for seeding a new
 * segment and for export. A chat that never switched is its own messages.
 */
export async function readConversation(sessionId: string): Promise<{
  messages: AgentMessage[];
  parts: Array<{ start: number; end: number }>;
  incomplete: boolean;
}> {
  const current = await readSessionMessages(sessionId);
  const earlier = await readThreadSegments(sessionId);
  if (!earlier) return { messages: current.messages, parts: [{ start: 0, end: current.messages.length }], incomplete: current.incomplete };
  const composed = composeSegments<AgentMessage>({
    segments: earlier.segments,
    currentSessionId: sessionId,
    currentMessages: current.messages.map(withoutHandoffLead),
    currentIds: [],
    messagesOf: (id) => (earlier.lists.get(id) ?? []).map(withoutHandoffLead),
    divider: threadDividerRow,
    withIds: false,
    replaysHistory,
  });
  return { messages: composed.messages, parts: composed.parts, incomplete: current.incomplete || earlier.incomplete };
}
