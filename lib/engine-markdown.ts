import { readThreadDividerDetails, THREAD_DIVIDER_CUSTOM_TYPE } from "./threads/compose";
import { isRecord } from "./type-guards";
import type { AgentMessage } from "./types";

/**
 * A chat on a turn-based engine (Antigravity, Claude Code, Codex) as Markdown.
 * These chats have no omp session file for `omp --export`, so the export route
 * writes this from Cody's own copy of the transcript instead (see
 * `readEngineMessagesNoStart`). Pure: no I/O, no clock besides `exportedAt`.
 *
 * What it keeps: what the person said, what the agent answered, each tool call
 * with its arguments and result, and file edits as ```diff blocks. What it
 * leaves out: the agent's private reasoning (never shown as the answer), the
 * bytes of images (a placeholder says one was there), and anything this file
 * does not know how to read.
 */

export interface EngineMarkdownInput {
  title: string;
  engineName: string;
  cwd: string;
  messages: readonly AgentMessage[];
  exportedAt: Date;
}

/** A fence long enough that nothing inside it can close it early. */
function fence(body: string, info = ""): string {
  let ticks = "```";
  while (body.includes(ticks)) ticks += "`";
  return `${ticks}${info}\n${body}\n${ticks}`;
}

/** The text of a message's blocks; each image is a placeholder line. */
function blocksText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text.trim());
    else if (block.type === "image") parts.push("_[image]_");
  }
  return parts.filter(Boolean).join("\n\n");
}

function toolCall(block: Record<string, unknown>): string {
  const name = typeof block.toolName === "string" && block.toolName ? block.toolName : "tool";
  const input = isRecord(block.input) && Object.keys(block.input).length > 0 ? JSON.stringify(block.input, null, 2) : "";
  return input ? `**Tool call:** \`${name}\`\n\n${fence(input, "json")}` : `**Tool call:** \`${name}\``;
}

function toolResult(message: Record<string, unknown>): string {
  const label = message.isError === true ? "**Tool error:**" : "**Tool result:**";
  const details = isRecord(message.details) ? message.details : null;
  const patch = details && typeof details.diff === "string" ? details.diff : "";
  const text = patch ? "" : blocksText(message.content);
  const pictures = Array.isArray(message.content) ? message.content.filter((block) => isRecord(block) && block.type === "image").length : 0;
  const body = patch ? fence(patch, "diff") : text ? fence(text) : "";
  const placeholder = patch && pictures > 0 ? "\n\n_[image]_" : "";
  return `${label}${body ? `\n\n${body}` : " _(no output)_"}${placeholder}`;
}

export function renderEngineMarkdown(input: EngineMarkdownInput): string {
  const out: string[] = [`# ${input.title.replace(/\s+/g, " ").trim() || "Chat"}`];
  const meta = [`Engine: ${input.engineName}`];
  if (input.cwd) meta.push(`Folder: \`${input.cwd}\``);
  meta.push(`Exported: ${input.exportedAt.toISOString()}`);
  out.push(meta.join("  \n"));

  // One heading per speaker's run: an agent's tool calls and results read as part of its answer.
  let speaker = "";
  // A chat that moved between engines in place (lib/threads) names each stretch's agent by its own engine.
  let engineName = input.engineName;
  for (const message of input.messages) {
    if (message.role === "custom" && message.customType === THREAD_DIVIDER_CUSTOM_TYPE) {
      const moved = readThreadDividerDetails(message.details);
      if (moved) engineName = moved.engineName;
      out.push(`---\n\n_${typeof message.content === "string" ? message.content : "Continued on another engine"}_`);
      speaker = "";
    } else if (message.role === "user") {
      const text = blocksText(message.content);
      if (text) {
        out.push(`## You\n\n${text}`);
        speaker = "You";
      }
    } else if (message.role === "assistant") {
      const parts: string[] = [];
      for (const block of message.content) {
        if (block.type === "text" && block.text.trim()) parts.push(block.text.trim());
        else if (block.type === "toolCall") parts.push(toolCall({ ...block }));
      }
      if (parts.length > 0) {
        out.push(speaker === engineName ? parts.join("\n\n") : `## ${engineName}\n\n${parts.join("\n\n")}`);
        speaker = engineName;
      }
    } else if (message.role === "toolResult") {
      out.push(toolResult({ ...message }));
    }
  }
  return `${out.join("\n\n")}\n`;
}
