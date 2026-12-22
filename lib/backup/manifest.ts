import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { archiveDir, readArchivedFolders } from "../disk/archive";
import { dataScratchRoot } from "../disk/scratch";
import type { ArchivedFolder } from "../disk/storage-types";
import { readEnv } from "../env";
import { getAgentDir } from "../omp/paths";
import { CACHEDIR_TAG_NAME, tagCacheDir } from "./cachedir";

/**
 * What a backup of this Cody install should and should not copy, written to
 * `<agent dir>/backup-manifest.json` for the backup job on the host (Natekup) to
 * read. The host cannot guess which of 170 GB is irreplaceable and which is a
 * build cache, so Cody says so itself. docs/backups.md is the handover.
 *
 * The list leaves out only what is certain to be rebuilt by a normal tool run
 * (package caches, build output, scratch). Anything doubtful stays IN the backup:
 * a few GB too many is cheap, a missing file after a restore is not.
 */

export const BACKUP_MANIFEST_FILE = "backup-manifest.json";
export const DEFAULT_TRASH_DIR = "/data/.cody-trash";

export interface BackupExclude {
  /** Absolute path as seen inside the container. `**` = any depth, `*` = within one name. */
  path: string;
  /** Plain words: why it is safe to leave out. */
  reason: string;
  /** Only when a file of this name sits beside it (a `target` folder next to `Cargo.toml`). */
  requiresSibling?: string;
}

export interface BackupManifest {
  v: 1;
  generatedAt: string;
  roots: {
    /** Cody's own state and the engine's agent dir: chats, accounts, settings, databases. */
    state: string;
    /** The shell home and projects. */
    projects: string;
    /** Cody's "recently deleted" folder; throwaway. */
    trash: string;
    /** Small folders of /data that belong to neither state nor projects but are NOT rebuildable: the SSH host key and Unraid's Tailscale identity. */
    other: string[];
    /** The archive disk as mounted here; only when folders were moved to it. */
    archive?: string;
  };
  /**
   * Folders that moved to the archive disk, with a link left at `from`: they did not vanish, and a search for the old
   * path finds the new one. The files are the only copy unless the archive disk is backed up too.
   */
  moved: Array<{ from: string; to: string; files: number; bytes: number; date: string }>;
  exclude: BackupExclude[];
  /** A folder holding a file with one of these names (standard CACHEDIR.TAG signature) is a cache: skip it. */
  excludeMarkers: string[];
  notes: string[];
}

export interface ManifestPlaces {
  agentDir: string;
  home: string;
  trashDir: string;
  toolsDir: string;
  dataScratchDir: string;
  /** Folders beside the agent dir and home on the data volume that are kept (`roots.other`). */
  otherKept: string[];
  archiveDir: string;
  archived: readonly ArchivedFolder[];
}

export function currentPlaces(): ManifestPlaces {
  const agentDir = getAgentDir();
  return {
    agentDir,
    home: os.homedir(),
    trashDir: readEnv("TRASH_DIR")?.trim() || DEFAULT_TRASH_DIR,
    toolsDir: readEnv("TOOLS_DIR")?.trim() || path.join(agentDir, "tools"),
    dataScratchDir: dataScratchRoot(),
    otherKept: ["/data/ssh", "/data/.tailscale_state"],
    archiveDir: archiveDir(),
    archived: readArchivedFolders(),
  };
}

export function backupManifestPath(): string {
  return readEnv("BACKUP_MANIFEST")?.trim() || path.join(getAgentDir(), BACKUP_MANIFEST_FILE);
}

/** Folders in the agent dir that only a cache lives in. omp makes `cache` itself; Cody tags it (`refreshBackupMetadata`). */
export function agentCacheDirs(agentDir: string): string[] {
  return [path.join(agentDir, "cache"), path.join(agentDir, "cody-acp-trace")];
}

export function buildBackupManifest(places: ManifestPlaces = currentPlaces(), now: Date = new Date()): BackupManifest {
  const { agentDir, home, trashDir, toolsDir, dataScratchDir, otherKept, archived } = places;
  const exclude: BackupExclude[] = [
    { path: dataScratchDir, reason: "Per-chat scratch space on the data disk; deleted with the chat." },
    { path: trashDir, reason: "Cody's recently-deleted folder: kept 3 days, then pruned. Not a place to keep anything." },
    { path: path.join(agentDir, "cache"), reason: "The engine's own cache (model lists, converted documents); rebuilt on demand." },
    { path: path.join(agentDir, "cody-acp-trace"), reason: "Diagnostic traces, pruned after 3 days." },
    { path: path.join(toolsDir, "uv-cache"), reason: "Python package download cache." },
    { path: path.join(home, ".cache"), reason: "The standard per-user cache folder; every tool rebuilds it." },
    { path: path.join(home, ".npm", "_cacache"), reason: "npm download cache." },
    { path: path.join(home, ".npm", "_logs"), reason: "npm logs." },
    { path: path.join(home, ".cargo", "registry"), reason: "Downloaded Rust crates; cargo fetches them again." },
    { path: path.join(home, ".cargo", "git"), reason: "Git checkouts of Rust dependencies; cargo fetches them again." },
    { path: path.join(home, ".bun", "install", "cache"), reason: "Bun package cache." },
    { path: path.join(home, ".gradle", "caches"), reason: "Gradle download and build cache." },
    { path: path.join(home, "**", "node_modules"), reason: "Installed JavaScript packages; restored from the lockfile." },
    { path: path.join(home, "**", ".next"), reason: "Next.js build output." },
    { path: path.join(home, "**", "__pycache__"), reason: "Python bytecode." },
    { path: path.join(home, "**", "target"), requiresSibling: "Cargo.toml", reason: "Rust build output (only where a Cargo.toml sits beside it)." },
    ...(archived.length > 0 ? [{ path: path.join(places.archiveDir, ".incoming"), reason: "Folders on their way to the archive; the originals are still in their old place." }] : []),
  ];
  return {
    v: 1,
    generatedAt: now.toISOString(),
    roots: { state: agentDir, projects: home, trash: trashDir, other: otherKept, ...(archived.length > 0 ? { archive: places.archiveDir } : {}) },
    moved: archived.map(({ from, to, files, bytes, movedAt }) => ({ from, to, files, bytes, date: new Date(movedAt).toISOString() })),
    exclude,
    excludeMarkers: [CACHEDIR_TAG_NAME],
    notes: [
      "Paths are as seen inside the Cody container; map them to the host folder that holds /data.",
      "Kept on purpose, although some of it could be downloaded again: the engines installed under the tools folder, ~/.rustup toolchains, Python virtual environments, dist/build folders, and the SQLite -wal/-shm files (they belong to the database next to them).",
      "A ZFS snapshot of the whole dataset is already consistent. Only a plain file copy of a running database needs care; use the snapshot.",
      "A folder holding a CACHEDIR.TAG file with the standard signature is a cache: skip it.",
    ],
  };
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** Write the manifest (atomic replace). Returns it. Throws only on a disk error: callers that must not fail use `refreshBackupMetadata`. */
export function writeBackupManifest(file: string = backupManifestPath(), places: ManifestPlaces = currentPlaces(), now: Date = new Date()): BackupManifest {
  const manifest = buildBackupManifest(places, now);
  writeJsonAtomic(file, manifest);
  return manifest;
}

/** The manifest as last written, or null when there is none or it is not ours. */
export function readBackupManifest(file: string = backupManifestPath()): BackupManifest | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<BackupManifest> | null;
    return parsed && parsed.v === 1 && Array.isArray(parsed.exclude) ? (parsed as BackupManifest) : null;
  } catch {
    return null;
  }
}

/**
 * Boot and hourly: tag the cache folders that exist and rewrite the manifest.
 * Never throws, so a read-only or half-empty data folder cannot take the server
 * down. Returns the manifest path, or null when it could not be written.
 */
export function refreshBackupMetadata(file: string = backupManifestPath(), places: ManifestPlaces = currentPlaces()): string | null {
  for (const dir of agentCacheDirs(places.agentDir)) tagCacheDir(dir);
  try {
    writeBackupManifest(file, places);
    return file;
  } catch (error) {
    console.warn(`[Cody] backup manifest not written: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
