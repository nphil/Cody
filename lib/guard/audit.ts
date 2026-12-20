import * as fs from "node:fs";
import * as path from "node:path";
import { auditLogPath } from "./trash";

/**
 * The delete guard's audit log (`<agent dir>/cody-guard/audit.jsonl`, one JSON line per destructive action
 * outside the chat's workspace, or blocked): written by docker/guard/cody_guard.py, pruned here by
 * housekeeping. No `@/` imports.
 */

export const AUDIT_KEEP_MS = 30 * 24 * 3_600_000;
export const AUDIT_MAX_BYTES = 20 * 1024 * 1024;

export interface AuditPruneReport {
  removedLines: number;
}

/** Drop lines older than `maxAgeMs`, then the oldest lines until the file fits `maxBytes`. A line that is not JSON with an `at` time is kept until the size rule reaches it. Rewritten atomically. */
export function pruneAuditLog(options: { now?: number; maxAgeMs?: number; maxBytes?: number; file?: string } = {}): AuditPruneReport {
  const file = options.file ?? auditLogPath();
  const now = options.now ?? Date.now();
  const maxAge = options.maxAgeMs ?? AUDIT_KEEP_MS;
  const maxBytes = options.maxBytes ?? AUDIT_MAX_BYTES;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { removedLines: 0 };
  }
  const all = text.split("\n").filter((line) => line !== "");
  let lines = all.filter((line) => {
    try {
      const at = Date.parse((JSON.parse(line) as { at?: unknown }).at as string);
      return !Number.isFinite(at) || now - at <= maxAge;
    } catch {
      return true;
    }
  });
  let size = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
  let drop = 0;
  while (size > maxBytes && drop < lines.length) size -= Buffer.byteLength(lines[drop++]) + 1;
  lines = lines.slice(drop);
  if (lines.length === all.length) return { removedLines: 0 };
  const temp = path.join(path.dirname(file), `.audit-${process.pid}.tmp`);
  fs.writeFileSync(temp, lines.length > 0 ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
  fs.renameSync(temp, file);
  return { removedLines: all.length - lines.length };
}
