import { isRecord } from "../type-guards";
import { buildBody, clipChars, singleLine, TITLE_MAX_CHARS } from "./compose";
import { describeSession, type ObservedSession } from "./describe";
import { sendNotificationAndReport, type DeliveryReport, type NotificationDraft } from "./dispatch";

/**
 * The `notify` tool: an agent has something the person waits for ("ready to
 * test") and says so on their phone, in the middle of a run too. Who gets it,
 * how loudly and whether at all stays the recipient's own setting (the
 * `agentNote` kind), so a chat needs no topic, token or address. The answer
 * tells the agent what really became of it: an agent that reads "sent" stops
 * looking for another way to reach the person.
 */

/** Per chat and hour. An agent in a loop must not be able to ring a phone all night. */
export const MAX_NOTICES_PER_HOUR = 6;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_BODY = "Open the chat to see more.";

export interface NoticeOutcome {
  text: string;
  isError: boolean;
}

export interface NoticeDeps {
  now: () => number;
  describe: (session: ObservedSession) => { chatTitle: string; project: string | null };
  send: (draft: NotificationDraft) => Promise<DeliveryReport>;
}

const DEFAULT_DEPS: NoticeDeps = { now: Date.now, describe: describeSession, send: sendNotificationAndReport };

declare global {
  /** When each chat's recent notices went out. On globalThis because Next can load this module more than once. */
  var __codyAgentNoticeTimes: Map<string, number[]> | undefined;
}

/** When this chat's notices of the last hour went out. Chats with nothing recent are forgotten. */
function recentNotices(sessionId: string, now: number): number[] {
  const times: Map<string, number[]> = (globalThis.__codyAgentNoticeTimes ??= new Map());
  for (const [id, sent] of times) {
    const recent = sent.filter((at) => now - at < HOUR_MS);
    if (recent.length > 0) times.set(id, recent);
    else times.delete(id);
  }
  const mine = times.get(sessionId) ?? [];
  times.set(sessionId, mine);
  return mine;
}

/** What became of it, for the agent. */
function describeReport(report: DeliveryReport): NoticeOutcome {
  if (report.sent > 0) return { text: "Sent to the user's phone.", isError: false };
  if (report.failed > 0) return { text: "Not delivered: the user's notification server did not accept it. Say it in your reply instead.", isError: true };
  if (report.skipped.includes("viewing")) return { text: "Not sent to the phone: the user is looking at this chat right now.", isError: false };
  if (report.skipped.includes("off")) return { text: "Not sent to the phone: the user switched messages from the agent off in Settings. Say it in your reply instead.", isError: true };
  return { text: "Not sent to a phone: the user has no push notifications set up in Cody (Settings > Notifications). Say it in your reply instead.", isError: true };
}

/** Sends one notice about `session` to whoever owns it. `shownOnPage`: an open Cody page was handed it as well. Never throws. */
export async function sendAgentNotice(session: ObservedSession, args: unknown, shownOnPage: boolean, overrides: Partial<NoticeDeps> = {}): Promise<NoticeOutcome> {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const input = isRecord(args) ? args : {};
  const title = typeof input.title === "string" ? singleLine(input.title) : "";
  if (title === "") return { text: "Give the notification a title.", isError: true };
  const recent = recentNotices(session.sessionId, deps.now());
  if (recent.length >= MAX_NOTICES_PER_HOUR) {
    return { text: `Not sent: this chat already sent ${MAX_NOTICES_PER_HOUR} notifications in the last hour. Say it in your reply instead.`, isError: true };
  }
  const { chatTitle, project } = deps.describe(session);
  const at = deps.now();
  recent.push(at);
  const report = await deps.send({
    event: "agentNote",
    sessionId: session.sessionId,
    title: clipChars(`${title} · ${singleLine(chatTitle)}`, TITLE_MAX_CHARS),
    body: buildBody(typeof input.message === "string" ? input.message : "") || DEFAULT_BODY,
    tags: project ? [project] : [],
  });
  // Only what went out counts: a person who is looking at the chat loses nothing of the hour.
  if (report.sent + report.failed === 0) recent.splice(recent.indexOf(at), 1);
  const outcome = describeReport(report);
  return shownOnPage ? { text: `${outcome.text} Also handed to the open Cody page.`, isError: false } : outcome;
}
