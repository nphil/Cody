import { toolOutputText } from "./acp-translate";
import { isRecord } from "../type-guards";
import type { EngineEvent } from "./types";

/**
 * An ACP agent's own helper agents mapped onto the subagent frames Cody's helper panel already draws for
 * omp: `subagent_lifecycle` and `subagent_progress`, plus the transcript pages behind a chip. Nothing here is a
 * second panel and nothing here knows an engine's file layout.
 *
 * ACP itself carries no helper activity: a helper's work never appears on the parent's stream (Antigravity's
 * `invoke_subagent` is an ordinary tool call that completes with no content at once). What an engine does leave
 * behind is the helper's own log, so an engine plugs in an `AcpHelperSource` that reads it and returns Cody-shaped
 * messages. This class turns those into chips, progress and pages the same way for every engine.
 */

const MAX_CHILDREN = 32;
const MAX_CHILD_MESSAGES = 400;
const MAX_RECENT_TOOLS = 5;
const MAX_RECENT_OUTPUT = 4;
const MAX_REMEMBERED_CALLS = 64;
/** Looking for the helper a spawn just started: it appears within a moment, so look often. */
const SPAWN_POLL_MS = 250;
/** Following a helper that is working. */
const WORK_POLL_MS = 1_000;
/** A spawn whose helper never showed up (the engine refused it) stops being looked for after this. */
const SPAWN_GIVE_UP_MS = 20_000;
/** A helper's record is written a moment around the spawn call, so a little before it still belongs to it. */
const SPAWN_CLOCK_SLACK_MS = 2_000;

type Status = "started" | "completed" | "failed" | "aborted";

/** What an engine's tool call says about a helper it is about to start. */
export interface HelperSpawn {
  /** The helper's kind (its type name). */
  agent: string;
  /** What it is for (its role): shown as the chip's description. */
  description?: string;
  /** The assignment it was given. */
  task?: string;
}

/** One helper the engine knows about, as its registry lists it. */
export interface HelperRecord {
  id: string;
  agent: string;
  description?: string;
  /** The engine stopped it for good. */
  ended: boolean;
  /** When the registry entry last changed (ms since the epoch). */
  changedAt: number;
}

export interface HelperRead {
  /** Cody-shaped messages the helper wrote since the last read. */
  messages: unknown[];
  /** The helper is working now (not waiting for its next assignment). */
  busy: boolean;
  model?: string;
  /** Model requests and tokens since the last read. */
  requests: number;
  tokens: number;
}

export interface HelperRosterEntry {
  id: string;
  agent: string;
  description?: string;
  status: Status;
}

/** A parent tool call that has to do with helpers. */
export interface HelperToolCall {
  /** Set when the call starts a helper. */
  spawn?: HelperSpawn;
  /** What to show when the engine's own result for the call is empty. */
  result(roster: readonly HelperRosterEntry[]): string;
}

export interface AcpHelperSource {
  /** The helper-related meaning of a parent's `tool_call` frame, or null for any other tool. */
  callOf(update: Record<string, unknown>): HelperToolCall | null;
  /** Every helper of this chat the engine lists now. */
  list(): Promise<HelperRecord[]>;
  /** What the helper wrote since the last read of it. */
  read(id: string): Promise<HelperRead>;
}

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
  messages: unknown[];
  toolCount: number;
  requests: number;
  tokens: number;
  /** Tool calls without a result yet, oldest first. */
  open: Map<string, { tool: string; args: string; startMs: number }>;
  recentTools: Array<{ tool: string; args: string; endMs: number; isError?: boolean }>;
  recentOutput: string[];
}

interface PendingSpawn {
  toolCallId: string;
  spawn: HelperSpawn;
  at: number;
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
  const preferred = firstString(input, ["path", "Path", "AbsolutePath", "command", "CommandLine", "query", "Query", "url", "pattern", "file", "description", "toolSummary"]);
  if (preferred) return clip(preferred, 80);
  try {
    const text = JSON.stringify(input);
    return text === "{}" ? "" : clip(text, 80);
  } catch {
    return "";
  }
}

export interface AcpSubagentOptions {
  readonly source: AcpHelperSource;
  /** Frames that arise on their own (a poll found something), not from a parent frame. */
  readonly emit: (events: EngineEvent[]) => void;
  /** The parent's turn is running: helpers can be handed more work, so keep following them. */
  readonly turnOpen: () => boolean;
}

export class AcpSubagents {
  private readonly children = new Map<string, Child>();
  /** Tool call id → what it means for helpers, kept until its result has been seen. */
  private readonly calls = new Map<string, HelperToolCall>();
  private readonly pending: PendingSpawn[] = [];
  private nextIndex = 0;
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  private disposed = false;

  constructor(private readonly options: AcpSubagentOptions) {}

  /**
   * Looks at a parent frame. A helper-related `tool_call` is remembered (a spawn also starts the search for its
   * helper); the completion of such a call that carries no content gets the engine's description of what it did,
   * so the card in the chat is not blank. Returns the frame to translate: the same object unless it was filled.
   */
  observe(update: Record<string, unknown>): Record<string, unknown> {
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    if (!toolCallId) return update;
    if (update.sessionUpdate === "tool_call") {
      const call = this.options.source.callOf(update);
      if (!call) return update;
      this.calls.set(toolCallId, call);
      if (this.calls.size > MAX_REMEMBERED_CALLS) this.calls.delete(this.calls.keys().next().value as string);
      if (call.spawn) {
        this.pending.push({ toolCallId, spawn: call.spawn, at: Date.now() });
        this.wake();
      }
      return update;
    }
    if (update.sessionUpdate !== "tool_call_update" || (update.status !== "completed" && update.status !== "failed")) return update;
    const call = this.calls.get(toolCallId);
    if (!call) return update;
    this.calls.delete(toolCallId);
    if (toolOutputText(update)) return update;
    return { ...update, content: [{ type: "content", content: { type: "text", text: call.result(this.roster()) } }] };
  }

  /** The parent's turn started or ended: follow (or take a last look at) the helpers. */
  turnChanged(): void {
    this.wake();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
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
   * forward paging works unchanged.
   */
  page(subagentId: string, fromIndex: number): Record<string, unknown> {
    const child = this.children.get(subagentId);
    if (!child) return { sessionFile: "", fromByte: 0, nextByte: 0, reset: false, messages: [], offsets: [], totalBytes: 0, endByte: 0, hasEarlier: false };
    const all = child.messages;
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

  private roster(): HelperRosterEntry[] {
    return [...this.children.values()].map((child) => ({ id: child.id, agent: child.agent, description: child.description, status: child.status }));
  }

  // --------------------------------------------------------------------------
  // Following the helpers

  /** Starts the poll loop if it is not running and there is something to follow. */
  private wake(): void {
    if (this.disposed || this.timer || this.polling) return;
    this.timer = setTimeout(() => void this.tick(), 0);
    this.timer.unref();
  }

  private busy(): boolean {
    return [...this.children.values()].some((child) => child.status === "started");
  }

  private async tick(): Promise<void> {
    this.timer = undefined;
    if (this.disposed) return;
    this.polling = true;
    try {
      const events = await this.refresh();
      if (events.length > 0 && !this.disposed) this.options.emit(events);
    } catch {
      // A helper log that cannot be read right now is read again on the next look; it never reaches the chat.
    } finally {
      this.polling = false;
    }
    if (this.disposed) return;
    const delay = this.pending.length > 0 ? SPAWN_POLL_MS : this.busy() || this.options.turnOpen() ? WORK_POLL_MS : null;
    if (delay === null) return;
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref();
  }

  private async refresh(): Promise<EngineEvent[]> {
    const now = Date.now();
    const events: EngineEvent[] = [];
    const records = await this.options.source.list();
    this.bind(records, now, events);
    const byId = new Map(records.map((record) => [record.id, record]));
    const turnOpen = this.options.turnOpen();
    for (const child of this.children.values()) {
      // A stopped helper is finished; an idle one is looked at again only while the parent can hand it more work.
      if (child.status === "aborted" || child.status === "failed") continue;
      if (child.status === "completed" && !turnOpen) continue;
      const read = await this.options.source.read(child.id);
      const before = child.status;
      const wrote = this.absorb(child, read, now);
      const ended = byId.get(child.id)?.ended === true;
      child.status = ended ? "aborted" : read.busy ? "started" : "completed";
      if (ended || child.status !== "started") this.finishOpen(child);
      if (wrote || child.status !== before) {
        child.lastUpdate = now;
        events.push(this.progress(child));
      }
      if (child.status !== before) events.push(this.lifecycle(child));
    }
    return events;
  }

  /** Gives each new registry entry to the spawn that started it: same role and kind, in spawn order. */
  private bind(records: HelperRecord[], now: number, events: EngineEvent[]): void {
    for (let index = this.pending.length - 1; index >= 0; index -= 1) {
      if (now - this.pending[index].at > SPAWN_GIVE_UP_MS) this.pending.splice(index, 1);
    }
    if (this.pending.length === 0) return;
    const fresh = records.filter((record) => !this.children.has(record.id)).sort((a, b) => a.changedAt - b.changedAt);
    for (const record of fresh) {
      const at = this.pending.findIndex((entry) => entry.spawn.agent === record.agent && entry.spawn.description === record.description && record.changedAt >= entry.at - SPAWN_CLOCK_SLACK_MS);
      if (at < 0) continue;
      const [claimed] = this.pending.splice(at, 1);
      const child = this.create(record.id, { ...claimed.spawn, parentToolCallId: claimed.toolCallId }, now);
      events.push(this.lifecycle(child), this.progress(child));
    }
  }

  /** Counts and previews for the chip, and the messages for its transcript. True when something new arrived. */
  private absorb(child: Child, read: HelperRead, now: number): boolean {
    if (read.model) child.model = read.model;
    child.requests += read.requests;
    child.tokens += read.tokens;
    for (const message of read.messages) {
      this.bank(child, message);
      if (!isRecord(message)) continue;
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!isRecord(block)) continue;
          if (block.type === "toolCall" && typeof block.toolCallId === "string") {
            child.toolCount += 1;
            child.open.set(block.toolCallId, { tool: String(block.toolName ?? ""), args: argsPreview(isRecord(block.input) ? block.input : {}), startMs: now });
          } else if (block.type === "text" && typeof block.text === "string") {
            child.recentOutput = [...child.recentOutput, ...block.text.split("\n").filter(Boolean)].slice(-MAX_RECENT_OUTPUT);
          }
        }
      } else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
        const call = child.open.get(message.toolCallId);
        child.open.delete(message.toolCallId);
        child.recentTools = [...child.recentTools, { tool: call?.tool ?? String(message.toolName ?? ""), args: call?.args ?? "", endMs: now, isError: message.isError === true }].slice(-MAX_RECENT_TOOLS);
      }
    }
    return read.messages.length > 0;
  }

  /** The helper stopped working: whatever it still had open will never get a result. */
  private finishOpen(child: Child): void {
    child.open.clear();
  }

  private create(id: string, fields: HelperSpawn & { parentToolCallId?: string }, now: number): Child {
    const child: Child = {
      id,
      index: this.nextIndex++,
      agent: fields.agent,
      ...(fields.description ? { description: fields.description } : {}),
      ...(fields.task ? { task: fields.task } : {}),
      ...(fields.parentToolCallId ? { parentToolCallId: fields.parentToolCallId } : {}),
      status: "started",
      startedAt: now,
      lastUpdate: now,
      messages: [],
      toolCount: 0,
      requests: 0,
      tokens: 0,
      open: new Map(),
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
    const current = [...child.open.values()].at(-1);
    return {
      id: child.id,
      index: child.index,
      agent: child.agent,
      status: child.status === "started" ? "running" : child.status,
      ...(child.task ? { task: child.task } : {}),
      ...(child.description ? { description: child.description } : {}),
      ...(current ? { currentTool: current.tool, currentToolArgs: current.args, currentToolStartMs: current.startMs } : {}),
      recentTools: child.recentTools,
      recentOutput: child.recentOutput,
      toolCount: child.toolCount,
      ...(child.requests > 0 ? { requests: child.requests } : {}),
      ...(child.tokens > 0 ? { tokens: child.tokens } : {}),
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
