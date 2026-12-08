import type { HostToolDefinition } from "../pi-types";

/**
 * The two memory tools Cody's bridge offers to every engine omp does not run (Antigravity, Claude Code, Codex),
 * one definition for all of them. omp chats have their own recall/retain and never see these. The words stay
 * short on purpose: they ride in every request the engine sends.
 */

export const RECALL_TOOL: HostToolDefinition = {
  name: "recall",
  description: "Search Cody's shared long-term memory (also used by the user's other chats and engines) for earlier facts, decisions and preferences. Nothing is pre-loaded into this chat, so call it at the start of a task and before answering about past work.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "What to look for, in plain words" } },
    required: ["query"],
  },
};

export const RETAIN_TOOL: HostToolDefinition = {
  name: "retain",
  description: "Save one durable fact to the shared long-term memory so every later chat and engine can use it: a preference, decision or how something was built. Self-contained (who, what, why). Finished turns are also saved automatically.",
  parameters: {
    type: "object",
    properties: {
      content: { type: "string", description: "The fact to remember" },
      context: { type: "string", description: "Where it came from, if useful" },
    },
    required: ["content"],
  },
};

export const MEMORY_TOOL_NAMES: readonly string[] = [RECALL_TOOL.name, RETAIN_TOOL.name];
