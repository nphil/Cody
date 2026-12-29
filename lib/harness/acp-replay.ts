import { replayedUserContent } from "../embed-chats";
import { closeMessage, contentBlockText, translateSessionUpdate, type AcpStreamState, type AcpToolInfo, type AcpTranslateOptions } from "./acp-translate";

/**
 * The history an agent replays when a session is loaded (`session/load`): the
 * whole conversation as `session/update` notifications, in order. This turns
 * that run into the transcript messages a live turn would have produced, using
 * the same translation as a live turn (acp-translate.ts), but as plain data:
 * nothing here is an event, so a replay never looks like a run.
 *
 * A user message starts a turn: consecutive `user_message_chunk`s (or chunks
 * with one `messageId`) are one user message, and whatever the agent says or
 * does after it belongs to the assistant messages that follow, exactly as the
 * live `get_messages` list is ordered.
 */
export type ReplayedMessage = Record<string, unknown>;

/** What an agent sends only while replaying: the kinds that make up the transcript. */
const HISTORY_KINDS: Record<string, true> = {
  user_message_chunk: true,
  agent_message_chunk: true,
  agent_thought_chunk: true,
  tool_call: true,
  tool_call_update: true,
};

export class AcpHistoryBuilder {
  private readonly messages: ReplayedMessage[] = [];
  private readonly stream: AcpStreamState = { open: false, text: "" };
  private readonly tools = new Map<string, AcpToolInfo>();
  private readonly options: AcpTranslateOptions;
  private user: { text: string; messageId?: string } | null = null;

  constructor(options: Omit<AcpTranslateOptions, "tools"> = {}) {
    this.options = { ...options, tools: this.tools };
  }

  /**
   * Take one update. True when it was a transcript kind (kept); false when it is something
   * else (a plan, usage, the title) that the caller handles as it always did.
   */
  add(update: unknown): boolean {
    if (update === null || typeof update !== "object" || Array.isArray(update)) return false;
    const frame = update as Record<string, unknown>;
    const kind = typeof frame.sessionUpdate === "string" ? frame.sessionUpdate : "";
    if (!Object.hasOwn(HISTORY_KINDS, kind)) return false;

    if (kind === "user_message_chunk") {
      const text = contentBlockText(replayedUserContent(frame.content));
      if (!text) return true;
      this.closeAssistant();
      const messageId = typeof frame.messageId === "string" && frame.messageId ? frame.messageId : undefined;
      if (this.user && (!messageId || !this.user.messageId || messageId === this.user.messageId)) {
        this.user.text += text;
        if (messageId) this.user.messageId = messageId;
      } else {
        this.flushUser();
        this.user = { text, ...(messageId ? { messageId } : {}) };
      }
      return true;
    }

    this.flushUser();
    for (const event of translateSessionUpdate(frame, this.stream, this.options)) {
      if (event.type === "message_end" && event.message && typeof event.message === "object") this.messages.push(event.message as ReplayedMessage);
    }
    return true;
  }

  /** Everything replayed so far, closed off. Timestamps are strictly increasing and all in the past, so the browser's message identity (timestamp) stays unique. */
  finish(now: number = Date.now()): ReplayedMessage[] {
    this.flushUser();
    this.closeAssistant();
    const count = this.messages.length;
    return this.messages.map((message, index) => ({ ...message, timestamp: now - (count - index) }));
  }

  private closeAssistant(): void {
    for (const event of closeMessage(this.stream, this.options)) {
      if (event.type === "message_end" && event.message && typeof event.message === "object") this.messages.push(event.message as ReplayedMessage);
    }
  }

  private flushUser(): void {
    if (!this.user) return;
    this.messages.push({ role: "user", content: [{ type: "text", text: this.user.text }], timestamp: Date.now() });
    this.user = null;
  }
}
