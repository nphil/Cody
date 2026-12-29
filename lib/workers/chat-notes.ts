import { AUTOMATIC, tellSession } from "../machines/memory-chats";
import type { LateJobsFrame } from "./late-jobs";
import { pageBoard } from "./page-board";

/**
 * What a chat hears of its worker jobs besides their results: its main agent of
 * a helper's job that is overdue, and its page of every job that runs late.
 */

/** The main agent of the chat reads that a helper's job is overdue, unless it is not working. Never rejects. */
export async function tellMainAgent(sessionId: string, agent: string, question: string): Promise<void> {
  const session = globalThis.__ompSessions?.get(sessionId);
  await tellSession(session, `${AUTOMATIC} Your helper \`${agent}\` has been told this about its run_on_worker job, and lets it run: ${question} Ask it (agent://${agent}) if that is not what you expect.`, `late-job-${agent}-${Date.now()}`);
}

/** The jobs of one chat that run late right now. */
export function lateJobsFrame(sessionId: string): LateJobsFrame {
  const jobs = pageBoard().currentJobs().flatMap(({ sessionId: chat, id, agent, what, started, late }) =>
    chat === sessionId && late && started !== null ? [{ id, agent, what, startedAt: started, usualMs: late.usualMs, quietSince: late.quietSince }] : []);
  return { type: "cody_late_jobs", now: Date.now(), jobs };
}

declare global {
  var __codyLateJobs: Map<string, string> | undefined;
}

/** Keep every open chat page up to date about its late jobs. Safe to call again: it starts once a server. */
export function startLateJobs(): void {
  if (globalThis.__codyLateJobs) return;
  /** What each chat's page was last told, for the chats that have late jobs. */
  const told = (globalThis.__codyLateJobs = new Map<string, string>());
  const board = pageBoard();
  board.subscribe((change) => {
    if (change !== "jobs") return;
    const late = new Set(board.currentJobs().filter((job) => job.late).map((job) => job.sessionId));
    for (const sessionId of new Set([...late, ...told.keys()])) {
      const frame = lateJobsFrame(sessionId);
      const text = JSON.stringify(frame.jobs);
      if (told.get(sessionId) === text) continue;
      if (frame.jobs.length > 0) told.set(sessionId, text);
      else told.delete(sessionId);
      globalThis.__ompSessions?.get(sessionId)?.announce?.({ ...frame });
    }
  });
}
