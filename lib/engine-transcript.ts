import { createHash } from "node:crypto";
import { engineCrashRow, withEngineCrashRows } from "./engine-crash";
import { readEngineCrashes } from "./engine-crash-log";
import type { EngineSession } from "./harness/types";
import { getEngineSession } from "./harness/engine-sessions";
import { readEngineTranscript } from "./harness/engine-transcript-cache";
import { engineForSession } from "./harness/session-engine";
import { getRpcSession, resolveSpawnCwd, startRpcSession } from "./rpc-manager";
import { isDeferrableToolResultImage, omitToolResultBase64Images } from "./session-reader";
import { isRecord } from "./type-guards";
import type { AgentMessage, ToolResultMessage } from "./types";

/** The persistent lines engine crashes left in this chat (lib/engine-crash-log.ts), laid among the messages by time. */
export function withCrashRows<C extends { messages: AgentMessage[]; entryIds: string[] }>(sessionId: string, context: C): C {
  const merged = withEngineCrashRows<AgentMessage>(context.messages, context.entryIds, readEngineCrashes(sessionId), engineCrashRow);
  return merged.messages === context.messages ? context : { ...context, ...merged };
}

/**
 * What names a tool result in the media route's `entryId`: a turn-based engine's
 * transcript has no entry ids, and a message's position moves when Cody's saved
 * copy drops its oldest messages, so the tool call's id, made URL-safe, is the
 * stable handle.
 */
export function engineMediaKey(toolCallId: string): string {
  return createHash("sha256").update(toolCallId).digest("hex").slice(0, 16);
}

/**
 * Tool-result images leave the history payload the way omp's do (session-reader
 * `omitToolResultBase64Images`): each becomes a url block that the media route
 * answers, so opening a chat never ships megabytes of base64. The live event
 * stream still carries the image itself.
 */
function deferEngineImages(sessionId: string, messages: AgentMessage[]): AgentMessage[] {
  let out: AgentMessage[] | null = null;
  messages.forEach((message, index) => {
    if (message.role !== "toolResult" || !Array.isArray(message.content) || !message.content.some(isDeferrableToolResultImage)) return;
    const key = engineMediaKey(message.toolCallId);
    const deferred = omitToolResultBase64Images(message, (imageIndex) => `/api/sessions/${encodeURIComponent(sessionId)}/media?entryId=${key}&index=${imageIndex}`);
    out ??= messages.slice();
    out[index] = deferred;
  });
  return out ?? messages;
}

/**
 * The transcript as Cody has it right now, images and all: the live turn log
 * when the session runs, else Cody's saved copy. It never starts an engine, so
 * reading a picture or exporting a chat costs no agent start.
 */
export async function readEngineMessagesNoStart(sessionId: string): Promise<AgentMessage[]> {
  const rpc = getRpcSession(sessionId);
  if (rpc?.isAlive()) {
    try {
      const answer = await rpc.send({ type: "get_messages" });
      // The engine session's own list: the same shape readEngineMessages hands the routes.
      if (isRecord(answer) && Array.isArray(answer.messages) && answer.messages.length > 0) return answer.messages as AgentMessage[];
    } catch {
      // Fall back to the saved copy.
    }
  }
  return (readEngineTranscript(sessionId) as AgentMessage[] | null) ?? [];
}

/**
 * The image the media route was asked for: the `index`th deferrable image of the
 * tool result whose call id hashes to `key`. Read with `readEngineMessagesNoStart`: no engine is started for a picture.
 */
export async function findEngineToolResultImage(sessionId: string, key: string, index: number): Promise<{ data: string; mimeType: string } | null> {
  const messages = await readEngineMessagesNoStart(sessionId);
  const result = messages.find((message): message is ToolResultMessage => message.role === "toolResult" && engineMediaKey(message.toolCallId) === key);
  const block: unknown = result && Array.isArray(result.content) ? result.content.filter(isDeferrableToolResultImage)[index] : undefined;
  if (!isRecord(block)) return null;
  const source = isRecord(block.source) ? block.source : null;
  const data = typeof block.data === "string" ? block.data : typeof source?.data === "string" ? source.data : "";
  const mimeType = typeof block.mimeType === "string" ? block.mimeType : typeof source?.media_type === "string" ? source.media_type : "image/png";
  return data ? { data, mimeType } : null;
}

/** How long a cold open waits for the agent to start and replay: with a saved copy to show instead, and without. */
export const COLD_HISTORY_WAIT_WITH_COPY_MS = 3_000;
export const COLD_HISTORY_WAIT_MS = 15_000;

/**
 * A non-omp engine's transcript: the live session's in-memory turn log while it
 * runs. Once it has been disposed, an engine that replays its own history on
 * load (`replaysHistory`, Antigravity) is started again with `coldStart` and
 * its replay is the transcript; any other engine reads empty (reading a claude
 * or codex native transcript off disk is out of scope). Shared by GET
 * /api/sessions/[id] and GET /api/sessions/[id]/context so both page the same
 * list.
 *
 * A cold start is bounded: if the agent has not replayed within the wait (or
 * cannot start), the answer is Cody's saved copy of the last known list, or
 * nothing, with `historyPending` set; the start carries on in the background
 * and the live session then holds the full list.
 *
 * `alive` is the live session when there is one, for callers that also ask it
 * for its state. A failed `get_messages` leaves the transcript empty; the live
 * event stream still drives the UI.
 */
export async function readEngineMessages(id: string, options: { coldStart?: boolean; waitMs?: number } = {}): Promise<{
  messages: AgentMessage[];
  alive: EngineSession | null;
  historyPending?: boolean;
}> {
  let rpc = getRpcSession(id);
  let historyPending = false;
  let saved: AgentMessage[] | null = null;
  if (!rpc?.isAlive() && options.coldStart) {
    const harness = engineForSession(id);
    const row = getEngineSession(id);
    if (harness.replaysHistory && harness.createSession && row && row.engine === harness.id) {
      saved = readEngineTranscript(id) as AgentMessage[] | null;
      const starting = startRpcSession(id, "", resolveSpawnCwd(row.cwd), undefined, undefined, id).then(({ session }) => session);
      // Settled whichever way it ends, so a start that loses the race is never an unhandled rejection.
      const outcome = starting.then((session) => ({ session }), () => ({ session: null }));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), options.waitMs ?? (saved ? COLD_HISTORY_WAIT_WITH_COPY_MS : COLD_HISTORY_WAIT_MS));
      });
      try {
        const result = await Promise.race([outcome, waited]);
        if (result?.session) rpc = result.session;
        else historyPending = result === null;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  const alive = rpc?.isAlive() ? rpc : null;
  let messages: AgentMessage[] = [];
  if (alive) {
    try {
      const result = await alive.send({ type: "get_messages" }) as { messages?: AgentMessage[] } | null;
      messages = result?.messages ?? [];
    } catch {
      // Leave the transcript empty.
    }
  }
  if (messages.length === 0 && saved) messages = saved;
  messages = deferEngineImages(id, messages);
  return { messages, alive, ...(historyPending ? { historyPending } : {}) };
}
