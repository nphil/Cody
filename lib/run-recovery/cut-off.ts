import { asNumber, asString, isRecord } from "../type-guards";
import { readTail } from "./burn-trail";

/**
 * What a chat had going when its engine died, read from the end of its omp
 * transcript, so the agent is told by name what it lost.
 *
 * omp writes a line when a tool call starts (`tool_execution_start`), one with
 * its result, and for work that goes on in the background a result that names
 * the job (`details.async`, or `details.backgroundJobs` for what `command &`
 * left behind), then `job_result` / `async-result` when the job is over (for
 * the second kind Cody's own extension writes it once the turn has ended).
 * A service has the same pair (`details.service`, `launch-completion`, or
 * the answer to the agent that ended it), and a `wait` lists every job that is still going. Whatever has a beginning
 * and no end was cut off. An engine process writes `session_activation` when it
 * opens the chat: nothing from before it can still have been running.
 *
 * An engine that is told to close writes `session_exit` and then "aborted" for
 * every open call, and the next one answers the rest with "outcome unknown"
 * when it opens the chat. Neither is work that ended: only lines before the
 * exit, and before the cut, count.
 *
 * An engine that keeps its own transcript has no such file, and then nothing
 * is named.
 */

/** A job, a service or a tool call that never finished. */
export interface CutOffItem {
  name: string;
  /** What it was for, in the agent's own words, when it said so. */
  what: string | null;
}

export interface CutOffWork {
  /** Helper agents still working. */
  helpers: string[];
  jobs: CutOffItem[];
  services: string[];
  /** Tool calls with no result, without the ones that only wait. */
  calls: CutOffItem[];
  /** The agent had a question open to the user. */
  asked: boolean;
  /** What people and other chats wrote and the agent has read, with the last time it read it: tells a message that got through from one that did not. */
  read: Map<string, number>;
}

/** Helpers and jobs run for hours, and every `wait` names them again: this much is hours of work. */
const TAIL_BYTES = 16 * 1024 * 1024;
/** How far into a line its kind, role and ids are spelled. */
const HEAD_CHARS = 700;
/** An entry with data of its own spells its time after it, at the end of the line. */
const FOOT_CHARS = 400;
const WHAT_CHARS = 120;
/** Tools that only wait for others: what they waited for is named instead. */
const WAITING_TOOLS = new Set(["wait", "yield", "task", "todo", "goal"]);

export function nothingCutOff(): CutOffWork {
  return { helpers: [], jobs: [], services: [], calls: [], asked: false, read: new Map() };
}

function clip(text: string | undefined): string | null {
  const line = text?.replace(/\s+/g, " ").trim();
  if (!line) return null;
  return line.length > WHAT_CHARS ? `${line.slice(0, WHAT_CHARS - 1)}…` : line;
}

/** When a line was written; 0 when it does not say. */
function writtenAt(line: string, head: string): number {
  const where = head.startsWith('{"type":"message"') ? head : line.slice(-FOOT_CHARS);
  return Date.parse(/"timestamp":"([^"]+)"/.exec(where)?.[1] ?? "") || 0;
}

function parse(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  return records(content).flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n").trim();
}

interface OpenJob extends CutOffItem {
  type: string;
  callId: string;
}

/** What omp answers an agent that ends a service itself; no entry says so then. */
const SERVICE_ENDED = /\bStopped ([\w.-]+) \[service\]/g;

/** Reads transcript lines in order and remembers what was still open at `cutAt`. */
export function cutOffWork(lines: Iterable<string>, cutAt: number): CutOffWork {
  const calls = new Map<string, CutOffItem & { at: number }>();
  const jobs = new Map<string, OpenJob>();
  /** With when the call that started it began: one ended and started again under its name is still going. */
  const services = new Map<string, number>();
  const read = new Map<string, number>();
  let closing = false;

  /** A job named by a list (`wait`, `async-result`): still going, or over. */
  const noteJob = (job: Record<string, unknown>) => {
    const name = asString(job.id) ?? asString(job.jobId);
    if (!name) return;
    if (job.status !== "running") jobs.delete(name);
    else if (!jobs.has(name)) jobs.set(name, { name, type: asString(job.type) ?? "", what: clip(asString(job.intent) ?? asString(job.label)), callId: "" });
  };

  for (const line of lines) {
    const head = line.slice(0, HEAD_CHARS);
    if (head.includes('"role":"user"')) {
      const message = parse(line)?.message;
      if (isRecord(message)) read.set(messageText(message.content), writtenAt(line, head));
      continue;
    }
    if (writtenAt(line, head) > cutAt) continue;
    const callId = /"toolCallId":"([^"]+)"/.exec(head)?.[1] ?? "";
    if (head.includes('"customType":"session_exit"')) {
      closing = true;
    } else if (head.includes('"customType":"session_activation"')) {
      closing = false;
      calls.clear();
      jobs.clear();
      services.clear();
    } else if (closing) {
      continue;
    } else if (head.includes('"customType":"tool_execution_start"')) {
      const data = parse(line)?.data;
      if (isRecord(data)) calls.set(callId, { name: asString(data.toolName) ?? "", what: clip(asString(data.intent)), at: Date.parse(asString(data.startedAt) ?? "") || 0 });
    } else if (head.includes('"customType":"job_result"')) {
      for (const job of jobs.values()) if (job.callId === callId) jobs.delete(job.name);
    } else if (head.includes('"customType":"async-result"')) {
      const details = parse(line)?.details;
      if (isRecord(details)) for (const job of records(details.jobs)) noteJob(job);
    } else if (head.includes('"customType":"launch-completion"')) {
      const details = parse(line)?.details;
      for (const service of isRecord(details) ? records(details.daemons) : []) {
        const name = asString(service.key) ?? "";
        if ((asNumber(service.startedAt) ?? Infinity) >= (services.get(name) ?? 0)) services.delete(name);
      }
    } else if (head.includes('"role":"toolResult"')) {
      const { what = null, at = 0 } = calls.get(callId) ?? {};
      calls.delete(callId);
      if (services.size > 0) for (const [, name] of line.matchAll(SERVICE_ENDED)) services.delete(name);
      // Quotes inside a text are escaped, so these match only the result's own details.
      if (!line.includes('"async":{') && !line.includes('"service":{') && !line.includes('"backgroundJobs":[') && !head.includes('"toolName":"wait"')) continue;
      const message = parse(line)?.message;
      const details = isRecord(message) ? message.details : null;
      if (!isRecord(details)) continue;
      for (const job of records(details.jobs)) noteJob(job);
      for (const left of records(details.backgroundJobs)) {
        const name = asString(left.id);
        if (name) jobs.set(name, { name, type: "bash", what: what ?? clip(asString(left.label)), callId: "" });
      }
      const { async: job, service } = details;
      if (isRecord(job) && job.state === "running" && typeof job.jobId === "string") {
        jobs.set(job.jobId, { name: job.jobId, type: asString(job.type) ?? "", what, callId });
      }
      if (isRecord(service) && typeof service.name === "string") services.set(service.name, at);
    }
  }

  const open = [...jobs.values()];
  return {
    helpers: open.filter((job) => job.type === "task").map((job) => job.name),
    jobs: open.filter((job) => job.type !== "task").map(({ name, what }) => ({ name, what })),
    services: [...services.keys()],
    calls: [...calls.values()].flatMap(({ name, what }) => (name === "ask" || WAITING_TOOLS.has(name) ? [] : [{ name, what }])),
    asked: [...calls.values()].some((call) => call.name === "ask"),
    read,
  };
}

/** What the chat whose transcript is `sessionFile` had going when it was cut off. Never rejects. */
export async function readCutOffWork(sessionFile: string, cutAt: number): Promise<CutOffWork> {
  return sessionFile ? cutOffWork(await readTail(sessionFile, TAIL_BYTES), cutAt) : nothingCutOff();
}
