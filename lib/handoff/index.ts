import fs from "fs";
import type { AgentMessage } from "../types";
import { writeHandoffFile } from "./store";

/**
 * A handoff is a condensed Markdown copy of a conversation, written to a file
 * the next engine reads first (omp) or receives as an attached resource (an
 * ACP engine). A chat that moves to another engine in place (lib/threads)
 * sends it with the person's first message there; nothing is created before
 * they send.
 */

export interface HandoffSeed {
  file: string;
  title: string;
  chars: number;
}

export type HandoffPromptParts = {
  omp?: { leadLine: string };
  acp?: { resource: { uri: string; name: string; mimeType: "text/markdown"; text: string } };
};

/** Whole-file cap. The first tenth is kept, then as much of the most recent as fits. */
export const HANDOFF_CHAR_CAP = 60_000;
const HEAD_SHARE = 0.1;
const TOOL_ARG_CHARS = 120;
const UNTITLED = "Untitled chat";
const ARG_KEYS = ["path", "file", "file_path", "command", "cmd", "query", "pattern", "url", "prompt", "description", "name"];

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The one argument that says what a tool call was about, on one short line. */
function shortArg(input: Record<string, unknown> | undefined): string {
  if (!input || typeof input !== "object") return "";
  for (const key of ARG_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return oneLine(value, TOOL_ARG_CHARS);
  }
  for (const value of Object.values(input)) {
    if (typeof value === "string" && value.trim()) return oneLine(value, TOOL_ARG_CHARS);
  }
  return "";
}

type Block = { type: string; text?: string; toolName?: string; input?: Record<string, unknown> };

function userText(content: string | Block[]): string {
  if (typeof content === "string") return content.trim();
  return content
    .map((block) => (block.type === "text" ? (block.text ?? "").trim() : block.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

/** One message as a Markdown block, or null when it carries nothing a reader needs (thinking, tool results, bookkeeping rows). */
function renderMessage(message: AgentMessage): string | null {
  if (message.role === "user") {
    const text = message.parentIrc?.body?.trim() || userText(message.content as string | Block[]);
    return text ? `### You\n\n${text}` : null;
  }
  if (message.role === "assistant") {
    const lines: string[] = [];
    for (const block of message.content as Block[]) {
      if (block.type === "text" && block.text?.trim()) lines.push(block.text.trim());
      else if (block.type === "image") lines.push("[image]");
      else if (block.type === "toolCall") {
        const arg = shortArg(block.input);
        lines.push(`- ran ${block.toolName ?? "tool"}${arg ? `: ${arg}` : ""}`);
      }
    }
    return lines.length > 0 ? `### Assistant\n\n${lines.join("\n")}` : null;
  }
  return null;
}

/** Keep the first tenth and the most recent rest of `blocks` inside `budget` characters, whole messages where they fit. */
function capBlocks(blocks: string[], budget: number): string[] {
  const total = blocks.reduce((sum, block) => sum + block.length + 2, 0);
  if (total <= budget) return blocks;

  const headBudget = Math.floor(budget * HEAD_SHARE);
  const marker = (left: number) => `… ${left} messages left out …`;
  const tailBudget = budget - headBudget - marker(blocks.length).length - 4;

  const head: string[] = [];
  let used = 0;
  for (const block of blocks) {
    if (used + block.length + 2 > headBudget) break;
    head.push(block);
    used += block.length + 2;
  }
  // A first message bigger than the whole head share is clipped rather than dropped.
  if (head.length === 0 && blocks.length > 0) head.push(`${blocks[0]!.slice(0, Math.max(0, headBudget - 3))}…`);

  const tail: string[] = [];
  used = 0;
  for (let index = blocks.length - 1; index >= head.length; index -= 1) {
    const block = blocks[index]!;
    if (used + block.length + 2 > tailBudget) break;
    tail.unshift(block);
    used += block.length + 2;
  }
  if (tail.length === 0 && blocks.length > head.length) {
    const last = blocks[blocks.length - 1]!;
    tail.push(`…${last.slice(Math.max(0, last.length - Math.max(0, tailBudget - 3)))}`);
  }
  return [...head, marker(blocks.length - head.length - tail.length), ...tail];
}

export interface HandoffInput {
  /** Names the file: the chat the copy belongs to. */
  ownerId: string;
  title: string;
  /** The conversation to copy, oldest first. */
  messages: readonly AgentMessage[];
  /** True when the messages may be missing earlier ones (they could not all be read). */
  incomplete: boolean;
  /** One sentence under the title saying what this copy is. */
  intro: string;
}

/** Write the condensed copy of `messages` and describe it. */
export function writeHandoff(input: HandoffInput): HandoffSeed {
  const title = oneLine(input.title, 100) || UNTITLED;
  const header = `# ${title}\n\n${input.intro}\n`;
  const notice = input.incomplete
    ? "\n_Some earlier messages of this chat could not be read; only what was available is below._\n"
    : "";
  const blocks = input.messages.map(renderMessage).filter((block): block is string => block !== null);
  const budget = HANDOFF_CHAR_CAP - header.length - notice.length;
  const body = capBlocks(blocks, budget).join("\n\n");
  const markdown = `${header}${notice}\n${body}\n`;
  const file = writeHandoffFile(input.ownerId, markdown);
  return { file, title, chars: markdown.length };
}

const LEAD_PREFIX = "This chat was continued from another engine: read ";
const LEAD_SUFFIX = " first, it holds the conversation so far.";
const LEAD_PATTERN = /^This chat was continued from another engine: read .+? first, it holds the conversation so far\.\n\n/;

/** What the first prompt on the new engine carries so its model sees the conversation so far. */
export function handoffPromptParts(seed: HandoffSeed, targetEngineId: string): HandoffPromptParts {
  if (targetEngineId === "omp") {
    return { omp: { leadLine: `${LEAD_PREFIX}${seed.file}${LEAD_SUFFIX}` } };
  }
  return {
    acp: {
      resource: {
        uri: `file://${seed.file}`,
        name: `Earlier chat: ${seed.title}.md`,
        mimeType: "text/markdown",
        text: fs.readFileSync(seed.file, "utf8"),
      },
    },
  };
}

/** A message's text without the lead line omp's first message on a new engine carries, so the transcript shows what the person typed. */
export function stripHandoffLead(text: string): string {
  return text.replace(LEAD_PATTERN, "");
}
