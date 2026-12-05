import { closeMessage, subagentMarker, toolCallName, toolOutputText, translateSessionUpdate, type AcpStreamState, type AcpToolInfo } from "./acp-translate";
import type { EngineEvent } from "./types";

/**
 * An ACP agent's own helper agents (Antigravity's Orchestrator hands work to
 * sub-agents; `invoke_subagent`, `browser_subagent`, `/teamwork`) mapped onto
 * the subagent frames Cody's helper panel already draws for omp:
 * `subagent_lifecycle` and `subagent_progress`. Nothing here is a second
 * panel.
 *
 * What an agent sends for a helper is NOT documented, so this is tolerant by
 * construction and guesses in three places, each easy to correct once a real
 * run has been traced (CODY_ACP_TRACE, lib/harness/acp-trace.ts):
 * - A tool call whose name, title or raw-input keys say "subagent",
 *   "invoke agent" or "teamwork" is the parent's invocation of a helper: it
 *   starts a chip, and its end settles it. The call stays an ordinary tool
 *   row in the chat as well.
 * - A frame whose `_meta` (or top level) carries a subagent id belongs to that
 *   helper: its text, thinking and tool calls go to the helper's own
 *   transcript, never the main chat.
 * - Anything else is an ordinary tool row or message. Nothing is dropped.
 */

const INVOCATION_NAME = /sub[-_ ]?agent|invoke[-_ ]?agent|spawn[-_ ]?agent|teamwork/i;
const MAX_CHILDREN = 32;
const MAX_CHILD_MESSAGES = 400;
const MAX_RECENT_TOOLS = 5;
const MAX_RECENT_OUTPUT = 4;

type Status = "started" | "completed" | "failed" | "aborted";

interface Child {
  id: string;
  index: number;
  agent: string;
  description?: string;
  task?: string;
  model?: string;
  parentToolCallId?: string;
  status: Status;
  startedAt: number;
  lastUpdate: number;
  stream: AcpStreamState;
  tools: Map<string, AcpToolInfo>;
  messages: unknown[];
  toolCount: number;
  recentTools: Array<{ tool: string; args: string; endMs: number; isError?: boolean }>;
  recentOutput: string[];
  currentTool?: string;
  currentToolArgs?: string;
  currentToolStartMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function firstString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A short preview of a tool call's arguments for the chip's activity line. */
function argsPreview(input: Record<string, unknown>): string {
  const preferred = firstString(input, ["path", "command", "query", "url", "pattern", "file", "description"]);
  if (preferred) return clip(preferred, 80);
  try {
    const text = JSON.stringify(input);
    return text === "{}" ? "" : clip(text, 80);
  } catch {
    return "";
  }
}

export interface AcpSubagentOptions {
  readonly provider: string;
  readonly toolNameMetaPath?: readonly string[];
}

export class AcpSubagents {
  private readonly children = new Map<string, Child>();
  /** An invoking tool call's id → the helper it started. */
  private readonly byToolCall = new Map<string, string>();
  private nextIndex = 0;

  constructor(private readonly options: AcpSubagentOptions) {}

  /** True when the tool call (or its update) invokes a helper agent: the call is kept in the chat too. */
  isInvocation(update: Record<string, unknown>): boolean {
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    if (toolCallId && this.byToolCall.has(toolCallId)) return true;
    if (update.sessionUpdate !== "tool_call") return false;
    const names = [toolCallName(update, this.options.toolNameMetaPath), update.title, update.name];
    if (names.some((name) => typeof name === "string" && INVOCATION_NAME.test(name))) return true;
    const input = isRecord(update.rawInput) ? update.rawInput : null;
    return input !== null && Object.keys(input).some((key) => /^sub[-_]?agent([-_]?id)?$/i.test(key));
  }

  /** The invocation's tool_call / tool_call_update → chip lifecycle and progress frames. */
  noteInvocation(update: Record<string, unknown>): EngineEvent[] {
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    const now = Date.now();
    let child = this.children.get(this.byToolCall.get(toolCallId) ?? "");
    const events: EngineEvent[] = [];
    if (!child) {
      const input = isRecord(update.rawInput) ? update.rawInput : {};
      const marker = subagentMarker(update.rawInput) ?? subagentMarker(update) ?? "";
      child = this.create(marker || toolCallId || `subagent-${this.nextIndex}`, {
        agent: firstString(input, ["agent", "agent_name", "agentName", "subagent", "subagent_type", "subagentType", "role", "name"])
          ?? toolCallName(update, this.options.toolNameMetaPath),
        description: firstString(input, ["description", "title", "goal", "objective"]) ?? (typeof update.title === "string" ? update.title : undefined),
        task: firstString(input, ["task", "prompt", "instruction", "instructions", "message"]),
        model: firstString(input, ["model", "model_name", "modelId", "model_id"]),
        parentToolCallId: toolCallId || undefined,
      });
      if (toolCallId) this.byToolCall.set(toolCallId, child.id);
      events.push(this.lifecycle(child));
    }
    if (update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
      const text = toolOutputText(update);
      if (text) this.bank(child, { role: "assistant", content: [{ type: "text", text }], provider: this.options.provider, model: child.model ?? "", timestamp: now });
      if (text) child.recentOutput = [...child.recentOutput, ...text.split("\n").filter(Boolean)].slice(-MAX_RECENT_OUTPUT);
      events.push(...this.settle(child, update.status === "failed" ? "failed" : "completed"));
    } else {
      events.push(this.progress(child));
    }
    return events;
  }

  /**
   * A frame that belongs to a helper (its `_meta` names one): its content goes
   * to that helper's transcript and the chip's progress. Null when the frame is
   * not helper-scoped or is a kind a helper cannot own (plans, modes, ...).
   */
  scoped(update: Record<string, unknown>): EngineEvent[] | null {
    const kind = update.sessionUpdate;
    if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk" && kind !== "tool_call" && kind !== "tool_call_update") return null;
    const marker = subagentMarker(update);
    if (!marker) return null;
    let child = this.children.get(marker);
    const events: EngineEvent[] = [];
    if (!child) {
      child = this.create(marker, { agent: "subagent" });
      events.push(this.lifecycle(child));
    }
    const translated = translateSessionUpdate(update, child.stream, {
      toolNameMetaPath: this.options.toolNameMetaPath,
      provider: this.options.provider,
      model: child.model,
      tools: child.tools,
    });
    child.lastUpdate = Date.now();
    for (const event of translated) {
      if (event.type === "message_end" && isRecord(event.message)) this.bank(child, event.message);
      else if (event.type === "message_update" && typeof event.delta === "string" && event.delta) {
        child.recentOutput = [...child.recentOutput.slice(0, -1), ...(child.stream.text.split("\n").filter(Boolean).slice(-1))].slice(-MAX_RECENT_OUTPUT);
      } else if (event.type === "tool_execution_start") {
        child.toolCount += 1;
        child.currentTool = String(event.toolName ?? "");
        child.currentToolArgs = argsPreview(isRecord(event.args) ? event.args : {});
        child.currentToolStartMs = Date.now();
      } else if (event.type === "tool_execution_end") {
        child.recentTools = [
          ...child.recentTools,
          { tool: child.currentTool ?? String(event.toolName ?? ""), args: child.currentToolArgs ?? "", endMs: Date.now(), isError: event.isError === true },
        ].slice(-MAX_RECENT_TOOLS);
        child.currentTool = undefined;
        child.currentToolArgs = undefined;
        child.currentToolStartMs = undefined;
      }
    }
    if (translated.some((event) => event.type === "message_end" || event.type.startsWith("tool_execution"))) events.push(this.progress(child));
    return events;
  }

  /** Turn over: a helper still open has no further frames coming. */
  settleAll(status: "completed" | "aborted"): EngineEvent[] {
    const events: EngineEvent[] = [];
    for (const child of this.children.values()) {
      if (child.status === "started") events.push(...this.settle(child, status));
    }
    return events;
  }

  /** Helpers still running, in `get_subagents` shape. */
  snapshot(): Array<Record<string, unknown>> {
    return [...this.children.values()].filter((child) => child.status === "started").map((child) => ({
      id: child.id,
      index: child.index,
      agent: child.agent,
      ...(child.description ? { description: child.description } : {}),
      status: "running",
      ...(child.task ? { task: child.task } : {}),
      lastUpdate: child.lastUpdate,
      ...(child.parentToolCallId ? { parentToolCallId: child.parentToolCallId } : {}),
      progress: this.progressBody(child),
    }));
  }

  /** The newest lifecycle and progress frame of every running helper, for a page that attaches mid-run. */
  liveFrames(): EngineEvent[] {
    return [...this.children.values()].filter((child) => child.status === "started").flatMap((child) => [this.lifecycle(child), this.progress(child)]);
  }

  /**
   * One page of a helper's transcript, in the shape the transcript dialog reads
   * from a file: the "byte" offsets are message indexes, so the dialog's
   * forward paging works unchanged. The message being written right now is
   * included as the last entry.
   */
  page(subagentId: string, fromIndex: number): Record<string, unknown> {
    const child = this.children.get(subagentId);
    if (!child) return { sessionFile: "", fromByte: 0, nextByte: 0, reset: false, messages: [], offsets: [], totalBytes: 0, endByte: 0, hasEarlier: false };
    const all = [...child.messages];
    if (child.stream.open) {
      const partial = closeMessage({ ...child.stream }, { provider: this.options.provider, model: child.model }).find((event) => event.type === "message_end");
      if (partial && isRecord(partial.message)) all.push(partial.message);
    }
    const reset = fromIndex > all.length;
    const from = reset ? 0 : Math.max(0, fromIndex);
    const messages = all.slice(from);
    return {
      sessionFile: "",
      fromByte: from,
      nextByte: all.length,
      reset,
      messages,
      offsets: messages.map((_, i) => from + i),
      totalBytes: all.length,
      endByte: all.length,
      hasEarlier: from > 0,
    };
  }

  private create(id: string, fields: { agent: string; description?: string; task?: string; model?: string; parentToolCallId?: string }): Child {
    const now = Date.now();
    const child: Child = {
      id,
      index: this.nextIndex++,
      ...fields,
      status: "started",
      startedAt: now,
      lastUpdate: now,
      stream: { open: false, text: "" },
      tools: new Map(),
      messages: [],
      toolCount: 0,
      recentTools: [],
      recentOutput: [],
    };
    this.children.set(id, child);
    if (this.children.size > MAX_CHILDREN) {
      for (const [key, old] of this.children) {
        if (old.status !== "started") {
          this.children.delete(key);
          if (this.children.size <= MAX_CHILDREN) break;
        }
      }
    }
    return child;
  }

  private bank(child: Child, message: unknown): void {
    child.messages.push(message);
    if (child.messages.length > MAX_CHILD_MESSAGES) child.messages.splice(0, child.messages.length - MAX_CHILD_MESSAGES);
  }

  private settle(child: Child, status: "completed" | "failed" | "aborted"): EngineEvent[] {
    if (child.status !== "started") return [];
    for (const event of closeMessage(child.stream, { provider: this.options.provider, model: child.model })) {
      if (event.type === "message_end" && isRecord(event.message)) this.bank(child, event.message);
    }
    child.status = status;
    child.lastUpdate = Date.now();
    child.currentTool = undefined;
    child.currentToolArgs = undefined;
    child.currentToolStartMs = undefined;
    return [this.progress(child), this.lifecycle(child)];
  }

  private lifecycle(child: Child): EngineEvent {
    return {
      type: "subagent_lifecycle",
      payload: {
        id: child.id,
        agent: child.agent,
        status: child.status,
        index: child.index,
        ...(child.description ? { description: child.description } : {}),
        ...(child.parentToolCallId ? { parentToolCallId: child.parentToolCallId } : {}),
      },
    };
  }

  private progressBody(child: Child): Record<string, unknown> {
    return {
      id: child.id,
      index: child.index,
      agent: child.agent,
      status: child.status === "started" ? "running" : child.status === "aborted" ? "aborted" : child.status,
      ...(child.task ? { task: child.task } : {}),
      ...(child.description ? { description: child.description } : {}),
      ...(child.currentTool ? { currentTool: child.currentTool, currentToolArgs: child.currentToolArgs ?? "", currentToolStartMs: child.currentToolStartMs } : {}),
      recentTools: child.recentTools,
      recentOutput: child.recentOutput,
      toolCount: child.toolCount,
      ...(child.model ? { resolvedModel: child.model } : {}),
      durationMs: child.lastUpdate - child.startedAt,
    };
  }

  private progress(child: Child): EngineEvent {
    return {
      type: "subagent_progress",
      payload: {
        index: child.index,
        agent: child.agent,
        ...(child.task ? { task: child.task } : {}),
        ...(child.parentToolCallId ? { parentToolCallId: child.parentToolCallId } : {}),
        progress: this.progressBody(child),
      },
    };
  }
}
