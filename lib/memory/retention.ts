import { isRecord } from "../type-guards";
import { callMemory, resolveMemoryRuntime } from "./client";

/**
 * After-turn retention for engines omp does not run: Cody itself, on the server, saves what a finished chat said
 * into the shared long-term memory, the way omp does for its own chats (every `retainEveryNTurns` user turns, one
 * episode of the turns since the last one). Nothing is sent to the engine. A failure never reaches the turn.
 */

/** Longest stretch of conversation one episode keeps; a long agent answer is cut, not stored whole. */
export const MAX_EPISODE_CHARS = 16_000;
const MAX_MESSAGE_CHARS = 3_000;
/** Chats remembered at once; the oldest is forgotten first (its cursor is re-read from the memory on its next turn). */
const MAX_TRACKED_CHATS = 200;

interface ChatCursor {
  /** User turns already stored. Unknown until the memory has been asked once. */
  retained: number | undefined;
  busy: boolean;
}

const chats = new Map<string, ChatCursor>();

export interface RetentionMessage {
  role: string;
  content: unknown;
}

/** The words of a message, or "" when it holds none (a tool-only step, an image). */
function wordsOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** User and assistant text only, in order. Tool calls, results and thinking are not conversation. */
export function conversationOf(messages: readonly RetentionMessage[]): Array<{ role: "user" | "assistant"; content: string }> {
  const flat: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const words = wordsOf(message.content).trim();
    if (words) flat.push({ role: message.role, content: words.length > MAX_MESSAGE_CHARS ? `${words.slice(0, MAX_MESSAGE_CHARS)}…` : words });
  }
  return flat;
}

/** The part of the conversation after the first `retained` user turns, newest end kept within the size limit. */
export function windowAfter(flat: ReadonlyArray<{ role: "user" | "assistant"; content: string }>, retained: number): Array<{ role: "user" | "assistant"; content: string }> {
  let seen = 0;
  let start = flat.length;
  for (let index = 0; index < flat.length; index += 1) {
    if (flat[index].role === "user") {
      seen += 1;
      if (seen === retained + 1) {
        start = index;
        break;
      }
    }
  }
  const window = flat.slice(start);
  let total = 0;
  let from = window.length;
  while (from > 0 && total + window[from - 1].content.length <= MAX_EPISODE_CHARS) {
    from -= 1;
    total += window[from].content.length;
  }
  return window.slice(from);
}

function cursorFor(chatId: string): ChatCursor {
  let cursor = chats.get(chatId);
  if (!cursor) {
    cursor = { retained: undefined, busy: false };
    chats.set(chatId, cursor);
    if (chats.size > MAX_TRACKED_CHATS) chats.delete(chats.keys().next().value as string);
  }
  return cursor;
}

/**
 * Called when a turn has finished. `force` saves whatever is unsaved now (a chat closing) instead of waiting for
 * the next multiple of `retainEveryNTurns`. Returns nothing and never throws.
 */
export function retainFinishedTurns(input: { chatId: string; cwd: string; messages: readonly RetentionMessage[]; force?: boolean }): void {
  const resolved = resolveMemoryRuntime();
  if (!resolved.ok || !resolved.runtime.settings.autoRetain) return;
  const every = resolved.runtime.settings.retainEveryNTurns;
  const cursor = cursorFor(input.chatId);
  if (cursor.busy) return;
  const flat = conversationOf(input.messages);
  const turns = flat.filter((message) => message.role === "user").length;
  if (turns === 0) return;
  cursor.busy = true;
  void (async () => {
    try {
      if (cursor.retained === undefined) {
        const stored = await callMemory({ op: "cursor", sessionId: input.chatId, cwd: input.cwd });
        cursor.retained = typeof stored.turns === "number" ? stored.turns : 0;
      }
      const behind = turns - cursor.retained;
      if (behind <= 0 || (behind < every && !input.force)) return;
      const messages = windowAfter(flat, cursor.retained);
      if (messages.length === 0) return;
      await callMemory({ op: "retainTurns", sessionId: input.chatId, cwd: input.cwd, messages, throughTurn: turns });
      cursor.retained = turns;
    } catch (error) {
      console.debug(`[Cody] memory: could not save chat ${input.chatId}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      cursor.busy = false;
    }
  })();
}

/** Tests only: forget every chat's cursor. */
export function resetRetentionForTests(): void {
  chats.clear();
}
