/**
 * What a helper agent's model setting can hold, and how to read one.
 *
 * Shared by Settings › Models › Helper agents, the helper window's "Change
 * model" control and the routes that write the setting, so all three agree on
 * what a valid choice is. No fs and no engine import: the browser loads it.
 *
 * Two kinds of value are ever WRITTEN to `task.agentModelOverrides`:
 *  - a ROLE alias (`@slow`): resolved through the user's model roles, keeps
 *    the role's retry-fallback chain and follows the role when it is
 *    repointed. The recommended choice.
 *  - ONE exact model (`provider/model-id`): pinned, with no fallback chain.
 * Either may end in a reasoning level (`@slow:medium`,
 * `anthropic/claude-sonnet-5-5:medium`): that is how omp stores a helper's
 * level, proved on a real omp child (docs/agents/subagents.md). The level
 * rides on the same string, so it keeps the role's fallback chain exactly
 * as the bare role does. Anything else already in the file (a list of
 * models, a bare model name) is read as "custom" and shown as it is, never
 * rewritten unless the user picks something else.
 */
import { canonicalThinkingSuffix } from "./model-plan/derive";

/** A name omp can load an agent under: the frontmatter `name` or the file stem. */
export const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const ROLE_PATTERN = /^@([A-Za-z][A-Za-z0-9_-]{0,31})$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/\S+$/;
const MAX_SELECTOR_LENGTH = 200;

/**
 * `selector` is what gets written: `base` plus `:level` when there is one.
 * `level` is the full level name (`medium`, never omp's abbreviation `med`),
 * or null when the value names none.
 */
export type AgentModelSelector =
  | { kind: "role"; selector: string; base: string; level: string | null; role: string }
  | { kind: "model"; selector: string; base: string; level: string | null; provider: string; modelId: string }
  | { kind: "custom"; selector: string };

export function isAgentName(value: unknown): value is string {
  return typeof value === "string" && AGENT_NAME_PATTERN.test(value);
}

/** `slow` → `@slow`. */
export function roleSelector(role: string): string {
  return `@${role}`;
}

/** Cut a trailing reasoning level off `value`. A `:suffix` that is not a level (`qwen:7b`) stays part of the name; `:inherit` is
 * omp's "use the parent's level", which Cody neither offers nor writes, so the value stays whole and reads as custom. */
function splitLevel(value: string): { base: string; level: string | null } {
  const colon = value.lastIndexOf(":");
  if (colon <= value.lastIndexOf("/")) return { base: value, level: null };
  const level = canonicalThinkingSuffix(value.slice(colon + 1));
  return level && level !== "inherit" ? { base: value.slice(0, colon), level } : { base: value, level: null };
}

function compose(base: string, level: string | null): string {
  return level ? `${base}:${level}` : base;
}

/** Read one stored or typed selector. Null for anything that is not a non-empty string. */
export function parseAgentModelSelector(value: unknown): AgentModelSelector | null {
  if (typeof value !== "string") return null;
  const selector = value.trim();
  if (!selector) return null;
  const { base, level } = splitLevel(selector);
  const role = ROLE_PATTERN.exec(base);
  if (role) return { kind: "role", selector: compose(base, level), base, level, role: role[1] };
  if (selector.length <= MAX_SELECTOR_LENGTH && MODEL_PATTERN.test(base)) {
    const slash = base.indexOf("/");
    return { kind: "model", selector: compose(base, level), base, level, provider: base.slice(0, slash), modelId: base.slice(slash + 1) };
  }
  return { kind: "custom", selector };
}

/** The canonical string to WRITE for a choice, or null when it is not a role
 * alias or an exact `provider/model` (a custom value is never written). */
export function writableAgentModelSelector(value: unknown): string | null {
  const parsed = parseAgentModelSelector(value);
  return parsed && parsed.kind !== "custom" ? parsed.selector : null;
}

/** The same choice with its reasoning level set to `level` (Auto, null or "auto", writes none). Null for a custom value, which has no level to set. */
export function agentModelSelectorWithLevel(value: unknown, level: string | null): string | null {
  const parsed = parseAgentModelSelector(value);
  if (!parsed || parsed.kind === "custom") return null;
  return compose(parsed.base, level === null || level === "auto" ? null : level);
}
