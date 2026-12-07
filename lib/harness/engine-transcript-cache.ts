import { randomBytes } from "crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs";
import path from "path";
import { getAgentDir } from "../omp/paths";
import { isRecord } from "../type-guards";

/**
 * Cody's own copy of an engine chat's last known transcript, for the engines
 * that keep their history themselves and replay it on load (Antigravity). It
 * lets a chat opened before its agent has started paint at once; the replay
 * then refreshes it. One file per chat in `<agent dir>/cody-engine-transcripts/`,
 * written when a turn ends and when a replay lands.
 *
 * Cody's bookkeeping only (0600, atomic temp+rename): deleting it never
 * touches the engine's own history. It goes with the chat's index row
 * (removeEngineSession) and, if the chat was left behind, after 30 days.
 */
const DIRECTORY = "cody-engine-transcripts";
/** Largest file kept. Older messages are dropped first until the rest fits. */
export const ENGINE_TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;
export const ENGINE_TRANSCRIPT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function engineTranscriptDir(): string {
  return path.join(getAgentDir(), DIRECTORY);
}

function fileFor(sessionId: string): string {
  // The id is an engine-minted string: keep it a plain file name.
  return path.join(engineTranscriptDir(), `${sessionId.replace(/[^\w.-]/g, "_").slice(0, 120)}.json`);
}

/** Save the list. Keeps the newest messages that fit in `maxBytes`; an empty list removes the file. Never throws: a failed write costs only the instant paint. */
export function writeEngineTranscript(sessionId: string, messages: readonly unknown[], maxBytes: number = ENGINE_TRANSCRIPT_MAX_BYTES): void {
  if (!sessionId) return;
  try {
    if (messages.length === 0) {
      rmSync(fileFor(sessionId), { force: true });
      return;
    }
    // Sizes first, so a huge chat is cut without serialising it whole twice.
    const parts = messages.map((message) => JSON.stringify(message));
    const overhead = 64;
    let start = parts.length;
    let bytes = overhead;
    while (start > 0) {
      const next = Buffer.byteLength(parts[start - 1]) + 1;
      if (bytes + next > maxBytes) break;
      bytes += next;
      start -= 1;
    }
    if (start === parts.length) {
      rmSync(fileFor(sessionId), { force: true });
      return;
    }
    mkdirSync(engineTranscriptDir(), { recursive: true, mode: 0o700 });
    const target = fileFor(sessionId);
    const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temp, `{"version":1,"savedAt":${Date.now()},"messages":[${parts.slice(start).join(",")}]}\n`, { mode: 0o600 });
    renameSync(temp, target);
  } catch {
    // Best effort.
  }
}

/** The saved list, or null when there is none (or it cannot be read). */
export function readEngineTranscript(sessionId: string): unknown[] | null {
  if (!sessionId) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(fileFor(sessionId), "utf8"));
    if (!isRecord(parsed) || !Array.isArray(parsed.messages) || parsed.messages.length === 0) return null;
    return parsed.messages;
  } catch {
    return null;
  }
}

export function removeEngineTranscript(sessionId: string): void {
  if (!sessionId) return;
  try {
    unlinkSync(fileFor(sessionId));
  } catch {
    // Not there.
  }
}

/** A chat's key changed (Codex-style identity move): carry its saved list along. */
export function renameEngineTranscript(oldSessionId: string, newSessionId: string): void {
  if (!oldSessionId || !newSessionId || oldSessionId === newSessionId) return;
  try {
    renameSync(fileFor(oldSessionId), fileFor(newSessionId));
  } catch {
    // Nothing saved.
  }
}

/** Delete saved lists untouched for `maxAgeMs`. Never throws. */
export async function pruneEngineTranscripts(
  maxAgeMs: number = ENGINE_TRANSCRIPT_MAX_AGE_MS,
  now: number = Date.now(),
  dir: string = engineTranscriptDir(),
): Promise<{ removed: number; bytes: number }> {
  const result = { removed: 0, bytes: 0 };
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return result;
  }
  for (const name of names) {
    if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
    const full = path.join(dir, name);
    try {
      const stat = statSync(full);
      if (!stat.isFile() || now - stat.mtimeMs <= maxAgeMs) continue;
      unlinkSync(full);
      result.removed += 1;
      result.bytes += stat.size;
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  return result;
}
