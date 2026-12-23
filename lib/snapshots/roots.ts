import fs from "fs";
import path from "path";
import { readEnv } from "../env";

/**
 * Where the server's ZFS snapshots can be read from. A ZFS dataset exposes its
 * snapshots read-only under `<its mountpoint>/.zfs/snapshot/<name>/`, laid out
 * like the dataset itself, so a file's older copy is `<snapshotDir>/<name>/<path
 * relative to the dataset root>`.
 *
 * Looking INSIDE a snapshot is not free, not even a stat of its folder: ZFS
 * attaches it on the server first. So nothing here opens one just to list it.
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
  /**
   * False in a container whose mount is not shared with the host. Never look inside a snapshot there: it shows nothing, and
   * ZFS attaches it on the host but loses track of it, so it can never be deleted again ("dataset is busy") and keeps its space.
   */
  openable?: boolean;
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
/** ISO 8601 basic format, always UTC: Natekup's `nk_20261223T165753Z`. */
const COMPACT_UTC_RE = /(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/;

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
  const compact = COMPACT_UTC_RE.exec(name);
  if (compact) {
    const [, y, mo, d, h, mi, s] = compact;
    return { name, takenAt: Date.UTC(+y, +mo - 1, +d, +h, +mi, +s), kind: null };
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
  /** What the host mounts later shows up here too (`shared:`/`master:` in mountinfo; Docker's RW/Slave). */
  shared: boolean;
}

/** Every zfs mount in a `/proc/self/mountinfo` text, without the snapshots that happen to be attached right now. */
export function parseZfsMounts(mountinfo: string): ZfsMount[] {
  const mounts: ZfsMount[] = [];
  for (const line of mountinfo.split("\n")) {
    const parts = line.split(" ");
    const separator = parts.indexOf("-");
    if (separator < 6 || parts[separator + 1] !== "zfs") continue;
    const mountpoint = unescapeMountField(parts[4]);
    if (mountpoint.includes("/.zfs/snapshot/")) continue;
    mounts.push({ device: parts[2], root: unescapeMountField(parts[3]), mountpoint, shared: parts.slice(6, separator).some((field) => /^(shared|master):/.test(field)) });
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

const CONTAINER_MARKERS = ["/.dockerenv", "/run/.containerenv"];

/** The snapshot roots a mount table shows. In a container only a shared mount may be looked into. */
export function rootsFromMountinfo(mountinfo: string, inContainer: boolean, hasDirectory: (target: string) => boolean = isDirectory): SnapshotRoot[] {
  const mounts = parseZfsMounts(mountinfo);
  // A bind mount of one folder of a dataset has no `.zfs` of its own; the snapshots are under the mount that shows the whole dataset.
  const wholeDataset = new Map<string, { snapshotDir: string; openable: boolean }>();
  for (const mount of mounts) {
    if (mount.root !== "/") continue;
    const openable = mount.shared || !inContainer;
    const known = wholeDataset.get(mount.device);
    if (known && (known.openable || !openable)) continue;
    const snapshotDir = path.join(mount.mountpoint, ".zfs", "snapshot");
    if (hasDirectory(snapshotDir)) wholeDataset.set(mount.device, { snapshotDir, openable });
  }
  const roots: SnapshotRoot[] = [];
  for (const mount of mounts) {
    const whole = wholeDataset.get(mount.device);
    if (whole) roots.push({ mountpoint: path.resolve(mount.mountpoint), datasetRoot: mount.root, ...whole });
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
    roots = rootsFromMountinfo(mountinfo, CONTAINER_MARKERS.some((marker) => fs.existsSync(marker)));
  }
  return roots.sort((a, b) => b.mountpoint.length - a.mountpoint.length);
}

/** Creation times already read, per snapshot folder. They never change, so a name that carries no time is looked into once. */
const folderTimes = new Map<string, Map<string, number>>();

/** The snapshots a root lists, newest first. An unreadable directory lists none. */
export function listSnapshotNames(root: SnapshotRoot): SnapshotName[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(root.snapshotDir);
  } catch {
    return [];
  }
  const names: SnapshotName[] = [];
  const known = folderTimes.get(root.snapshotDir);
  const times = new Map<string, number>();
  for (const name of entries) {
    let parsed = parseSnapshotName(name, null);
    if (!parsed && root.openable !== false) {
      try {
        const time = known?.get(name) ?? fs.statSync(path.join(root.snapshotDir, name)).mtimeMs;
        times.set(name, time);
        parsed = parseSnapshotName(name, time);
      } catch {
        // Listed, but it has no time to show.
      }
    }
    if (parsed) names.push(parsed);
  }
  folderTimes.set(root.snapshotDir, times);
  return names.sort((a, b) => b.takenAt - a.takenAt);
}
