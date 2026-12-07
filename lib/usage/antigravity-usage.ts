/**
 * Antigravity (agy) quota, for the top-bar ring and popover. DISPLAY ONLY.
 *
 * agy reports it through its own command, `agy usage --json`, as groups of
 * models (`command.data.groups[]`), each with a weekly and a 5-hour bucket
 * that states how much is REMAINING. Cody flips that to "used", like every
 * other window it shows, and merges one "Antigravity" account into the shared
 * snapshot beside omp's accounts (see `loadUsageSnapshot`).
 *
 * Nothing here may steer a request. The account's provider id is
 * `antigravity`, which `usageProviderFor` (provider-map.ts) deliberately does
 * not map to the engine, so routing, the model picker's "limit reached" mark
 * and scheduled sends never see these numbers; only the composer ring asks
 * for them, through `usageDisplayProviderFor`.
 *
 * Zero footprint: nothing is spawned unless agy is installed AND signed in,
 * and the one `agy usage --json` call is shared with the sign-in status
 * (antigravity-login.ts, cached for a minute), so the Providers hub and the
 * ring together cost one spawn a minute.
 */

import { antigravityHarness } from "../harness/antigravity";
import { readAgyUsageCall } from "../harness/antigravity-login";
import { resolveEngineBin } from "../harness/engine-bin";
import { deriveUsageWindowState } from "./omp-usage";
import { withoutElapsedWindows } from "./reading-age";
import { modelNameKey } from "./quota-tiers";
import type { UsageAccount, UsageWindow } from "./types";

export const ANTIGRAVITY_USAGE_PROVIDER = "antigravity";

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const WINDOWS: Record<string, { label: string; ms: number }> = {
  "5h": { label: "5-hour", ms: FIVE_HOURS_MS },
  weekly: { label: "Weekly", ms: ONE_WEEK_MS },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** agy prints the Unix epoch for "never used / not started"; that is no reset time. */
function toReset(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : null;
}

/**
 * "Models within this group: A, B, C" → the normalized names, plus the ids of
 * known models whose display name is one of them. The group lists display
 * names ("Orchestrator (Carbon)") while a chat runs on agy's id
 * ("gemini-pro-orchestrator"), and for the Orchestrator models neither
 * contains the other, so the id has to come from agy's own id→name list.
 */
function groupModels(description: unknown, known: readonly AgyModelName[]): string[] {
  if (typeof description !== "string") return [];
  const list = description.includes(":") ? description.slice(description.indexOf(":") + 1) : description;
  const names = list.split(",").map(modelNameKey).filter(Boolean);
  const ids = known.filter((model) => names.includes(modelNameKey(model.name))).map((model) => modelNameKey(model.id));
  return [...new Set([...names, ...ids])].filter(Boolean);
}

/** One row of agy's model list: its id and the name its usage groups use. */
export interface AgyModelName {
  id: string;
  name: string;
}

/** agy's model list as Cody last saw it (lib/harness/antigravity.ts), read only when a usage reading is parsed. */
function loadAntigravityModelNames(): readonly AgyModelName[] {
  return antigravityHarness.perChat?.cachedModels() ?? [];
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "group";
}

/**
 * agy's usage JSON as one account, or null when it carries no measurable
 * window. A bucket without a usable fraction is skipped, never read as 0%:
 * an empty gauge would paint headroom nobody measured.
 */
export function parseAgyUsage(text: string, readAt: number, identity: string | null = null, known: readonly AgyModelName[] = []): UsageAccount | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const data = isRecord(parsed) && isRecord(parsed.command) ? parsed.command.data : null;
  const groups = isRecord(data) && Array.isArray(data.groups) ? data.groups : [];
  const windows: UsageWindow[] = [];
  for (const group of groups) {
    if (!isRecord(group) || typeof group.name !== "string" || !Array.isArray(group.buckets)) continue;
    const models = groupModels(group.description, known);
    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) continue;
      const remaining = bucket.remaining_fraction;
      if (typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
      const kind = typeof bucket.window === "string" ? WINDOWS[bucket.window] : undefined;
      const used = Math.round((1 - Math.min(1, Math.max(0, remaining))) * 1000) / 10;
      const bucketName = typeof bucket.name === "string" ? bucket.name : "Limit";
      windows.push({
        id: `${ANTIGRAVITY_USAGE_PROVIDER}:${typeof bucket.id === "string" && bucket.id ? bucket.id : `${slug(group.name)}:${slug(bucketName)}`}`,
        label: `${group.name} · ${kind?.label ?? bucketName}`,
        utilization: used,
        resetsAt: toReset(bucket.reset_time),
        state: deriveUsageWindowState(used),
        windowMs: kind?.ms ?? null,
        tier: null,
        ...(models.length > 0 ? { models } : {}),
      });
    }
  }
  if (windows.length === 0) return null;
  return {
    provider: ANTIGRAVITY_USAGE_PROVIDER,
    id: ANTIGRAVITY_USAGE_PROVIDER,
    identity,
    credentialId: null,
    label: "Antigravity",
    planType: null,
    unlimited: false,
    windows,
    measuredAt: new Date(readAt).toISOString(),
  };
}

/** The newest reading agy actually gave, served again while a probe fails. */
let lastGood: UsageAccount | null = null;

/** Forget the last good reading (tests). */
export function resetAntigravityUsage(): void {
  lastGood = null;
}

/**
 * The last good reading, marked as carried over (the popover then says "Quota
 * as of …", and after half an hour the cache marks it out of date with its
 * age). Windows that have reset since are dropped, never shown as still spent;
 * an account left with none says so by being outdated.
 */
function carriedReading(account: UsageAccount, now: number): UsageAccount {
  const live = withoutElapsedWindows(account, now);
  return {
    ...live,
    windowsStaleSince: account.measuredAt ?? new Date(now).toISOString(),
    ...((live.windows ?? []).length === 0 ? { outdated: true as const } : {}),
  };
}

/**
 * Antigravity's account for the snapshot, or null when there is none to show.
 *
 * Null means exactly two things: agy is not installed, or agy answered that
 * nobody is signed in. A probe that merely FAILED (timed out, crashed, network
 * trouble, output nobody can read) says nothing about either, so the last good
 * reading keeps standing in, labelled with when it was measured. Dropping the
 * account on a failed probe is what made the usage ring vanish at random.
 */
export async function fetchAntigravityUsage(now: number = Date.now(), knownModels: () => readonly AgyModelName[] = loadAntigravityModelNames): Promise<UsageAccount | null> {
  const bin = resolveEngineBin("agy", "AGY");
  if (!bin) {
    lastGood = null;
    return null;
  }
  const read = await readAgyUsageCall(bin);
  if (read.status === "signed-out") {
    lastGood = null;
    return null;
  }
  if (read.status === "ok") {
    const account = parseAgyUsage(read.raw, now, read.account, knownModels());
    if (account) {
      lastGood = account;
      return account;
    }
  }
  return lastGood ? carriedReading(lastGood, now) : null;
}
