import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { asNumber, asString, isRecord } from "../type-guards";
import { recoveryFile, saveJson } from "./journal";

/**
 * Messages a chat has accepted and not read yet, kept on disk until it reads
 * them.
 *
 * A follow-up sent during a run waits in the memory of Cody's server, a steer
 * in the engine's. Both die with a crash. The page that sent one sends it again
 * when it is still open; another chat, or a person whose page is closed, never
 * learns it was lost. So the session manager files each waiting message here
 * and removes it once it is read, taken back or refused, and run recovery hands
 * what is left to the chat again, under the same id, so no copy is read twice.
 *
 * One 0600 file per message. Cody's own messages are not kept: scheduled ones
 * have a store of their own, and the recovery message is written fresh.
 */

const DIR_NAME = "cody-waiting-messages";
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const OWN_STORE = /^(?:sched|recover)-/;

export interface WaitingMessage {
  clientMessageId: string;
  sessionId: string;
  message: string;
  images: unknown[];
  behavior: "steer" | "followUp";
  acceptedAt: number;
}

export function waitingMessagesDir(): string {
  return recoveryFile(DIR_NAME);
}

function fileOf(clientMessageId: string): string {
  return path.join(waitingMessagesDir(), `${createHash("sha256").update(clientMessageId).digest("hex").slice(0, 32)}.json`);
}

/** The chat has the message and has not read it. */
export function keepWaitingMessage(message: WaitingMessage): void {
  if (OWN_STORE.test(message.clientMessageId)) return;
  try {
    saveJson(fileOf(message.clientMessageId), message);
  } catch (error) {
    console.warn(`[run-recovery] could not keep a copy of a waiting message: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The message was read, taken back or refused: nothing has to be sent again. */
export function dropWaitingMessage(clientMessageId: string): void {
  try {
    fs.rmSync(fileOf(clientMessageId), { force: true });
  } catch {
    // Left behind, it is recognised in the transcript, or aged out.
  }
}

function readMessage(file: string): WaitingMessage | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const clientMessageId = asString(raw.clientMessageId);
  const sessionId = asString(raw.sessionId);
  const message = asString(raw.message);
  const acceptedAt = asNumber(raw.acceptedAt);
  if (!clientMessageId || !sessionId || message === undefined || acceptedAt === undefined) return null;
  return { clientMessageId, sessionId, message, images: Array.isArray(raw.images) ? raw.images : [], behavior: raw.behavior === "steer" ? "steer" : "followUp", acceptedAt };
}

function files(): string[] {
  try {
    return fs.readdirSync(waitingMessagesDir()).filter((name) => name.endsWith(".json")).map((name) => path.join(waitingMessagesDir(), name));
  } catch {
    return [];
  }
}

/** What `sessionId` accepted and never read, in the order it was sent. */
export function waitingMessages(sessionId: string): WaitingMessage[] {
  return files().flatMap((file) => readMessage(file) ?? []).filter((message) => message.sessionId === sessionId).sort((a, b) => a.acceptedAt - b.acceptedAt);
}

/** The chat goes on under another id. */
export function moveWaitingMessages(fromId: string, toId: string): void {
  for (const message of waitingMessages(fromId)) keepWaitingMessage({ ...message, sessionId: toId });
}

/** Copies nobody will send any more (a chat that was given up on). Returns how many went. */
export function pruneWaitingMessages(now = Date.now()): number {
  let removed = 0;
  for (const file of files()) {
    try {
      if (now - fs.statSync(file).mtimeMs < MAX_AGE_MS) continue;
      fs.rmSync(file, { force: true });
      removed += 1;
    } catch {
      // Gone already.
    }
  }
  return removed;
}
