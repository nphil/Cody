/**
 * A tool call that never holds a person's message back.
 *
 * An agent reads messages only between tool calls. omp's own tools give way when one arrives (`bash` and `eval` go on
 * in the background, `wait` ends), and every tool that runs as a shell command inherits that. A tool the model calls
 * directly (`loadMode: "essential"` in an extension) does not: it must be wrapped in {@link stepsAside}, which
 * `lib/omp/step-aside.test.mjs` checks for every extension of Cody's.
 *
 * When a message waits, the running work is handed, untouched, to omp's background jobs (`ctx.startAsyncJob`) and the
 * call returns: the agent reads the message, and the result reaches it by itself when the work ends. `wait`, cancel
 * and the job list treat it like a background `bash`. Loaded by omp under Bun, so no imports from Cody here.
 *
 * The work itself can have something to say as well (`say`): that it is overdue and may hang. While the call still
 * holds the agent back it gives way in the same way, with those words as its answer; once the work is in the
 * background the tool brings them (`tell`).
 */

export interface ToolText {
  content: { type: string; text?: string }[];
  isError?: boolean;
}

interface AsyncJob {
  signal: AbortSignal;
  reportProgress(text: string): Promise<void>;
}

/** What this needs of an extension tool's context; an omp without it simply keeps the call waiting. */
export interface StepAsideContext {
  /** Messages wait to be read by the agent. */
  hasPendingMessages?(): boolean;
  /** Runs work as a background job of this agent; absent without a job manager, throws at the running-job limit. */
  startAsyncJob?(label: string, run: (job: AsyncJob) => Promise<string>, options?: { intent?: string }): string;
}

type Update<R> = ((partial: R) => void) | undefined;
export type Execute<R extends ToolText, C extends StepAsideContext> = (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: Update<R>, ctx: C) => Promise<R>;

/** How often a running call looks for a message. */
export const MESSAGE_POLL_MS = 400;

const wrapped = new WeakSet<object>();
/** Whether a tool's `execute` gives way to messages. */
export const isStepAside = (execute: object): boolean => wrapped.has(execute);

const textOf = (result: ToolText | undefined): string => result?.content.flatMap((block) => (block.text ? [block.text] : [])).join("\n") ?? "";
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What the work can tell its agent while it goes on. */
export interface WorkVoice {
  /** The agent should read this now. */
  say(text: string): void;
  /** Where the work's whole output is written, for an agent that wants to look while it runs. */
  output(path: string): void;
}

export interface StepAsideTool<R extends ToolText, C extends StepAsideContext> {
  /** Names the background job; `intent` is the agent's own short words for the call. */
  job(params: unknown): { label: string; intent?: string };
  /** The work. Never rejects: a failure is a result with `isError`. `signal` fires when the call, or later its job, is cancelled. */
  run(params: unknown, signal: AbortSignal, onUpdate: Update<R>, ctx: C, voice: WorkVoice): Promise<R>;
  /** Bring the agent something its background job `id` says, at its next step. */
  tell?(text: string, id: string): void;
  sleep?: (ms: number) => Promise<void>;
}

const howToEnd = (id: string): string => `To end it, write to proc://${id}/kill.`;

/** Make a tool's `execute` that gives way to messages. Cancelling the call stops the work only while the call still holds it. */
export function stepsAside<R extends ToolText, C extends StepAsideContext>(tool: StepAsideTool<R, C>): Execute<R, C> {
  const sleep = tool.sleep ?? realSleep;
  const execute: Execute<R, C> = async (_id, params, signal, onUpdate, ctx) => {
    const stopper = new AbortController();
    const stop = (): void => stopper.abort();
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    let latest: R | undefined;
    let show: (partial: R) => void = (partial) => onUpdate?.(partial);
    /** What the work said while the call held the agent back, and where its output goes. */
    let said: string | null = null;
    let log: string | null = null;
    let background: string | null = null;
    const running = tool.run(params, stopper.signal, (partial) => {
      latest = partial;
      show(partial);
    }, ctx, {
      say: (text) => {
        if (background) tool.tell?.(`${text} ${howToEnd(background)}`, background);
        else said = text;
      },
      output: (path) => {
        log = path;
      },
    });
    const ended = running.then(() => true, () => true);
    try {
      while (ctx.startAsyncJob && ctx.hasPendingMessages) {
        if (await Promise.race([ended, sleep(MESSAGE_POLL_MS).then(() => false)])) break;
        if (signal?.aborted || (!said && !ctx.hasPendingMessages())) continue;
        const { label, intent } = tool.job(params);
        try {
          const id = ctx.startAsyncJob(label, async (job) => {
            if (job.signal.aborted) stop();
            else job.signal.addEventListener("abort", stop, { once: true });
            show = (partial) => void job.reportProgress(textOf(partial)).catch(() => {});
            if (latest) show(latest);
            const outcome = await running;
            if (outcome.isError) throw new Error(textOf(outcome));
            return textOf(outcome);
          }, intent ? { intent } : undefined);
          background = id;
          if (said) {
            return {
              content: [{
                type: "text",
                text: `${said}\n\nIt goes on in the background as ${id}: nothing was interrupted, and its result comes to you by itself when it ends. ${howToEnd(id)} Do not start it again beside this one; use \`wait\` only when nothing else is left to do.`,
              }],
            } as R;
          }
          const status = textOf(latest).split("\n").find((line) => line.trim())?.trim();
          return {
            content: [{
              type: "text",
              text: `A message arrived, so this goes on in the background as ${id}${status ? ` (${status})` : ""}. Nothing was interrupted, and the result comes to you by itself when it ends.${log ? ` Its output so far is in ${log}.` : ""}\n`
                + "Read and answer the message now. Do not start this again; use `wait` only when nothing else is left to do.",
            }],
          } as R;
        } catch {
          // Too many background jobs already: the call keeps its work, as if nobody had written.
          break;
        }
      }
      return await running;
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  };
  wrapped.add(execute);
  return execute;
}
