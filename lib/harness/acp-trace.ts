import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from "fs";
import path from "path";
import { getAgentDir } from "../omp/paths";
import { tagCacheDir } from "../backup/cachedir";

/**
 * A privacy-safe recorder for ACP `session/update` frames, for finding out what
 * an agent really sends (Antigravity's Orchestrator streams shapes nobody has
 * documented). Off unless `CODY_ACP_TRACE=1` is set in the server's
 * environment, except for an engine whose spec asks for it by default
 * (Antigravity: its owner cannot easily set container env vars), where
 * `CODY_ACP_TRACE=0` switches it off. When on, every frame becomes one JSON line in
 * `<agent dir>/cody-acp-trace/<session id>.jsonl`: the update kind and the KEY
 * PATHS of the frame with each value reduced to its type. Text, titles, file
 * paths, commands and ids never reach the file; only a short list of
 * enum-like fields (`type`, `status`, `kind`, ...) keep a lowercase value,
 * because the shape is unreadable without them. A file stops growing at 2 MB,
 * at most 50 files are kept (oldest removed), and files older than three days
 * are removed by housekeeping.
 */

export const ACP_TRACE_DIR = "cody-acp-trace";
export const ACP_TRACE_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/** Keys whose value is a short enum, safe and necessary to keep. */
const ENUM_KEYS = new Set(["sessionUpdate", "type", "status", "kind", "role", "priority", "stopReason", "window", "category", "outcome"]);
const ENUM_VALUE = /^[a-z][a-z0-9_.:-]{0,31}$/;
const MAX_DEPTH = 6;
const MAX_PATHS = 120;

export const ACP_TRACE_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const ACP_TRACE_MAX_FILES = 50;

/** `CODY_ACP_TRACE=1` turns it on, `0` turns it off; unset follows the engine's default. */
export function acpTraceEnabled(onByDefault = false): boolean {
  const setting = process.env.CODY_ACP_TRACE;
  if (setting === "1") return true;
  if (setting === "0") return false;
  return onByDefault;
}

/** Bytes written per file this process, so the size cap costs no stat per frame. */
const written = new Map<string, number>();

/** Every key path of a value with its type, e.g. `content.type=text`, `_meta.subagent_id:string`. Values are never copied. */
export function keyPaths(value: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown, prefix: string, key: string, depth: number): void => {
    if (out.length >= MAX_PATHS) return;
    if (Array.isArray(node)) {
      out.push(`${prefix}:array(${node.length})`);
      if (depth < MAX_DEPTH && node.length > 0) walk(node[0], `${prefix}[]`, "", depth + 1);
      return;
    }
    if (node && typeof node === "object") {
      if (depth >= MAX_DEPTH) {
        out.push(`${prefix}:object`);
        return;
      }
      for (const [name, child] of Object.entries(node as Record<string, unknown>)) {
        walk(child, prefix ? `${prefix}.${name}` : name, name, depth + 1);
      }
      return;
    }
    if (typeof node === "string") {
      out.push(ENUM_KEYS.has(key) && ENUM_VALUE.test(node) ? `${prefix}=${node}` : `${prefix}:string`);
      return;
    }
    out.push(`${prefix}:${node === null ? "null" : typeof node}`);
  };
  walk(value, "", "", 0);
  return out;
}

function safeFileName(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "session";
}

/** One line per update. Never throws: a trace that cannot be written must not cost the chat. */
export function recordAcpFrame(sessionId: string, kind: string, update: unknown, onByDefault = false): void {
  if (!acpTraceEnabled(onByDefault)) return;
  try {
    const dir = path.join(getAgentDir(), ACP_TRACE_DIR);
    const file = path.join(dir, `${safeFileName(sessionId)}.jsonl`);
    let size = written.get(file);
    if (size === undefined) {
      mkdirSync(dir, { recursive: true });
      tagCacheDir(dir);
      size = statSizeOrZero(file);
      if (size === 0) pruneAcpTraces(ACP_TRACE_MAX_AGE_MS, Date.now(), dir, ACP_TRACE_MAX_FILES - 1);
    }
    if (size >= ACP_TRACE_MAX_FILE_BYTES) {
      written.set(file, size);
      return;
    }
    const line = `${JSON.stringify({ t: Date.now(), kind, paths: keyPaths(update) })}\n`;
    appendFileSync(file, line);
    written.set(file, size + line.length);
  } catch {
    // Best effort.
  }
}

function statSizeOrZero(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** Delete trace files not written for `maxAgeMs`, then the oldest beyond `keep` files. Never throws. */
export function pruneAcpTraces(
  maxAgeMs: number = ACP_TRACE_MAX_AGE_MS,
  now: number = Date.now(),
  dir: string = path.join(getAgentDir(), ACP_TRACE_DIR),
  keep: number = ACP_TRACE_MAX_FILES,
): { removed: number; bytes: number } {
  const result = { removed: 0, bytes: 0 };
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return result;
  }
  const kept: { full: string; mtimeMs: number; size: number }[] = [];
  const remove = (full: string, size: number): void => {
    rmSync(full, { force: true });
    written.delete(full);
    result.removed += 1;
    result.bytes += size;
  };
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const full = path.join(dir, name);
    try {
      const stat = statSync(full);
      if (!stat.isFile()) continue;
      if (now - stat.mtimeMs > maxAgeMs) remove(full, stat.size);
      else kept.push({ full, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  kept.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const old of kept.slice(Math.max(0, keep))) {
    try {
      remove(old.full, old.size);
    } catch {
      // Not ours to remove.
    }
  }
  return result;
}
