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

const AUTOMATIC = "This is an automatic message from Cody, not from the user.";
const INSTEAD = "Run fewer of them at once (count all your helpers together), or use `run_on_worker`.";

/** The server is getting full and this chat has a big command here. */
export function warnNote(command: HeavyCommand, usedBytes: number, limitBytes: number): string {
  return [
    AUTOMATIC,
    `Cody's server is using ${gb(usedBytes)} of its ${gb(limitBytes)} GB of memory, which all chats share, and \`${command.label}\` from this chat holds ${gb(command.bytes)} GB of it.`,
    `Start nothing more of that size here. ${INSTEAD}`,
    "If it keeps growing, Cody ends the biggest command on the server so that the chats keep running.",
  ].join(" ");
}

/** This chat's command was ended. */
export function stoppedNote(command: HeavyCommand, usedBytes: number, limitBytes: number): string {
  return [
    AUTOMATIC,
    `Cody ended \`${command.label}\` (${command.processes.length} ${command.processes.length === 1 ? "process" : "processes"}, ${gb(command.bytes)} GB): it was the biggest command on the server when ${gb(usedBytes)} of ${gb(limitBytes)} GB of memory were in use, and a full server freezes every chat.`,
    `Its result is incomplete, so do not count it as a failure of the code. Do not start it again the same way. ${INSTEAD}`,
    "If one of your helpers ran it, tell that helper.",
  ].join(" ");
}

/** Hand `text` to the chat that runs in this scratch folder, when it is working. Never throws. */
export async function tellChat(scratch: string, text: string, now: number): Promise<void> {
  const session = [...(globalThis.__ompSessions?.values() ?? [])].find((live) => live.scratchDir && path.basename(live.scratchDir) === scratch);
  if (!session?.isAlive() || !session.isRunning() || interactiveOnlyRefusal(session.sessionId)) return;
  try {
    await session.send({ type: "prompt", message: text, streamingBehavior: "steer", clientMessageId: `memory-${scratch}-${now}`, timeZone: ownerTimeZone(session.sessionId) });
  } catch (error) {
    console.warn(`[memory] could not tell chat ${session.sessionId}:`, error instanceof Error ? error.message : error);
  }
}
