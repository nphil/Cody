import { asNumber, asString, isRecord } from "../type-guards";

/**
 * A worker job that runs clearly longer than usual, or prints nothing for a
 * while (overdue.ts), as the chat's page shows it beside the helper it belongs
 * to: a helper's row said "running" for two hours over a test that hung.
 * Browser-safe: the server fills it in (chat-notes.ts), the page reads it.
 */
export interface LateJobView {
  id: string;
  /** The helper it belongs to; null for the main agent, whose own tool card says it. */
  agent: string | null;
  what: string;
  /** Epoch ms, as is `quietSince`: nothing was printed since then. */
  startedAt: number;
  /** What is usual on its machine, ms; null when nothing is known. */
  usualMs: number | null;
  quietSince: number;
}

/** Every late job of a chat; sent when one of them changes and to a page that attaches. */
export interface LateJobsFrame {
  type: "cody_late_jobs";
  /** The server's clock when it was sent. */
  now: number;
  jobs: LateJobView[];
}

/** The jobs of a frame, their times moved to this device's clock. */
export function readLateJobs(frame: Record<string, unknown>, receivedAt: number): LateJobView[] {
  const shift = receivedAt - (asNumber(frame.now) ?? receivedAt);
  if (!Array.isArray(frame.jobs)) return [];
  return frame.jobs.flatMap((job: unknown) => {
    if (!isRecord(job)) return [];
    const id = asString(job.id);
    const what = asString(job.what);
    const startedAt = asNumber(job.startedAt);
    const quietSince = asNumber(job.quietSince);
    if (!id || !what || startedAt === undefined || quietSince === undefined) return [];
    return [{ id, what, agent: asString(job.agent) ?? null, startedAt: startedAt + shift, quietSince: quietSince + shift, usualMs: asNumber(job.usualMs) ?? null }];
  });
}

/** `1h 10m`, `12m`, `<1m`: nobody needs the seconds of a job that is late. */
export function lateTime(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "<1m";
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
}

/** A silence shorter than this is not worth a word. */
export const WORTH_SILENCE_MS = 5 * 60_000;
