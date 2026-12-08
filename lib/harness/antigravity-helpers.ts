import { open, readdir, readFile, stat } from "fs/promises";
import { homedir } from "os";
import path from "path";
import { isRecord } from "../type-guards";
import type { AcpHelperSource, HelperRead, HelperRecord, HelperRosterEntry, HelperToolCall } from "./acp-subagents";
import { toolCallName } from "./acp-translate";

/**
 * Antigravity's helper agents, read from what Antigravity itself writes down. They run inside the `agy` process
 * and never appear on the ACP stream, but each one is a conversation of its own under
 * `~/.gemini/antigravity-cli/brain/`:
 *
 * - `<parent>/.system_generated/subagents/<helper>.json`: the parent's registry entry for it (kind and role under
 *   `subagentDescriptor`, `state` ALIVE or KILLED; a helper that finished its work stays ALIVE and idle).
 * - `<helper>/.system_generated/logs/transcript.jsonl`: its log, one JSON row per step.
 *
 * Read-only. This never touches the token or settings files beside them.
 */

/** Where agy keeps its conversations. */
export function agyBrainDir(): string {
  return path.join(homedir(), ".gemini", "antigravity-cli", "brain");
}

const SPAWN_TOOL = "invoke_subagent";
const MANAGE_TOOL = "manage_subagents";
const MESSAGE_TOOL = "send_message";
/** One look at a log reads at most this much; a longer log is caught up over the next looks. */
const MAX_READ_BYTES = 1024 * 1024;
const MAX_RESULT_CHARS = 4_000;
const MAX_TASK_CHARS = 4_000;
const KILLED = "SUBAGENT_STATE_KILLED";
const NO_ARGS: Record<string, unknown> = {};

interface FollowState {
  /** Bytes of the log already turned into messages. */
  offset: number;
  /** Tool calls a planner step made that the result rows after it have not answered yet, in order. */
  waiting: Array<{ id: string; name: string }>;
  /** The last step was the helper's own closing answer: it is waiting for work. */
  idle: boolean;
  rows: number;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** agy writes each tool argument as a JSON-encoded string; decode the ones that decode. */
function decodeArgs(args: unknown): Record<string, unknown> {
  if (!isRecord(args)) return NO_ARGS;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string") {
      out[key] = value;
      continue;
    }
    try {
      out[key] = JSON.parse(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/** A parent's `invoke_subagent` / `manage_subagents` / `send_message` call as the helper panel needs it. */
export function helperCallOf(update: Record<string, unknown>): HelperToolCall | null {
  const name = toolCallName(update);
  const input = decodeArgs(update.rawInput ?? update.args);
  const label = (entry: HelperRosterEntry) => `${entry.description || entry.agent}${entry.description ? ` (${entry.agent})` : ""}`;
  const nameOf = (roster: readonly HelperRosterEntry[], id: string) => {
    const found = roster.find((entry) => entry.id === id);
    return found ? label(found) : id;
  };
  if (name === SPAWN_TOOL) {
    const agent = text(input.TypeName).trim();
    const role = text(input.Role).trim();
    return {
      spawn: { agent: agent || "helper", ...(role ? { description: role } : {}), ...(text(input.Prompt) ? { task: text(input.Prompt).slice(0, MAX_TASK_CHARS) } : {}) },
      result: () => `Started helper ${role ? (agent ? `${role} (${agent})` : role) : agent || "(unnamed)"}. It works on its own; follow it in the Helpers panel.`,
    };
  }
  if (name === MANAGE_TOOL) {
    const action = text(input.Action);
    const ids = Array.isArray(input.ConversationIds) ? input.ConversationIds.filter((id): id is string => typeof id === "string") : [];
    return {
      result: (roster) => {
        if (action === "kill_all") return "Stopped all helpers.";
        if (action === "kill") return ids.length > 0 ? `Stopped: ${ids.map((id) => nameOf(roster, id)).join(", ")}.` : "Stopped the helper.";
        if (roster.length === 0) return "No helpers.";
        return roster.map((entry) => `${label(entry)}: ${entry.status === "started" ? "working" : entry.status === "completed" ? "idle" : "stopped"}`).join("\n");
      },
    };
  }
  if (name === MESSAGE_TOOL) {
    const recipient = text(input.Recipient);
    return { result: (roster) => `Message sent to ${recipient ? nameOf(roster, recipient) : "the helper"}.` };
  }
  return null;
}

/** The text after `content=` in the wrapper agy puts around a message from another agent, else the whole text. */
function messageBody(raw: string): string {
  const match = /content=([\s\S]*?)\s*(?:<\/[A-Z_]+>)?\s*$/.exec(raw);
  return (match ? match[1] : raw).trim();
}

/**
 * One log row as Cody's saved-transcript message, or null for a row that is not part of the conversation. Updates
 * `state` (which tool calls still wait for their results, and whether the helper has gone idle).
 */
export function rowToMessage(row: unknown, state: Pick<FollowState, "waiting" | "idle">, provider: string): { message: Record<string, unknown>; tokens: number; model?: string; request: boolean } | null {
  if (!isRecord(row)) return null;
  const timestamp = Date.parse(text(row.created_at)) || Date.now();
  const type = text(row.type);
  if (type === "SYSTEM_MESSAGE") {
    const body = messageBody(text(row.content));
    state.idle = false;
    if (!body) return null;
    return { message: { role: "user", content: [{ type: "text", text: body.slice(0, MAX_TASK_CHARS) }], timestamp }, tokens: 0, request: false };
  }
  if (type === "PLANNER_RESPONSE") {
    const blocks: Array<Record<string, unknown>> = [];
    if (text(row.thinking)) blocks.push({ type: "thinking", thinking: text(row.thinking) });
    if (text(row.content)) blocks.push({ type: "text", text: text(row.content) });
    const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
    const step = typeof row.step_index === "number" ? row.step_index : 0;
    calls.forEach((call, index) => {
      if (!isRecord(call)) return;
      const toolCallId = `${step}:${index}`;
      const toolName = text(call.name) || "tool";
      state.waiting.push({ id: toolCallId, name: toolName });
      blocks.push({ type: "toolCall", toolCallId, toolName, input: decodeArgs(call.args) });
    });
    state.idle = row.status === "DONE" && calls.length === 0 && Boolean(text(row.content));
    const tokens = (typeof row.input_tokens === "number" ? row.input_tokens : 0) + (typeof row.output_tokens === "number" ? row.output_tokens : 0);
    if (blocks.length === 0) return null;
    return { message: { role: "assistant", content: blocks, provider, model: text(row.model), timestamp }, tokens, model: text(row.model) || undefined, request: true };
  }
  if (type === "GENERIC") {
    const call = state.waiting.shift();
    state.idle = false;
    if (!call) return null;
    const output = text(row.content);
    return {
      message: { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: output.slice(0, MAX_RESULT_CHARS) }], isError: row.status === "ERROR", timestamp },
      tokens: 0,
      request: false,
    };
  }
  return null;
}

export function antigravityHelperSource(options: { provider: string; parentId: () => string | null; brainDir?: string }): AcpHelperSource {
  const brain = options.brainDir ?? agyBrainDir();
  const follow = new Map<string, FollowState>();

  return {
    callOf: helperCallOf,

    async list(): Promise<HelperRecord[]> {
      const parent = options.parentId();
      if (!parent) return [];
      const dir = path.join(brain, parent, ".system_generated", "subagents");
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        return [];
      }
      const records: HelperRecord[] = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        try {
          const file = path.join(dir, name);
          const entry: unknown = JSON.parse(await readFile(file, "utf8"));
          if (!isRecord(entry) || typeof entry.conversationId !== "string") continue;
          const descriptor = isRecord(entry.subagentDescriptor) ? entry.subagentDescriptor : NO_ARGS;
          records.push({
            id: entry.conversationId,
            agent: text(descriptor.typeName) || "helper",
            ...(text(descriptor.role) ? { description: text(descriptor.role) } : {}),
            ended: entry.state === KILLED,
            changedAt: (await stat(file)).mtimeMs,
          });
        } catch {
          // Half-written or already gone: the next look finds it whole.
        }
      }
      return records;
    },

    async read(id: string): Promise<HelperRead> {
      const state = follow.get(id) ?? { offset: 0, waiting: [], idle: false, rows: 0 };
      follow.set(id, state);
      const file = path.join(brain, id, ".system_generated", "logs", "transcript.jsonl");
      const out: HelperRead = { messages: [], busy: !state.idle, requests: 0, tokens: 0 };
      let handle;
      try {
        handle = await open(file, "r");
      } catch {
        return out; // Not written yet: just started.
      }
      try {
        const { size } = await handle.stat();
        if (size < state.offset) Object.assign(state, { offset: 0, waiting: [], idle: false, rows: 0 });
        if (size === state.offset) return { ...out, busy: state.rows === 0 || !state.idle };
        const length = Math.min(size - state.offset, MAX_READ_BYTES);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, state.offset);
        const end = buffer.lastIndexOf(10);
        // A row still being written has no newline yet; it is read whole next time (unless it alone fills the read).
        const used = end >= 0 ? end + 1 : length === MAX_READ_BYTES ? length : 0;
        state.offset += used;
        for (const line of buffer.subarray(0, used).toString("utf8").split("\n")) {
          if (!line.trim()) continue;
          let row: unknown;
          try {
            row = JSON.parse(line);
          } catch {
            continue;
          }
          state.rows += 1;
          const converted = rowToMessage(row, state, options.provider);
          if (!converted) continue;
          out.messages.push(converted.message);
          out.tokens += converted.tokens;
          if (converted.request) out.requests += 1;
          if (converted.model) out.model = converted.model;
        }
        out.busy = state.rows === 0 || !state.idle;
        return out;
      } finally {
        await handle.close();
      }
    },
  };
}
