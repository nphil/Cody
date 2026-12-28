import type { AgentMessage, AssistantMessage, ToolCallContent } from "./types";

function isObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function normalizeToolCallBlock(block: unknown): ToolCallContent | null {
  if (!isObject(block) || block.type !== "toolCall") return null;
  return {
    type: "toolCall",
    toolCallId: typeof block.toolCallId === "string" ? block.toolCallId : (typeof block.id === "string" ? block.id : ""),
    toolName: typeof block.toolName === "string" ? block.toolName : (typeof block.name === "string" ? block.name : ""),
    input: typeof block.input === "object" && block.input !== null && !Array.isArray(block.input)
      ? block.input as Record<string, unknown>
      : (typeof block.arguments === "object" && block.arguments !== null && !Array.isArray(block.arguments)
        ? block.arguments as Record<string, unknown>
        : {}),
  };
}

/**
 * What the model wrote to the person between two steps can come back from the provider as a thinking block; omp marks it
 * `narration` (18.12+). It is answer text, so every reader gets it as a text block, in the same place: block numbers
 * stay what they are in the session file.
 */
export function narrationAsText<T>(content: T[]): T[] {
  const isNarration = (block: T) => isObject(block) && block.type === "thinking" && block.narration === true && typeof block.thinking === "string";
  if (!content.some(isNarration)) return content;
  return content.map((block) => (isNarration(block) ? { type: "text", text: (block as { thinking: string }).thinking } as T : block));
}

/**
 * A tool result's blocks as the page shows them. omp 19.8.15 hands a video to a model that takes video as ONE
 * `video` block with its contact sheet inside (`preview`); before, that sheet was a plain picture, so it is unpacked
 * back into one. A sound file is an `audio` block with all of its bytes, which the page cannot show. The text block
 * beside either one names the file. Whoever numbers a result's pictures (the history's deferral, both media routes)
 * must number THESE blocks. Returns `content` itself when it holds neither.
 */
export function showableResultBlocks<T>(content: T[]): T[] {
  const isClip = (block: T) => isObject(block) && (block.type === "video" || block.type === "audio");
  if (!content.some(isClip)) return content;
  return content.flatMap((block) => {
    if (!isClip(block)) return [block];
    const { preview } = block as { preview?: unknown };
    return isObject(preview) && preview.type === "image" ? [preview as T] : [];
  });
}

export function normalizeToolCalls(msg: AgentMessage): AgentMessage {
  if (msg.role === "toolResult") {
    const content = Array.isArray(msg.content) ? showableResultBlocks(msg.content) : msg.content;
    return content === msg.content ? msg : { ...msg, content };
  }
  // The other non-assistant roles (user, bashExecution, custom) are returned
  // unchanged — only assistant messages go through tool-call field normalization.
  if (msg.role !== "assistant") return msg;
  const content = (msg as AssistantMessage).content;
  if (!Array.isArray(content)) return msg;
  const normalized = narrationAsText(content).map((block) => {
    const result = normalizeToolCallBlock(block);
    return result ?? block;
  });
  return { ...msg, content: normalized } as AgentMessage;
}