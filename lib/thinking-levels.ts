/**
 * Thinking-level resolution for the CURRENT model in the composer.
 *
 * `/api/models` carries each pickable model's baked effort ladder as
 * `["off", ...efforts]`. A running session's `get_state` resolves the model
 * omp is ACTUALLY using — which can differ from the session file's model
 * entry (a disabled/renamed provider falls back to the default model, and the
 * catalog only lists enabled providers). When the catalog misses the current
 * model, the live metadata is the authoritative fallback, so the dropdown
 * never falls back to the generic ladder and lists unsupported efforts.
 *
 * omp 19.1+ makes the guess unnecessary for the model it runs: `get_state`
 * carries the selector list omp's own picker shows, and `engineLevels` holds it.
 */

/** Model-level thinking metadata read off the live session state. */
export interface ThinkingModelMeta {
  provider: string;
  modelId: string;
  name?: string;
  reasoning?: boolean;
  thinking?: { efforts?: string[]; unverified?: boolean; requiresEffort?: boolean; suppressWhenOff?: boolean };
  /** omp 19.1+ `get_state.thinkingLevels`: the selectors omp offers for this
   *  model (`off`, `auto`, its efforts). Absent on older engines; empty (so
   *  ignored) for a model with no efforts. */
  engineLevels?: string[];
}

const DEFAULT_THINKING_LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Keep familiar levels ordered while preserving provider-defined additions.
 *  `auto: false` is a running chat whose engine takes only the levels it named. */
export function selectableThinkingLevels(available: readonly string[] | null | undefined, { auto = true }: { auto?: boolean } = {}): string[] {
  if (!available) return [...DEFAULT_THINKING_LEVELS];

  const remaining = new Set(available.filter((level) => level && level !== "auto"));
  const ordered = DEFAULT_THINKING_LEVELS.filter((level) => (level === "auto" ? auto : remaining.delete(level)));
  return [...ordered, ...remaining];
}

/** The levels of a chat on an engine that names its own (every ACP engine): the
 *  running session's selector once it has answered for this model, else the
 *  engine's model list. Empty when neither names one, and then there is no
 *  control: a generic ladder would offer levels the engine refuses. */
export function engineThinkingLevels(
  model: { provider: string; modelId: string } | null,
  liveModel: ThinkingModelMeta | null,
  listed: readonly string[] | undefined,
): string[] {
  if (model && liveModel && liveModel.provider === model.provider && liveModel.modelId === model.modelId) return liveModel.engineLevels ?? [];
  return [...(listed ?? [])];
}

/** A model that requires an effort cannot turn thinking off (unless it merely
 *  suppresses it), so omp 19.8.8+ offers no "off" for it; neither do we. */
export function canTurnThinkingOff(meta: Pick<ThinkingModelMeta, "thinking">): boolean {
  return !meta.thinking?.requiresEffort || meta.thinking.suppressWhenOff === true;
}

/** Concrete efforts come from the model; "off" only where it can be turned off. */
export function thinkingLevelsForMeta(meta: ThinkingModelMeta): string[] {
  // An unverified ladder is the opt-in ladder of a model omp has no capability
  // data for: `reasoning` is false there, yet the user may still pick a level.
  if (!meta.reasoning && !hasUnverifiedLadder(meta)) return ["off"];
  const efforts = meta.thinking?.efforts ?? [];
  return canTurnThinkingOff(meta) ? ["off", ...efforts] : [...efforts];
}

/** omp 18.10.3+ `thinking.unverified` with a ladder to offer: the efforts are a
 *  guess the user opts into, not something omp has confirmed the model does. */
export function hasUnverifiedLadder(meta: Pick<ThinkingModelMeta, "thinking">): boolean {
  return meta.thinking?.unverified === true && (meta.thinking.efforts?.length ?? 0) > 0;
}

/**
 * Levels offered for the current model. omp 19.1+ names them itself for the
 * model it is running (`engineLevels`), and that list wins; otherwise the
 * catalog's baked ladder wins and the live session model backs non-catalog
 * models. Returns null when no source knows the model — callers then fall back
 * to the generic ladder.
 */
export function resolveAvailableThinkingLevels(
  catalogLevels: string[] | undefined,
  model: { provider: string; modelId: string } | null,
  liveModel: ThinkingModelMeta | null,
): string[] | null {
  // A live report describes the model omp runs, which a pick still waiting to
  // apply is not: it only answers for the model on screen when they match.
  const live = model && liveModel && liveModel.provider === model.provider && liveModel.modelId === model.modelId ? liveModel : null;
  if (live?.engineLevels && live.engineLevels.length > 0) return live.engineLevels;
  if (catalogLevels && catalogLevels.length > 0) return catalogLevels;
  return live ? thinkingLevelsForMeta(live) : null;
}
