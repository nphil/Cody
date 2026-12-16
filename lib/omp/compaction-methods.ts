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
export const COMPACTION_METHODS = ["remote", "snapcompact", "handoff", "spotlight", "shake", "smolscan", "soft"] as const;
export type CompactionMethod = (typeof COMPACTION_METHODS)[number];

/** omp's own default order (session/compaction/registry.ts DEFAULT_COMPACTION_METHOD_ORDER). */
export const DEFAULT_COMPACTION_METHOD_ORDER: readonly CompactionMethod[] = COMPACTION_METHODS;
