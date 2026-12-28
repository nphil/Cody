import { backgroundActivityKind, countToolCallBlocks, getDisplayableAssistantBlocks, isActionableCustomDetails, isHiddenFromTranscript, splitFinalAssistantBlocks } from "./message-display";
import { isReminderCustomType } from "./system-reminder";
import { estimateTurnHeight, type TurnContentSignal } from "./turn-height-estimate";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, ImageContent, TextContent } from "./types";

/**
 * Which messages of a chat stand by themselves and which fold into a grey
 * "steps" group: the plan of the transcript, without any elements. Planning is
 * cheap; ChatWindow builds elements only for the part in its window.
 *
 * What the agent WROTE to the person does not fold away unseen. A run ends in
 * an answer, and that stands outside the group. But a person also writes in the
 * middle of a run; the agent answers and goes on working, so that answer is
 * followed by a tool call and by no final one. It used to fold with the steps
 * the moment the next message came, which reads as "you still haven't given me
 * a response" (2026-12-28). So the first text after such a message stays, as
 * the reply it is; and where a run just goes on into the next message, the last
 * text stays too: it is what the person was looking at when they wrote.
 */

/** One row of a folded group. */
export interface TranscriptStep {
  idx: number;
  message: AgentMessage;
  /** The rest of this message stands outside the group. */
  partial: boolean;
}

/**
 * One slot of the transcript: a whole message, the text of a message whose
 * steps are folded, a group of background activity, or the folded group itself.
 *
 * `estimatedHeight` (turn-height-estimate.ts) becomes the turn wrapper's inline
 * `contain-intrinsic-size`. It is computed here, where everything it needs is
 * at hand, so that it is not recomputed per render during streaming.
 */
export type TranscriptUnit =
  | { kind: "message"; idx: number; estimatedHeight: number }
  | { kind: "answer"; idx: number; message: AssistantMessage; estimatedHeight: number }
  | { kind: "background"; indices: number[]; estimatedHeight: number }
  | { kind: "process"; userIdx: number; finalAssistantIdx: number; steps: TranscriptStep[]; estimatedHeight: number };

/** Concatenates a user/developer/custom/toolResult message's text blocks
 *  (its content shape: a plain string or a TextContent/ImageContent array)
 *  into one string, alongside its image count — the raw ingredients
 *  `estimateTurnHeight` turns into a placeholder height. */
function collectMessageText(content: string | (TextContent | ImageContent)[]): { text: string; imageCount: number } {
  if (typeof content === "string") return { text: content, imageCount: 0 };
  let text = "";
  let imageCount = 0;
  for (const block of content) {
    if (block.type === "text") text += `${block.text}\n`;
    else if (block.type === "image") imageCount += 1;
  }
  return { text, imageCount };
}

/** Cheap per-message content signal for `estimateTurnHeight` — see that
 *  module for why this only has to be roughly right, not exact. */
function turnContentSignal(message: AgentMessage): TurnContentSignal {
  switch (message.role) {
    case "custom":
      // Reminder rows render as one collapsed line whatever their body holds.
      if (isReminderCustomType(message.customType)) return {};
      return collectMessageText(message.content);
    case "user":
    case "developer":
    case "toolResult":
      return collectMessageText(message.content);
    case "assistant": {
      const blocks = getDisplayableAssistantBlocks(message);
      let text = "";
      let imageCount = 0;
      for (const block of blocks) {
        if (block.type === "text") text += `${block.text}\n`;
        else if (block.type === "image") imageCount += 1;
      }
      return { text, imageCount, toolCallCount: countToolCallBlocks(blocks) };
    }
    case "bashExecution":
      return { text: `${message.command}\n${message.output}` };
    case "pythonExecution":
      return { text: `${message.code}\n${message.output}` };
    case "fileMention":
      return { text: message.files.map((file) => file.content ?? "").join("\n") };
    default:
      return {};
  }
}

export function messageHeight(message: AgentMessage): number {
  return estimateTurnHeight(turnContentSignal(message));
}

// A user message normally anchors a turn (user prompt → process → final
// answer), and the process messages in between get folded into a collapsed
// ProcessDetailsGroup. When compaction fires mid-turn, pi drops the original
// user prompt and inserts a compaction summary (role "custom", customType
// "compaction") in its place; the agent then keeps producing tool calls and a
// final answer with no user message left to anchor them. Treat a compaction
// summary as an anchor too, otherwise every post-compaction message renders
// standalone and never collapses.
export function isGroupAnchor(message: AgentMessage): boolean {
  return message.role === "user" || (message.role === "custom" && message.customType === "compaction");
}

function hasFinalAssistantAnswer(message: AgentMessage): boolean {
  if (message.role !== "assistant") return false;
  return splitFinalAssistantBlocks(message).answerBlocks.some((block) => block.type === "image" || isWords(block));
}

function findFinalAssistantIndex(messages: AgentMessage[], userIdx: number, endIdx: number): number {
  for (let candidateIdx = endIdx - 1; candidateIdx > userIdx; candidateIdx--) {
    if (hasFinalAssistantAnswer(messages[candidateIdx])) return candidateIdx;
  }
  for (let candidateIdx = endIdx - 1; candidateIdx > userIdx; candidateIdx--) {
    if (messages[candidateIdx]?.role === "assistant") return candidateIdx;
  }
  return -1;
}

function hasDisplayableProcessMessage(message: AgentMessage): boolean {
  if (message.role === "assistant") return getDisplayableAssistantBlocks(message).length > 0;
  return message.role === "custom" && !isHiddenFromTranscript(message);
}

function isWords(block: AssistantContentBlock): block is TextContent {
  return block.type === "text" && block.text.trim() !== "";
}

/** Whether this message came while the agent was at work: what stands before it ended in a tool call, not in an answer. */
function cameMidRun(messages: AgentMessage[], userIdx: number): boolean {
  for (let idx = userIdx - 1; idx >= 0; idx--) {
    const message = messages[idx];
    if (message.role === "assistant") return message.stopReason === "toolUse";
  }
  return false;
}

/** The message without its texts. An empty thinking block, which nothing draws, holds their place: a block's number is its address (lazy details, the reader's anchor). */
function withoutWords(message: AssistantMessage): AssistantMessage {
  return { ...message, content: message.content.map((block) => (isWords(block) ? { type: "thinking", thinking: "" } : block)) };
}

/**
 * @param lastAnchorIdx the last message that opens a group
 * @param tailIsLive the last turn is still running, or being read: it stays unfolded
 * @param keepWords what the agent wrote mid-run stays outside the groups (see above); false where groups are open or taken apart anyway
 */
export function buildTranscriptUnits(messages: AgentMessage[], lastAnchorIdx: number, tailIsLive: boolean, keepWords: boolean): TranscriptUnit[] {
  const units: TranscriptUnit[] = [];
  // A hidden engine message gets no unit at all: an empty turn wrapper would
  // still leave a gap between its neighbours.
  const pushMessageUnit = (idx: number) => {
    if (!backgroundActivityKind(messages[idx]) && !isHiddenFromTranscript(messages[idx])) units.push({ kind: "message", idx, estimatedHeight: messageHeight(messages[idx]) });
  };
  const pushWordsUnit = (idx: number, message: AssistantMessage) => units.push({ kind: "answer", idx, message, estimatedHeight: messageHeight(message) });
  // Process groups render collapsed by default (ProcessDetailsGroup) — the
  // toggle button is the only thing that actually paints until expanded, so
  // its placeholder stays near the floor regardless of how much (or little)
  // text/tool-calls are folded underneath. Scaling it with the hidden
  // content would recreate the same placeholder-vs-real mismatch this
  // estimate exists to fix, just in the opposite (over-reserving) direction.
  const collapsedProcessHeight = estimateTurnHeight({});

  for (let idx = 0; idx < messages.length;) {
    if (!isGroupAnchor(messages[idx])) {
      let endIdx = idx;
      while (endIdx < messages.length && !isGroupAnchor(messages[endIdx])) endIdx++;
      const indices: number[] = [];
      for (let i = idx; i < endIdx; i++) if (backgroundActivityKind(messages[i])) indices.push(i);
      for (let i = idx; i < endIdx; i++) {
        if (i === indices[0]) units.push({ kind: "background", indices, estimatedHeight: collapsedProcessHeight });
        pushMessageUnit(i);
      }
      idx = endIdx;
      continue;
    }

    const userIdx = idx;
    let endIdx = userIdx + 1;
    while (endIdx < messages.length && !isGroupAnchor(messages[endIdx])) endIdx += 1;
    idx = endIdx;
    const backgroundIndices: number[] = [];
    for (let i = userIdx + 1; i < endIdx; i++) if (backgroundActivityKind(messages[i])) backgroundIndices.push(i);
    const pushBackground = () => {
      if (backgroundIndices.length) units.push({ kind: "background", indices: backgroundIndices, estimatedHeight: collapsedProcessHeight });
    };

    const finalAssistantIdx = findFinalAssistantIndex(messages, userIdx, endIdx);
    const isLiveTail = tailIsLive && endIdx === messages.length && userIdx === lastAnchorIdx;
    if (finalAssistantIdx === -1 || isLiveTail) {
      for (let renderIdx = userIdx; renderIdx < endIdx; renderIdx++) {
        if (renderIdx === backgroundIndices[0]) pushBackground();
        pushMessageUnit(renderIdx);
      }
      continue;
    }

    const finalAssistant = messages[finalAssistantIdx] as AssistantMessage;
    const { answerBlocks, processBlocks } = splitFinalAssistantBlocks(finalAssistant);
    const hasAnswer = answerBlocks.length > 0;

    const written: number[] = [];
    if (keepWords) {
      for (let i = userIdx + 1; i < (hasAnswer ? finalAssistantIdx : endIdx); i++) {
        const message = messages[i];
        if (message.role === "assistant" && message.content.some(isWords)) written.push(i);
      }
    }
    const replyIdx = messages[userIdx].role === "user" && (!hasAnswer || cameMidRun(messages, userIdx)) ? written[0] : undefined;
    const lastWordsIdx = hasAnswer || written.at(-1) === replyIdx ? undefined : written.at(-1);
    const wordsOf = (i: number): AssistantMessage => {
      const message = messages[i] as AssistantMessage;
      return { ...message, content: message.content.filter(isWords), usage: undefined };
    };

    pushMessageUnit(userIdx);
    if (replyIdx !== undefined) pushWordsUnit(replyIdx, wordsOf(replyIdx));

    const steps: TranscriptStep[] = [];
    for (let i = userIdx + 1; i <= finalAssistantIdx; i++) {
      const message = messages[i];
      if (i === finalAssistantIdx && hasAnswer) {
        if (processBlocks.length > 0) steps.push({ idx: i, message: { ...finalAssistant, content: processBlocks, usage: undefined }, partial: true });
      } else if (message.role === "custom" && (message.attribution === "user" || isActionableCustomDetails(message.details))) {
        pushMessageUnit(i);
      } else if (!backgroundActivityKind(message)) {
        const partial = i === replyIdx || i === lastWordsIdx;
        const step = partial ? withoutWords(message as AssistantMessage) : message;
        if (hasDisplayableProcessMessage(step)) steps.push({ idx: i, message: step, partial });
      }
    }
    if (backgroundIndices.length && backgroundIndices[0] < finalAssistantIdx) pushBackground();
    if (steps.length > 0) units.push({ kind: "process", userIdx, finalAssistantIdx, steps, estimatedHeight: collapsedProcessHeight });
    if (hasAnswer) pushWordsUnit(finalAssistantIdx, { ...finalAssistant, content: answerBlocks });
    else if (lastWordsIdx !== undefined) pushWordsUnit(lastWordsIdx, wordsOf(lastWordsIdx));
    for (let renderIdx = finalAssistantIdx + 1; renderIdx < endIdx; renderIdx++) {
      if (renderIdx === backgroundIndices[0]) pushBackground();
      pushMessageUnit(renderIdx);
    }
  }
  return units;
}
