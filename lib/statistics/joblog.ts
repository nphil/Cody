/**
 * The usage log of calls no omp transcript holds: Cody's own background jobs
 * (chat titles, Distill, the plan keeper, the onboarding planner, web research)
 * and the turns of chats on an ACP engine (Claude Code, Codex, Antigravity).
 *
 * The jobs run `omp -p --no-session`, so the engine keeps no transcript of them
 * and their tokens exist nowhere else. `lib/model-plan/one-shot.ts` hands each
 * finished assistant message to `recordOneShotUsage` (./oneshot), which appends a
 * line here. An ACP engine keeps its transcript in its own format, so
 * `lib/harness/acp-session.ts` hands each turn's usage to
 * `recordEngineChatUsage` (./engine-usage), which appends a line with the
 * reserved purpose `ENGINE_CHAT_PURPOSE`. The indexer folds the lines into the
 * same index the chat transcripts feed. This file is only the format, the
 * append and the pruning.
 */

import fs from "node:fs";
import path from "node:path";
import { asNumber, asString, isRecord } from "../type-guards";
import { daysBetween } from "./days";
import { readUsage, UNKNOWN_LABEL, usageTokens, type RawUsage } from "./scan";
import { RETAIN_DAYS } from "./store";

/** Which kind of background job made a call; this is what the page shows as the worker. */
export type OneShotPurpose = "title" | "distill" | "plan-keeper" | "planner" | "research";

export interface OneShotUsageTag {
  purpose: OneShotPurpose;
  /** The chat the job worked for, when it had one. Decides whose usage it is. */
  sessionId?: string;
}

/** The `purpose` of a line that is a chat turn of an ACP engine rather than a background job. */
export const ENGINE_CHAT_PURPOSE = "engine-chat";

export interface JobLogEntry {
  /** When the call finished (ms). */
  ts: number;
  purpose: string;
  /** '' for a job that belongs to no chat. */
  chat: string;
  provider: string;
  model: string;
  usage: RawUsage;
  /** Engine turns only: the chat's working directory, which decides its project. */
  cwd?: string;
}

const LOG_PREFIX = "oneshot-";
const LOG_NAME_RE = /^oneshot-(\d{4})-(\d{2})\.jsonl$/;

/** `oneshot-2026-11.jsonl`: one log per UTC month, so old ones can be deleted whole. */
export function jobLogName(ts: number): string {
  return `${LOG_PREFIX}${new Date(ts).toISOString().slice(0, 7)}.jsonl`;
}

/** Whether `name` is a job log, and if so the first day of the month it holds. */
export function jobLogMonth(name: string): string | null {
  const match = LOG_NAME_RE.exec(name);
  return match ? `${match[1]}-${match[2]}-01` : null;
}

/** An assistant message from omp's json mode as a log entry, or null when it reported no usage. */
export function toJobLogEntry(tag: OneShotUsageTag, message: unknown, ts: number): JobLogEntry | null {
  if (!isRecord(message)) return null;
  const usage = readUsage(message.usage);
  if (!usage || usageTokens(usage) + usage.costTotal === 0) return null;
  return {
    ts,
    purpose: tag.purpose,
    chat: tag.sessionId ?? "",
    provider: asString(message.provider) || UNKNOWN_LABEL,
    model: asString(message.model) || UNKNOWN_LABEL,
    usage,
  };
}

/** One log line back into an entry; null for anything that is not one. */
export function parseJobLogLine(line: string): JobLogEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const ts = asNumber(parsed.ts);
  const purpose = asString(parsed.purpose);
  const usage = readUsage(parsed.usage);
  if (!ts || ts <= 0 || !purpose || !usage) return null;
  const cwd = asString(parsed.cwd);
  return {
    ts,
    purpose,
    chat: asString(parsed.chat) ?? "",
    provider: asString(parsed.provider) || UNKNOWN_LABEL,
    model: asString(parsed.model) || UNKNOWN_LABEL,
    usage,
    ...(cwd ? { cwd } : {}),
  };
}

/** Appends one entry to its month's log in `dir`. Throws on I/O failure; the caller decides what that means. */
export function appendJobLog(dir: string, entry: JobLogEntry): void {
  const { usage } = entry;
  const line = JSON.stringify({
    ts: entry.ts,
    purpose: entry.purpose,
    chat: entry.chat,
    provider: entry.provider,
    model: entry.model,
    ...(entry.cwd ? { cwd: entry.cwd } : {}),
    usage: {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      cost: { input: usage.costInput, output: usage.costOutput, cacheRead: usage.costCacheRead, cacheWrite: usage.costCacheWrite, total: usage.costTotal },
    },
  });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(dir, jobLogName(entry.ts)), `${line}\n`, { mode: 0o600 });
}

/** A log is kept this long past retention, so a month the index still reads from is never cut short. */
const LOG_GRACE_DAYS = 62;

/**
 * Deletes the logs whose whole month is past retention. `today` is YYYY-MM-DD.
 * Returns the names removed. The indexer runs it with every pass; the server's
 * housekeeping runs it on its own, so logs of an install nobody opens
 * Statistics on still stop growing.
 */
export function pruneJobLogFiles(dir: string, today: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const month = jobLogMonth(name);
    if (month === null || daysBetween(month, today) <= RETAIN_DAYS + LOG_GRACE_DAYS) continue;
    fs.rmSync(path.join(dir, name), { force: true });
    removed.push(name);
  }
  return removed;
}
