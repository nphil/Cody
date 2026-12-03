import fs from "fs";
import { canAccessSession } from "../auth/session-owners";
import type { UserRecord } from "../auth/users";
import { readEngineMessages } from "../engine-transcript";
import { getHarness } from "../harness";
import { getEngineSession } from "../harness/engine-sessions";
import { buildSessionContext, getSessionEntries, listAllSessions, resolveSessionPath } from "../session-reader";
import type { AgentMessage } from "../types";
import { writeHandoffFile } from "./store";

/**
 * "Continue this chat on another model": a condensed Markdown copy of a chat,
 * written to a file the new chat reads first (omp) or receives as an attached
 * resource (an ACP engine). Nothing is created until the person sends.
 */

export interface HandoffSeed {
  file: string;
  title: string;
  fromEngine: string;
  chars: number;
}

export type HandoffPromptParts = {
  omp?: { leadLine: string };
  acp?: { resource: { uri: string; name: string; mimeType: "text/markdown"; text: string } };
};

export class HandoffNotFoundError extends Error {
  readonly code = "not_found";
  constructor() {
    super("Session not found.");
    this.name = "HandoffNotFoundError";
  }
}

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

interface Source {
  title: string;
  fromEngine: string;
  messages: AgentMessage[];
  /** True when the message list may be missing earlier messages. */
  incomplete: boolean;
}

async function readSource(fromSessionId: string): Promise<Source> {
  const row = getEngineSession(fromSessionId);
  if (row) {
    const { messages, alive } = await readEngineMessages(fromSessionId);
    return { title: row.title.trim() || UNTITLED, fromEngine: row.engine, messages, incomplete: !alive || messages.length === 0 };
  }
  const filePath = await resolveSessionPath(fromSessionId);
  if (!filePath) throw new HandoffNotFoundError();
  const messages = buildSessionContext(getSessionEntries(filePath)).messages;
  const info = (await listAllSessions()).find((session) => session.id === fromSessionId);
  const title = (info?.name ?? info?.firstMessage ?? "").trim();
  return { title: title && title !== "(no messages)" ? oneLine(title, 100) : UNTITLED, fromEngine: getHarness().id, messages, incomplete: false };
}

/** Write the condensed transcript of `fromSessionId` and describe it. Refuses (not found) a chat this person may not see, or that does not exist. */
export async function prepareHandoff(fromSessionId: string, actor: UserRecord | null): Promise<HandoffSeed> {
  if (!fromSessionId || !canAccessSession(fromSessionId, actor)) throw new HandoffNotFoundError();
  const source = await readSource(fromSessionId);

  const header = `# ${source.title}\n\nA condensed copy of an earlier chat (${source.fromEngine}): what was said, and the tools that were run.\n`;
  const notice = source.incomplete
    ? "\n_The earlier messages of this chat could not be read; only what was available is below._\n"
    : "";
  const blocks = source.messages.map(renderMessage).filter((block): block is string => block !== null);
  const budget = HANDOFF_CHAR_CAP - header.length - notice.length;
  const body = capBlocks(blocks, budget).join("\n\n");
  const markdown = `${header}${notice}\n${body}\n`;

  const file = writeHandoffFile(fromSessionId, markdown);
  return { file, title: source.title, fromEngine: source.fromEngine, chars: markdown.length };
}

/** What the first prompt of the new chat carries so its model sees the earlier chat. */
export function handoffPromptParts(seed: HandoffSeed, targetEngineId: string): HandoffPromptParts {
  if (targetEngineId === "omp") {
    return { omp: { leadLine: `Continuing from the chat "${seed.title}": read ${seed.file} first, it holds that conversation.` } };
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
