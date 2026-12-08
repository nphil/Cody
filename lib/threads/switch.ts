import { randomUUID } from "crypto";
import { canAccessSession, forgetSession, setSessionOwner } from "../auth/session-owners";
import type { UserRecord } from "../auth/users";
import { createCheckpoint } from "../checkpoints";
import { checkDiskForNewTurn } from "../disk/gate";
import { getHarness } from "../harness";
import { getEngineSession, removeEngineSession, upsertEngineSession, engineSessionTitle } from "../harness/engine-sessions";
import { sendOptionalSetup } from "../harness/optional-command";
import {
  ANTIGRAVITY_ENGINE_ID,
  engineForNewChat,
  engineForSession,
  OMP_ANTIGRAVITY_PROVIDER,
  OMP_ANTIGRAVITY_REFUSAL,
} from "../harness/session-engine";
import type { EngineSession, HarnessAdapter } from "../harness/types";
import { forgetSessionLocalRouting } from "../local-model-routing";
import { forgetSessionPreset } from "../model-presets/overlay";
import { forgetSessionToolsets } from "../omp/on-demand-chats";
import { deleteSessionFileWithArtifacts } from "../omp/session-files";
import {
  carryConversation,
  getRpcSession,
  notifyRunningChange,
  removeDeletedSessionScratch,
  resolveSpawnCwd,
  startRpcSession,
} from "../rpc-manager";
import { removeSessionItems } from "../scheduled/store";
import { invalidateSessionListCache, invalidateSessionPathCache, readSessionHeader, resolveSessionPath } from "../session-reader";
import { zoneForMessage } from "../time-zone-prefs";
import type { AgentMessage } from "../types";
import { handoffPromptParts, writeHandoff } from "../handoff";
import { readSessionMessages, sessionExists } from "./messages";
import { abandonSwitch, beginSwitch, commitSwitch, currentSegment, getThreadOf, hasPendingSwitchFrom, listPendingSwitches, type PendingSwitch, type ThreadRecord } from "./store";
import { readConversation } from "./transcript";

/**
 * A chat moves to another engine, in place (see docs/agents/threads.md).
 *
 * One call does the whole move, so there is no half state to recover from:
 * start the next session (or resume the one this chat was on before), attach
 * the conversation so far, send the person's message on it, and only when that
 * send went through record that the chat now runs there. If anything before
 * that fails, the session this call created is thrown away and the chat is
 * exactly as it was; the caller still holds the person's text.
 */

/** A refusal with a stable code the page can localize. */
export class ThreadSwitchError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ThreadSwitchError";
  }
}

/** The engine and model the person picked in the model menu. */
export interface SwitchTarget {
  /** Engine id: the active engine's id (omp) or a per-chat engine's. */
  engine: string;
  /** omp's provider for the model; an ACP engine has none. */
  provider?: string;
  modelId: string;
  /** The model's display name, for the divider. */
  modelName?: string;
  thinkingLevel?: string;
}

export interface SwitchResult {
  /** The session the chat runs on now. */
  sessionId: string;
  engine: { id: string; name: string };
  /** What the engine answered the send with; absent when this is the answer to a repeat of a send already made. */
  data?: unknown;
  /** The live session, so the route can read its state; absent for a repeat. */
  session?: EngineSession;
  /** The chat resumed a session it ran on before (true) or started a new one (false). */
  resumed: boolean;
  /** This answer is for a send that already moved the chat: nothing was sent again. */
  repeat?: true;
}

/** The pick from an untrusted request body. */
export function parseSwitchTarget(raw: unknown): SwitchTarget {
  const value = raw as Record<string, unknown> | null;
  const text = (field: string): string | undefined => (typeof value?.[field] === "string" && (value[field] as string).trim() ? (value[field] as string).trim() : undefined);
  const engine = text("engine");
  const modelId = text("modelId");
  if (!value || typeof value !== "object" || !engine || !modelId) {
    throw new ThreadSwitchError("invalid_switch", "switchTo needs an engine and a model.", 400);
  }
  return {
    engine,
    modelId,
    ...(text("provider") ? { provider: text("provider") } : {}),
    ...(text("modelName") ? { modelName: text("modelName")!.slice(0, 120) } : {}),
    ...(text("thinkingLevel") ? { thinkingLevel: text("thinkingLevel") } : {}),
  };
}

/** What starting a session hands back: the live session and the id it runs under. */
interface StartedSession {
  session: EngineSession;
  realSessionId: string;
}

/** One switch per send: a repeat of the same `clientMessageId` joins the first instead of starting another. */
const inFlight = new Map<string, Promise<SwitchResult>>();

export interface SwitchRequest {
  /** The chat's current session: the id in the request path. */
  fromId: string;
  target: SwitchTarget;
  /** The prompt as the browser sent it (message, images, behavior, clientMessageId, timeZone). */
  command: Record<string, unknown>;
  actor: UserRecord | null;
}

/** Move the chat `fromId` to `target` and deliver `command` there. */
export function switchAndSend(request: SwitchRequest): Promise<SwitchResult> {
  const key = typeof request.command.clientMessageId === "string" ? request.command.clientMessageId : "";
  if (!key) return run(request);
  const running = inFlight.get(key);
  if (running) return running;
  const attempt = run(request).finally(() => { inFlight.delete(key); });
  inFlight.set(key, attempt);
  return attempt;
}

async function run(request: SwitchRequest): Promise<SwitchResult> {
  const { fromId, target, actor } = request;
  await settlePendingSwitches();
  const clientMessageId = typeof request.command.clientMessageId === "string" && request.command.clientMessageId ? request.command.clientMessageId : undefined;
  const thread = getThreadOf(fromId);

  // A send that already moved this chat is answered, not sent again.
  const done = clientMessageId ? thread?.segments.find((segment) => segment.clientMessageId === clientMessageId) : undefined;
  if (thread && done) {
    // Whatever the chat runs on now is the answer; nothing is sent again.
    const now = currentSegment(thread).sessionId;
    const engine = engineForSession(now);
    return { sessionId: now, engine: { id: engine.id, name: engine.displayName }, resumed: false, repeat: true };
  }
  if (thread && currentSegment(thread).sessionId !== fromId) {
    throw new ThreadSwitchError("session_moved", "This chat has moved on to another engine.", 409, { movedTo: currentSegment(thread).sessionId });
  }

  if (hasPendingSwitchFrom(fromId)) throw new ThreadSwitchError("switch_in_progress", "This chat is already being moved to another engine.", 409);
  if (request.command.type !== "prompt") throw new ThreadSwitchError("invalid_switch", "Only a message can move a chat to another engine.", 400);
  const text = typeof request.command.message === "string" ? request.command.message.trim() : "";
  if (!text && !(Array.isArray(request.command.images) && request.command.images.length > 0)) {
    throw new ThreadSwitchError("invalid_switch", "There is nothing to send.", 400);
  }
  if (!canAccessSession(fromId, actor)) throw new ThreadSwitchError("not_found", "Session not found.", 404);

  const source = engineForSession(fromId);
  const targetEngine = engineForNewChat(target.engine === getHarness().id ? null : target.engine);
  if (!targetEngine) throw new ThreadSwitchError("engine_unavailable", `The ${target.engine} engine is not available.`, 400);
  if (targetEngine.id === source.id) throw new ThreadSwitchError("same_engine", "The chat already runs on that engine.", 400);
  if (target.provider === OMP_ANTIGRAVITY_PROVIDER && targetEngine.id !== ANTIGRAVITY_ENGINE_ID) {
    throw new ThreadSwitchError("provider_unavailable", OMP_ANTIGRAVITY_REFUSAL, 400);
  }
  if (getRpcSession(fromId)?.isRunning()) throw new ThreadSwitchError("session_busy", "Wait for the reply to finish before switching engine.", 409);

  const fromPath = getEngineSession(fromId) ? null : await resolveSessionPath(fromId);
  if (!getEngineSession(fromId) && !fromPath) throw new ThreadSwitchError("not_found", "Session not found.", 404);
  const cwd = chatCwd(fromId, fromPath);

  const refusal = checkDiskForNewTurn();
  if (refusal) throw new ThreadSwitchError(refusal.code, refusal.message, 507);

  const earlier = await findResumable(thread, targetEngine);
  const conversation = await readConversation(fromId);
  const title = chatTitle(fromId, fromPath, thread, conversation.messages);
  // A chat that comes back to a session it had before gives it only what happened since;
  // a new session gets everything.
  const attached = earlier
    ? conversation.messages.slice(conversation.parts[earlier.lastIndex]!.end)
    : conversation.messages;
  const seed = attached.length > 0
    ? writeHandoff({
      ownerId: fromId,
      title,
      messages: attached,
      incomplete: conversation.incomplete,
      intro: earlier
        ? "This chat carried on elsewhere since you were last in it: what was said, and the tools that were run, since then."
        : `A condensed copy of this chat so far (it ran on ${source.displayName}): what was said, and the tools that were run.`,
    })
    : null;

  const timeZone = zoneForMessage(actor, request.command.timeZone);
  const prompt: Record<string, unknown> = { ...request.command, timeZone };
  delete prompt.switchTo;
  delete prompt.sessionId;
  if (seed) {
    const parts = handoffPromptParts(seed, targetEngine.id);
    if (parts.omp) prompt.message = text ? `${parts.omp.leadLine}\n\n${text}` : parts.omp.leadLine;
    if (parts.acp) prompt.resources = [parts.acp.resource];
  }

  await createCheckpoint(cwd, text || "Prompt");

  const engineMode = typeof targetEngine.createSession === "function";
  const alreadyAlive = earlier ? getRpcSession(earlier.sessionId)?.isAlive() === true : false;
  let started: StartedSession | null = null;
  try {
    started = earlier
      ? await resumeSegment(earlier.sessionId, targetEngine, timeZone)
      : await startRpcSession(
        `__switch__${randomUUID()}`,
        "",
        cwd,
        undefined,
        undefined,
        engineMode ? "" : undefined,
        undefined,
        undefined,
        undefined,
        { timeZone, engine: targetEngine },
      );
    const { session, realSessionId } = started;
    if (engineMode) {
      // An engine that offers no selector answers "unsupported": it keeps its own default.
      await sendOptionalSetup(session, { type: "set_model", provider: target.provider || targetEngine.id, modelId: target.modelId });
      if (target.thinkingLevel) await sendOptionalSetup(session, { type: "set_thinking_level", level: target.thinkingLevel });
    } else {
      await session.send({ type: "set_model", provider: target.provider, modelId: target.modelId });
      if (target.thinkingLevel) await session.send({ type: "set_thinking_level", level: target.thinkingLevel });
    }
    // Noted BEFORE the send: if the record cannot be written nothing is sent, and if the
    // process dies after delivery the note is what lets `settlePendingSwitches` finish the move.
    // Everything `fromId` itself holds: its stretches in this chat add up to its whole list.
    const ownMessages = (thread?.segments ?? [{ sessionId: fromId }]).reduce((sum, segment, at) => (segment.sessionId === fromId ? sum + conversation.parts[at]!.end - conversation.parts[at]!.start : sum), 0);
    const record = {
      fromId,
      fromEngine: source.id,
      title,
      leftMessages: ownMessages,
      to: { sessionId: realSessionId, engine: targetEngine.id, model: target.modelName || target.modelId, ...(clientMessageId ? { clientMessageId } : {}) },
    };
    beginSwitch(record, { fresh: earlier === null, engineMode });
    let data: unknown;
    try {
      data = await session.send(prompt);
    } catch (error) {
      abandonSwitch(realSessionId);
      throw error;
    }

    // Delivered. From here the chat is on the new session. A commit that fails (a full disk) keeps
    // the note, and `settlePendingSwitches` finishes the move from it.
    let moved: ThreadRecord | null = null;
    for (let attempt = 0; attempt < 2 && !moved; attempt += 1) {
      try {
        moved = commitSwitch(record);
      } catch {
        // Try once more, then leave it to the note.
      }
    }
    try {
      carryConversation(fromId, realSessionId);
      if (actor) setSessionOwner(realSessionId, actor.id);
    } catch {
      // The message is delivered: bookkeeping that fails costs a label, never the chat (and must not discard the session).
    }
    if (engineMode) {
      try {
        upsertEngineSession(realSessionId, { engine: targetEngine.id, cwd, title: moved?.title || title || engineSessionTitle(text) });
      } catch {
        // A sidecar write failure costs a sidebar label, never the chat.
      }
    }
    invalidateSessionListCache();
    notifyRunningChange({ refreshSessionList: true });
    return {
      sessionId: realSessionId,
      engine: { id: targetEngine.id, name: targetEngine.displayName },
      data,
      session,
      resumed: earlier !== null,
    };
  } catch (error) {
    if (started) await discard(started, { fresh: earlier === null, engineMode, stop: !alreadyAlive });
    throw error;
  }
}

/** A noted switch is left alone this long: its send may still be on its way. */
const SETTLE_AFTER_MS = 120_000;
/** A note whose outcome cannot be read at all (an engine session that is not running) is dropped after this. */
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;

/** Did the noted switch's message reach the target session? null: cannot tell. */
async function wasDelivered(entry: PendingSwitch): Promise<boolean | null> {
  const clientMessageId = entry.to.clientMessageId;
  const live = getRpcSession(entry.to.sessionId) as { getDeliveryLedger?: (ids: string[]) => Array<{ status: string }> } | undefined;
  const status = clientMessageId ? live?.getDeliveryLedger?.([clientMessageId])?.[0]?.status : undefined;
  if (status === "delivered" || status === "started" || status === "queued") return true;
  if (status === "failed" || status === "withdrawn") return false;
  if (!(await sessionExists(entry.to.sessionId))) return false;
  const read = await readSessionMessages(entry.to.sessionId);
  const said = read.messages.some((message) => message.role === "user" && typeof message.timestamp === "number" && message.timestamp >= entry.at - 1000);
  if (said) return true;
  return read.incomplete ? null : false;
}

/**
 * Finish or drop the switches whose send was not settled: one whose message
 * arrived is committed (the chat moves), one whose message did not is dropped
 * and a session it created is removed. Called by housekeeping, by the session
 * list and before a new switch; a note younger than `SETTLE_AFTER_MS`, or one
 * whose send is still running here, is left alone. Returns how many it settled.
 */
export async function settlePendingSwitches(now = Date.now()): Promise<number> {
  let settled = 0;
  for (const entry of listPendingSwitches()) {
    if (now - entry.at < SETTLE_AFTER_MS) continue;
    if (entry.to.clientMessageId && inFlight.has(entry.to.clientMessageId)) continue;
    const delivered = await wasDelivered(entry);
    if (delivered === true) {
      try {
        commitSwitch(entry);
        settled += 1;
      } catch {
        abandonSwitch(entry.to.sessionId); // the chat moved on another way; nothing to finish
      }
    } else if (delivered === false || now - entry.at > GIVE_UP_AFTER_MS) {
      abandonSwitch(entry.to.sessionId);
      if (entry.fresh) {
        const gone = getRpcSession(entry.to.sessionId);
        if (gone) await gone.destroyAndWait("the engine switch did not complete").catch(() => undefined);
        await removeSwitchSession(entry.to.sessionId, entry.engineMode);
      }
      settled += 1;
    }
  }
  return settled;
}

/** Where the chat works: its engine index row, or its omp file's header. */
function chatCwd(sessionId: string, filePath: string | null): string {
  const row = getEngineSession(sessionId);
  return resolveSpawnCwd(row ? row.cwd : (filePath ? readSessionHeader(filePath)?.cwd : undefined));
}

/** The row's name: the thread's own, else the session's, else the first thing said. */
function chatTitle(sessionId: string, filePath: string | null, thread: ThreadRecord | null, messages: readonly AgentMessage[]): string {
  const named = thread?.title || getEngineSession(sessionId)?.title || (filePath ? readSessionHeader(filePath)?.title : undefined) || "";
  if (named.trim()) return named.trim();
  const first = messages.find((message) => message.role === "user");
  const content = (first as { content?: unknown } | undefined)?.content;
  const said = typeof content === "string"
    ? content
    : Array.isArray(content) ? (content.find((block: { type?: string }) => block.type === "text") as { text?: string } | undefined)?.text ?? "" : "";
  return said.replace(/\s+/g, " ").trim().slice(0, 100);
}

/**
 * The session this chat last ran on for the target engine, when it can still be
 * resumed: a session that exists, owned by that engine. Resuming it keeps the
 * engine's own memory of the earlier stretch (its context, its cache), so only
 * what happened since has to be attached. Newest first; the current segment is
 * never a candidate (a chat does not switch to the engine it is on).
 */
async function findResumable(thread: ThreadRecord | null, engine: HarnessAdapter): Promise<{ sessionId: string; lastIndex: number } | null> {
  if (!thread) return null;
  for (let index = thread.segments.length - 2; index >= 0; index -= 1) {
    const segment = thread.segments[index]!;
    if (segment.engine !== engine.id) continue;
    const exists = typeof engine.createSession === "function"
      ? getEngineSession(segment.sessionId)?.engine === engine.id
      : (await resolveSessionPath(segment.sessionId)) !== null;
    if (exists) return { sessionId: segment.sessionId, lastIndex: index };
  }
  return null;
}

async function resumeSegment(sessionId: string, engine: HarnessAdapter, timeZone: string): Promise<StartedSession> {
  if (typeof engine.createSession === "function") {
    const row = getEngineSession(sessionId)!;
    return startRpcSession(sessionId, "", resolveSpawnCwd(row.cwd), undefined, undefined, sessionId, undefined, undefined, undefined, { timeZone, engine });
  }
  const filePath = (await resolveSessionPath(sessionId))!;
  return startRpcSession(sessionId, filePath, resolveSpawnCwd(readSessionHeader(filePath)?.cwd), undefined, undefined, undefined, undefined, undefined, undefined, { timeZone, engine });
}

/**
 * Undo a start that did not lead to a delivered message. A session this call
 * created leaves no trace (its engine stopped, its index row or file, owner,
 * scratch dir and anything filed under it removed); a session it only resumed
 * is left on disk as it was, its engine stopped only when this call started it.
 */
async function discard(
  started: StartedSession,
  how: { fresh: boolean; engineMode: boolean; stop: boolean },
): Promise<void> {
  const id = started.realSessionId;
  if (how.stop) {
    try {
      await started.session.destroyAndWait("the engine switch did not complete");
    } catch {
      // Already gone.
    }
  }
  if (how.fresh) await removeSwitchSession(id, how.engineMode);
}

/** Remove a session a dropped switch created, with everything filed under it. Leftovers cost an unlisted empty session, never the chat. */
async function removeSwitchSession(id: string, engineMode: boolean): Promise<void> {
  try {
    if (engineMode) {
      removeEngineSession(id);
    } else {
      const filePath = await resolveSessionPath(id);
      if (filePath) deleteSessionFileWithArtifacts(filePath);
      invalidateSessionPathCache(id);
    }
    forgetSession(id);
    forgetSessionLocalRouting(id);
    forgetSessionPreset(id);
    forgetSessionToolsets(id);
    removeSessionItems(id);
    await removeDeletedSessionScratch(id);
    invalidateSessionListCache();
  } catch {
    // See above.
  }
}
