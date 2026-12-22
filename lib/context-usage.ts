import type { AgentMessage, AssistantMessage } from "./types";

export interface ContextUsageValue {
  percent: number | null;
  contextWindow: number;
  tokens: number | null;
}

type ActiveModel = {
  readonly provider: string;
  readonly modelId: string;
};

type ContextWindowModel = {
  readonly id: string;
  readonly provider: string;
  readonly contextWindow?: number;
};

/** What the newest assistant turn says about the context it was sent. */
export type LatestTurnUsage = Pick<AssistantMessage, "usage" | "contextSnapshot" | "precedesCompaction">;

function isUsableTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function promptTokensFrom(message: LatestTurnUsage): number | null {
  const snapshot = message.contextSnapshot;
  // A shake drops history the provider had already billed: omp keeps the prompt size and records what it removed.
  if (isUsableTokenCount(snapshot?.promptTokens)) {
    return Math.max(0, snapshot.promptTokens - (snapshot.historyRewriteTokensRemoved ?? 0));
  }

  const usage = message.usage;
  if (
    !usage
    || !isUsableTokenCount(usage.input)
    || !isUsableTokenCount(usage.cacheRead)
    || !isUsableTokenCount(usage.cacheWrite)
  ) {
    return null;
  }

  const total = usage.input + usage.cacheRead + usage.cacheWrite;
  return Number.isFinite(total) ? Math.max(0, total) : null;
}

/** The context is known to have a size, but not which one. */
export function unknownContextUsage(contextWindow: number): ContextUsageValue {
  return { percent: null, tokens: null, contextWindow };
}

/**
 * `get_state.contextUsage` (and an ACP `context_usage` frame) as a value to show. An engine that knows the
 * window but not the fill is answering "unknown", which must not be replaced by an older number; anything
 * else that does not read is no answer at all (null).
 */
export function readLiveContextUsage(value: unknown): ContextUsageValue | null {
  if (typeof value !== "object" || value === null) return null;
  const { percent, contextWindow, tokens } = value as Record<string, unknown>;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  if (percent !== null && !isUsableTokenCount(percent)) return null;
  if (tokens !== null && !isUsableTokenCount(tokens)) return null;
  if (percent === null && tokens === null) return unknownContextUsage(contextWindow);
  return {
    percent: percent ?? ((tokens as number) / contextWindow) * 100,
    contextWindow,
    tokens,
  };
}

/**
 * The context fill of the newest assistant turn, for a chat no engine is running for.
 * `latestTurn` stands in when `messages` holds none (a windowed transcript that only holds older pages, or
 * only live tool traffic): the server's `latestAssistant`. A compaction newer than that turn makes its
 * prompt size describe a context that no longer exists: the answer is then "unknown".
 */
export function derivePersistedContextUsage(
  messages: readonly AgentMessage[],
  activeModel: ActiveModel | null | undefined,
  modelList: readonly ContextWindowModel[],
  latestTurn?: LatestTurnUsage | null,
): ContextUsageValue | null {
  if (!activeModel) return null;
  const model = modelList.find(
    (entry) => entry.id === activeModel.modelId && entry.provider === activeModel.provider,
  );
  const contextWindow = model?.contextWindow;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return null;
  }

  let latestAssistant: LatestTurnUsage | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant") {
      latestAssistant = message;
      break;
    }
    // Nothing answered since the summary: it sits above everything it left.
    if (message?.role === "custom" && message.customType === "compaction") return unknownContextUsage(contextWindow);
  }
  latestAssistant ??= latestTurn ?? undefined;
  if (!latestAssistant) return null;
  if (latestAssistant.precedesCompaction) return unknownContextUsage(contextWindow);

  const tokens = promptTokensFrom(latestAssistant);
  if (tokens === null) return null;

  return {
    percent: (tokens / contextWindow) * 100,
    contextWindow,
    tokens,
  };
}
