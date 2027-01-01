// The one place a call to Cody's browser window waits for its answer.
//
// `open_url` and `open_file` (lib/browser-host-tools.ts) are things only the
// page can do; `notify` also reaches the owner's phone, page or no page. An agent asks for one, the chat's event stream carries a
// `host_tool_call` frame to the attached page, and the page answers with a
// `host_tool_result` command. omp asks through its RPC child; every ACP engine
// asks through the MCP bridge (bin/cody-display-mcp.js, route
// /api/internal/server-tools). Both ride this class, so there is one
// pending-call table, one refusal wording and one rule for a page that goes away.
//
// Nothing here decides what the roster is. The roster is fixed in
// lib/browser-host-tools.ts and offered whether or not a page is attached (a
// roster that changed with the page would change the request prefix and cost the
// chat its prompt cache). A call made while nobody is attached is refused here.
import { randomUUID } from "node:crypto";
import type { EngineEvent } from "./harness/types";
import type { ObservedSession } from "./notifications/describe";
import { isRecord } from "./type-guards";

/** What a browser tool call answers, in the shape an MCP tool result has. */
export interface BrowserToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/** The answer to one call, as it travels on the wire (omp's `host_tool_result`). */
export interface BrowserHostResultFrame {
  type: "host_tool_result";
  id: string;
  result: unknown;
  isError?: boolean;
}

export interface BrowserHostCallsHost {
  /** True while a page is attached to show things on. An observer is not a page. */
  hasViewer(): boolean;
  /** Put a frame on the chat's event stream, for the attached page. */
  emit(event: EngineEvent): void;
  /** The chat whose owner `notify` reaches by push; null for a Side Bar chat, which has only its page. */
  chat(): ObservedSession | null;
}

type Settle = (frame: BrowserHostResultFrame) => void;

function textResult(text: string): BrowserHostResultFrame["result"] {
  return { content: [{ type: "text", text }] };
}

/** The refusal for a call that has nobody to show it to. */
export function noBrowserWindowText(toolName: string): string {
  return `No Cody window is open on this chat right now, so "${toolName}" had nobody to show it to. Nothing was opened or sent.`;
}

function toToolResult(frame: BrowserHostResultFrame): BrowserToolResult {
  const raw = isRecord(frame.result) && Array.isArray(frame.result.content) ? frame.result.content : [];
  const content = raw.flatMap((block): BrowserToolResult["content"] =>
    isRecord(block) && block.type === "text" && typeof block.text === "string" ? [{ type: "text", text: block.text }] : []);
  return {
    content: content.length > 0 ? content : [{ type: "text", text: frame.isError ? "The Cody window reported an error." : "Done." }],
    ...(frame.isError ? { isError: true } : {}),
  };
}

export class BrowserHostCalls {
  /** Calls handed to the page, by id, each with where its answer goes. */
  private readonly pending = new Map<string, Settle>();

  constructor(private readonly host: BrowserHostCallsHost) {}

  /**
   * Hand a `host_tool_call` frame to the attached page; its answer goes to
   * `settle`. The caller has already checked a page is attached (an engine that
   * answers a refusal itself, as omp does, needs that check for its own reasons).
   */
  dispatch(event: EngineEvent & { id: string }, settle: Settle): void {
    this.pending.set(event.id, settle);
    this.host.emit(event);
  }

  /**
   * Ask the page to do `toolName`. Resolves with its answer, or at once with a
   * refusal when no page is attached. `signal` aborting (the agent gave up on the
   * call) takes the call back from the page.
   */
  request(toolName: string, args: unknown, signal?: AbortSignal): Promise<BrowserToolResult> {
    if (toolName === "notify") return this.notify(args);
    if (!this.host.hasViewer()) return Promise.resolve({ content: [{ type: "text", text: noBrowserWindowText(toolName) }], isError: true });
    const id = `browser-${randomUUID()}`;
    const { promise, resolve } = Promise.withResolvers<BrowserToolResult>();
    const onAbort = () => {
      if (this.cancel(id)) resolve({ content: [{ type: "text", text: `"${toolName}" was cancelled before the Cody window answered.` }], isError: true });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.dispatch(
      { type: "host_tool_call", id, toolCallId: id, toolName, arguments: isRecord(args) ? args : {} },
      (frame) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(toToolResult(frame));
      },
    );
    if (signal?.aborted) onAbort();
    return promise;
  }

  /**
   * `notify` needs no page: the server pushes it to the chat's owner, and an
   * attached page is handed it as well. The page's answer is not waited for (it
   * cannot tell whether the browser showed anything); its frame has an id of its
   * own, so that answer can never settle the engine's call a second time.
   */
  async notify(args: unknown): Promise<BrowserToolResult> {
    const shown = this.host.hasViewer();
    if (shown) {
      const id = `browser-${randomUUID()}`;
      this.dispatch({ type: "host_tool_call", id, toolCallId: id, toolName: "notify", arguments: isRecord(args) ? args : {} }, () => {});
    }
    const chat = this.host.chat();
    if (!chat) return { content: [{ type: "text", text: shown ? "Handed to the open Cody page." : noBrowserWindowText("notify") }], ...(shown ? {} : { isError: true }) };
    // Loaded when needed: the engines import this file, and the notification modules reach back to them.
    const { sendAgentNotice } = await import("./notifications/agent-notice");
    const { text, isError } = await sendAgentNotice(chat, args, shown);
    return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
  }

  /** The page's answer. False when no such call is waiting (it was cancelled or already answered). */
  answer(frame: { id?: unknown; result?: unknown; isError?: unknown }): boolean {
    const id = typeof frame.id === "string" ? frame.id : "";
    const settle = this.pending.get(id);
    if (!settle) return false;
    this.pending.delete(id);
    settle({ type: "host_tool_result", id, result: frame.result, ...(frame.isError === true ? { isError: true } : {}) });
    return true;
  }

  /** The agent withdrew a call: tell the page and forget it. No answer is owed. False when it was not waiting. */
  cancel(targetId: string): boolean {
    if (!targetId || !this.pending.delete(targetId)) return false;
    this.host.emit({ type: "host_tool_cancel", id: `${targetId}:cancel`, targetId });
    return true;
  }

  /** Answer every waiting call with an error: the page went away, or the chat is closing. */
  rejectAll(message: string): void {
    const waiting = [...this.pending];
    this.pending.clear();
    for (const [id, settle] of waiting) settle({ type: "host_tool_result", id, isError: true, result: textResult(message) });
  }

  /** Forget every waiting call without answering: the engine that asked is gone. */
  clear(): void {
    this.pending.clear();
  }
}
