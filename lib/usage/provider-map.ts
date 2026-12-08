/**
 * Which usage provider meters a model: the one translation between an engine's
 * own provider ids and the ids `omp usage` reports accounts under.
 *
 * Shared by the composer's quota ring and by the server's scheduled messages,
 * which wait on the SAME answer to "has this model's quota refilled?".
 */

/** Antigravity's engine id: the one engine whose quota is displayed but never routed on. */
const ANTIGRAVITY_ENGINE = "antigravity";

/** The founding engine's id (components/SettingsTabs `OMP_ENGINE_ID`). Repeated here because lib/ never imports from components/. */
const OMP_ENGINE = "omp";

/** omp's own models already carry the provider id `/api/usage` reports
 *  accounts under ("anthropic", "openai-codex", ...). An ACP engine (Claude
 *  Code, Codex) instead reports every one of ITS models under its own
 *  engine id as `provider` (`lib/harness/acp-session.ts`'s `resolvedModel()`
 *  sets `provider: this.spec.id`), so a bare "claude-opus-4-5" or "gpt-5.1"
 *  needs translating before it means anything to the usage snapshot. */
const ACP_ENGINE_USAGE_PROVIDER: Record<string, string> = {
  claude: "anthropic",
  codex: "openai-codex",
};

/**
 * The omp usage-provider id that actually meters a model, or null when Cody
 * cannot say so with confidence.
 *
 * Deliberately conservative: only omp itself (whose models already carry the
 * right id) and the two ACP engines above translate, and only when the
 * option's own provider IS that engine's id — never a guess for Pi, Hermes,
 * or any other engine. A wrong guess would mark a healthy model exhausted,
 * or hide a real exhaustion; showing nothing is the safe wrong answer,
 * mismarking is not.
 */
export function usageProviderFor(engineId: string | null | undefined, modelProvider: string): string | null {
  if (engineId === OMP_ENGINE) return modelProvider;
  if (!engineId || modelProvider !== engineId) return null;
  return ACP_ENGINE_USAGE_PROVIDER[engineId] ?? null;
}

/**
 * The usage-provider id whose numbers the composer RING may DRAW for a model:
 * everything `usageProviderFor` maps, plus Antigravity, whose quota is shown
 * but never routed on. Routing, the model picker's "limit reached" mark and
 * scheduled sends keep calling `usageProviderFor`, which answers null there.
 */
export function usageDisplayProviderFor(engineId: string | null | undefined, modelProvider: string): string | null {
  if (engineId === ANTIGRAVITY_ENGINE && modelProvider === engineId) return ANTIGRAVITY_ENGINE;
  return usageProviderFor(engineId, modelProvider);
}

/**
 * The provider id a turn on an ACP engine is filed under in Statistics, where
 * the provider decides how the figure is billed and labelled (a plan estimate,
 * pay-as-you-go, price unknown). Claude Code and Codex bill their plan logins
 * under the ids omp uses for the same plans, so the same model reads the same
 * in both; Antigravity files under its own id; an engine this does not know is
 * filed under its own id, which Statistics shows as "price unknown" rather than
 * guess a bill.
 */
export function statisticsProviderFor(engineId: string): string {
  return ACP_ENGINE_USAGE_PROVIDER[engineId] ?? engineId;
}
