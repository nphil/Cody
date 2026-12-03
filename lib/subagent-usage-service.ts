// The helper-usage total of a chat, served without ever holding the thread.
//
// GET /api/sessions/[id]/subagents runs on every chat switch. The sum it
// answers with reads every helper transcript of the chat (683 files, 1.25 GB in
// the longest measured), and doing that in one synchronous pass froze the whole
// server for 7-10 seconds whenever the per-file cache had lost those files. Here
// the scan runs in slices (sumSubagentTranscriptUsageAsync), a second request for
// the same chat joins the scan already running, a chat that was answered before
// gets its last total straight away while a slow rescan finishes, and the
// per-file cache survives a restart (a small JSON file beside Cody's other
// state in the agent dir, never the engine's own database).

import { mkdirSync, renameSync, writeFileSync } from "fs";
import { access, readFile } from "fs/promises";
import { randomBytes } from "crypto";
import { dirname, join } from "path";
import { getAgentDir } from "./omp/paths";
import {
  MAX_USAGE_SCAN_CACHE_ENTRIES,
  seedTranscriptUsageCache,
  snapshotTranscriptUsageCache,
  sumSubagentTranscriptUsageAsync,
  transcriptUsageCacheRevision,
  type SubagentTranscriptUsage,
  type TranscriptUsageScan,
} from "./subagent-history";
import { emptyUsageTotals } from "./session-usage";
import { isRecord } from "./type-guards";

/** How long a request that already has an older total waits for the rescan before it answers with that total. */
export const USAGE_FRESH_WAIT_MS = 250;
/** Chats whose last total is remembered; a total is six numbers. */
const MAX_REMEMBERED_CHATS = 256;
/** A burst of scans writes the persisted file once. */
const PERSIST_DELAY_MS = 3000;
const STORE_VERSION = 1;

export interface SubagentUsageReading {
  usage: SubagentTranscriptUsage;
  /** True when `usage` is the chat's previous total: a rescan is still running and the next request will have the new one. */
  stale: boolean;
}

type UsageScanner = (sessionFilePath: string) => Promise<SubagentTranscriptUsage>;
let scanner: UsageScanner = (sessionFilePath) => sumSubagentTranscriptUsageAsync(sessionFilePath);

const lastKnown = new Map<string, SubagentTranscriptUsage>();
const inflight = new Map<string, Promise<SubagentTranscriptUsage>>();

export function subagentUsageStorePath(): string {
  return join(getAgentDir(), "cody-subagent-usage.json");
}

function validScan(value: unknown): value is TranscriptUsageScan {
  if (!isRecord(value) || !isRecord(value.totals)) return false;
  const { size, mtimeMs, offset, totals } = value as Record<string, unknown> & { totals: Record<string, unknown> };
  if (![size, mtimeMs, offset].every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return false;
  if ((offset as number) > (size as number)) return false;
  for (const key of Object.keys(emptyUsageTotals())) {
    if (key === "unpricedModels") {
      if (!Array.isArray(totals[key]) || !(totals[key] as unknown[]).every((m) => typeof m === "string")) return false;
    } else if (typeof totals[key] !== "number" || !Number.isFinite(totals[key] as number)) {
      return false;
    }
  }
  return true;
}

let loading: { path: string; done: Promise<void> } | null = null;
let persistedRevision = -1;
let persistTimer: NodeJS.Timeout | null = null;
/** Path checks in flight at once while hydrating. */
const HYDRATE_CHECK_BATCH = 128;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function hydrate(path: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    // No file yet, or a damaged one: the scans simply start from zero.
    return;
  }
  if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !Array.isArray(parsed.entries)) return;
  const rows: Array<[string, TranscriptUsageScan]> = [];
  for (const row of parsed.entries.slice(-MAX_USAGE_SCAN_CACHE_ENTRIES)) {
    if (Array.isArray(row) && typeof row[0] === "string" && validScan(row[1])) rows.push([row[0], row[1]]);
  }
  // A transcript that no longer exists is dropped, so a deleted chat's entries do not outlive it.
  const entries: Array<[string, TranscriptUsageScan]> = [];
  for (let i = 0; i < rows.length; i += HYDRATE_CHECK_BATCH) {
    const batch = rows.slice(i, i + HYDRATE_CHECK_BATCH);
    const present = await Promise.all(batch.map(([file]) => exists(file)));
    batch.forEach((row, n) => {
      if (present[n]) entries.push(row);
    });
  }
  seedTranscriptUsageCache(entries);
  persistedRevision = transcriptUsageCacheRevision();
}

/** Read the persisted per-file scans, once per store path, with async reads, so a first request never holds the thread for the file and its up to 8,192 path checks. Concurrent callers share one load. */
function ensureLoaded(): Promise<void> {
  const path = subagentUsageStorePath();
  if (loading?.path === path) return loading.done;
  const done = hydrate(path);
  loading = { path, done };
  return done;
}

function flushPersisted(): void {
  persistTimer = null;
  const revision = transcriptUsageCacheRevision();
  if (revision === persistedRevision) return;
  const target = subagentUsageStorePath();
  const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify({ version: STORE_VERSION, entries: snapshotTranscriptUsageCache() }), { mode: 0o600 });
    renameSync(temp, target);
    persistedRevision = revision;
  } catch {
    // Best effort: without the file the next start rescans, which is only slower.
  }
}

function persistSoon(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(flushPersisted, PERSIST_DELAY_MS);
  persistTimer.unref?.();
}

function scanOnce(sessionFilePath: string): Promise<SubagentTranscriptUsage> {
  const running = inflight.get(sessionFilePath);
  if (running) return running;
  const scan = scanner(sessionFilePath)
    .then((usage) => {
      lastKnown.delete(sessionFilePath);
      lastKnown.set(sessionFilePath, usage);
      while (lastKnown.size > MAX_REMEMBERED_CHATS) {
        const oldest = lastKnown.keys().next().value;
        if (oldest === undefined) break;
        lastKnown.delete(oldest);
      }
      persistSoon();
      return usage;
    })
    .finally(() => {
      inflight.delete(sessionFilePath);
    });
  inflight.set(sessionFilePath, scan);
  return scan;
}

/**
 * The helper usage of a chat. A chat never answered before waits for its scan
 * (which does not block other requests); one that was answered before gets the
 * fresh total if the scan ends within `waitMs`, else its previous total at
 * once with `stale: true` while the scan finishes in the background
 * (`waitMs` of Infinity always waits for the scan).
 */
export async function readSubagentUsage(
  sessionFilePath: string,
  waitMs: number = USAGE_FRESH_WAIT_MS,
): Promise<SubagentUsageReading> {
  // Only the first request after a start waits for this; a chat already scanned in this process needs no persisted offsets.
  if (!lastKnown.has(sessionFilePath)) await ensureLoaded();
  const scan = scanOnce(sessionFilePath);
  const known = lastKnown.get(sessionFilePath);
  if (!known) return { usage: await scan, stale: false };
  // `waitMs` of Infinity: the caller wants the finished total, not the previous one.
  if (!Number.isFinite(waitMs)) return { usage: await scan, stale: false };
  const deadline = Promise.withResolvers<null>();
  const timer = setTimeout(() => deadline.resolve(null), waitMs);
  try {
    const fresh = await Promise.race([scan, deadline.promise]);
    if (fresh) return { usage: fresh, stale: false };
  } catch {
    // The rescan failed; the previous total is still the best answer.
  } finally {
    clearTimeout(timer);
  }
  // Nobody awaits the background scan any more; its failure must not escape.
  scan.catch(() => {});
  return { usage: known, stale: true };
}

/** Test-only: forget every in-memory total, the loaded-store marker and any pending write. */
export function __resetSubagentUsageServiceForTests(): void {
  lastKnown.clear();
  inflight.clear();
  loading = null;
  persistedRevision = -1;
  clearTimeout(persistTimer ?? undefined);
  persistTimer = null;
}

/** Test-only: write the persisted file now. */
export function __flushSubagentUsageStoreForTests(): void {
  flushPersisted();
}

/** Test-only: replace the transcript scan (null restores it), so a test decides when a scan finishes. */
export function __setSubagentUsageScannerForTests(next: UsageScanner | null): void {
  scanner = next ?? ((sessionFilePath) => sumSubagentTranscriptUsageAsync(sessionFilePath));
}
