import * as fs from "node:fs";
import * as path from "node:path";
import { readEnv } from "../env";
import { getAgentDir } from "../omp/paths";
import { isRecord } from "../type-guards";
import type { ArchivedFolder, StorageArchive } from "./storage-types";

/**
 * The archive disk: a slower, bigger one (`/archive`, or `CODY_ARCHIVE_DIR`)
 * that finished folders are moved to, with a link left in their place. This
 * file only reads: `bin/cody-archive.mjs` compares, links and keeps the ledger,
 * and the disk is meant to be mounted read-only, so that nothing an agent runs
 * can delete from it.
 */

const DEFAULT_ARCHIVE_DIR = "/archive";

export function archiveDir(): string {
  return path.resolve(readEnv("ARCHIVE_DIR")?.trim() || DEFAULT_ARCHIVE_DIR);
}

/** Free bytes on the archive disk; null when it is not mounted (then its path is missing, or a folder of the data disk). */
function availableBytes(dir: string): number | null {
  try {
    if (fs.statSync(dir).dev === fs.statSync(getAgentDir()).dev) return null;
    const stat = fs.statfsSync(dir);
    return stat.bavail * stat.bsize;
  } catch {
    return null;
  }
}

/** The folders the ledger lists, newest first. A line that is not whole is skipped. */
export function readArchivedFolders(): ArchivedFolder[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "cody-archive.json"), "utf8"));
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.folders)) return [];
  const folders: ArchivedFolder[] = [];
  for (const entry of parsed.folders) {
    if (!isRecord(entry) || typeof entry.from !== "string" || typeof entry.to !== "string") continue;
    const { from, to, bytes, files, movedAt } = entry;
    if (typeof bytes !== "number" || typeof files !== "number" || typeof movedAt !== "number") continue;
    folders.push({ from, to, name: path.basename(from), bytes, files, movedAt });
  }
  return folders.sort((a, b) => b.movedAt - a.movedAt);
}

/** Null when this install has no archive: no disk there and nothing ever moved to one. */
export function readArchive(): StorageArchive | null {
  const dir = archiveDir();
  const available = availableBytes(dir);
  const folders = readArchivedFolders();
  if (available === null && folders.length === 0) return null;
  return { path: dir, availableBytes: available, folders };
}
