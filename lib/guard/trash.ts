import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DISK_CRITICAL_FREE_FRACTION, DISK_LOW_FREE_FRACTION } from "../disk/status";
import { getAgentDir } from "../omp/paths";
import { isRecord } from "../type-guards";

/**
 * The delete guard's trash (docker/guard/cody_guard.py is the other half; the layout is the shared
 * contract in docs/agents/safety.md): `<root>/<YYYYMMDDTHHMMSS>-<6 hex>/` holding the moved items and a
 * `meta.json`. The guard moves things in with a rename; this module lists, restores and prunes them for
 * Cody's own page and housekeeping, and lets other Cody code (`moveToTrash`) use the same trash instead
 * of deleting. No `@/` imports: server-side, shared with bin/ scripts.
 */

export const TRASH_KEEP_MS = 3 * 24 * 3_600_000;
export const TRASH_CAP_BYTES = 20 * 1024 ** 3;
/** On a low disk the trash makes room before chats are asked to, but not from what went in this recently (unless the disk is critical). */
export const TRASH_ROOM_AFTER_MS = 6 * 3_600_000;
const COUNT_CAP = 100_000;

export interface TrashItem {
  original: string;
  stored: string;
  files: number;
  bytes: number;
  /** True when `files` stopped counting at the cap. */
  capped?: boolean;
}

export interface TrashEntry {
  id: string;
  /** ISO time it was moved in. */
  at: string;
  session: string;
  workspace: string;
  argv: string[];
  items: TrashItem[];
}

export type TrashErrorCode = "bad_id" | "not_found" | "exists" | "missing" | "other_filesystem";

export class TrashError extends Error {
  constructor(readonly code: TrashErrorCode, message: string, readonly path?: string) {
    super(message);
  }
}

export function trashRoot(): string {
  const configured = process.env.CODY_TRASH_DIR?.trim();
  return path.resolve(configured || path.join(process.env.CODY_GUARD_DATA?.trim() || "/data", ".cody-trash"));
}

export function auditLogPath(): string {
  return process.env.CODY_GUARD_LOG?.trim() || path.join(getAgentDir(), "cody-guard", "audit.jsonl");
}

const ID_PATTERN = /^\d{8}T\d{6}-[0-9a-f]{6}$/;

function stamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").slice(0, 15);
}

function parseEntry(value: unknown, id: string): TrashEntry | null {
  if (!isRecord(value) || value.id !== id || !Array.isArray(value.items)) return null;
  const items: TrashItem[] = [];
  for (const raw of value.items) {
    if (!isRecord(raw) || typeof raw.original !== "string" || typeof raw.stored !== "string") continue;
    items.push({
      original: raw.original,
      stored: raw.stored,
      files: typeof raw.files === "number" ? raw.files : 0,
      bytes: typeof raw.bytes === "number" ? raw.bytes : 0,
      ...(raw.capped === true ? { capped: true } : {}),
    });
  }
  return {
    id,
    at: typeof value.at === "string" ? value.at : "",
    session: typeof value.session === "string" ? value.session : "",
    workspace: typeof value.workspace === "string" ? value.workspace : "",
    argv: Array.isArray(value.argv) ? value.argv.filter((a): a is string => typeof a === "string") : [],
    items,
  };
}

async function readEntry(root: string, id: string): Promise<TrashEntry | null> {
  try {
    return parseEntry(JSON.parse(await fs.promises.readFile(path.join(root, id, "meta.json"), "utf8")), id);
  } catch {
    return null;
  }
}

/** Every entry with a readable `meta.json`, newest first. */
export async function listTrash(): Promise<TrashEntry[]> {
  const root = trashRoot();
  let names: string[];
  try {
    names = (await fs.promises.readdir(root)).filter((name) => ID_PATTERN.test(name));
  } catch {
    return [];
  }
  const entries = (await Promise.all(names.map((name) => readEntry(root, name)))).filter((entry): entry is TrashEntry => entry !== null);
  return entries.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Put an entry's items back. In place only when the original path is free; `alongside` puts each next to
 * it as `<name>.restored-<last 6 of the id>`. Never overwrites: the whole restore is refused before the
 * first move when any in-place target is taken. Returns the paths that were restored.
 */
export async function restoreTrash(id: string, options: { alongside?: boolean } = {}): Promise<string[]> {
  if (!ID_PATTERN.test(id)) throw new TrashError("bad_id", "That is not a trash id.");
  const root = trashRoot();
  const entry = await readEntry(root, id);
  if (!entry) throw new TrashError("not_found", "That trash entry is gone.");
  const folder = path.join(root, id);
  const plan: Array<{ from: string; to: string }> = [];
  for (const item of entry.items) {
    if (path.dirname(item.stored) !== folder || !(await exists(item.stored))) {
      throw new TrashError("missing", `${item.original} is no longer in the trash.`, item.original);
    }
    let target = item.original;
    if (await exists(target)) {
      if (!options.alongside) {
        throw new TrashError("exists", `${item.original} already exists, so nothing was restored. Restore it alongside instead.`, item.original);
      }
      target = `${item.original}.restored-${id.slice(-6)}`;
      for (let n = 2; await exists(target); n += 1) target = `${item.original}.restored-${id.slice(-6)}-${n}`;
    }
    plan.push({ from: item.stored, to: target });
  }
  const restored: string[] = [];
  for (const { from, to } of plan) {
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.rename(from, to);
    restored.push(to);
  }
  await fs.promises.rm(folder, { recursive: true, force: true });
  return restored;
}

async function countTree(target: string): Promise<{ files: number; bytes: number; capped: boolean }> {
  const stat = await fs.promises.lstat(target);
  if (!stat.isDirectory()) return { files: 1, bytes: stat.size, capped: false };
  let files = 0;
  let bytes = 0;
  const pending = [target];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    const children = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      files += 1;
      const full = path.join(dir, child.name);
      if (child.isDirectory()) pending.push(full);
      else bytes += (await fs.promises.lstat(full).catch(() => null))?.size ?? 0;
      if (files >= COUNT_CAP) return { files, bytes, capped: true };
    }
  }
  return { files, bytes, capped: false };
}

/**
 * Move one path into the trash (a rename, so instant) instead of deleting it, as its own entry. Throws a
 * `TrashError("other_filesystem")` when the path is on another filesystem than the trash: the caller decides
 * whether to delete for real. `meta.argv` names what asked (a label is fine).
 */
export async function moveToTrash(
  absPath: string,
  meta: { session?: string; reason?: string; workspace?: string; argv?: string[] } = {},
): Promise<{ id: string; stored: string; files: number; bytes: number }> {
  const original = path.resolve(absPath);
  const root = trashRoot();
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  const [source, target] = await Promise.all([fs.promises.lstat(original), fs.promises.stat(root)]);
  if (source.dev !== target.dev) throw new TrashError("other_filesystem", `${original} is on another filesystem than the trash.`, original);
  const id = `${stamp(new Date())}-${randomBytes(3).toString("hex")}`;
  const folder = path.join(root, id);
  await fs.promises.mkdir(folder, { mode: 0o700 });
  const counted = await countTree(original);
  const stored = path.join(folder, `0-${path.basename(original) || "item"}`);
  await fs.promises.rename(original, stored);
  const entry: TrashEntry = {
    id,
    at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    session: meta.session ?? "",
    workspace: meta.workspace ?? "",
    argv: meta.argv ?? (meta.reason ? [meta.reason] : []),
    items: [{ original, stored, files: counted.files, bytes: counted.bytes, ...(counted.capped ? { capped: true } : {}) }],
  };
  await fs.promises.writeFile(path.join(folder, "meta.json"), JSON.stringify(entry));
  return { id, stored, files: counted.files, bytes: counted.bytes };
}

export interface TrashPruneReport {
  removed: number;
  bytes: number;
}

/** Size and free space of the trash's disk, or null when it cannot be read. */
function trashDisk(root: string): { total: number; free: number } | null {
  try {
    const stat = fs.statfsSync(root);
    return stat.blocks > 0 ? { total: stat.blocks * stat.bsize, free: stat.bavail * stat.bsize } : null;
  } catch {
    return null;
  }
}

/**
 * Housekeeping: entries older than `maxAgeMs` go; then, oldest first, entries go while the trash is over
 * `capBytes`, or until they add up to what its disk is short of the "low" line (lib/disk/status.ts; the
 * newest {@link TRASH_ROOM_AFTER_MS} stay unless it is critical). They are added up, not read back from
 * the disk: ZFS says late what was freed, and nothing at all of what a snapshot still holds, which would
 * empty the whole trash for a few GB. Never touches anything that is not an entry folder. Removal is
 * Node's own (never the guarded `rm`).
 */
export async function pruneTrash(options: { now?: number; maxAgeMs?: number; capBytes?: number; disk?: { total: number; free: number } | null } = {}): Promise<TrashPruneReport> {
  const root = trashRoot();
  const now = options.now ?? Date.now();
  const maxAge = options.maxAgeMs ?? TRASH_KEEP_MS;
  const cap = options.capBytes ?? TRASH_CAP_BYTES;
  const disk = options.disk === undefined ? trashDisk(root) : options.disk;
  let short = disk ? disk.total * DISK_LOW_FREE_FRACTION - disk.free : 0;
  const roomAfter = disk && disk.free < disk.total * DISK_CRITICAL_FREE_FRACTION ? 0 : TRASH_ROOM_AFTER_MS;
  let names: string[];
  try {
    names = (await fs.promises.readdir(root)).filter((name) => ID_PATTERN.test(name));
  } catch {
    return { removed: 0, bytes: 0 };
  }
  const rows: Array<{ id: string; at: number; bytes: number }> = [];
  for (const id of names) {
    const entry = await readEntry(root, id);
    const stat = await fs.promises.stat(path.join(root, id)).catch(() => null);
    if (!stat) continue;
    const at = entry?.at ? Date.parse(entry.at) : NaN;
    rows.push({ id, at: Number.isFinite(at) ? at : stat.mtimeMs, bytes: entry ? entry.items.reduce((sum, item) => sum + item.bytes, 0) : 0 });
  }
  rows.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  let total = rows.reduce((sum, row) => sum + row.bytes, 0);
  const report: TrashPruneReport = { removed: 0, bytes: 0 };
  for (const row of rows) {
    const age = now - row.at;
    if (age <= maxAge && total <= cap && !(short > 0 && age >= roomAfter)) break;
    await fs.promises.rm(path.join(root, row.id), { recursive: true, force: true });
    total -= row.bytes;
    short -= row.bytes;
    report.removed += 1;
    report.bytes += row.bytes;
  }
  return report;
}
