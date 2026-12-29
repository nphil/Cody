import { formatDuration, formatPercent } from "./format";
import { WORTH_SILENCE_MS } from "./late-jobs";

/**
 * A running job that is worth a word to the agent that started it. The agent
 * waits for the call and sees nothing of it: one helper sat for two hours in
 * front of a test that hung (usually ten minutes, not one line of output), and
 * Cody, which knew both, said so only at the end.
 *
 * It is a question, never a verdict, and Cody ends nothing for it: a job may
 * well take three times as long as the ones before it. So it has to be long for
 * jobs like it AND silent before anybody is asked. The figures were chosen on
 * the 2,700 jobs of five weeks: time alone would have asked 97 times, and 76 of
 * those jobs were fine; most builds here end in `| tail`, so silence alone says
 * nothing either.
 */

/** How long jobs like this one took on this machine: typically, and at most. */
export interface Usual {
  typicalMs: number;
  longestMs: number;
}

/** Nobody is asked about a job younger than this. */
export const MIN_RUN_MS = 15 * 60_000;
/** Overdue from this many times the typical run, and longer than the longest one by {@link OVER_LONGEST}. */
export const OVER_TYPICAL = 3;
export const OVER_LONGEST = 1.5;
/** No output for this long is silence; for a job nothing is known about it takes {@link MIN_RUN_MS}. */
export const QUIET_MS = 10 * 60_000;
/** A job that does print is asked about at this many times the point where a silent one is. */
export const TALKING_FACTOR = 2;
/** From this many times the typical run its status line says what is usual. */
export const LATE_FACTOR = 1.5;
/** Shorter than this nothing is called late. */
const MIN_LATE_MS = 5 * 60_000;

export interface RunningJob {
  /** How long it has run, and how long ago it last printed something (since its start when it never did). A machine that stood still counts for neither. */
  ranMs: number;
  quietMs: number;
  usual: Usual | null;
  /** When its agent was last asked about it, in `ranMs`; null: not yet. */
  askedAtMs: number | null;
}

/** Whether to ask now. After the first time the next question comes when the job has run twice as long. */
export function shouldAsk({ ranMs, quietMs, usual, askedAtMs }: RunningJob): boolean {
  const from = askedAtMs !== null ? 2 * askedAtMs : usual ? Math.max(MIN_RUN_MS, OVER_TYPICAL * usual.typicalMs, OVER_LONGEST * usual.longestMs) : MIN_RUN_MS;
  if (ranMs < from) return false;
  if (quietMs >= (usual ? QUIET_MS : MIN_RUN_MS)) return true;
  // One nothing is known about and that prints is simply a long job.
  return usual !== null && ranMs >= TALKING_FACTOR * from;
}

/** It takes clearly longer than usual, or has been silent for a while beyond that: worth showing, long before it is worth asking. */
export function isLate({ ranMs, quietMs, usual }: Pick<RunningJob, "ranMs" | "quietMs" | "usual">): boolean {
  if (ranMs < MIN_LATE_MS) return false;
  return usual ? ranMs >= LATE_FACTOR * usual.typicalMs : quietMs >= QUIET_MS;
}

/** What the status line adds for a late job: " (usually 10 min, no output for 40 min)"; empty when there is nothing to say. */
export function lateSuffix(job: Pick<RunningJob, "ranMs" | "quietMs" | "usual">): string {
  if (!isLate(job)) return "";
  const parts: string[] = [];
  if (job.usual) parts.push(`usually ${formatDuration(job.usual.typicalMs)}`);
  if (job.quietMs >= WORTH_SILENCE_MS) parts.push(job.quietMs >= job.ranMs ? "no output yet" : `no output for ${formatDuration(job.quietMs)}`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/** What its processes do right now, read once when its agent is asked (activity.ts). */
export interface JobActivity {
  /** Processor time it uses, in cores. */
  cores: number;
  /** Its busiest processes, or, when none is, its last ones: `name` and how much of a core each uses. */
  processes: { name: string; cores: number }[];
}

export interface Question extends RunningJob {
  /** Where it runs, as the agent reads it: `worker "Gaming PC"`. */
  where: string;
  /** Its limit, ms: when Cody ends it. */
  limitMs: number;
  lines: number;
  lastLine: string | null;
  logPath: string | null;
  activity: JobActivity | null;
}

/** What the agent reads. */
export function questionText(question: Question): string {
  const { ranMs, quietMs, usual, where, limitMs, lines, lastLine, logPath, activity } = question;
  const out = [`This job has run for ${formatDuration(ranMs)} on ${where}. Is it stuck?`];
  if (usual) {
    out.push(`Jobs like it took ${formatDuration(usual.typicalMs)} there, the longest ${formatDuration(usual.longestMs)}.`);
  }
  if (lines === 0) out.push("It has printed nothing so far.");
  else out.push(`Its last output came ${formatDuration(quietMs)} ago${lastLine ? `: ${JSON.stringify(lastLine)}` : ""}.`);
  if (activity) {
    const names = activity.processes.map(({ name, cores }) => `${name} ${formatPercent(cores)}`).join(", ");
    out.push(activity.processes.length === 0 ? "None of its processes could be found." : activity.cores < 0.05 ? `It uses no processor time, so it waits for something (${names}).` : `It uses ${formatPercent(activity.cores)} of one core (${names}).`);
  }
  if (logPath) out.push(`Its output so far is in ${logPath}.`);
  out.push(`Cody does not end it before its limit (${formatDuration(limitMs)}). Look at what it is doing: if it hangs, end it and fix the cause; if it only takes long, let it run.`);
  return out.join(" ");
}
