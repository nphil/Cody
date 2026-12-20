import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, getSessionsDir } from "../omp/paths";
import { backupManifestPath, buildBackupManifest, currentPlaces, readBackupManifest, type BackupManifest, type ManifestPlaces } from "./manifest";
import type { SnapshotHealth } from "../snapshots";

/**
 * `GET /api/backup/status`: what a backup job on the host needs to know before
 * it trusts a copy. Read-only and cheap by design: one stat per key entry, one
 * directory listing for the home folder and the trash, no walk of any tree.
 * A directory's time is the last time something was added to or removed from
 * it; the database's own files give the live "last write".
 */

export interface LastWrite {
  /** What it is, in plain words. */
  name: string;
  path: string;
  exists: boolean;
  /** Newest modification time among the entry (and, for the listed folders, their direct children). */
  mtimeMs: number | null;
}

export interface TrashSummary {
  exists: boolean;
  /** Top-level entries (one per deleted item batch), capped at `TRASH_ENTRY_CAP`. */
  entries: number;
  capped: boolean;
  newestAt: number | null;
}

export type SnapshotStatus = (SnapshotHealth & { available: true }) | { available: false; reason: string };

export interface BackupStatus {
  v: 1;
  generatedAt: string;
  paths: { state: string; projects: string; trash: string; manifest: string };
  lastWrite: LastWrite[];
  /** The manifest file as last written, or a live one when none is on disk yet (`manifestOnDisk` says which). */
  manifest: BackupManifest;
  manifestOnDisk: boolean;
  snapshots: SnapshotStatus;
  trash: TrashSummary;
  quietMoment: { supported: false; reason: string };
}

const TRASH_ENTRY_CAP = 5000;

const QUIET_MOMENT_REASON =
  "Not needed: ZFS snapshots are atomic, SQLite databases use a write-ahead log and Cody's JSON files are written to a temporary file and renamed, so a copy taken at any instant is consistent. Back up from a snapshot.";

function mtimeOf(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function newest(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0 ? null : Math.max(...present);
}

function childrenMtimes(dir: string): Array<number | null> {
  try {
    return fs.readdirSync(dir).map((name) => mtimeOf(path.join(dir, name)));
  } catch {
    return [];
  }
}

function entry(name: string, file: string, withChildren = false): LastWrite {
  const own = mtimeOf(file);
  return {
    name,
    path: file,
    exists: own !== null,
    mtimeMs: withChildren ? newest([own, ...childrenMtimes(file)]) : own,
  };
}

export function lastWrites(places: ManifestPlaces): LastWrite[] {
  const agent = places.agentDir;
  const db = ["agent.db", "agent.db-wal"].map((name) => path.join(agent, name));
  const dbWrite = newest(db.map(mtimeOf));
  return [
    entry("Chats", getSessionsDir(), true),
    { name: "Engine database", path: db[0], exists: mtimeOf(db[0]) !== null, mtimeMs: dbWrite },
    entry("Accounts", path.join(agent, "cody-accounts"), true),
    entry("Projects list", path.join(agent, "projects.json")),
    entry("Home folder", places.home, true),
  ];
}

export function summariseTrash(dir: string): TrashSummary {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { exists: false, entries: 0, capped: false, newestAt: null };
  }
  const capped = names.length > TRASH_ENTRY_CAP;
  const looked = capped ? names.slice(0, TRASH_ENTRY_CAP) : names;
  return { exists: true, entries: names.length, capped, newestAt: newest(looked.map((name) => mtimeOf(path.join(dir, name)))) };
}

/**
 * Imported when asked, on purpose (the one non-static import here): the snapshot
 * restore module reads the host's snapshot mounts and pulls in the trash code, and
 * a missing or broken one must cost this route one field, not the whole answer.
 */
async function snapshotStatus(): Promise<SnapshotStatus> {
  try {
    const mod = await import("../snapshots");
    return { available: true, ...mod.getSnapshotHealth() };
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function getBackupStatus(places: ManifestPlaces = currentPlaces(), manifestFile: string = backupManifestPath()): Promise<BackupStatus> {
  const onDisk = readBackupManifest(manifestFile);
  return {
    v: 1,
    generatedAt: new Date().toISOString(),
    paths: { state: getAgentDir(), projects: places.home, trash: places.trashDir, manifest: manifestFile },
    lastWrite: lastWrites(places),
    manifest: onDisk ?? buildBackupManifest(places),
    manifestOnDisk: onDisk !== null,
    snapshots: await snapshotStatus(),
    trash: summariseTrash(places.trashDir),
    quietMoment: { supported: false, reason: QUIET_MOMENT_REASON },
  };
}
