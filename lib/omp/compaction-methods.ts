/**
 * omp's automatic context-maintenance methods (its `compaction.methodOrder`
 * choices), shared by the server's config reader/writer and the Behavior hub's
 * order editor. A pure module: the client imports it too.
 *
 * The engine's schema declares the key as a plain array whose choices are
 * computed upstream, so they cannot be read back; this list is the one place
 * Cody names them. omp 19.5 added `spotlight` and `smolscan` (and made them
 * part of its default order); an older engine ignores names it does not know,
 * as omp itself filters malformed entries.
 */
import { engineAtLeast } from "../model-kinds";

export const COMPACTION_METHODS = ["remote", "snapcompact", "handoff", "spotlight", "shake", "smolscan", "soft"] as const;
export type CompactionMethod = (typeof COMPACTION_METHODS)[number];

/** omp 19.8.13 tries `handoff` before `snapcompact`: it reads the warm prompt cache in the background. */
const HANDOFF_FIRST_ORDER: readonly CompactionMethod[] = ["remote", "handoff", "snapcompact", "spotlight", "shake", "smolscan", "soft"];

/**
 * The default order of the engine that is running (its session/compaction/registry.ts
 * DEFAULT_COMPACTION_METHOD_ORDER; `compaction-methods.test.mjs` compares the two on the installed omp).
 */
export function defaultCompactionMethodOrder(engineVersion: string | null | undefined): readonly CompactionMethod[] {
  return engineAtLeast(engineVersion, "19.8.13") ? HANDOFF_FIRST_ORDER : COMPACTION_METHODS;
}
