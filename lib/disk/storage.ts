import * as fs from "node:fs";
import * as path from "node:path";
import { listTrash, trashRoot } from "../guard/trash";
import { currentPressureReason } from "../machines/psi";
import { readArchive } from "./archive";
import { readEngineSweeps, refreshEngineSweeps, type EngineSweeps, type SweepSize } from "./engine-sweeps";
import { readFreeRun } from "./free-run";
import { cacheFolders, projectsOf, type CacheFolder, type Project } from "./projects";
import { readDiskAreas, type DiskArea } from "./status";
import type {
  CacheDisk,
  FreeGroup,
  FreeGroupId,
  FreeItem,
  FreeRun,
  ProjectFolder,
  QuietFolder,
  StorageArchive,
  StorageOverview,
  StoragePart,
  StorageProject,
} from "./storage-types";
import {
  chatFolders,
  currentUsageContext,
  readScan,
  readScanState,
  realOrResolved,
  scannerAvailable,
  startUsageScan,
  type ScanData,
  type ScanNode,
  type UsageContext,
} from "./usage";
import { isProjectFolderName, isWithin } from "./usage-rules";
import type { UsageScanState } from "./usage-types";

/**
 * Settings › Storage, from the newest finished scan: what the disk is used by,
 * what can go without anybody missing it, what has been quiet for a long time,
 * and each project. `buildStorageOverview` is the whole answer as a pure
 * function; `readStorageOverview` gathers its input. Also here: starting a scan
 * (with the engine's sweep previews after it) and the daily scan.
 */

/** Build output of a project quiet this long is offered ticked. */
export const BUILD_QUIET_DAYS = 14;
/** A big folder nobody changed for this long is listed as quiet. */
export const QUIET_DAYS = 30;
const QUIET_MIN_BYTES = 300 * 1024 ** 2;
const MAX_QUIET = 40;
const MAX_PROJECT_FOLDERS = 12;
/** Smaller things are not worth a row. */
const MIN_ITEM_BYTES = 1024 ** 2;
const DAY_MS = 86_400_000;
/** A scan older than this is repeated when the machine is calm … */
const SCAN_DUE_MS = 20 * 3_600_000;
/** … and after this long whatever the machine is doing. */
const SCAN_OVERDUE_MS = 48 * 3_600_000;

export interface OverviewInput {
  scan: ScanData | null;
  context: UsageContext;
  /** The engine's chat folders (lib/disk/usage.ts). */
  chatFolders: string[];
  /** Folders nobody may delete, never listed as quiet: the trash, the server's own. */
  keep: string[];
  disk: DiskArea | null;
  temp: DiskArea | null;
  scanState: UsageScanState;
  unavailable: boolean;
  sweeps: EngineSweeps | null;
  trash: SweepSize;
  run: FreeRun | null;
  /** Space on the disks that package caches are mounted from. */
  cacheSpace: Pick<CacheDisk, "totalBytes" | "usedBytes" | "availableBytes"> | null;
  archive: StorageArchive | null;
  now: number;
}

/** Every entry counted on each folder at or above it, up to `stop`. */
function sumsByFolder(entries: ReadonlyArray<{ path: string; bytes: number }>, stop: string): Map<string, number> {
  const sums = new Map<string, number>();
  for (const entry of entries) {
    for (let folder = entry.path; ; folder = path.dirname(folder)) {
      sums.set(folder, (sums.get(folder) ?? 0) + entry.bytes);
      if (folder === stop || folder === path.dirname(folder)) break;
    }
  }
  return sums;
}

/** The entries that no other entry contains. */
function outermost<T extends { path: string }>(entries: T[]): T[] {
  return entries.filter((entry) => !entries.some((other) => other !== entry && other.path !== entry.path && isWithin(entry.path, other.path)));
}

/** The parts of the bar, adding up to the used bytes of the disk. */
function partsOf(input: OverviewInput, scan: ScanData, projects: Project[], caches: CacheFolder[]): StoragePart[] {
  const { context, disk } = input;
  const local = (folder: string) => (scan.watched[folder] && !scan.watched[folder].mount ? [{ path: folder, bytes: scan.watched[folder].bytes }] : []);
  const chats = outermost(input.chatFolders.flatMap(local));
  const downloads = outermost(caches.filter((cache) => !cache.mount));
  const claimed = sumsByFolder(outermost([...downloads, ...chats, ...local(context.agentDir)]), context.home);
  const builds = projects.flatMap((project) => project.builds);
  const buildSums = sumsByFolder(builds, context.home);

  const sum = (entries: ReadonlyArray<{ bytes: number }>) => entries.reduce((total, entry) => total + entry.bytes, 0);
  const chatsBytes = sum(chats);
  const agentBytes = scan.watched[context.agentDir]?.mount ? 0 : (scan.watched[context.agentDir]?.bytes ?? 0);
  let projectBytes = 0;
  let programBytes = 0;
  const home = scan.roots.find((root) => root.label === "home");
  for (const child of home?.node.children ?? []) {
    if (!child.dir || child.name === "tmp") continue;
    const full = path.join(home!.path, child.name);
    const own = Math.max(0, child.bytes - (claimed.get(full) ?? 0));
    if (isProjectFolderName(child.name)) projectBytes += Math.max(0, own - (buildSums.get(full) ?? 0));
    else programBytes += own;
  }
  const parts: StoragePart[] = [
    { id: "projects", bytes: projectBytes },
    { id: "downloads", bytes: sum(downloads) },
    { id: "build", bytes: sum(builds) },
    { id: "programs", bytes: programBytes },
    { id: "chats", bytes: chatsBytes },
    { id: "cody", bytes: Math.max(0, agentBytes - sum(chats.filter((folder) => isWithin(folder.path, context.agentDir)))) },
  ];
  if (!disk) return [...parts, { id: "other", bytes: 0 }];
  // A scan a few hours old can have measured more than is used now.
  const measured = sum(parts);
  if (measured > disk.usedBytes) for (const part of parts) part.bytes = Math.floor((part.bytes * disk.usedBytes) / measured);
  return [...parts, { id: "other", bytes: Math.max(0, disk.usedBytes - sum(parts)) }];
}

function group(id: FreeGroupId, items: FreeItem[]): FreeGroup {
  items.sort((a, b) => b.bytes - a.bytes);
  return { id, bytes: items.reduce((total, item) => total + item.bytes, 0), count: items.length, items };
}

function groupsOf(input: OverviewInput, projects: Project[], caches: CacheFolder[]): FreeGroup[] {
  const { context, now } = input;
  const downloads = caches
    .filter((cache) => !cache.mount && cache.bytes >= MIN_ITEM_BYTES)
    .map((cache) => ({ path: cache.path, name: cache.rel, rule: cache.rule, bytes: cache.bytes, changedMs: cache.changedMs }));
  const quiet: FreeItem[] = [];
  const recent: FreeItem[] = [];
  for (const project of projects) {
    for (const build of project.builds) {
      if (build.bytes < MIN_ITEM_BYTES) continue;
      const changedMs = Math.max(project.changedMs, build.changedMs);
      const item = { path: build.path, name: path.relative(context.home, build.path), rule: build.rule, bytes: build.bytes, changedMs: build.changedMs };
      (now - changedMs > BUILD_QUIET_DAYS * DAY_MS ? quiet : recent).push(item);
    }
  }
  const whole = (id: FreeGroupId, size: SweepSize | null | undefined): FreeGroup => ({ id, bytes: size?.bytes ?? 0, count: size?.count ?? 0, items: [] });
  return [
    group("downloads", downloads),
    group("build", quiet),
    group("build-recent", recent),
    whole("pictures", input.sweeps?.pictures),
    whole("replay", input.sweeps?.replay),
    whole("trash", input.trash),
  ].filter((entry) => entry.count > 0);
}

/** The biggest folders of the person's own that nothing changed for `QUIET_DAYS`. */
function quietOf(input: OverviewInput, projects: Project[], caches: CacheFolder[]): QuietFolder[] {
  const { context, now } = input;
  const builds = projects.flatMap((project) => project.builds);
  const excluded = new Set([...builds, ...caches].map((entry) => entry.path));
  const buildSums = sumsByFolder(builds, context.home);
  const cacheSums = sumsByFolder(outermost(caches.filter((cache) => !cache.mount)), context.home);
  const keep = [context.agentDir, context.tmpDir, ...input.chatFolders, ...input.keep];
  const before = now - QUIET_DAYS * DAY_MS;
  const found: QuietFolder[] = [];

  const walk = (node: ScanNode, full: string, project: Project) => {
    if (excluded.has(full) || node.name === ".git" || keep.some((folder) => isWithin(full, folder))) return;
    const own = node.bytes - (buildSums.get(full) ?? 0) - (cacheSums.get(full) ?? 0);
    if (own < QUIET_MIN_BYTES) return;
    const changedMs = node.ownChangedMs ?? node.changedMs;
    // A folder around one that must stay is looked into, not listed.
    if (changedMs > 0 && changedMs < before && !keep.some((folder) => isWithin(folder, full))) {
      found.push({ path: full, name: path.relative(context.home, full), project: full === project.path ? null : project.name, bytes: node.bytes, changedMs });
      return;
    }
    for (const child of node.children ?? []) if (child.dir) walk(child, path.join(full, child.name), project);
  };
  for (const project of projects) walk(project.node, project.path, project);
  return found.sort((a, b) => b.bytes - a.bytes).slice(0, MAX_QUIET);
}

function projectRows(input: OverviewInput, projects: Project[], caches: CacheFolder[]): StorageProject[] {
  const builds = projects.flatMap((project) => project.builds);
  const buildPaths = new Set(builds.map((build) => build.path));
  const buildSums = sumsByFolder(builds, input.context.home);
  const cacheSums = sumsByFolder(outermost(caches.filter((cache) => !cache.mount)), input.context.home);
  return projects
    .map((project): StorageProject => {
      const folders: ProjectFolder[] = project.builds
        .filter((build) => build.path !== project.path && build.bytes >= MIN_ITEM_BYTES)
        .map((build) => ({ path: build.path, name: path.relative(project.path, build.path), bytes: build.bytes, changedMs: build.changedMs, kind: "build" as const }));
      for (const child of project.node.children ?? []) {
        const full = path.join(project.path, child.name);
        if (buildPaths.has(full)) continue;
        const history = child.name === ".git";
        const bytes = history ? child.bytes : child.bytes - (buildSums.get(full) ?? 0) - (cacheSums.get(full) ?? 0);
        if (bytes < MIN_ITEM_BYTES) continue;
        folders.push({ path: full, name: child.name, bytes, changedMs: child.ownChangedMs ?? child.changedMs, kind: history ? "history" : "own" });
      }
      return {
        path: project.path,
        name: project.name,
        bytes: project.node.bytes,
        buildBytes: buildSums.get(project.path) ?? 0,
        changedMs: project.changedMs,
        folders: folders.sort((a, b) => b.bytes - a.bytes).slice(0, MAX_PROJECT_FOLDERS),
      };
    })
    .sort((a, b) => b.bytes - a.bytes);
}

export function buildStorageOverview(input: OverviewInput): StorageOverview {
  const { scan } = input;
  const projects = scan ? projectsOf(scan, input.context) : [];
  const caches = scan ? cacheFolders(scan, input.context) : [];
  const mounted = caches.filter((cache) => cache.mount && cache.bytes >= MIN_ITEM_BYTES);
  return {
    disk: input.disk,
    temp: input.temp,
    measuredAt: scan?.finishedAt ?? null,
    complete: scan?.complete ?? false,
    scan: input.scanState,
    ...(input.unavailable ? { unavailable: true } : {}),
    parts: scan ? partsOf(input, scan, projects, caches) : [],
    groups: groupsOf(input, projects, caches),
    quiet: quietOf(input, projects, caches),
    projects: projectRows(input, projects, caches),
    run: input.run,
    cacheDisk:
      input.cacheSpace && mounted.length > 0
        ? {
            ...input.cacheSpace,
            items: group("downloads", mounted.map((cache) => ({ path: cache.path, name: cache.rel, rule: cache.rule, bytes: cache.bytes, changedMs: cache.changedMs }))).items,
          }
        : null,
    archive: input.archive,
    buildQuietDays: BUILD_QUIET_DAYS,
    quietDays: QUIET_DAYS,
  };
}

/** Space on the disks mounted on cache folders, added up once per disk. */
function cacheSpaceOf(caches: CacheFolder[]): OverviewInput["cacheSpace"] {
  const space = { totalBytes: 0, usedBytes: 0, availableBytes: 0 };
  const seen = new Set<number>();
  for (const cache of caches) {
    if (!cache.mount) continue;
    try {
      const device = fs.statSync(cache.path).dev;
      if (seen.has(device)) continue;
      seen.add(device);
      const stats = fs.statfsSync(cache.path);
      space.totalBytes += stats.blocks * stats.bsize;
      space.usedBytes += (stats.blocks - stats.bfree) * stats.bsize;
      space.availableBytes += stats.bavail * stats.bsize;
    } catch {
      // Not mounted any more.
    }
  }
  return seen.size > 0 ? space : null;
}

export async function readStorageOverview(now: number = Date.now()): Promise<StorageOverview> {
  const context = currentUsageContext();
  const scan = readScan();
  const areas = readDiskAreas();
  const disk = areas.find((area) => area.id === "data") ?? null;
  const sweeps = readEngineSweeps();
  // A scan a previous server finished, or one whose previews never ran.
  if (scan && sweeps?.scanFinishedAt !== scan.finishedAt) void refreshEngineSweeps(scan.finishedAt);
  const trash = await listTrash().catch(() => []);
  return buildStorageOverview({
    scan,
    context,
    chatFolders: chatFolders(),
    keep: [realOrResolved(trashRoot()), realOrResolved(process.cwd())],
    disk,
    temp: disk?.sameFilesystemAs ? null : (areas.find((area) => area.id === "tmp") ?? null),
    scanState: readScanState(now),
    unavailable: !scannerAvailable(),
    sweeps,
    trash: { count: trash.length, bytes: trash.reduce((sum, entry) => sum + entry.items.reduce((total, item) => total + item.bytes, 0), 0) },
    run: readFreeRun(),
    cacheSpace: scan ? cacheSpaceOf(cacheFolders(scan, context)) : null,
    archive: readArchive(),
    now,
  });
}

/** Scan now; the engine's sweep previews follow a finished one. */
export function startStorageScan(): "started" | "running" | "unavailable" {
  return startUsageScan(currentUsageContext(), () => {
    const scan = readScan();
    if (scan) void refreshEngineSweeps(scan.finishedAt);
  });
}

/** Scan once a day while the machine is calm, and after two days either way. */
export function scanDue(lastFinishedAt: number | null, now: number, pressure: string | null): boolean {
  const age = lastFinishedAt === null ? Infinity : now - lastFinishedAt;
  return age >= SCAN_OVERDUE_MS || (age >= SCAN_DUE_MS && pressure === null);
}

export function startDailyScan(now: number = Date.now()): void {
  if (scanDue(readScan()?.finishedAt ?? null, now, currentPressureReason())) startStorageScan();
}
