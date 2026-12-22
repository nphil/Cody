/**
 * What one omp credential block refuses. The ONLY place that reads omp's
 * `blockScope` vocabulary (pi-ai `auth/blocks.ts` and each provider's
 * `usage/*.ts`): every caller asks here instead of testing prefixes itself.
 *
 * - `account`: every request on the login.
 * - `family` / `pool` / `lane`: one Claude tier, Cursor pool or Codex lane.
 * - `model`: one exact model id.
 * - `speed`: only the Fast/Slow lane of one model. The login still serves that
 *   model at normal speed, so it is never a limit.
 * - `unknown`: a scope this Cody does not know. A scope narrows a block, so an
 *   unknown one must never read as the whole account being out: that is how a
 *   refused Fast request once showed a healthy account as rate limited.
 *
 * Pure and browser-safe.
 */
export type BlockReach =
  | { kind: "account" }
  | { kind: "family"; tier: string }
  | { kind: "pool"; pool: string }
  | { kind: "lane"; lane: "chat" | "spark" }
  | { kind: "model"; modelId: string }
  | { kind: "speed" }
  | { kind: "unknown" };

const ACCOUNT_SCOPES = new Set([
  "",
  "shared", // Codex, legacy: "block everything"
  "credits", // Z.ai: all models share one pool
  "auth",
  "oauth-refresh-failure",
  "account-policy",
  "oauth-org-policy",
]);

export function blockReach(scope: string | null | undefined): BlockReach {
  const value = typeof scope === "string" ? scope.trim().toLowerCase() : "";
  if (ACCOUNT_SCOPES.has(value)) return { kind: "account" };
  if (value === "chat" || value === "spark") return { kind: "lane", lane: value };
  const colon = value.indexOf(":");
  const rest = colon < 0 ? "" : value.slice(colon + 1);
  if (!rest) return { kind: "unknown" };
  switch (value.slice(0, colon)) {
    case "tier": return { kind: "family", tier: rest };
    case "pool": return { kind: "pool", pool: rest };
    case "model-limit":
    case "model-policy": return { kind: "model", modelId: rest };
    case "service-tier": return { kind: "speed" };
    default: return { kind: "unknown" };
  }
}

/** Whether the block takes the whole login out. The Codex chat lane counts: it
 * is every model but Spark. */
export function blocksWholeAccount(scope: string | null | undefined): boolean {
  const reach = blockReach(scope);
  return reach.kind === "account" || (reach.kind === "lane" && reach.lane === "chat");
}

/** Whether the block refuses requests Cody can name, so it is worth showing. */
export function blockRefusesRequests(scope: string | null | undefined): boolean {
  const { kind } = blockReach(scope);
  return kind !== "speed" && kind !== "unknown";
}

/** Plain name of the refusal. A login or policy refusal is not a rate limit. */
export function blockLabel(scope: string | null | undefined): string {
  switch (typeof scope === "string" ? scope.trim().toLowerCase() : "") {
    case "auth":
    case "oauth-refresh-failure": return "sign-in problem";
    case "account-policy":
    case "oauth-org-policy": return "refused by the provider";
    default: return "rate-limit block";
  }
}

/** ISO end of the latest live block that takes the WHOLE login out, or null.
 * A row with no `blocks` list (a source older than scopes) reads as one. */
export function accountBlockedUntil(
  row: { blockedUntil: string | null; blocks?: readonly { scope: string; until: number | null }[] },
  now = Date.now(),
): string | null {
  const ends = row.blocks
    ? row.blocks.flatMap((block) => block.until !== null && blocksWholeAccount(block.scope) ? [block.until] : [])
    : row.blockedUntil ? [Date.parse(row.blockedUntil)] : [];
  const latest = Math.max(...ends.filter((until) => until > now));
  return Number.isFinite(latest) ? new Date(latest).toISOString() : null;
}
