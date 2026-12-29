import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { readTail } from "../run-recovery/burn-trail";
import { recoveryFile, saveJson } from "../run-recovery/journal";
import { isRecord } from "../type-guards";

/**
 * A force-push the person already allowed in the chat needs no card
 * (docs/agents/safety.md "Approvals"): "rewrite the history while I sleep" is a
 * yes, and a card that nobody taps within ten minutes is a no.
 *
 * The agent names the person's words (`CODY_OWNER_OK` in front of the push).
 * Cody finds the message they are from and judges THAT, never the excerpt:
 *  - the person typed it in this chat within {@link OWN_WORDS_MAX_AGE_MS}: what
 *    another chat, an agent's schedule or Cody itself sent is not theirs, and
 *    neither are the answers of a form, whose questions an agent wrote;
 *  - it speaks of overwriting, and no sentence that does holds a "not";
 *  - the project is the chat's own, or the message names it;
 *  - it covers one project and {@link PUSHES_PER_MESSAGE} pushes;
 *  - the person did not tap "Don't allow" since.
 * Anything else ends up on the card, which says why. Each use is a line in the
 * chat, so a wrong one is seen.
 */

export const OWN_WORDS_MAX_AGE_MS = 12 * 60 * 60 * 1000;
/** A shorter quote ("yes", "go on") is in any message. */
export const OWN_WORDS_MIN_CHARS = 12;
/** One push, its correction and a retry. */
export const PUSHES_PER_MESSAGE = 3;
/** How much of the chat's file is looked through, from its end. */
const TAIL_BYTES = 24 * 1024 * 1024;
const FILE_NAME = "cody-push-permissions.json";

/** How every message starts that arrives as the person's but is not (lib/chat-messages/header.ts, lib/machines/memory-chats.ts, lib/run-recovery/text.ts). */
const NOT_THEIRS = /^(?:\[Message from chat "|This is an automatic message from Cody)/;
const OVERWRITING = /force[\s-]?push|\b(?:over|re)[\s-]?wr(?:it|ote)|\bhistory\b/i;
const NEGATION = /\b(?:no|not|never|cannot|(?:do|does|did|ca|wo|should|must|is|are)n'?t)\b/i;

export interface PushClaim {
  /** `github.com/owner/name`, as the guard read it from the push; empty when it could not tell, or the push goes to several. */
  project: string;
  /** The project is a remote of the folder this chat works in. */
  own: boolean;
  /** What the agent says the person wrote. */
  words: string;
}

export type OwnWordsVerdict = { allowed: true; at: number } | { allowed: false; why: string };

const plain = (text: string): string => text.toLowerCase().replace(/[\u2018\u2019`]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, " ").trim();
const fingerprint = (text: string): string => createHash("sha256").update(plain(text)).digest("hex").slice(0, 32);
/** For finding a whole name in a text: "app" is not in "happen". */
const spaced = (text: string): string => ` ${text.toLowerCase().replace(/[^a-z0-9_-]+/g, " ").trim()} `;

// ── What Cody keeps ──────────────────────────────────────────────────────────

/** Kept as long as a message can be quoted. `wrote`: an agent's own message arrived in the chat looking like the person's. */
type Note = { at: number; chat: string } & ({ kind: "wrote"; text: string } | { kind: "refused" } | { kind: "pushed"; message: string; project: string });

function readNote(value: unknown): Note | null {
  if (!isRecord(value) || typeof value.at !== "number" || typeof value.chat !== "string") return null;
  const { at, chat, kind, text, message, project } = value;
  if (kind === "refused") return { at, chat, kind };
  if (kind === "wrote" && typeof text === "string") return { at, chat, kind, text };
  if (kind === "pushed" && typeof message === "string" && typeof project === "string") return { at, chat, kind, message, project };
  return null;
}

function readNotes(now: number): Note[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(recoveryFile(FILE_NAME), "utf8"));
  } catch {
    return [];
  }
  return Array.isArray(raw) ? raw.map(readNote).filter((note): note is Note => note !== null && now - note.at <= OWN_WORDS_MAX_AGE_MS) : [];
}

const addNote = (note: Note): void => saveJson(recoveryFile(FILE_NAME), [...readNotes(note.at), note]);

function tryNote(note: Note): void {
  try {
    addNote(note);
  } catch (error) {
    console.warn(`[approvals] could not note down "${note.kind}": ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A message an agent wrote for later is about to arrive in the chat looking like the person's. Only its fingerprint is kept. */
export function noteAgentMessage(chat: string, text: string, now = Date.now()): void {
  tryNote({ at: now, chat, kind: "wrote", text: fingerprint(text) });
}

/** The person tapped "Don't allow": nothing they typed before counts as a yes any more. */
export function noteRefusal(chat: string, now = Date.now()): void {
  tryNote({ at: now, chat, kind: "refused" });
}

// ── The verdict ──────────────────────────────────────────────────────────────

/** What the person typed in this entry of the chat's file, or null when it is anything else. */
function typedIn(entry: Record<string, unknown>): string | null {
  const { message } = entry;
  if (entry.type !== "message" || !isRecord(message) || message.role !== "user" || message.synthetic === true || message.attribution === "agent") return null;
  const { content } = message;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content) ? content.flatMap((block: unknown) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n") : "";
  return NOT_THEIRS.test(text.trimStart()) ? null : text;
}

/** The newest message of the person's that holds `words`. `lines` is the chat's file, oldest first; `agentWrote` the fingerprints of messages that are not theirs. */
export function findOwnMessage(lines: readonly string[], words: string, now: number, agentWrote: ReadonlySet<string>): { id: string; at: number; text: string } | null {
  const wanted = plain(words);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let entry: unknown;
    try {
      entry = JSON.parse(lines[index]);
    } catch {
      continue;
    }
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.timestamp !== "string") continue;
    const at = Date.parse(entry.timestamp);
    if (now - at > OWN_WORDS_MAX_AGE_MS) return null;
    const text = typedIn(entry);
    if (text !== null && plain(text).includes(wanted) && !agentWrote.has(fingerprint(text))) return { id: entry.id, at, text };
  }
  return null;
}

/** Why this message of the person's is no yes to overwriting `project`, or null when it is one. */
export function whyNoPermission(text: string, project: string, own: boolean): string | null {
  const about = text.replace(/[\u2018\u2019`]/g, "'").split(/[.!?]+\s|\n+/).filter((sentence) => OVERWRITING.test(sentence));
  if (about.length === 0) return "the message it quoted does not speak of overwriting anything";
  if (about.some((sentence) => NEGATION.test(sentence))) return "the message it quoted also has a \"not\" in it";
  const name = project.split("/").pop() ?? "";
  return own || spaced(text).includes(spaced(name)) ? null : `the message it quoted does not name ${name}, which is not the project of this chat`;
}

/** Did the person allow this push in this chat? Counts one use when they did. Never rejects. */
export async function checkOwnWords(session: { sessionId: string; sessionFile?: string }, claim: PushClaim, now = Date.now()): Promise<OwnWordsVerdict> {
  const no = (why: string): OwnWordsVerdict => ({ allowed: false, why });
  const { project } = claim;
  const chat = session.sessionId;
  if (!project) return no("Cody could not tell which project this push is about");
  if (plain(claim.words).length < OWN_WORDS_MIN_CHARS) return no("the words it quoted are too few to tell");
  if (!session.sessionFile) return no("Cody cannot look that up in this kind of chat");
  const lines = await readTail(session.sessionFile, TAIL_BYTES);
  // Everything from here on is one step, so that two pushes at once are counted as two.
  const notes = readNotes(now).filter((note) => note.chat === chat);
  const found = findOwnMessage(lines, claim.words, now, new Set(notes.flatMap((note) => (note.kind === "wrote" ? [note.text] : []))));
  if (!found) return no("Cody did not find those words in what you typed here in the last 12 hours");
  if (notes.some((note) => note.kind === "refused" && note.at >= found.at)) return no("you tapped Don't allow after that");
  const why = whyNoPermission(found.text, project, claim.own);
  if (why) return no(why);
  const before = notes.flatMap((note) => (note.kind === "pushed" && note.message === found.id ? [note.project] : []));
  if (before.some((used) => used !== project)) return no(`the message it quoted already counted for ${before[0]}`);
  if (before.length >= PUSHES_PER_MESSAGE) return no(`the message it quoted already counted for ${PUSHES_PER_MESSAGE} pushes`);
  try {
    addNote({ at: now, chat, kind: "pushed", message: found.id, project });
  } catch {
    return no("Cody could not write down that it counted");
  }
  return { allowed: true, at: found.at };
}
