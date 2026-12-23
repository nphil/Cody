import crypto from "crypto";
import fs from "fs";
import path from "path";
import { moveToTrash } from "../guard/trash";
import { discoverSnapshotRoots, listSnapshotNames, type SnapshotName, type SnapshotRoot } from "./roots";

/**
 * Earlier copies of files and folders, from the hourly ZFS snapshots of the
 * server's disk. Read-only on the snapshots; a restore copies OUT of one and
 * never deletes the newer copy outright: it either lands beside it or, when the
 * person asked to replace it, the current copy first goes to Cody's trash
 * ("Recently deleted"). Server only.
 */

export const STALE_AFTER_MS = 2 * 60 * 60 * 1000;
const MAX_VERSIONS = 200;
const FINGERPRINT_ENTRIES = 5000;

export type RestoreMode = "in-place" | "replace" | "alongside";
export const RESTORE_MODES: readonly RestoreMode[] = ["in-place", "replace", "alongside"];

export class SnapshotError extends Error {
  code: string;
  status: number;
  constructor(message: string, code: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface SnapshotAccess {
  /** Whether the caller may touch this (symlink-resolved) path. Omit for "anything inside a snapshotted disk" (an admin). */
  isAllowed?: (realPath: string) => boolean;
}

export interface SnapshotVersion {
  snapshot: string;
  takenAt: number;
  kind: "file" | "dir" | "symlink";
  /** Bytes of a file; null for a folder (not summed: it would read the whole tree). */
  size: number | null;
  /** Items directly inside a folder. */
  entries?: number;
  mtimeMs: number;
}

export interface VersionList {
  path: string;
  /** What is there now, so a screen can say "deleted" or "changed". */
  current: { kind: SnapshotVersion["kind"]; size: number | null; mtimeMs: number } | null;
  versions: SnapshotVersion[];
}

export interface RestoreResult {
  /** Where the restored copy is now. */
  path: string;
  mode: RestoreMode;
  snapshot: string;
  /** Set when the current copy was moved to "Recently deleted" first. */
  trashId?: string;
  files: number;
  bytes: number;
}

export interface SnapshotHealth {
  /** At least one snapshot directory is listed to Cody. */
  visible: boolean;
  /** The newest snapshot also shows its files (false when only the names are visible: the container mount cannot see inside). */
  readable: boolean;
  count: number;
  newestAt: number | null;
  newestName: string | null;
  ageMs: number | null;
  /** None, or the newest is older than two hours. */
  stale: boolean;
  /** Mountpoints that have snapshots. */
  roots: string[];
}

interface Located {
  target: string;
  root: SnapshotRoot;
  /** The path inside the dataset, no leading slash. */
  datasetRel: string;
}

function realpathOrSelf(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

/** Absolute, symlinks resolved in every folder above the last name (which may be gone, or itself a link to replace). */
function resolveTarget(input: string): string {
  if (typeof input !== "string" || input === "" || input.includes("\0") || !path.isAbsolute(input)) {
    throw new SnapshotError("An absolute path is required", "invalid_path", 400);
  }
  const resolved = path.resolve(input);
  const tail: string[] = [];
  let probe = path.dirname(resolved);
  tail.unshift(path.basename(resolved));
  for (;;) {
    try {
      return path.join(fs.realpathSync(probe), ...tail);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return resolved;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

function within(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

function locate(input: string, access: SnapshotAccess | undefined, roots: SnapshotRoot[]): Located {
  const target = resolveTarget(input);
  if (target.split(path.sep).includes(".zfs")) throw new SnapshotError("Snapshots cannot be restored into the snapshot area", "invalid_path", 400);
  for (const root of roots) {
    const mountpoint = realpathOrSelf(root.mountpoint);
    if (!within(mountpoint, target)) continue;
    const relative = path.relative(mountpoint, target);
    if (relative === "") throw new SnapshotError("Pick a file or folder inside the disk, not the disk itself", "invalid_path", 400);
    if (access?.isAllowed && !access.isAllowed(target)) throw new SnapshotError("Access denied", "access_denied", 403);
    return { target, root, datasetRel: path.posix.join(root.datasetRoot, relative.split(path.sep).join("/")).replace(/^\/+/, "") };
  }
  throw new SnapshotError("That path is not on a disk Cody has snapshots of", "not_snapshotted", 404);
}

function kindOf(stat: fs.Stats): SnapshotVersion["kind"] {
  return stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "symlink" : "file";
}

/** What decides "same version": a file's size+time; a folder's immediate contents (names, sizes, times). */
function describe(location: string): { version: Omit<SnapshotVersion, "snapshot" | "takenAt">; fingerprint: string } | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(location);
  } catch {
    return null;
  }
  const kind = kindOf(stat);
  if (kind !== "dir") {
    return { version: { kind, size: stat.size, mtimeMs: stat.mtimeMs }, fingerprint: `${kind}:${stat.size}:${stat.mtimeMs}` };
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(location).sort();
  } catch {
    // An unreadable folder still has a time.
  }
  const hash = crypto.createHash("sha1");
  for (const name of names.slice(0, FINGERPRINT_ENTRIES)) {
    try {
      const child = fs.lstatSync(path.join(location, name));
      hash.update(`${name}:${child.size}:${child.mtimeMs}\n`);
    } catch {
      hash.update(`${name}:?\n`);
    }
  }
  return { version: { kind, size: null, entries: names.length, mtimeMs: stat.mtimeMs }, fingerprint: `dir:${names.length}:${hash.digest("hex")}` };
}

/** Every snapshot that holds `input`, newest first, one row per distinct version, leaving out copies identical to what is there now. */
export function listVersions(input: string, access?: SnapshotAccess, roots: SnapshotRoot[] = discoverSnapshotRoots()): VersionList {
  const { target, root, datasetRel } = locate(input, access, roots);
  const now = describe(target);
  const seen = new Set<string>();
  if (now) seen.add(now.fingerprint);
  const versions: SnapshotVersion[] = [];
  for (const snapshot of root.openable === false ? [] : listSnapshotNames(root)) {
    const found = describe(path.join(root.snapshotDir, snapshot.name, datasetRel));
    if (!found || seen.has(found.fingerprint)) continue;
    seen.add(found.fingerprint);
    versions.push({ snapshot: snapshot.name, takenAt: snapshot.takenAt, ...found.version });
    if (versions.length >= MAX_VERSIONS) break;
  }
  return {
    path: target,
    current: now ? { kind: now.version.kind, size: now.version.size, mtimeMs: now.version.mtimeMs } : null,
    versions,
  };
}

function two(value: number): string {
  return String(value).padStart(2, "0");
}

/** `YYYY-MM-DD_HHMM` of a snapshot, in the server's zone: the suffix of a copy restored beside the current one. */
function stampOf(takenAt: number): string {
  const d = new Date(takenAt);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}`;
}

function exists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function alongsidePath(target: string, snapshot: SnapshotName): string {
  const base = `${target}.restored-${stampOf(snapshot.takenAt)}`;
  if (!exists(base)) return base;
  for (let n = 2; n < 1000; n++) {
    if (!exists(`${base}-${n}`)) return `${base}-${n}`;
  }
  throw new SnapshotError("Too many restored copies already sit next to it", "too_many_copies", 409);
}

function countTree(location: string): { files: number; bytes: number } {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(location);
  } catch {
    return { files: 0, bytes: 0 };
  }
  if (!stat.isDirectory()) return { files: 1, bytes: stat.size };
  let files = 0;
  let bytes = 0;
  for (const name of fs.readdirSync(location)) {
    const inner = countTree(path.join(location, name));
    files += inner.files;
    bytes += inner.bytes;
  }
  return { files, bytes };
}

/**
 * Bring `input` back from `snapshotName`.
 *  - `in-place`: only when nothing is there now.
 *  - `alongside`: `<name>.restored-<snapshot time>` next to it, whatever is there.
 *  - `replace`: the current copy goes to Recently deleted first, then the old one takes its place.
 * The copy is made under a temporary name and renamed into place, so a failure half-way leaves nothing that looks restored,
 * and the current copy is untouched until the old one is complete.
 */
export async function restore(
  input: string,
  snapshotName: string,
  mode: RestoreMode | undefined,
  access?: SnapshotAccess & { session?: string },
  roots: SnapshotRoot[] = discoverSnapshotRoots(),
): Promise<RestoreResult> {
  const { target, root, datasetRel } = locate(input, access, roots);
  if (root.openable === false) throw new SnapshotError("Cody can't read inside the snapshots here: mount its data folder with RW/Slave access", "not_readable", 409);
  const snapshot = listSnapshotNames(root).find((item) => item.name === snapshotName);
  if (!snapshot) throw new SnapshotError("That snapshot is not available", "snapshot_not_found", 404);
  const source = path.join(root.snapshotDir, snapshot.name, datasetRel);
  if (!exists(source)) throw new SnapshotError("That file or folder was not in that snapshot", "not_in_snapshot", 404);

  const present = exists(target);
  const chosen: RestoreMode = mode ?? (present ? "alongside" : "in-place");
  if (!RESTORE_MODES.includes(chosen)) throw new SnapshotError("mode must be in-place, replace or alongside", "invalid_mode", 400);
  if (chosen === "in-place" && present) throw new SnapshotError("Something is already there; restore next to it or replace it", "exists", 409);
  const destination = chosen === "alongside" ? alongsidePath(target, snapshot) : target;

  const parent = path.dirname(destination);
  fs.mkdirSync(parent, { recursive: true });
  const temporary = path.join(parent, `.${path.basename(destination)}.restoring-${crypto.randomBytes(4).toString("hex")}`);
  try {
    await fs.promises.cp(source, temporary, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    const sourceStat = fs.lstatSync(source);
    if (!sourceStat.isSymbolicLink()) fs.utimesSync(temporary, sourceStat.atime, sourceStat.mtime);
  } catch (error) {
    fs.rmSync(temporary, { recursive: true, force: true });
    throw new SnapshotError(`Could not copy it out of the snapshot: ${error instanceof Error ? error.message : String(error)}`, "copy_failed", 500);
  }

  let trashId: string | undefined;
  if (chosen === "replace" && exists(destination)) {
    try {
      trashId = (await moveToTrash(destination, { session: access?.session, reason: `replaced by the ${snapshot.name} version` })).id;
    } catch (error) {
      fs.rmSync(temporary, { recursive: true, force: true });
      throw new SnapshotError(`The current copy could not be moved to Recently deleted, so nothing was replaced: ${error instanceof Error ? error.message : String(error)}`, "trash_failed", 500);
    }
  }
  try {
    fs.renameSync(temporary, destination);
  } catch (error) {
    fs.rmSync(temporary, { recursive: true, force: true });
    throw new SnapshotError(`Could not put the restored copy in place: ${error instanceof Error ? error.message : String(error)}`, "copy_failed", 500);
  }
  return { path: destination, mode: chosen, snapshot: snapshot.name, ...(trashId ? { trashId } : {}), ...countTree(destination) };
}

function hasEntries(directory: string): boolean {
  try {
    return fs.readdirSync(directory).length > 0;
  } catch {
    return false;
  }
}

/** Snapshot folders that have shown files. What a mount shows is settled when Cody starts, so one look per run is enough. */
const readableDirs = new Set<string>();

function canReadInside(root: SnapshotRoot, name: string): boolean {
  if (root.openable === false) return false;
  if (!readableDirs.has(root.snapshotDir) && hasEntries(path.join(root.snapshotDir, name))) readableDirs.add(root.snapshotDir);
  return readableDirs.has(root.snapshotDir);
}

/** Is there a recent snapshot Cody can see, and can it read inside it. Pages ask every ten minutes, so it lists names and looks into one snapshot per run. */
export function getSnapshotHealth(now: number = Date.now(), roots: SnapshotRoot[] = discoverSnapshotRoots()): SnapshotHealth {
  let count = 0;
  let newest: (SnapshotName & { root: SnapshotRoot }) | null = null;
  const withSnapshots: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    // A bind mount of a dataset folder shares its dataset's snapshots: count them once.
    if (seen.has(root.snapshotDir)) continue;
    seen.add(root.snapshotDir);
    const names = listSnapshotNames(root);
    if (names.length === 0) continue;
    count += names.length;
    withSnapshots.push(root.mountpoint);
    if (!newest || names[0].takenAt > newest.takenAt) newest = { ...names[0], root };
  }
  if (!newest) return { visible: false, readable: false, count: 0, newestAt: null, newestName: null, ageMs: null, stale: true, roots: [] };
  const ageMs = Math.max(0, now - newest.takenAt);
  return {
    visible: true,
    readable: canReadInside(newest.root, newest.name),
    count,
    newestAt: newest.takenAt,
    newestName: newest.name,
    ageMs,
    stale: ageMs > STALE_AFTER_MS,
    roots: withSnapshots,
  };
}
