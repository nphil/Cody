import fs from "fs";
import path from "path";
import { getAgentDir } from "../omp/paths";

/**
 * Where a handoff transcript lives: `<agent dir>/cody-handoffs/`. Cody's own
 * state, never the engine's session files. Directory 0700, files 0600 (a
 * handoff is a readable copy of a whole chat).
 */
const DIRECTORY = "cody-handoffs";

export const HANDOFF_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function handoffDir(): string {
  return path.join(getAgentDir(), DIRECTORY);
}

/** Write one handoff file and return its absolute path. */
export function writeHandoffFile(fromSessionId: string, markdown: string, now: number = Date.now()): string {
  const dir = handoffDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const safeId = fromSessionId.replace(/[^\w.-]/g, "_").slice(0, 80) || "chat";
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `${safeId}-${stamp}.md`);
  fs.writeFileSync(file, markdown, { mode: 0o600 });
  return file;
}

export interface HandoffPruneResult {
  removed: number;
  bytes: number;
}

/** Delete handoff files older than `maxAgeMs`. Never throws: a file that vanished or cannot be removed is skipped. */
export async function pruneHandoffFiles(
  maxAgeMs: number = HANDOFF_MAX_AGE_MS,
  now: number = Date.now(),
  dir: string = handoffDir(),
): Promise<HandoffPruneResult> {
  const result: HandoffPruneResult = { removed: 0, bytes: 0 };
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return result;
  }
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const full = path.join(dir, name);
    try {
      const stat = await fs.promises.lstat(full);
      if (!stat.isFile() || now - stat.mtimeMs <= maxAgeMs) continue;
      await fs.promises.unlink(full);
      result.removed += 1;
      result.bytes += stat.size;
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  return result;
}
