// Loaded by omp itself (Bun), not by Cody's bundler: keep this file free of
// Cody imports so it resolves from any install location. lib/rpc-manager.ts
// reads the status line by the same key; lib/omp/cody-left-jobs.test.mjs runs
// the two against each other.
//
// A job started with `command &` does not keep the agent's turn open, and under
// a host like Cody omp drops its result once the turn is over. An agent that
// ended its turn to wait for such a job was never woken, and Cody, seeing an
// idle chat, closed the engine ten minutes later and the job with it (two
// chats lost a night's work that way on 2026-12-29).
//
// So when the main agent's turn ends with jobs still going, this says so in a
// status line. The person sees it, and Cody keeps the engine while it is there.
// When a job ends, the agent gets a turn. It registers no tool_call or
// tool_result handler on purpose: any such handler switches off omp's
// speculative launch of tool calls.

/** The status line's key, which the chat shows as its label. */
export const LEFT_JOBS_STATUS = "Still running";

export interface LeftJobsTiming {
  lookEveryMs: number;
  /** An engine costs 0.6 to 0.8 GB. After this long the agent is asked whether it still needs the job. */
  askAfterMs: number;
}

const TIMING: LeftJobsTiming = { lookEveryMs: 5_000, askAfterMs: 12 * 60 * 60_000 };
const STATUS_CHARS = 80;

interface Job {
  id: string;
  type?: string;
  status?: string;
  label?: string;
  intent?: string;
  startTime?: number;
  endTime?: number;
}

interface Context {
  agent?: { kind?: string };
  ui: { setStatus(key: string, text: string | undefined): void };
  getAsyncJobSnapshot?(): { running: Job[]; recent: Job[] } | null;
}

interface AgentEnd {
  messages?: unknown[];
  /** Not the end: a reminder follows, or omp itself waits for work that holds the turn. */
  willContinue?: boolean;
}

interface OmpApi {
  on(event: "agent_end", handler: (event: AgentEnd, ctx: Context) => void): void;
  on(event: "agent_start" | "session_switch" | "session_shutdown", handler: () => void): void;
  sendMessage(
    message: { customType: string; content: string; display: boolean; attribution: "agent"; details: unknown },
    options: { triggerTurn: boolean; deliverAs?: "aside" },
  ): void;
}

interface Watch {
  ctx: Context;
  jobs: Map<string, Job>;
  since: number;
  timer: ReturnType<typeof setInterval>;
}

function what(job: Job): string {
  const text = (job.intent || job.label || job.id).replace(/\s+/g, " ").trim();
  return text.length > STATUS_CHARS ? `${text.slice(0, STATUS_CHARS - 1)}…` : text;
}

function statusLine(jobs: Job[]): string {
  return jobs.length === 1 ? what(jobs[0]) : `${what(jobs[0])}, and ${jobs.length - 1} more`;
}

function lasted(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function line(job: Job): string {
  const outcome = job.status === "completed" || job.status === "failed" ? job.status : "ended";
  const after = job.startTime && job.endTime ? ` after ${lasted(job.endTime - job.startTime)}` : "";
  return `- \`${job.id}\` (${what(job)}): ${outcome}${after}`;
}

const FROM_CODY = "This is an automatic message from Cody, not from the user.";

export function endedMessage(ended: Job[], running: Job[]): string {
  const [who, one] = ended.length === 1 ? ["A background job you left running has", ended[0].id] : [`${ended.length} background jobs you left running have`, "<id>"];
  return [
    `${FROM_CODY} ${who} ended:`,
    ...ended.map(line),
    ...(running.length > 0 ? [`Still going: ${running.map((job) => `\`${job.id}\` (${what(job)})`).join(", ")}. You will be told when that ends too.`] : []),
    `Read the output now (\`proc://${one}\`, kept for a few minutes), then carry on with what was waiting for it. If nothing was, say so in one line.`,
  ].join("\n");
}

export function stillNeededMessage(running: Job[], afterMs: number): string {
  return [
    `${FROM_CODY} ${running.length === 1 ? "A background job" : `${running.length} background jobs`} you left running ${running.length === 1 ? "is" : "are"} still going after ${lasted(afterMs)}, and Cody keeps this chat's engine in memory for it:`,
    ...running.map((job) => `- \`${job.id}\` (${what(job)})`),
    "End what is no longer needed. Leave what is: you will be told when it ends. Something meant to run for good belongs in a named service (`bash` with `name`). Answer in one line.",
  ].join("\n");
}

interface Message {
  role?: unknown;
  stopReason?: unknown;
  content?: unknown;
}

/**
 * The person pressed Stop: what they stopped is not started again by a job that was part of it. Not so an empty turn
 * right after omp's reminder of open to-dos: Cody cancels that one itself when the reply asked the person something
 * (`todo_reminder` in lib/rpc-manager.ts), and omp reports both the same way.
 */
function wasStopped(messages: unknown[] | undefined): boolean {
  const all = (messages ?? []) as (Message | null)[];
  const at = all.findLastIndex((message) => message?.role === "assistant");
  const last = all[at];
  if (last?.stopReason !== "aborted") return false;
  const empty = Array.isArray(last.content) && last.content.length === 0;
  return !(empty && all[at - 1]?.role === "developer");
}

export default function codyLeftJobs(pi: OmpApi, timing: LeftJobsTiming = TIMING): void {
  let watch: Watch | null = null;

  const show = (ctx: Context, text: string | undefined) => {
    try {
      ctx.ui.setStatus(LEFT_JOBS_STATUS, text);
    } catch {
      // The session this context belonged to is gone, and its status line with it.
    }
  };

  const drop = () => {
    if (!watch) return;
    clearInterval(watch.timer);
    show(watch.ctx, undefined);
    watch = null;
  };

  /**
   * To an idle agent it goes the plain way: an aside starts no turn after a cancelled one, Cody's own cancel included, and
   * the chat would never hear of it. To one that just began to work it goes as an aside, which interrupts nothing.
   */
  const tell = (content: string, jobs: Job[], working = false) => {
    // omp's own kind of message for a job's result, so the chat folds it like every other one.
    pi.sendMessage({
      customType: "async-result",
      content,
      display: true,
      attribution: "agent",
      details: {
        jobs: jobs.map((job) => ({
          jobId: job.id,
          type: job.type,
          status: job.status,
          label: job.label,
          ...(job.intent ? { intent: job.intent } : {}),
          ...(job.startTime && job.endTime ? { durationMs: job.endTime - job.startTime } : {}),
        })),
      },
    }, { triggerTurn: true, ...(working ? { deliverAs: "aside" as const } : {}) });
  };

  /** Take the jobs that ended off the watch and tell the agent. One that was cancelled ended because somebody wanted it to. */
  const look = (seen: Watch, working = false) => {
    const snapshot = seen.ctx.getAsyncJobSnapshot?.();
    if (!snapshot) return;
    const running = new Set(snapshot.running.map((job) => job.id));
    const ended: Job[] = [];
    for (const [id, job] of seen.jobs) {
      if (running.has(id)) continue;
      seen.jobs.delete(id);
      const over = snapshot.recent.find((item) => item.id === id) ?? { ...job, status: undefined };
      if (over.status !== "cancelled") ended.push(over);
    }
    if (ended.length > 0) tell(endedMessage(ended, [...seen.jobs.values()]), ended, working);
  };

  const tick = () => {
    if (!watch) return;
    const before = watch.jobs.size;
    look(watch);
    const left = [...watch.jobs.values()];
    if (left.length === 0) {
      drop();
    } else if (left.length < before) {
      show(watch.ctx, statusLine(left));
    } else if (Date.now() - watch.since >= timing.askAfterMs) {
      watch.since = Date.now();
      tell(stillNeededMessage(left, timing.askAfterMs), left);
    }
  };

  pi.on("agent_end", (event, ctx) => {
    // A helper's jobs end with the helper, and its parent hears from it.
    if (ctx.agent?.kind !== "main" || event.willContinue) return;
    drop();
    if (wasStopped(event.messages)) return;
    const jobs = ctx.getAsyncJobSnapshot?.()?.running.filter((job) => job.type === "bash") ?? [];
    if (jobs.length === 0) return;
    const timer = setInterval(tick, timing.lookEveryMs);
    timer.unref?.();
    watch = { ctx, jobs: new Map(jobs.map((job) => [job.id, job])), since: Date.now(), timer };
    show(ctx, statusLine(jobs));
  });

  // While the agent works omp itself tells it what ends. What ended since the last look, it would not.
  pi.on("agent_start", () => {
    if (watch) look(watch, true);
    drop();
  });
  pi.on("session_switch", drop);
  pi.on("session_shutdown", drop);
}
