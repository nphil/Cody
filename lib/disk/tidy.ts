import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "../type-guards";
import type { JanitorRemoval } from "./janitor";
import { PathMentions } from "./mentions";
import { cacheFolders, projectsOf, type CacheFolder } from "./projects";
import type { DiskSettings } from "./settings";
import type { DiskLevel } from "./status";
import {
  clearUsageItem,
  defaultClearDeps,
  forgetFromCache,
  freshMentions,
  readScan,
  type ClearDeps,
  type ClearPlan,
  type ScanData,
  type UsageContext,
} from "./usage";
import { findUv, uvCache, type UvResult } from "./uv";

/**
 * What the janitor does about downloads and build output on its own, from the
 * newest scan and through the same live checks as a person's clean-up:
 *
 * - package caches nothing changed for `downloadsIdleDays`;
 * - compiled build output of projects whose own files and build output nothing
 *   changed for `buildIdleDays` (never installed dependencies or environments);
 * - `uv cache prune` weekly, or daily while the disk is low;
 * - a cache disk of its own more than 85% full: prune uv, then clear whole
 *   caches, longest unused first, until it is under 60%.
 *
 * A setting of 0 switches its half off. Nothing an engine or MCP configuration
 * file names is ever touched.
 */

const DAY_MS = 86_400_000;
/** An older scan says too little about what is idle now. */
const SCAN_MAX_AGE_MS = 3 * DAY_MS;
const PRUNE_EVERY_MS = 7 * DAY_MS;
const PRUNE_LOW_EVERY_MS = DAY_MS;
const CACHE_DISK_FULL = 0.85;
const CACHE_DISK_ENOUGH = 0.6;
const CONFIG_FILES = ["mcp.json", "cody-on-demand-mcp.json", "config.yml"];
const UV_UNITS: Record<string, number> = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };

export interface TidyEnvironment {
  clear: ClearDeps;
  scan: () => ScanData | null;
  /** `uv cache prune` on uv's cache; null without uv or without a cache. */
  prune: (() => Promise<UvResult>) | null;
  /** Size and use of the disk `folder` is on; null when unknown. */
  diskSpace: (folder: string) => { totalBytes: number; usedBytes: number } | null;
}

export function defaultTidyEnvironment(): TidyEnvironment {
  const clear = defaultClearDeps();
  const uv = findUv(clear.context.home);
  const cacheDir = path.join(clear.context.home, ".cache/uv");
  return {
    clear,
    scan: readScan,
    prune: uv && fs.existsSync(cacheDir) ? () => uvCache(uv, "prune", cacheDir) : null,
    diskSpace: (folder) => {
      try {
        const stats = fs.statfsSync(folder);
        return { totalBytes: stats.blocks * stats.bsize, usedBytes: (stats.blocks - stats.bavail) * stats.bsize };
      } catch {
        return null;
      }
    },
  };
}

export interface TidyRun {
  now: number;
  dryRun: boolean;
  /** Stop starting new work after this time (real clock). */
  deadline: number;
  settings: Pick<DiskSettings, "downloadsIdleDays" | "buildIdleDays">;
  /** How full the data disk is. */
  diskLevel: DiskLevel | null;
  env: TidyEnvironment;
  removed: (removal: JanitorRemoval) => void;
  error: (message: string) => void;
}

/** What a configuration file names, so it is never taken from under it. */
function configuredPaths(context: UsageContext): PathMentions {
  const named = new PathMentions([{ path: context.home, spellings: ["~", "$HOME", "${HOME}"] }, { path: context.tmpDir }], [], { depth: 32 });
  for (const file of CONFIG_FILES) {
    try {
      named.addText(fs.readFileSync(path.join(context.agentDir, file), "utf8"));
    } catch {
      // Not configured.
    }
  }
  return named;
}

/** When uv was last pruned; kept in the agent folder. */
function readPrunedAt(file: string): number | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return isRecord(parsed) && typeof parsed.prunedAt === "number" ? parsed.prunedAt : null;
  } catch {
    return null;
  }
}

/** `Removed 1234 files (5.6GiB)`, as uv reports it. */
function prunedBytes(output: string): number {
  const match = /Removed \d+ files? \(([\d.]+)\s*([KMGT]iB|B)\)/.exec(output);
  return match ? Math.round(Number(match[1]) * UV_UNITS[match[2]]) : 0;
}

async function pruneUv(run: TidyRun): Promise<void> {
  const { env } = run;
  if (!env.prune || run.dryRun) return;
  const stateFile = path.join(env.clear.context.agentDir, "cody-disk-tidy.json");
  fs.writeFileSync(stateFile, JSON.stringify({ prunedAt: run.now }), { mode: 0o600 });
  const result = await env.prune();
  if (!result.ok) {
    run.error(`uv cache prune: ${result.output.trim().split("\n").pop() ?? "failed"}`);
    return;
  }
  const bytes = prunedBytes(result.output);
  if (bytes === 0) return;
  const cacheDir = path.join(env.clear.context.home, ".cache/uv");
  forgetFromCache(cacheDir, bytes, false);
  run.removed({ path: cacheDir, bytes, reason: "download-idle" });
}

export async function tidyStorage(run: TidyRun): Promise<void> {
  const { env, now, settings } = run;
  const { context } = env.clear;
  const scan = env.scan();
  const fresh = scan !== null && scan.finishedAt !== null && now - scan.finishedAt <= SCAN_MAX_AGE_MS ? scan : null;
  const caches = fresh ? cacheFolders(fresh, context) : [];
  const named = configuredPaths(context);
  const mentions = freshMentions(env.clear);

  /** Clear one folder; `idleBefore` also requires that nothing in it changed since. Bytes freed. */
  const clear = async (target: string, reason: "download-idle" | "build-idle", idleBefore: number | null): Promise<number> => {
    if (named.has(target) || Date.now() > run.deadline) return 0;
    const accept = idleBefore === null ? undefined : (plan: ClearPlan) => plan.newestMs < idleBefore;
    const outcome = await clearUsageItem(target, env.clear, { mentions, accept, dryRun: run.dryRun });
    const bytes = outcome.refused ? 0 : outcome.freedBytes;
    if (bytes > 0) run.removed({ path: target, bytes, reason });
    return bytes;
  };

  if (settings.downloadsIdleDays > 0) {
    const stateFile = path.join(context.agentDir, "cody-disk-tidy.json");
    const prunedAt = readPrunedAt(stateFile);
    const low = run.diskLevel === "low" || run.diskLevel === "critical";
    const due = prunedAt === null || now - prunedAt >= (low ? PRUNE_LOW_EVERY_MS : PRUNE_EVERY_MS);
    const full = (cache: CacheFolder) => {
      const space = env.diskSpace(cache.path);
      return space !== null && space.totalBytes > 0 && space.usedBytes / space.totalBytes > CACHE_DISK_FULL;
    };
    const mounted = caches.filter((cache) => cache.mount);
    if (due || mounted.some(full)) await pruneUv(run);

    const cutoff = now - settings.downloadsIdleDays * DAY_MS;
    // Clearing a cache on a disk of its own gives the data disk nothing back: only fullness empties those.
    for (const cache of caches) {
      if (!cache.mount && cache.changedMs < cutoff) await clear(cache.path, "download-idle", cutoff);
    }

    for (const cache of mounted.filter(full).sort((a, b) => a.changedMs - b.changedMs)) {
      const space = env.diskSpace(cache.path);
      if (!space || space.usedBytes / space.totalBytes < CACHE_DISK_ENOUGH) continue;
      await clear(cache.path, "download-idle", null);
    }
  }

  if (settings.buildIdleDays > 0 && fresh) {
    const cutoff = now - settings.buildIdleDays * DAY_MS;
    for (const project of projectsOf(fresh, context)) {
      if (project.changedMs >= cutoff || project.builds.some((build) => build.changedMs >= cutoff)) continue;
      for (const build of project.builds) {
        if (build.compiled) await clear(build.path, "build-idle", cutoff);
      }
    }
  }
}
