import type { RpcAvailableSlashCommand } from "../pi-types";
import { unifiedPatch } from "./acp-diff";
import type { EngineEvent } from "./types";

/**
 * One ACP `session/update` payload → the events Cody's chat speaks. Pure, so
 * the mapping is testable without a child process, and engine-neutral: it
 * names no agent.
 *
 * The browser draws a chat from `message_start/update/end` frames whose
 * `message` field is a whole transcript message (the shape omp sends), so
 * every message event here carries one: assistant messages hold the
 * `thinking`, `text` and `toolCall` blocks the turn produced so far, and a
 * finished tool call becomes a `toolResult` message. Before this carried only
 * a bare `delta`, a chat on an ACP engine showed nothing until the turn
 * ended, and never showed the agent's thinking or tool output at all.
 *
 * Every standard `sessionUpdate` kind of the ACP schema is accounted for in
 * ACP_UPDATE_KINDS; a kind outside it is dropped on purpose (agents keep
 * adding variants) and counted by the session so the next run shows which.
 */

/** Streaming state carried across chunks of one assistant message. ACP sends
 * text as a run of `agent_message_chunk` notifications with no explicit start
 * or end, so the first chunk opens the message and the turn boundary, a tool
 * call or a new `messageId` closes it. `thinking` and `messageId` exist only
 * once the agent used them. */
export interface AcpStreamState {
  open: boolean;
  text: string;
  thinking?: string;
  messageId?: string;
}

/** A tool call Cody has announced and not yet finished. */
export interface AcpToolInfo {
  name: string;
  input: Record<string, unknown>;
  done: boolean;
}

/** What a translated `session/update` needs to know about the engine that sent
 * it. Data only — the module still names no engine. */
export interface AcpTranslateOptions {
  /** AcpEngineSpec.toolNameMetaPath. */
  readonly toolNameMetaPath?: readonly string[];
  /** Stamped on assistant messages (engine id and the session's current model). */
  readonly provider?: string;
  readonly model?: string;
  /** Tool calls in flight, keyed by id, so an update can name its call and a result carry its tool. */
  readonly tools?: Map<string, AcpToolInfo>;
}

/** Every `sessionUpdate` kind the ACP schema defines. Outside this set a kind is new to Cody. */
export const ACP_UPDATE_KINDS: ReadonlySet<string> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "plan_update",
  "plan_removed",
  "available_commands_update",
  "current_mode_update",
  "config_option_update",
  "current_model_update",
  "session_info_update",
  "usage_update",
  "compaction_update",
  "compaction_summary_chunk",
]);

const MAX_RESULT_CHARS = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Follow a path of keys through nested plain objects; anything that is not a
 * non-empty string at the end is "not there". */
function readMetaString(meta: unknown, path: readonly string[]): string {
  let current: unknown = meta;
  for (const key of path) {
    if (!isRecord(current)) return "";
    current = current[key];
  }
  return typeof current === "string" && current ? current : "";
}

/**
 * What to CALL a tool call, in descending order of trustworthiness: the path
 * the engine declared into its own `_meta`, then the schema's `name` (correct
 * where present, but marked UNSTABLE so it often is not), then `title` — which
 * is a human sentence and the last honest resort — then the tool KIND, so a
 * call with nothing at all still renders as "edit" rather than "undefined".
 */
export function toolCallName(call: Record<string, unknown>, metaPath?: readonly string[]): string {
  const fromMeta = metaPath ? readMetaString(call._meta, metaPath) : "";
  if (fromMeta) return fromMeta;
  if (typeof call.name === "string" && call.name) return call.name;
  if (typeof call.title === "string" && call.title) return call.title;
  return String(call.kind ?? "tool");
}

/** The readable text of one ACP content block; "" for a shape with nothing to show. */
export function contentBlockText(block: unknown): string {
  if (!isRecord(block)) return "";
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? block.text : "";
    case "resource_link": {
      const uri = typeof block.uri === "string" ? block.uri : "";
      const label = typeof block.title === "string" && block.title ? block.title : typeof block.name === "string" ? block.name : uri;
      return uri ? `[${label || uri}](${uri})` : label;
    }
    case "resource": {
      const resource = isRecord(block.resource) ? block.resource : {};
      if (typeof resource.text === "string") return resource.text;
      return typeof resource.uri === "string" ? resource.uri : "";
    }
    default:
      return "";
  }
}

function clip(text: string): string {
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n… (${text.length - MAX_RESULT_CHARS} more characters)` : text;
}

/** A diff as plain lines: the path, then the removed and added text. */
function diffText(diff: Record<string, unknown>): string {
  const path = typeof diff.path === "string" ? diff.path : "";
  const lines = [path];
  if (typeof diff.oldText === "string" && diff.oldText) lines.push(...diff.oldText.split("\n").map((line) => `- ${line}`));
  if (typeof diff.newText === "string") lines.push(...diff.newText.split("\n").map((line) => `+ ${line}`));
  return lines.join("\n");
}

/** What a tool call produced, as text: its `content` (text, diffs, terminals), else its raw output. */
export function toolOutputText(update: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const entry of update.content) {
      if (!isRecord(entry)) continue;
      if (entry.type === "diff") parts.push(diffText(entry));
      else if (entry.type === "terminal") parts.push(`[terminal ${typeof entry.terminalId === "string" ? entry.terminalId : ""}]`.replace(" ]", "]"));
      else {
        // `content` entries wrap a ContentBlock; tolerate an unwrapped block too.
        const text = contentBlockText(isRecord(entry.content) ? entry.content : entry);
        if (text) parts.push(text);
      }
    }
  }
  if (parts.length === 0 && update.rawOutput !== undefined && update.rawOutput !== null) {
    if (typeof update.rawOutput === "string") parts.push(update.rawOutput);
    else {
      try {
        parts.push(JSON.stringify(update.rawOutput, null, 2));
      } catch {
        // An unserializable output is shown as nothing, not as a crash.
      }
    }
  }
  return clip(parts.join("\n"));
}

/**
 * Raster types only: a tool-result image is served back by the media route from
 * the chat's own origin, and an SVG there could run script when opened.
 */
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** The image blocks a tool call produced, in omp's `{type, data, mimeType}` shape so the chat draws and defers them as it does omp's. */
export function toolResultImages(update: Record<string, unknown>): { type: "image"; data: string; mimeType: string }[] {
  const images: { type: "image"; data: string; mimeType: string }[] = [];
  if (!Array.isArray(update.content)) return images;
  for (const entry of update.content) {
    if (!isRecord(entry)) continue;
    const block = isRecord(entry.content) ? entry.content : entry;
    if (block.type !== "image" || typeof block.data !== "string" || !block.data || typeof block.mimeType !== "string") continue;
    if (IMAGE_MIMES.has(block.mimeType.toLowerCase())) images.push({ type: "image", data: block.data, mimeType: block.mimeType.toLowerCase() });
  }
  return images;
}

/** Past this a patch is not attached: the card would be a wall and the plain `- `/`+ ` text already carries the change. */
const MAX_PATCH_CHARS = 100_000;

/** The file edits a tool call reported, as one unified patch for the chat's diff card; "" when it reported none (or too much). */
export function toolResultPatch(update: Record<string, unknown>): string {
  if (!Array.isArray(update.content)) return "";
  const patches: string[] = [];
  for (const entry of update.content) {
    if (!isRecord(entry) || entry.type !== "diff" || typeof entry.path !== "string" || typeof entry.newText !== "string") continue;
    const patch = unifiedPatch(entry.path, typeof entry.oldText === "string" ? entry.oldText : "", entry.newText);
    if (patch) patches.push(patch);
  }
  const joined = patches.join("\n");
  return joined.length <= MAX_PATCH_CHARS ? joined : "";
}

/** Where an agent says a frame belongs to one of its helper agents, or null. */
export function subagentMarker(update: unknown): string | null {
  if (!isRecord(update)) return null;
  const keyOk = (key: string) => /^sub[-_]?agent([-_]?id)?$/i.test(key);
  const idOf = (value: unknown): string | null => {
    if (typeof value === "string" && value) return value;
    if (isRecord(value)) {
      for (const key of ["id", "subagent_id", "subagentId", "agent_id", "agentId", "name"]) {
        if (typeof value[key] === "string" && value[key]) return value[key] as string;
      }
    }
    return null;
  };
  const scan = (node: unknown, depth: number): string | null => {
    if (!isRecord(node)) return null;
    for (const [key, value] of Object.entries(node)) {
      if (keyOk(key)) {
        const id = idOf(value);
        if (id) return id;
      }
    }
    if (depth === 0) return null;
    for (const value of Object.values(node)) {
      const found = scan(value, depth - 1);
      if (found) return found;
    }
    return null;
  };
  return scan(update, 0) ?? scan(update._meta, 3);
}

type Block = Record<string, unknown>;

function assistantMessage(state: AcpStreamState, options: AcpTranslateOptions, extra: Block[]): Record<string, unknown> | null {
  const content: Block[] = [];
  if (state.thinking) content.push({ type: "thinking", thinking: state.thinking });
  if (state.text) content.push({ type: "text", text: state.text });
  content.push(...extra);
  if (content.length === 0) return null;
  return {
    role: "assistant",
    content,
    provider: options.provider ?? "",
    model: options.model ?? "",
    timestamp: Date.now(),
  };
}

/** Close the open message (and optionally end it with tool calls), resetting the state. */
export function closeMessage(state: AcpStreamState, options: AcpTranslateOptions = {}, extra: Block[] = []): EngineEvent[] {
  const message = assistantMessage(state, options, extra);
  const text = state.text;
  state.open = false;
  state.text = "";
  delete state.thinking;
  delete state.messageId;
  if (!message) return [];
  return [{ type: "message_end", content: text ? [{ type: "text", text }] : [], message }];
}

function openMessage(state: AcpStreamState, options: AcpTranslateOptions, messageId: string | undefined, events: EngineEvent[]): void {
  if (state.open && messageId && state.messageId && messageId !== state.messageId) events.push(...closeMessage(state, options));
  if (!state.open) {
    state.open = true;
    state.text = "";
    events.push({ type: "message_start", role: "assistant" });
  }
  if (messageId) state.messageId = messageId;
}

function chunkMessageId(update: Record<string, unknown>): string | undefined {
  return typeof update.messageId === "string" && update.messageId ? update.messageId : undefined;
}

export function translateSessionUpdate(update: unknown, state: AcpStreamState, options: AcpTranslateOptions = {}): EngineEvent[] {
  if (!isRecord(update)) return [];
  const kind = update.sessionUpdate;

  switch (kind) {
    case "agent_message_chunk": {
      const block = update.content;
      const text = contentBlockText(block);
      if (!text) return [];
      const events: EngineEvent[] = [];
      openMessage(state, options, chunkMessageId(update), events);
      state.text += text;
      events.push({
        type: "message_update",
        delta: text,
        content: [{ type: "text", text: state.text }],
        message: assistantMessage(state, options, []),
      });
      return events;
    }
    case "agent_thought_chunk": {
      const text = contentBlockText(update.content);
      if (!text) return [];
      const events: EngineEvent[] = [];
      openMessage(state, options, chunkMessageId(update), events);
      state.thinking = (state.thinking ?? "") + text;
      events.push({
        type: "message_update",
        delta: "",
        thinkingDelta: text,
        content: state.text ? [{ type: "text", text: state.text }] : [],
        message: assistantMessage(state, options, []),
      });
      return events;
    }
    case "tool_call": {
      const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
      const toolName = toolCallName(update, options.toolNameMetaPath);
      const input = isRecord(update.rawInput) ? update.rawInput : {};
      const known = options.tools?.get(toolCallId);
      if (known) {
        // A repeated announcement is an update: the agent restated the call.
        known.name = toolName;
        if (isRecord(update.rawInput)) known.input = input;
      } else {
        options.tools?.set(toolCallId, { name: toolName, input, done: false });
      }
      const events: EngineEvent[] = known
        ? []
        : [
          ...closeMessage(state, options, [{ type: "toolCall", toolCallId, toolName, input }]),
          { type: "tool_execution_start", toolCallId, toolName, args: input },
        ];
      if (update.status === "completed" || update.status === "failed") events.push(...finishTool(update, toolCallId, options));
      return events;
    }
    case "tool_call_update": {
      const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
      const info = options.tools?.get(toolCallId);
      if (info && isRecord(update.rawInput)) info.input = update.rawInput;
      if (update.status === "completed" || update.status === "failed") return finishTool(update, toolCallId, options);
      const text = toolOutputText(update);
      if (!text) return [];
      return [{
        type: "tool_execution_update",
        toolCallId,
        toolName: info?.name ?? "",
        partialResult: { content: [{ type: "text", text }] },
      }];
    }
    default:
      return [];
  }
}

function finishTool(update: Record<string, unknown>, toolCallId: string, options: AcpTranslateOptions): EngineEvent[] {
  const info = options.tools?.get(toolCallId);
  if (info?.done) return [];
  if (info) info.done = true;
  const isError = update.status === "failed";
  const text = toolOutputText(update);
  const toolName = info?.name ?? (typeof update.title === "string" ? update.title : "");
  const images = toolResultImages(update);
  const patch = toolResultPatch(update);
  return [
    {
      type: "message_end",
      content: [],
      message: {
        role: "toolResult",
        toolCallId,
        toolName,
        content: [...(text ? [{ type: "text", text }] : []), ...images],
        ...(patch ? { details: { diff: patch } } : {}),
        isError,
        timestamp: Date.now(),
      },
    },
    { type: "tool_execution_end", toolCallId, toolName, isError },
  ];
}

/**
 * The commands an agent lists in `available_commands_update`, in the shape the
 * composer's `/` menu reads. They are the AGENT's own (its built-ins and skills):
 * Cody lists them and puts the typed text in the message as it is; it never runs
 * one itself. A name arrives without the slash; a repeat keeps its first entry.
 */
export function readAvailableCommands(raw: unknown): RpcAvailableSlashCommand[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const commands: RpcAvailableSlashCommand[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    const name = entry.name.replace(/^\/+/, "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const hint = isRecord(entry.input) && typeof entry.input.hint === "string" ? entry.input.hint : "";
    commands.push({
      name,
      source: "engine",
      ...(typeof entry.description === "string" && entry.description ? { description: entry.description } : {}),
      ...(hint ? { input: { hint } } : {}),
    });
  }
  return commands;
}
