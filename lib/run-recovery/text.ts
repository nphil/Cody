import type { EngineCrashReason } from "../engine-crash";
import { formatToolTime } from "../tool-time";
import type { CutOffItem, CutOffWork } from "./cut-off";
import type { ServerStop } from "./server-life";

/**
 * What Cody says when it picks a chat's run up again: to the agent, in the
 * journal and log, and to the owner's phone. One cause object feeds all three
 * so they can never tell different stories. Times are written the way a host
 * tool writes them (`formatToolTime`, in the chat owner's zone), because the
 * agent reads them and a bare UTC string would send it hunting for the wrong
 * hour.
 */

/** Why a chat's run is being picked up again. */
export type RunCause =
  /** A tool call outlived what it could take. */
  | { kind: "tool"; tool: string; startedAt: number; quietSince: number; sinceMs: number }
  /** The engine did not answer a question for as long as it was given. */
  | { kind: "engine_silent"; quietSince: number; sinceMs: number }
  /** Nothing at all happened while a run was supposedly in flight. */
  | { kind: "quiet"; quietSince: number; sinceMs: number }
  /** The engine process died on its own; `reason` is what the machine said about it. */
  | { kind: "crash"; exitedAt: number; reason?: EngineCrashReason }
  /** Somebody updated or restarted the engine all chats run on. */
  | { kind: "engine_restart"; restartedAt: number; updated: boolean }
  /** Cody's own server went down while the run was in flight. */
  | { kind: "restart"; stop: ServerStop; restartedAt: number; lastActivityAt: number };

/** What the owner is told about one chat. */
export type RecoveryOutcome =
  | { kind: "recovered"; cause: RunCause; at: number }
  /** It failed too often in too short a time: its own engine, or the server under it. */
  | { kind: "gave_up"; of: "engine" | "server"; count: number; windowMs: number }
  /** Its engine would not start. */
  | { kind: "could_not_start"; error: string }
  | { kind: "not_resumed"; lastActivityAt: number; at: number };

/** "20 minutes", "90 minutes", "2.5 hours": whole minutes up to an hour and a half, then hours. */
export function describeDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(ms / 360_000) / 10;
  return `${hours} hours`;
}

/** What happened to Cody's server, with no full stop. */
export function describeStop(stop: ServerStop, restartedAt: number, zone: string): string {
  const back = formatToolTime(restartedAt, zone);
  switch (stop.why) {
    case "update":
      return `Cody was updated from ${stop.from} to ${stop.to}, which restarted its server at ${back}`;
    case "restart":
      return `Cody's server was restarted at ${back}`;
    case "memory":
      return `Cody's server ran out of memory and was restarted at ${back}`;
    case "frozen":
      return `Cody's server stopped responding and was restarted at ${back}`;
    case "machine":
      return `the machine Cody runs on went down and came back at ${back}`;
    case "crash":
      return `Cody's server stopped without warning and came back at ${back}`;
  }
}

const CRASH_WORDS: Partial<Record<EngineCrashReason, string>> = {
  out_of_memory: "the server ran out of memory and stopped the engine process",
  disk_full: "the server's disk was full and the engine process stopped",
  too_many_processes: "the server hit its limit on running programs and the engine process stopped",
};

/** One line naming what went wrong, with no full stop: it is the reason in the journal and the cause in the prompt. */
export function describeCause(cause: RunCause, zone: string): string {
  switch (cause.kind) {
    case "tool":
      return `\`${cause.tool}\` had not answered for ${describeDuration(cause.sinceMs)} (it started at ${formatToolTime(cause.startedAt, zone)})`;
    case "engine_silent":
      return `the engine had stopped answering for ${describeDuration(cause.sinceMs)}`;
    case "quiet":
      return `nothing had happened for ${describeDuration(cause.sinceMs)}`;
    case "crash":
      return `${(cause.reason && CRASH_WORDS[cause.reason]) ?? "the engine process exited unexpectedly"} at ${formatToolTime(cause.exitedAt, zone)}`;
    case "engine_restart":
      return `the engine was ${cause.updated ? "updated and restarted" : "restarted"} at ${formatToolTime(cause.restartedAt, zone)}`;
    case "restart":
      return `${describeStop(cause.stop, cause.restartedAt, zone)}, while this chat was working (last activity ${formatToolTime(cause.lastActivityAt, zone)})`;
  }
}

/** Long enough away for the world outside to have moved on. */
const LONG_AWAY_MS = 10 * 60_000;

function awayFor(cause: RunCause): string {
  if (cause.kind !== "restart" || cause.restartedAt - cause.stop.at < LONG_AWAY_MS) return "";
  return ` It was away for about ${describeDuration(cause.restartedAt - cause.stop.at)}.`;
}

/** More names than this are a count. */
const MAX_NAMED = 12;

function list(names: string[]): string {
  const more = names.length - MAX_NAMED;
  return `${names.slice(0, MAX_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

function named(item: CutOffItem, kind = ""): string {
  return `${kind}\`${item.name}\`${item.what ? ` (${item.what})` : ""}`;
}

/** What was lost, by name where the engine's own record gives one. */
function lostLines(lost: CutOffWork): string[] {
  const lines: string[] = [];
  const work = [...lost.calls.map((call) => named(call)), ...lost.jobs.map((job) => named(job, "background job ")), ...lost.services.map((name) => `service \`${name}\``)];
  if (work.length > 0) lines.push(`Cut off: ${list(work)}.`);
  if (lost.helpers.length > 0) {
    lines.push(`Helpers that were working: ${list(lost.helpers.map((name) => `\`${name}\``))}. They are stopped, not lost: \`read history://<name>\` shows how far one got, and a message written to \`agent://<name>\` wakes it where it left off. Tell it that its own jobs were stopped too.`);
  }
  if (lost.asked) lines.push("Your question to the user was still open and is gone from their screen. Ask it again if you still need the answer.");
  return lines;
}

function ranOutOfMemory(cause: RunCause): boolean {
  return (cause.kind === "restart" && cause.stop.why === "memory") || (cause.kind === "crash" && cause.reason === "out_of_memory");
}

export interface RecoveryNote {
  cause: RunCause;
  /** The zone of the person the chat belongs to. */
  zone: string;
  /** When the chat was going again. */
  at: number;
  lost: CutOffWork;
  /** The chat is already answering a message that reached it first. */
  busy: boolean;
}

/**
 * The user turn Cody sends to carry a chat on. It says plainly that the
 * person did not write it, what went wrong, and what was lost, and asks the
 * agent to check before it trusts anything that was in flight: its environment
 * variables (a fresh engine may not have the old ones, and an empty one turns
 * `rm -rf $VAR/*` into `rm -rf /*`), the real state of its work, and never to
 * repeat a destructive command from before the restart without looking at what
 * it resolves to now.
 */
export function recoveryPrompt({ cause, zone, at, lost, busy }: RecoveryNote): string {
  const what = describeCause(cause, zone);
  const check = "re-check your environment variables (for example `echo \"${CODY_SCRATCH:?}\"`) and the real state of your work (git status, files, running jobs)";
  return [
    `This is an automatic message from Cody, not from the user. ${busy ? "Before the message you are answering now, this chat's run was cut off" : "Your run was cut off"}: ${what}.${awayFor(cause)}${busy ? "" : ` Cody started this chat again at ${formatToolTime(at, zone)}.`}`,
    ["Tool calls that were still running have unknown results, and this chat's helpers and background jobs were stopped.", ...lostLines(lost)].join("\n"),
    [
      busy
        ? `Answer that message first. Then ${check}, and carry on with the interrupted work as far as it is still wanted.`
        : `First ${check}, then carry on with the task you were working on. If it was already finished, say so in one line.`,
      ...(ranOutOfMemory(cause) ? ["Memory is what ran out: run builds, whole test suites, emulators and analysis databases on a worker (`run_on_worker`, when you have it) or one at a time, and close what you no longer need."] : []),
      "Never repeat a destructive command from before the restart (rm, git reset, a delete or overwrite) without first checking what its paths and variables resolve to now.",
    ].join(" "),
  ].join("\n\n");
}

/** The body of one push notification about one chat. */
export function noticeBody(outcome: RecoveryOutcome, zone: string): string {
  switch (outcome.kind) {
    case "gave_up": {
      const often = `${outcome.count} times in ${describeDuration(outcome.windowMs)}`;
      return outcome.of === "server"
        ? `Cody's server went down ${often} while this chat was working, so Cody did not start it again. Send it a message to continue.`
        : `Cody restarted this chat's engine ${often} and stopped trying. Open the chat to continue.`;
    }
    case "could_not_start":
      return `Cody could not start this chat again: ${outcome.error.replace(/[.\s]+$/, "")}. Open the chat to continue.`;
    case "not_resumed":
      return `Not resumed: Cody restarted ${describeDuration(outcome.at - outcome.lastActivityAt)} after this chat last did anything (${formatToolTime(outcome.lastActivityAt, zone)}).`;
    case "recovered": {
      const { cause } = outcome;
      const done = `Cody restarted the engine at ${formatToolTime(outcome.at, zone)} and asked the agent to carry on.`;
      switch (cause.kind) {
        case "tool":
          return `Stuck since ${formatToolTime(cause.quietSince, zone)}: \`${cause.tool}\` never answered. ${done}`;
        case "engine_silent":
          return `Stuck since ${formatToolTime(cause.quietSince, zone)}: the engine stopped answering. ${done}`;
        case "quiet":
          return `Stuck since ${formatToolTime(cause.quietSince, zone)}: nothing happened for ${describeDuration(cause.sinceMs)}. ${done}`;
        case "crash":
        case "engine_restart":
        case "restart":
          return `${sentence(describeCause(cause, zone))} ${done}`;
      }
    }
  }
}

function sentence(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** One push for all the chats a restart cut off: what happened, and that they carry on. */
export function serverBackBody(stop: ServerStop, restartedAt: number, titles: string[], zone: string): string {
  const [who, does] = titles.length === 1 ? ["1 chat was working", "carries on by itself"] : [`${titles.length} chats were working`, "carry on by themselves"];
  return `${sentence(describeStop(stop, restartedAt, zone))} ${who} and ${does}: ${list(titles)}.`;
}
