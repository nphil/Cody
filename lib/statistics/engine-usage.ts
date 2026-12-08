/**
 * The one call an ACP engine's session makes to account for a chat turn. See
 * ./joblog for why these turns need a log of their own: Claude Code, Codex and
 * Antigravity keep their transcripts in formats the Statistics index does not
 * read, and the per-turn figures they report (`PromptResponse.usage`) are the
 * only record of what a turn spent.
 */

import { appendJobLog, ENGINE_CHAT_PURPOSE } from "./joblog";
import { statisticsDir } from "./paths";
import { UNKNOWN_LABEL } from "./scan";

/** Tokens one turn spent. A delta, never a running total (lib/harness/types.ts `EngineUsage`). */
export interface EngineTurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface EngineChatTag {
  /** Cody's session id: whose usage it is. */
  chat: string;
  /** The provider id the turn is billed under ("anthropic", "openai-codex"), which decides the plan/pay label. */
  provider: string;
  /** The model that answered, or '' when the engine did not say. */
  model: string;
  /** The chat's working directory, which decides its project. */
  cwd: string;
}

/**
 * Appends one finished turn to the usage log. Never throws: a full disk or a
 * read-only data dir must not fail the turn it describes. The engine reports no
 * price, so the line carries tokens only; the index prices them from what the
 * same model cost in transcripts that did record a price, or leaves them
 * "Price unknown".
 */
export function recordEngineChatUsage(tag: EngineChatTag, usage: EngineTurnUsage, options: { dir?: string; now?: number } = {}): void {
  if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite <= 0 || !tag.chat) return;
  try {
    appendJobLog(options.dir ?? statisticsDir(), {
      ts: options.now ?? Date.now(),
      purpose: ENGINE_CHAT_PURPOSE,
      chat: tag.chat,
      provider: tag.provider || UNKNOWN_LABEL,
      model: tag.model || UNKNOWN_LABEL,
      cwd: tag.cwd,
      usage: {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        costInput: 0,
        costOutput: 0,
        costCacheRead: 0,
        costCacheWrite: 0,
        costTotal: 0,
      },
    });
  } catch {
    // Accounting is a convenience; the turn it describes already happened.
  }
}
