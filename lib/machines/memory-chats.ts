import * as path from "node:path";
import type { EngineSession } from "../harness/types";
import { interactiveOnlyRefusal } from "../interactive-only";
import { ownerTimeZone } from "../time-zone-prefs";
import { gigabytes as gb } from "./memory";
import type { HeavyCommand } from "./memory-relief";

/**
 * Telling a chat's agent about the memory its commands use on this server
 * (memory-watch.ts). Only a chat that is working is told, at its next step; a
 * chat at rest is never woken. Nothing here may load a module late: the server
 * is short of memory when it runs.
 */

declare global {
  /** The live-session registry lib/rpc-manager.ts keeps; read here without importing that module. */
  var __ompSessions: Map<string, EngineSession> | undefined;
}

export const AUTOMATIC = "This is an automatic message from Cody, not from the user.";
const INSTEAD = "Run fewer of them at once (count all your helpers together), or use `run_on_worker`.";
/** More than this many are not named one by one. */
const NAMED_MAX = 4;

/** What to do about what a chat holds, by kind; the same words whether it was ended or not. */
const ADVICE: Record<HeavyCommand["kind"], string> = {
  command: INSTEAD,
  kernel: "Drop big variables as soon as you have what you need (`reset: true` on an eval call empties the kernel).",
  database: "An open database keeps its memory until every handle to it is closed, your helpers' too: `close()` each one as soon as you have what you need, and never keep several open.",
};

/** The server is getting full and this chat holds much of it: `commands` are the chat's own, biggest first. */
export function warnNote(commands: readonly HeavyCommand[], usedBytes: number, limitBytes: number): string {
  const named = commands.slice(0, NAMED_MAX);
  const list = named.map((command) => `\`${command.label}\` ${gb(command.bytes)} GB`).join(", ");
  const kinds = new Set(named.map((command) => command.kind));
  return [
    AUTOMATIC,
    `Cody's server is using ${gb(usedBytes)} of its ${gb(limitBytes)} GB of memory, which all chats share. From this chat: ${list}${commands.length > named.length ? `, and ${commands.length - named.length} more` : ""}.`,
    "Start nothing more of that size here.",
    ...[...kinds].map((kind) => ADVICE[kind]),
    "If it keeps growing, Cody ends the biggest one on the server so that the chats keep running.",
  ].join(" ");
}

/** This chat's command was ended. */
export function stoppedNote(command: HeavyCommand, usedBytes: number, limitBytes: number): string {
  const what = command.kind === "command" ? `(${command.processes.length} ${command.processes.length === 1 ? "process" : "processes"}, ${gb(command.bytes)} GB)` : `(${gb(command.bytes)} GB)`;
  const after: Record<HeavyCommand["kind"], string> = {
    command: "Its result is incomplete, so do not count it as a failure of the code. Do not start it again the same way.",
    kernel: "Its variables are gone and the cell that ran is incomplete, so do not count it as a failure of the code. Do not load the same amount again.",
    database: "Saved work is kept (omp saves ten seconds after an edit): open it again when you need it.",
  };
  return [
    AUTOMATIC,
    `Cody ended \`${command.label}\` ${what}: it was the biggest program a chat ran on the server when ${gb(usedBytes)} of ${gb(limitBytes)} GB of memory were in use, and a full server freezes every chat.`,
    after[command.kind],
    ADVICE[command.kind],
    "If one of your helpers used it, tell that helper.",
  ].join(" ");
}

/** Hand `text` to a chat's main agent at its next step, when it is working and may be written to by Cody. Never throws. */
export async function tellSession(session: EngineSession | undefined, text: string, clientMessageId: string): Promise<void> {
  if (!session?.isAlive() || !session.isRunning() || interactiveOnlyRefusal(session.sessionId)) return;
  try {
    await session.send({ type: "prompt", message: text, streamingBehavior: "steer", clientMessageId, timeZone: ownerTimeZone(session.sessionId) });
  } catch (error) {
    console.warn(`[machines] could not tell chat ${session.sessionId}:`, error instanceof Error ? error.message : error);
  }
}

/** The open chat that runs in this scratch folder. */
export function sessionOfScratch(scratch: string): EngineSession | undefined {
  return [...(globalThis.__ompSessions?.values() ?? [])].find((live) => live.scratchDir && path.basename(live.scratchDir) === scratch);
}

/** {@link tellSession} for the chat that runs in this scratch folder. */
export async function tellChat(scratch: string, text: string, now: number): Promise<void> {
  await tellSession(sessionOfScratch(scratch), text, `memory-${scratch}-${now}`);
}
