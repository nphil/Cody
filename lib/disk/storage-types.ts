import type { ClearRefusalCode, UsageScanState } from "./usage-types";
import type { DiskArea } from "./status";

/**
 * What `/api/disk/storage` answers and Settings › Storage draws. Types only: a
 * client component may import this file, never the modules that read the disk.
 *
 * Every number comes from the last disk scan (`measuredAt`) except the disk
 * meters and the running clean-up, which are read when asked. A folder is only
 * ever offered here; whether it may go is decided again on the live disk when
 * it is cleared (lib/disk/usage.ts).
 */

/** One coloured part of the bar. The parts add up to what is used on the disk. */
export type StoragePartId = "projects" | "downloads" | "build" | "programs" | "chats" | "cody" | "other";

export interface StoragePart {
  id: StoragePartId;
  bytes: number;
}

/**
 * Things that can go without anybody missing them, grouped by why:
 * - `downloads`: package caches a tool fetches again when it needs them;
 * - `build`: build output of projects nobody touched for `buildQuietDays`;
 * - `build-recent`: build output still in use lately (never ticked for the person);
 * - `pictures`: images no chat refers to any more (the engine's own sweep);
 * - `replay`: replay data of old chats the engine can drop (its own sweep);
 * - `trash`: what was deleted in the last days and can still be put back.
 */
export type FreeGroupId = "downloads" | "build" | "build-recent" | "pictures" | "replay" | "trash";

export interface FreeItem {
  /** Absolute path: what `free` takes back. */
  path: string;
  /** Short name: the folder below the home folder ("Marquee/rust-modules/target-fast"). */
  name: string;
  /** What it is: a key under `storage.rule.*`. */
  rule: string;
  bytes: number;
  changedMs: number;
}

export interface FreeGroup {
  id: FreeGroupId;
  bytes: number;
  /** Folders, pictures, chats or deleted things in it. */
  count: number;
  /** Folders that can be ticked one by one, biggest first; empty for the groups cleared as a whole. */
  items: FreeItem[];
}

/** A big folder of the person's own that nothing changed for `quietDays`. */
export interface QuietFolder {
  path: string;
  name: string;
  /** The project it sits in, null when the folder is the project itself. */
  project: string | null;
  bytes: number;
  changedMs: number;
}

export interface ProjectFolder {
  path: string;
  /** Path below the project. */
  name: string;
  bytes: number;
  changedMs: number;
  kind: "own" | "build" | "history";
}

export interface StorageProject {
  path: string;
  name: string;
  /** Everything in it. */
  bytes: number;
  /** The part of `bytes` that is build output. */
  buildBytes: number;
  /** Newest change of its own files: build output and git's own folder do not count. */
  changedMs: number;
  /** The biggest folders and files inside, biggest first. */
  folders: ProjectFolder[];
}

export interface FreeRefusal {
  /** Path, or a group id for a group cleared as a whole. */
  target: string;
  name: string;
  code: ClearRefusalCode | "failed";
  detail?: string | number;
}

/** The clean-up a person started: running, or the last one that finished. */
export interface FreeRun {
  startedAt: number;
  finishedAt: number | null;
  total: number;
  done: number;
  /** Measured by the last scan; what the progress bar is drawn against. */
  plannedBytes: number;
  /** Really freed so far, measured before each delete. */
  freedBytes: number;
  /** What it is working on: a `FreeItem` name or a group id. */
  current: string | null;
  refused: FreeRefusal[];
  /** Free space when it started. The disk may give space back later than the delete (snapshots keep deleted files). */
  availableBefore: number;
}

/** A folder that was moved to the archive disk; a link stands at `from`. */
export interface ArchivedFolder {
  from: string;
  to: string;
  name: string;
  bytes: number;
  files: number;
  movedAt: number;
}

export interface StorageArchive {
  path: string;
  /** Null when the archive disk is not mounted right now. */
  availableBytes: number | null;
  folders: ArchivedFolder[];
}

/**
 * Package caches that live on a disk of their own (a cache folder that is a
 * mount from elsewhere): they are not in the bar and not in `groups`, because
 * clearing them gives the bar's disk nothing back.
 */
export interface CacheDisk {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  items: FreeItem[];
}

export interface StorageOverview {
  disk: DiskArea | null;
  /** The temp disk, when it is another one. */
  temp: DiskArea | null;
  /** When the numbers below were measured; null before the first scan. */
  measuredAt: number | null;
  /** False: the scan ran out of time, the numbers are lower bounds. */
  complete: boolean;
  scan: UsageScanState;
  /** The server cannot scan at all (no scanner file). */
  unavailable?: boolean;
  parts: StoragePart[];
  groups: FreeGroup[];
  quiet: QuietFolder[];
  projects: StorageProject[];
  run: FreeRun | null;
  cacheDisk: CacheDisk | null;
  archive: StorageArchive | null;
  buildQuietDays: number;
  quietDays: number;
}

/** `POST {action:"free"}`: what to clear. Paths are `FreeItem` paths; groups are the ones cleared as a whole. */
export interface FreeRequest {
  paths: string[];
  groups: Array<"pictures" | "replay" | "trash">;
}

/** What is known about one of the person's own folders before it is deleted. */
export interface RemoveFacts {
  path: string;
  name: string;
  bytes: number;
  files: number;
  changedMs: number;
  /**
   * Whether another copy exists in git, as far as this folder's repository can
   * tell without contacting anything: `pushed` = everything is committed and on
   * the remote; `partly` = changes or commits exist only here; `none` = not in
   * git at all (or ignored by it), so this is the only copy Cody knows of.
   */
  git: "pushed" | "partly" | "none";
  /** Chats whose folder this is or sits inside it. */
  chats: number;
}

/** `POST {action:"removePreview" | "remove"}` on one of the person's own folders: it goes to the trash, never away at once. */
export interface RemoveAnswer {
  facts?: RemoveFacts;
  refused?: { code: ClearRefusalCode; detail?: string | number };
  /** Set after `remove`: the trash entry that puts it back. */
  trashId?: string;
}
