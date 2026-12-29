import { runDiskJanitor, type JanitorReport, type JanitorTrigger } from "../disk/janitor";
import type { DiskAreaId } from "../disk/status";
import { startDailyScan } from "../disk/storage";
import { pruneUsageCache } from "../disk/usage";
import { formatBytes } from "../format-bytes";
import { pruneHandoffFiles } from "../handoff/store";
import { pruneJobLogFiles } from "../statistics/joblog";
import { statisticsDir } from "../statistics/paths";
import { pruneEmbedChats } from "../embed-chats-store";
import { sessionExists } from "../threads/messages";
import { settlePendingSwitches } from "../threads/switch";
import { pruneThreads } from "../threads/store";
import { refreshBackupMetadata } from "../backup/manifest";
import { pruneAcpTraces } from "./acp-trace";
import { pruneEngineTranscripts } from "./engine-transcript-cache";
import { checkEngineDbIfDue, watchEngineCrashesForDbCheck } from "../omp/engine-db";
import { sweepOmpTempFiles } from "../omp/temp-files";
import { pruneWaitingMessages } from "../run-recovery/waiting-messages";
import { pruneQuotaHistory } from "../usage/quota-history";
import { pruneAuditLog } from "../guard/audit";
import { pruneTrash } from "../guard/trash";

/**
 * Long-running cleanup the server does on its own, so an install never
 * depends on a host cron or a user script to stop leftovers piling up.
 * Runs shortly after boot (never on the startup path itself) and then every
 * hour; every timer is unref'd so it never keeps the process alive.
 *
 * Each pass is the disk janitor (lib/disk/janitor.ts: chat scratch dirs, the
 * flat sweep of the temp dir, undo snapshots, the disk budget) followed by
 * omp's own temp leftovers (browser screenshots, helper stderr dirs — see
 * lib/omp/temp-files.ts). The omp sweep runs whichever engine is active: the
 * files exist only if omp ran, and a switch away from omp must not strand the
 * ones it already left. It stays beside the janitor because it needs nothing
 * from /proc, so it still works where the janitor cannot tell what is in use.
 */
const FIRST_RUN_DELAY_MS = 60_000;
const INTERVAL_MS = 60 * 60 * 1000;

/** What one pass runs. A test passes stand-ins, so it never sweeps a real temp dir. */
export interface HousekeepingJobs {
  janitor: (trigger: JanitorTrigger) => Promise<JanitorReport>;
  ompTemp: () => Promise<{ removed: number; bytes: number }>;
  /** Health check (and safe repair) of omp's own database; does nothing until six hours have passed since the last one. */
  engineDb?: () => Promise<void>;
  /** Measures the disk for Settings › Storage; does nothing until the last scan is old enough. */
  storageScan?: () => void;
  /** Removes handoff transcripts (lib/handoff) older than 14 days. */
  handoffs?: () => Promise<{ removed: number; bytes: number }>;
  /** Removes ACP update traces (CODY_ACP_TRACE) older than 3 days. */
  acpTraces?: () => Promise<{ removed: number; bytes: number }>;
  /** Removes saved engine chat transcripts (lib/harness/engine-transcript-cache) untouched for 30 days. */
  engineTranscripts?: () => Promise<{ removed: number; bytes: number }>;
  /** Finishes or drops unsettled engine switches, and forgets chats-that-moved-between-engines (lib/threads) whose every session is gone. Returns how many. */
  threads?: () => Promise<number>;
  /** Forgets embedded-chat records (lib/embed-chats-store) of sessions that are gone. Returns how many. */
  embedChats?: () => Promise<number>;
  /** Removes Statistics usage logs (background jobs and ACP-engine chat turns) whose month is past retention. Returns how many. */
  statisticsLogs?: () => Promise<number>;
  /** Empties the delete guard's trash (lib/guard/trash.ts): older than 3 days, over 20 GB, or while the disk is under 10% free, oldest first. */
  guardTrash?: () => Promise<{ removed: number; bytes: number }>;
  /** Trims the delete guard's audit log (lib/guard/audit.ts) to 30 days / 20 MB. Returns the lines removed. */
  guardAudit?: () => Promise<number>;
  /** Tags the cache folders for backup tools and rewrites the backup manifest (lib/backup). Also runs once at boot, before the first delayed pass. */
  backupMetadata?: () => void;
}

const DEFAULT_JOBS: HousekeepingJobs = {
  janitor: (trigger) => {
    pruneUsageCache();
    pruneQuotaHistory();
    pruneWaitingMessages();
    return runDiskJanitor({ trigger });
  },
  ompTemp: () => sweepOmpTempFiles(),
  engineDb: () => checkEngineDbIfDue(),
  storageScan: () => startDailyScan(),
  handoffs: () => pruneHandoffFiles(),
  acpTraces: async () => pruneAcpTraces(),
  engineTranscripts: () => pruneEngineTranscripts(),
  threads: async () => (await settlePendingSwitches()) + (await pruneThreads(sessionExists)),
  embedChats: () => pruneEmbedChats(sessionExists),
  statisticsLogs: async () => pruneJobLogFiles(statisticsDir(), new Date().toISOString().slice(0, 10)).length,
  guardTrash: () => pruneTrash(),
  guardAudit: async () => pruneAuditLog().removedLines,
  backupMetadata: () => void refreshBackupMetadata(),
};

const AREA_LABELS: Record<DiskAreaId, string> = { tmp: "temp disk", data: "data disk" };

function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** One plain line: what went, how much, and how the disks moved. */
function describeRun(report: JanitorReport): string {
  const kinds = { scratch: 0, temp: 0, snapshots: 0, downloads: 0, builds: 0 };
  for (const removal of report.removed) {
    if (removal.reason === "checkpoint") kinds.snapshots += 1;
    else if (removal.reason === "download-idle") kinds.downloads += 1;
    else if (removal.reason === "build-idle") kinds.builds += 1;
    else if (removal.reason.startsWith("scratch")) kinds.scratch += 1;
    else kinds.temp += 1;
  }
  const parts = [
    kinds.scratch > 0 ? count(kinds.scratch, "chat scratch folder", "chat scratch folders") : "",
    kinds.temp > 0 ? count(kinds.temp, "old temp file or folder", "old temp files and folders") : "",
    kinds.snapshots > 0 ? count(kinds.snapshots, "old undo-snapshot store", "old undo-snapshot stores") : "",
    kinds.downloads > 0 ? count(kinds.downloads, "unused download cache", "unused download caches") : "",
    kinds.builds > 0 ? count(kinds.builds, "old build folder", "old build folders") : "",
  ].filter(Boolean);
  const moved: string[] = [];
  for (const after of report.areasAfter) {
    const before = report.areasBefore.find((area) => area.id === after.id);
    if (!before) continue;
    const from = Math.round((before.usedBytes / before.totalBytes) * 100);
    const to = Math.round((after.usedBytes / after.totalBytes) * 100);
    if (from !== to) moved.push(`${AREA_LABELS[after.id]} ${from}% → ${to}% used`);
  }
  const problems = report.errors.length > 0 ? `; ${count(report.errors.length, "problem", "problems")} (see Settings › System)` : "";
  return `${report.trigger} pass removed ${count(report.removed.length, "item", "items")}, ${formatBytes(report.freedBytes)} (${parts.join(", ")})${moved.length > 0 ? `; ${moved.join(", ")}` : ""}${problems}`;
}

/** One pass. Never rejects: it runs from a timer, where a rejection would take the server down. */
async function runOnce(trigger: JanitorTrigger, jobs: HousekeepingJobs): Promise<void> {
  try {
    const report = await jobs.janitor(trigger);
    if (report.removed.length > 0) console.log(`[Cody] disk janitor: ${describeRun(report)}`);
  } catch (error) {
    console.warn(`[Cody] disk janitor failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const { removed, bytes } = await jobs.ompTemp();
    if (removed > 0) {
      console.log(`[Cody] housekeeping: removed ${removed} old engine temp file(s), ${(bytes / 1_048_576).toFixed(1)} MB`);
    }
  } catch (error) {
    console.warn(`[Cody] housekeeping failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const pruned = await jobs.handoffs?.();
    if (pruned && pruned.removed > 0) {
      console.log(`[Cody] housekeeping: removed ${pruned.removed} old chat handoff file(s), ${(pruned.bytes / 1_048_576).toFixed(1)} MB`);
    }
  } catch (error) {
    console.warn(`[Cody] handoff cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const pruned = await jobs.acpTraces?.();
    if (pruned && pruned.removed > 0) console.log(`[Cody] housekeeping: removed ${pruned.removed} old ACP trace file(s)`);
  } catch (error) {
    console.warn(`[Cody] ACP trace cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const pruned = await jobs.engineTranscripts?.();
    if (pruned && pruned.removed > 0) console.log(`[Cody] housekeeping: removed ${pruned.removed} old saved engine transcript(s)`);
  } catch (error) {
    console.warn(`[Cody] engine transcript cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const dropped = await jobs.threads?.();
    if (dropped) console.log(`[Cody] housekeeping: forgot ${dropped} engine-switch record(s) of deleted chats`);
  } catch (error) {
    console.warn(`[Cody] engine-switch record cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const dropped = await jobs.embedChats?.();
    if (dropped) console.log(`[Cody] housekeeping: forgot ${dropped} embedded-chat record(s) of deleted chats`);
  } catch (error) {
    console.warn(`[Cody] embedded-chat record cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const removed = await jobs.statisticsLogs?.();
    if (removed) console.log(`[Cody] housekeeping: removed ${removed} old Statistics usage log(s)`);
  } catch (error) {
    console.warn(`[Cody] Statistics log cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const pruned = await jobs.guardTrash?.();
    if (pruned && pruned.removed > 0) console.log(`[Cody] housekeeping: emptied ${pruned.removed} item(s) from the delete trash, ${formatBytes(pruned.bytes)}`);
  } catch (error) {
    console.warn(`[Cody] delete trash cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const removed = await jobs.guardAudit?.();
    if (removed) console.log(`[Cody] housekeeping: trimmed ${removed} old line(s) from the delete audit log`);
  } catch (error) {
    console.warn(`[Cody] delete audit log cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await jobs.engineDb?.();
  } catch (error) {
    console.warn(`[Cody] engine database check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    jobs.storageScan?.();
  } catch (error) {
    console.warn(`[Cody] disk scan could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
  runBackupMetadata(jobs);
}

/** Never throws: runs at boot and from the timer. */
function runBackupMetadata(jobs: HousekeepingJobs): void {
  try {
    jobs.backupMetadata?.();
  } catch (error) {
    console.warn(`[Cody] backup manifest failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

let started: { first: ReturnType<typeof setTimeout>; every: ReturnType<typeof setInterval> } | null = null;

export function startEngineHousekeeping(jobs: HousekeepingJobs = DEFAULT_JOBS): void {
  if (started) return;
  runBackupMetadata(jobs);
  const first = setTimeout(() => void runOnce("boot", jobs), FIRST_RUN_DELAY_MS);
  const every = setInterval(() => void runOnce("hourly", jobs), INTERVAL_MS);
  first.unref?.();
  every.unref?.();
  started = { first, every };
  if (jobs === DEFAULT_JOBS) watchEngineCrashesForDbCheck();
}

export function stopEngineHousekeeping(): void {
  if (!started) return;
  clearTimeout(started.first);
  clearInterval(started.every);
  started = null;
}
