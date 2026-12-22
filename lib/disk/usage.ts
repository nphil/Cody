import { execFile, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkpointStoreDir } from "../checkpoints";
import { readEnv } from "../env";
import { getAgentDir, getBlobsDir, getSessionsDir } from "../omp/paths";
import { asNumber, isRecord } from "../type-guards";
import { readLiveSessions, type LiveSessions } from "./live-sessions";
import { ARGV_IS_TEXT_ENV, PathMentions, scanProcessUsage } from "./mentions";
import { HOME_CACHES, isWithin, labelFor, MARKER_FILES, PROGRAM_FOLDERS, PROJECT_MARKERS, REBUILD_RULES } from "./usage-rules";
import type { ClearRefusal, UsageKind, UsageScanState } from "./usage-types";
import { findUv, uvCache } from "./uv";
import { lowPriorityCommand, removeTree } from "./walk";

/**
 * The disk scan and the checked delete behind Settings > Storage.
 *
 * - The scan (bin/cody-disk-usage.mjs) runs as a low-priority process of its
 *   own, one at a time. It writes progress to
 *   `cody-disk-usage-data.partial.json` every few seconds and the finished
 *   result to `cody-disk-usage-data.json` (0600, atomic, in the agent dir). A
 *   scan a previous server started is still seen as running while its progress
 *   file keeps being rewritten.
 * - Nothing is deleted on the strength of the cached result. `clearUsageItem`
 *   asks the live disk again: the path must be a real folder (never a link, no
 *   link in its path), inside the home or temp folder (never the engine's own
 *   folder, never one of those roots, never a folder that contains the engine
 *   or this server's working directory), recognised by the SAME rules as the
 *   scan against marker files read now, not in use by a running process or a
 *   running chat's folder, and quiet (2 minutes for a package cache, 15 for
 *   build output). Anything uncertain refuses with a reason.
 * - Deletion is `rm -rf` as its own low-priority process with the path as ONE
 *   argument (`removeTree`); no path is ever put into a shell string. uv's cache
 *   goes through `uv cache clean`, which waits for running uv processes. A
 *   folder with a disk mounted on it is emptied, not removed.
 * - Every delete runs under one lock (`withDiskLock`).
 */

const SCAN_DEADLINE_MS = 45 * 60_000;
/** A scan whose progress file was rewritten this recently is still running. */
const FRESH_PARTIAL_MS = 20_000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const RESULT_KEEP_MS = 30 * 24 * 3_600_000;
const PARTIAL_KEEP_MS = 24 * 3_600_000;
const MEASURE_TIMEOUT_MS = 30 * 60_000;
/** Entries kept per folder, by how deep it is below a scanned root. */
const LEVELS = [200, 24, 12, 8];
const MIN_NODE_BYTES = 4 * 1024 * 1024;
const MAX_CANDIDATES = 1_500;
/** Build output with anything changed this recently is in use, whatever the process table says. */
export const RECENT_CHANGE_MS = 15 * 60_000;
/** The same for package caches: a package manager writes while it works, so two quiet minutes mean it is done. */
export const CACHE_QUIET_MS = 2 * 60_000;
/** A look at the process table is taken again once it is this old. */
const MENTIONS_MAX_AGE_MS = 60_000;

/** The folders a path is judged against, symlinks resolved. */
export interface UsageContext {
  home: string;
  agentDir: string;
  tmpDir: string;
}

function scanFile(suffix: string): string {
  return path.join(getAgentDir(), `cody-disk-usage-data${suffix}`);
}

export function usageFiles(): { result: string; partial: string } {
  return { result: scanFile(".json"), partial: scanFile(".partial.json") };
}

function scannerPath(): string {
  const packageDir = readEnv("PACKAGE_DIR") ?? path.resolve(import.meta.dirname, "../..");
  return path.join(packageDir, "bin", "cody-disk-usage.mjs");
}

/** The scanner is told which folders to look at; a delete running beside it must not take that for a use of them. */
const scannerEnv = (): NodeJS.ProcessEnv => ({ ...process.env, [ARGV_IS_TEXT_ENV]: "1" });

export function scannerAvailable(): boolean {
  return fs.existsSync(scannerPath());
}

export function realOrResolved(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function deviceOf(target: string): number | null {
  try {
    return fs.statSync(target).dev;
  } catch {
    return null;
  }
}

export function currentUsageContext(): UsageContext {
  return { home: realOrResolved(os.homedir()), agentDir: realOrResolved(getAgentDir()), tmpDir: realOrResolved(os.tmpdir()) };
}

/** What a scan walks: the agent dir and, when on the same file system, the home folder. A folder inside another is not walked twice. */
export function usageRoots(context: UsageContext): Array<{ path: string; label: "agent" | "home" }> {
  const roots: Array<{ path: string; label: "agent" | "home" }> = [{ path: context.agentDir, label: "agent" }];
  if (deviceOf(context.home) === deviceOf(context.agentDir)) roots.push({ path: context.home, label: "home" });
  return roots.filter((root) => !roots.some((other) => other !== root && other.path !== root.path && isWithin(root.path, other.path)));
}

/** Where the engine keeps chats: transcripts, images and undo snapshots. */
export function chatFolders(): string[] {
  return [getSessionsDir(), getBlobsDir(), checkpointStoreDir()].map(realOrResolved);
}

// ---------- the finished scan ----------

export interface ScanNode {
  name: string;
  bytes: number;
  changedMs: number;
  /** Folders only: `changedMs` without build output and `.git`. */
  ownChangedMs?: number;
  dir: boolean;
  children?: ScanNode[];
}

export interface ScanCandidate {
  path: string;
  bytes: number;
  changedMs: number;
  marks: string[];
  parentMarks: string[];
}

export interface WatchedFolder {
  bytes: number;
  changedMs: number;
  /** Another disk is mounted here. */
  mount?: boolean;
}

export interface ScanData {
  version: 2;
  startedAt: number;
  finishedAt: number;
  complete: boolean;
  roots: Array<{ path: string; label: "agent" | "home"; node: ScanNode }>;
  candidates: ScanCandidate[];
  /** By path: the package caches, the engine's folder and its chat folders. */
  watched: Record<string, WatchedFolder>;
}

function readJsonFile(file: string): unknown {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function mtimeOf(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** The newest finished scan, or null. Written only by our scanner, so only its shape is checked. */
export function readScan(): ScanData | null {
  const raw = readJsonFile(usageFiles().result);
  if (!isRecord(raw) || raw.version !== 2 || typeof raw.finishedAt !== "number") return null;
  if (!Array.isArray(raw.roots) || !Array.isArray(raw.candidates) || !isRecord(raw.watched)) return null;
  return raw as unknown as ScanData;
}

// ---------- scan control ----------

interface RunningScan {
  child: ChildProcess;
  startedAt: number;
}

declare global {
  var __codyDiskUsageScan: RunningScan | undefined;
  var __codyDiskDeleteLock: Promise<unknown> | undefined;
}

function ownScan(): RunningScan | null {
  const scan = globalThis.__codyDiskUsageScan;
  return scan && scan.child.exitCode === null && scan.child.signalCode === null ? scan : null;
}

/** A scan is running: ours, or one a previous server started. */
export function scanRunning(now: number = Date.now()): boolean {
  if (ownScan()) return true;
  const touched = mtimeOf(usageFiles().partial);
  return touched !== null && now - touched < FRESH_PARTIAL_MS;
}

export function readScanState(now: number = Date.now()): UsageScanState {
  if (!scanRunning(now)) return { running: false, volume: null, startedAt: null, entries: 0, scannedBytes: 0 };
  const partial = readJsonFile(usageFiles().partial);
  const record = isRecord(partial) ? partial : {};
  return {
    running: true,
    volume: "data",
    startedAt: ownScan()?.startedAt ?? asNumber(record.startedAt) ?? null,
    entries: asNumber(record.entries) ?? 0,
    scannedBytes: asNumber(record.scannedBytes) ?? 0,
  };
}

/** What the scanner is asked to walk and recognise. */
export function scanSpec(context: UsageContext) {
  return {
    volume: "data",
    roots: usageRoots(context),
    markers: MARKER_FILES,
    rules: REBUILD_RULES,
    projectMarkers: PROJECT_MARKERS,
    programFolders: [...PROGRAM_FOLDERS, "tmp"],
    watch: [...HOME_CACHES.map((cache) => path.join(context.home, cache.rel)), context.agentDir, ...chatFolders()],
    levels: LEVELS,
    minBytes: MIN_NODE_BYTES,
    maxCandidates: MAX_CANDIDATES,
    deadlineMs: SCAN_DEADLINE_MS,
  };
}

/** Start a scan unless one is running. `onDone` runs after a scan that finished. Never throws. */
export function startUsageScan(context: UsageContext = currentUsageContext(), onDone?: () => void): "started" | "running" | "unavailable" {
  if (scanRunning()) return "running";
  const script = scannerPath();
  if (!fs.existsSync(script)) return "unavailable";
  pruneUsageCache();
  const files = usageFiles();
  try {
    fs.mkdirSync(path.dirname(files.result), { recursive: true });
    fs.rmSync(files.partial, { force: true });
  } catch {
    return "unavailable";
  }
  const command = lowPriorityCommand(process.execPath, [script, "scan", "--spec", JSON.stringify(scanSpec(context)), "--out", files.result, "--partial", files.partial]);
  const child = spawn(command.command, command.args, { stdio: "ignore", env: scannerEnv() });
  const startedAt = Date.now();
  const timer = setTimeout(() => child.kill("SIGKILL"), SCAN_DEADLINE_MS + 120_000);
  timer.unref();
  child.once("error", () => clearTimeout(timer));
  child.once("exit", (code) => {
    clearTimeout(timer);
    if (code === 0) onDone?.();
  });
  child.unref();
  globalThis.__codyDiskUsageScan = { child, startedAt };
  return "started";
}

/** Delete scan files nobody will read: progress files of a dead scan, anything else older than 30 days. */
export function pruneUsageCache(now: number = Date.now()): void {
  try {
    const running = scanRunning(now);
    const dir = getAgentDir();
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith("cody-disk-usage-")) continue;
      const file = path.join(dir, name);
      const age = now - (mtimeOf(file) ?? now);
      const stale = name.endsWith(".partial.json") ? !running && age > FRESH_PARTIAL_MS * 3 : name.endsWith(".tmp") ? age > PARTIAL_KEEP_MS : age > RESULT_KEEP_MS;
      if (stale) fs.rmSync(file, { force: true });
    }
  } catch {
    // No agent dir yet, or a file that would not go: the next hourly pass tries again.
  }
}

// ---------- clearing ----------

export interface Measured {
  bytes: number;
  entries: number;
  files: number;
  newestMs: number;
  changedMs: number;
  complete: boolean;
  crossedDevice: boolean;
  missing?: boolean;
}

export interface ClearDeps {
  context: UsageContext;
  liveSessions: () => LiveSessions | null;
  /** The process table's view of the paths under home and temp; null when it cannot be trusted. */
  processes: (context: UsageContext) => Promise<PathMentions | null>;
  measure: (target: string) => Promise<Measured | null>;
  remove: (target: string) => Promise<void>;
  /** Another disk is mounted at `dir`: it is emptied, never removed. */
  isMountPoint: (dir: string) => boolean;
  /** `uv cache clean` on a cache folder; null without a uv binary. False when it did not clear it. */
  uvClean: ((cacheDir: string) => Promise<boolean>) | null;
  now: () => number;
}

export async function measureWithScanner(target: string): Promise<Measured | null> {
  const script = scannerPath();
  if (!fs.existsSync(script)) return null;
  const command = lowPriorityCommand(process.execPath, [script, "measure", target]);
  const { promise, resolve } = Promise.withResolvers<Measured | null>();
  execFile(command.command, command.args, { timeout: MEASURE_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, encoding: "utf8", env: scannerEnv() }, (error, stdout) => {
    if (error) return resolve(null);
    try {
      const parsed: unknown = JSON.parse(stdout.trim().split("\n").pop() ?? "");
      if (!isRecord(parsed)) return resolve(null);
      resolve({
        bytes: asNumber(parsed.bytes) ?? 0,
        entries: asNumber(parsed.entries) ?? 0,
        files: asNumber(parsed.files) ?? 0,
        newestMs: asNumber(parsed.newestMs) ?? 0,
        changedMs: asNumber(parsed.changedMs) ?? 0,
        complete: parsed.complete === true,
        crossedDevice: parsed.crossedDevice === true,
        ...(parsed.missing === true ? { missing: true } : {}),
      });
    } catch {
      resolve(null);
    }
  });
  return promise;
}

/** A cache variable that names a cache folder (UV_CACHE_DIR, npm_config_cache …) configures it; it is not a process using it. */
async function processMentions(context: UsageContext): Promise<PathMentions | null> {
  const mentions = new PathMentions([{ path: context.home }, { path: context.tmpDir }]);
  const ignoreEnvValues = new Set(HOME_CACHES.map((cache) => path.join(context.home, cache.rel)));
  return (await scanProcessUsage(mentions, { ignoreEnvValues })) ? mentions : null;
}

function isMountPoint(dir: string): boolean {
  const own = deviceOf(dir);
  const parent = deviceOf(path.dirname(dir));
  return own !== null && parent !== null && own !== parent;
}

export function defaultClearDeps(): ClearDeps {
  const context = currentUsageContext();
  const uv = findUv(context.home);
  return {
    context,
    liveSessions: readLiveSessions,
    processes: processMentions,
    measure: measureWithScanner,
    remove: removeTree,
    isMountPoint,
    uvClean: uv ? async (cacheDir) => (await uvCache(uv, "clean", cacheDir)).ok : null,
    now: Date.now,
  };
}

/** One look at the process table serves many deletes, and is taken again once it is a minute old. */
export function freshMentions(deps: ClearDeps): () => Promise<PathMentions | null> {
  let taken = 0;
  let pending: Promise<PathMentions | null> | null = null;
  return () => {
    if (!pending || deps.now() - taken > MENTIONS_MAX_AGE_MS) {
      taken = deps.now();
      pending = deps.processes(deps.context);
    }
    return pending;
  };
}

/** PathMentions keeps four segments per root; a deeper folder is judged by its four-segment ancestor, which can only err towards "in use". */
function isMentioned(mentions: PathMentions, context: UsageContext, target: string): boolean {
  for (const root of [context.home, context.tmpDir]) {
    if (target === root || !isWithin(target, root)) continue;
    const segments = path.relative(root, target).split(path.sep);
    if (mentions.has(`${root}/${segments.slice(0, 4).join("/")}`)) return true;
  }
  return false;
}

export function marksIn(dir: string): string[] | null {
  try {
    return fs.readdirSync(dir).filter((name) => MARKER_FILES.includes(name));
  } catch {
    return null;
  }
}

export interface ClearPlan {
  path: string;
  kind: UsageKind;
  rule: string;
  bytes: number;
  entries: number;
  changedMs: number;
  newestMs: number;
  /** Another disk is mounted here. */
  mount: boolean;
}

export interface ClearOutcome {
  /** Absent when refused before it was measured. */
  plan?: ClearPlan;
  freedBytes: number;
  cleared: boolean;
  refused?: ClearRefusal;
}

type Checked = { real: string; plan: ClearPlan } | { refused: ClearRefusal };

const refuse = (code: ClearRefusal["code"], detail?: ClearRefusal["detail"]): { refused: ClearRefusal } => ({ refused: detail === undefined ? { code } : { code, detail } });

/** Every live check, in the order that is cheapest first. Nothing is changed. */
export async function checkClearable(target: unknown, deps: ClearDeps, mentions: () => Promise<PathMentions | null>): Promise<Checked> {
  const { context } = deps;
  if (typeof target !== "string" || target === "" || target.includes("\0") || !path.isAbsolute(target) || path.resolve(target) !== target) return refuse("outside");

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return refuse("missing");
  }
  if (stat.isSymbolicLink()) return refuse("symlink");
  if (!stat.isDirectory()) return refuse("not-recognised");

  let real: string;
  try {
    real = path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
  } catch {
    return refuse("missing");
  }
  if (real !== target) return refuse("symlink");

  const inHome = isWithin(real, context.home) && real !== context.home;
  const inTmp = isWithin(real, context.tmpDir) && real !== context.tmpDir;
  if (!inHome && !inTmp) return refuse("outside");
  if (isWithin(real, context.agentDir) || isWithin(context.agentDir, real) || isWithin(context.home, real) || isWithin(context.tmpDir, real)) return refuse("outside");
  if (real.split(path.sep).includes(".git")) return refuse("not-recognised");
  if (isWithin(realOrResolved(process.cwd()), real)) return refuse("in-use", "server");

  const parentMarks = marksIn(path.dirname(real));
  const ownMarks = marksIn(real);
  if (parentMarks === null || ownMarks === null) return refuse("unmeasurable");
  const label = labelFor({ path: real, parentMarks, ownMarks }, context);
  if (!label || label.kind === "program") return refuse("not-recognised");

  const live = deps.liveSessions();
  if (live === null) return refuse("process-table");
  for (const cwd of live.cwds) {
    if (isWithin(cwd, real)) return refuse("chat-cwd");
  }
  const used = await mentions();
  if (used === null) return refuse("process-table");
  if (isMentioned(used, context, real)) return refuse("in-use");

  const measured = await deps.measure(real);
  if (!measured) return refuse("unmeasurable");
  if (measured.missing) return refuse("missing");
  if (!measured.complete) return refuse("unmeasurable");
  if (measured.crossedDevice) return refuse("mount");
  const age = deps.now() - measured.newestMs;
  if (age < (label.kind === "cache" ? CACHE_QUIET_MS : RECENT_CHANGE_MS)) return refuse("recent", Math.max(0, Math.floor(age / 60_000)));

  return {
    real,
    plan: {
      path: real,
      kind: label.kind,
      rule: label.rule,
      bytes: measured.bytes,
      entries: measured.entries,
      changedMs: measured.changedMs,
      newestMs: measured.newestMs,
      mount: deps.isMountPoint(real),
    },
  };
}

/** One delete at a time across the clean-up run, the janitor and Delete folder, and both server bundles. */
export function withDiskLock<T>(work: () => Promise<T>): Promise<T> {
  const next = (globalThis.__codyDiskDeleteLock ?? Promise.resolve()).then(work, work);
  globalThis.__codyDiskDeleteLock = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function remeasure(real: string, deps: ClearDeps): Promise<Measured | null> {
  try {
    fs.lstatSync(real);
  } catch {
    return { bytes: 0, entries: 0, files: 0, newestMs: 0, changedMs: 0, complete: true, crossedDevice: false, missing: true };
  }
  return deps.measure(real);
}

async function deleteChecked(real: string, plan: ClearPlan, deps: ClearDeps): Promise<ClearOutcome> {
  // The last look before the delete: a link put here since the checks must not be followed.
  try {
    if (fs.lstatSync(real).isSymbolicLink()) return { freedBytes: 0, cleared: false, refused: { code: "symlink" } };
  } catch {
    return { freedBytes: 0, cleared: false, refused: { code: "missing" } };
  }
  const viaUv = deps.uvClean && real === path.join(deps.context.home, ".cache/uv") ? deps.uvClean : null;
  let uvRefused = false;
  try {
    if (viaUv) uvRefused = !(await viaUv(real));
    else if (plan.mount) for (const name of fs.readdirSync(real)) await deps.remove(path.join(real, name));
    else await deps.remove(real);
  } catch {
    // Judged by what is left below.
  }
  const left = await remeasure(real, deps);
  const gone = left?.missing === true || ((plan.mount || viaUv !== null) && left !== null && left.entries <= 1);
  const freedBytes = gone ? plan.bytes : Math.max(0, plan.bytes - (left?.bytes ?? plan.bytes));
  if (freedBytes > 0 || gone) forgetFromCache(real, freedBytes, gone);
  return { plan, freedBytes, cleared: gone, ...(!gone && uvRefused ? { refused: { code: "in-use", detail: "uv" } as const } : {}) };
}

export interface ClearOptions {
  mentions?: () => Promise<PathMentions | null>;
  /** A further condition on what was measured; refused as `recent` when it says no. */
  accept?: (plan: ClearPlan) => boolean;
  /** Check only: report what would be freed. */
  dryRun?: boolean;
}

/** Check everything again, then delete one recognised folder. Never throws. */
export function clearUsageItem(target: unknown, deps: ClearDeps = defaultClearDeps(), options: ClearOptions = {}): Promise<ClearOutcome> {
  return withDiskLock(async () => {
    const checked = await checkClearable(target, deps, options.mentions ?? freshMentions(deps));
    if ("refused" in checked) {
      if (checked.refused.code === "missing" && typeof target === "string") forgetFromCache(target, 0);
      return { freedBytes: 0, cleared: false, refused: checked.refused };
    }
    const { real, plan } = checked;
    if (options.accept && !options.accept(plan)) return { plan, freedBytes: 0, cleared: false, refused: { code: "recent" } };
    if (options.dryRun) return { plan, freedBytes: plan.bytes, cleared: false };
    return deleteChecked(real, plan, deps);
  });
}

// ---------- keeping the cache honest after a delete ----------

/** The nodes on the way to `target` that the tree still lists, from the root's children down. */
function chainTo(node: ScanNode, rootPath: string, target: string): ScanNode[] {
  const chain: ScanNode[] = [];
  let level = node.children ?? [];
  for (const name of path.relative(rootPath, target).split(path.sep)) {
    const match = level.find((child) => child.name === name);
    if (!match) break;
    chain.push(match);
    level = match.children ?? [];
  }
  return chain;
}

/**
 * The cached scan after `target` was cleared: with `removed`, the folder leaves
 * the tree and the lists; either way everything that counted it shrinks by its
 * cached size (or `freedBytes` when it was too small to be listed, or only
 * partly cleared). A rescan replaces it all anyway.
 */
export function forgetFromCache(target: string, freedBytes: number, removed = true): void {
  const scan = readScan();
  if (!scan) return;
  const shrink = (entry: { bytes: number }, by: number) => {
    entry.bytes = Math.max(0, entry.bytes - by);
  };
  let known = scan.candidates.find((candidate) => candidate.path === target)?.bytes ?? scan.watched[target]?.bytes;
  const chains = scan.roots
    .filter((root) => root.path !== target && isWithin(target, root.path))
    .map((root) => {
      const chain = chainTo(root.node, root.path, target);
      const listed = chain.length === path.relative(root.path, target).split(path.sep).length;
      if (listed) known ??= chain[chain.length - 1].bytes;
      return { root, chain, listed };
    });
  const delta = removed ? (known ?? freedBytes) : freedBytes;

  if (removed) scan.candidates = scan.candidates.filter((candidate) => !isWithin(candidate.path, target));
  for (const candidate of scan.candidates) if (isWithin(target, candidate.path)) shrink(candidate, delta);
  for (const [folder, watched] of Object.entries(scan.watched)) {
    if (removed && isWithin(folder, target)) delete scan.watched[folder];
    else if (isWithin(target, folder)) shrink(watched, delta);
  }
  for (const { root, chain, listed } of chains) {
    shrink(root.node, delta);
    const above = listed ? chain.slice(0, -1) : chain;
    for (const node of above) shrink(node, delta);
    if (!listed) continue;
    const node = chain[chain.length - 1];
    if (!removed) shrink(node, delta);
    else {
      const parent = above.length > 0 ? above[above.length - 1] : root.node;
      parent.children = parent.children?.filter((child) => child !== node);
    }
  }
  try {
    const file = usageFiles().result;
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(scan), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch {
    // The next scan replaces it anyway.
  }
}
