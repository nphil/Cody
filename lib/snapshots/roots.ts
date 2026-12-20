import fs from "fs";
import path from "path";
import { readEnv } from "../env";

/**
 * Where the server's ZFS snapshots can be read from. A ZFS dataset exposes its
 * snapshots read-only under `<its mountpoint>/.zfs/snapshot/<name>/`, laid out
 * like the dataset itself, so a file's older copy is `<snapshotDir>/<name>/<path
 * relative to the dataset root>`.
 *
 * Roots come from `/proc/self/mountinfo` (every zfs mount), or from
 * `CODY_SNAPSHOT_ROOTS` (a JSON array of `{ mountpoint, snapshotDir,
 * datasetRoot? }`) which replaces discovery entirely — the tests' fake layout,
 * and an escape hatch where the mounts are not discoverable.
 */

export interface SnapshotRoot {
  /** Where this part of the file system is mounted (a path the agent and the file explorer use). */
  mountpoint: string;
  /** The directory that lists the snapshots by name. */
  snapshotDir: string;
  /** What this mount shows of its dataset: "/" for the whole dataset, "/workspace" for a bind mount of one folder of it. */
  datasetRoot: string;
}

export interface SnapshotName {
  name: string;
  /** When the snapshot was taken, epoch ms. */
  takenAt: number;
  /** "hourly", "daily" … when the name says so. */
  kind: string | null;
}

const SANOID_RE = /autosnap_(\d{4})-(\d{2})-(\d{2})_(\d{2}):(\d{2}):(\d{2})(?:_([A-Za-z]+))?/;
const GENERIC_RE = /(\d{4})-(\d{2})-(\d{2})[_T-](\d{2})[:-]?(\d{2})(?:[:-]?(\d{2}))?/;

/** The moment a snapshot was taken, read from its name (sanoid `autosnap_YYYY-MM-DD_HH:MM:SS_kind`, written in the
 * host's local time; other tools' date stamps too), else the directory's own time (ZFS stamps it with the creation time). */
export function parseSnapshotName(name: string, dirMtimeMs: number | null): SnapshotName | null {
  const sanoid = SANOID_RE.exec(name);
  if (sanoid) {
    const [, y, mo, d, h, mi, s, kind] = sanoid;
    return { name, takenAt: new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime(), kind: kind ?? null };
  }
  const generic = GENERIC_RE.exec(name);
  if (generic) {
    const [, y, mo, d, h, mi, s] = generic;
    const at = new Date(+y, +mo - 1, +d, +h, +mi, s ? +s : 0).getTime();
    if (Number.isFinite(at)) return { name, takenAt: at, kind: null };
  }
  return dirMtimeMs === null ? null : { name, takenAt: dirMtimeMs, kind: null };
}

function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

interface ZfsMount {
  device: string;
  root: string;
  mountpoint: string;
}

/** Every zfs mount in a `/proc/self/mountinfo` text. */
export function parseZfsMounts(mountinfo: string): ZfsMount[] {
  const mounts: ZfsMount[] = [];
  for (const line of mountinfo.split("\n")) {
    const parts = line.split(" ");
    const separator = parts.indexOf("-");
    if (separator < 6 || parts[separator + 1] !== "zfs") continue;
    mounts.push({ device: parts[2], root: unescapeMountField(parts[3]), mountpoint: unescapeMountField(parts[4]) });
  }
  return mounts;
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function overrideRoots(raw: string): SnapshotRoot[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const roots: SnapshotRoot[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const { mountpoint, snapshotDir, datasetRoot } = item as Record<string, unknown>;
    if (typeof mountpoint !== "string" || typeof snapshotDir !== "string") continue;
    roots.push({ mountpoint: path.resolve(mountpoint), snapshotDir: path.resolve(snapshotDir), datasetRoot: typeof datasetRoot === "string" ? datasetRoot : "/" });
  }
  return roots;
}

/** The snapshot roots of this machine, longest mountpoint first. */
export function discoverSnapshotRoots(): SnapshotRoot[] {
  const override = readEnv("SNAPSHOT_ROOTS");
  let roots: SnapshotRoot[];
  if (override !== undefined) {
    roots = overrideRoots(override);
  } else {
    let mountinfo = "";
    try {
      mountinfo = fs.readFileSync("/proc/self/mountinfo", "utf8");
    } catch {
      return [];
    }
    const mounts = parseZfsMounts(mountinfo);
    // A bind mount of one folder of a dataset has no `.zfs` of its own; the snapshots are under the mount that shows the whole dataset.
    const wholeDatasetSnapshots = new Map<string, string>();
    for (const mount of mounts) {
      const snapshotDir = path.join(mount.mountpoint, ".zfs", "snapshot");
      if (mount.root === "/" && !wholeDatasetSnapshots.has(mount.device) && isDirectory(snapshotDir)) wholeDatasetSnapshots.set(mount.device, snapshotDir);
    }
    roots = [];
    for (const mount of mounts) {
      const snapshotDir = wholeDatasetSnapshots.get(mount.device);
      if (snapshotDir) roots.push({ mountpoint: path.resolve(mount.mountpoint), snapshotDir, datasetRoot: mount.root });
    }
  }
  return roots.sort((a, b) => b.mountpoint.length - a.mountpoint.length);
}

/** The snapshots a root lists, newest first. An unreadable directory lists none. */
export function listSnapshotNames(root: SnapshotRoot): SnapshotName[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(root.snapshotDir);
  } catch {
    return [];
  }
  const names: SnapshotName[] = [];
  for (const name of entries) {
    let mtime: number | null = null;
    try {
      mtime = fs.statSync(path.join(root.snapshotDir, name)).mtimeMs;
    } catch {
      // Listed but not statable: the name alone may still carry the time.
    }
    const parsed = parseSnapshotName(name, mtime);
    if (parsed) names.push(parsed);
  }
  return names.sort((a, b) => b.takenAt - a.takenAt);
}
