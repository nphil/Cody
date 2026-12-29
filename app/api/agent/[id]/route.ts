import { NextResponse } from "next/server";
import { createCheckpoint } from "@/lib/checkpoints";
import { readSessionHeader, isSidebarSessionPath } from "@/lib/session-reader";
import { ANTIGRAVITY_ENGINE_ID, OMP_ANTIGRAVITY_PROVIDER, OMP_ANTIGRAVITY_REFUSAL, perChatEngines } from "@/lib/harness/session-engine";
import { engineInfo, agentCommandErrorResponse, getStateBounded, resolveEngineSessionOr404, resolveSessionPathOr404 } from "@/lib/api-utils";
import { alignSessionTimeZone, startRpcSession, getRpcSession, getSessionEngine, resolveSpawnCwd } from "@/lib/rpc-manager";
import type { EngineSession } from "@/lib/harness/types";
import { RpcCommandError } from "@/lib/omp/rpc-process";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { getRequestUser } from "@/lib/auth/guard";
import { isMessageCommandType } from "@/lib/time-zone";
import { zoneForMessage } from "@/lib/time-zone-prefs";
import { checkDiskForNewTurn, commandStartsNewWork } from "@/lib/disk/gate";

import { engineForSession } from "@/lib/harness/session-engine";
import { parseSwitchTarget, switchAndSend, ThreadSwitchError } from "@/lib/threads/switch";
import { currentSegmentId, isSupersededSegment } from "@/lib/threads/store";
import { withEmbedContext } from "@/lib/embed-context-resource";

/** The browser never sends a prompt over PROMPT_FRAME_BUDGET_BYTES (900 KiB,
 * lib/image-compress.ts — images are compressed to fit it), so a legal body
 * is under 1 MiB; 4 MiB leaves headroom for that budget to grow without
 * letting an authenticated client buffer arbitrary JSON into the process. */
const MAX_AGENT_COMMAND_REQUEST_BYTES = 4 * 1024 * 1024;

/** Cody's own failures carry a stable code the client can localize; omp's
 * errors stay opaque English text. */
function commandErrorResponse(error: unknown) {
  if (error instanceof ThreadSwitchError) {
    return NextResponse.json({ error: error.message, code: error.code, ...error.extra }, { status: error.status });
  }
  if (error instanceof RequestBodyTooLargeError) {
    return NextResponse.json({ error: "Agent command is too large", code: "request_too_large" }, { status: 413 });
  }
  if (error instanceof SyntaxError) {
    return NextResponse.json({ error: "Invalid JSON request body", code: "invalid_json" }, { status: 400 });
  }
  if (error instanceof RpcCommandError) {
    return NextResponse.json({ error: error.message, code: error.code ?? "rpc_command_failed" }, { status: 400 });
  }
  // WebRpcError (this wrapper's own failures) and EngineCommandError (ACP
  // engines' "unsupported"/"session_busy"/"session_dead" and friends) share
  // one retryable-status mapping with every other agent route, so 409/503
  // mean the same thing everywhere (lib/api-utils.ts).
  return agentCommandErrorResponse(error);
}

// POST /api/agent/[id] - Send a command to an existing session
/** A workspace snapshot before a prompt: the agent is about to edit files,
 * and this is what makes "restore to before that message" possible. Failure
 * is deliberately silent — a missing checkpoint must never block a send. A
 * STEER into a running turn takes none: it exists to interrupt, the workspace
 * is mid-edit (no clean restore point), and it must not wait on a full
 * workspace scan first. */
async function checkpointBeforePrompt(cwd: string, body: { type?: unknown; message?: unknown }): Promise<void> {
  if (body.type !== "prompt") return;
  const message = typeof body.message === "string" ? body.message : "";
  await createCheckpoint(cwd, message || "Prompt");
}

/** Commands whose settlement may legitimately outlast a browser's patience:
 * an in-flight turn queuing a message, or omp's own image-preprocessing delay
 * before a steer/follow-up/queued-prompt acks (local://send-contract.md).
 * Bounding the WAIT here — never the command itself, and never by recycling
 * the child — lets the route answer 202 pending instead of blocking the
 * request indefinitely: the send keeps running on the wrapper, and its
 * clientMessageId dedupe turns a client retry into a rejoin, never a second
 * send to omp. Every other command type keeps blocking until it settles — a
 * bash run or a compaction has no "pending" answer that means anything. */
const ACK_BOUNDED_COMMANDS: Record<string, true> = { prompt: true, steer: true, follow_up: true };
const ACK_WAIT_TIMEOUT_MS = 20_000;

async function sendWithAckBound(session: EngineSession, body: Record<string, unknown>): Promise<NextResponse> {
  const type = typeof body.type === "string" ? body.type : "";
  if (!ACK_BOUNDED_COMMANDS[type]) {
    const result = await session.send(body);
    return NextResponse.json({ success: true, data: result });
  }
  const clientMessageId = typeof body.clientMessageId === "string" ? body.clientMessageId : undefined;
  const embed = withEmbedContext(session, body);
  const resultPromise = session.send(embed.command);
  // If the bound below wins the race, this route returns before the send
  // settles; keep its eventual rejection from becoming an unhandled one.
  resultPromise.then(embed.sent, () => {});
  const TIMED_OUT = Symbol("ack_wait_timeout");
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), ACK_WAIT_TIMEOUT_MS);
    timer.unref?.();
  });
  const outcome = await Promise.race([resultPromise, timeout]);
  if (outcome === TIMED_OUT) {
    return NextResponse.json({ success: true, pending: true, clientMessageId }, { status: 202 });
  }
  return NextResponse.json({ success: true, data: outcome });
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const body = await parseJsonWithinLimit<{ type?: unknown; [key: string]: unknown }>(req, MAX_AGENT_COMMAND_REQUEST_BYTES);
    if (typeof body.type !== "string" || !body.type.trim()) {
      return NextResponse.json({ error: "command type is required", code: "command_type_required" }, { status: 400 });
    }

    // A message to a chat that moved to another engine in place (lib/threads) belongs on the session
    // it runs on now: a page that still holds an old id is told where the chat is, never answered by
    // the session the chat left. Every other command still reaches the old session, which stays valid.
    if (body.switchTo === undefined && isMessageCommandType(body.type) && isSupersededSegment(id)) {
      return NextResponse.json({ error: "This chat has moved on to another engine.", code: "session_moved", movedTo: currentSegmentId(id) }, { status: 409 });
    }

    // The person picked a model of another engine for this chat: move it there (lib/threads/switch.ts).
    if (body.switchTo !== undefined) {
      const { switchTo, ...command } = body;
      const moved = await switchAndSend({ fromId: id, target: parseSwitchTarget(switchTo), command, actor: getRequestUser(req) });
      const state = moved.session && moved.engine.id !== "omp" ? (await getStateBounded(moved.session)).state : undefined;
      return NextResponse.json({
        success: true,
        sessionId: moved.sessionId,
        movedTo: moved.sessionId,
        engine: moved.engine,
        resumed: moved.resumed,
        ...(moved.repeat ? { repeat: true } : { data: moved.data }),
        ...(state ? { state } : {}),
      });
    }

    if (body.type === "set_model" && body.provider === OMP_ANTIGRAVITY_PROVIDER && engineForSession(id).id !== ANTIGRAVITY_ENGINE_ID) {
      return NextResponse.json({ error: OMP_ANTIGRAVITY_REFUSAL, code: "provider_unavailable" }, { status: 400 });
    }

    // A message carries the zone of the browser it was typed in, read when it
    // was sent. It is resolved here against the person's own choice and their
    // last-seen device, then handed on as `timeZone`: whatever the client sent
    // that is not a zone never reaches a session.
    const timeZone = isMessageCommandType(body.type) ? zoneForMessage(getRequestUser(req), body.timeZone) : undefined;
    if (timeZone) body.timeZone = timeZone;

    // Word completion is a keystroke-rate query about the composer, never a
    // reason to start an engine: with no live session there is nothing to ask,
    // and "no suggestion" is the honest answer. (A live session falls through
    // to the fast path below, which forwards the command verbatim.)
    if ((body.type === "predict_word" || body.type === "predict_word_feedback") && !getRpcSession(id)?.isAlive()) {
      return NextResponse.json(body.type === "predict_word" ? { success: true, data: { suffix: null } } : { success: true });
    }

    // A side question can only be cancelled in a live engine; with none there is
    // nothing to cancel, and asking must never start one.
    if (body.type === "btw_cancel" && !getRpcSession(id)?.isAlive()) {
      return NextResponse.json({ success: true, data: { cancelled: false } });
    }

    // The disk gate. When a disk is almost full a NEW turn is refused (507,
    // `disk_full`) before anything is checkpointed, started or sent. Only a
    // command that starts work is refused (`commandStartsNewWork`): a steer or
    // an interrupt into a turn that is already running still goes through,
    // because that is how a person tells a runaway agent to stop and clean up
    // its scratch folder. Stop, shell commands and every other non-message
    // command are never gated.
    const existing = getRpcSession(id);
    const chatRunning = existing?.isAlive() === true && existing.isRunning();
    if (commandStartsNewWork(body, chatRunning)) {
      const refusal = checkDiskForNewTurn();
      if (refusal) return NextResponse.json({ error: refusal.message, code: refusal.code }, { status: 507 });
    }

    // Fast path: already-running session
    if (existing?.isAlive()) {
      // A message from a new zone restarts an idle child first (never one that
      // is mid-turn), and only then is handed over — see alignSessionTimeZone.
      const session = timeZone ? await alignSessionTimeZone(existing, timeZone) : existing;
      const midRunSteer = session.isRunning() && body.streamingBehavior === "steer";
      if (!midRunSteer) await checkpointBeforePrompt(session.cwd, body);
      return await sendWithAckBound(session, body);
    }

    // Non-omp engines own their transcripts; the session is known by its index
    // row (cwd included), never by a file Cody can resolve.
    if (engineForSession(id).createSession) {
      const engine = resolveEngineSessionOr404(id, req);
      if ("response" in engine) return engine.response;
      const engineCwd = resolveSpawnCwd(engine.row.cwd);
      const { session } = await startRpcSession(id, "", engineCwd, undefined, undefined, id, undefined, undefined, undefined, { timeZone });
      await checkpointBeforePrompt(engineCwd, body);
      return await sendWithAckBound(session, body);
    }

    const resolved = await resolveSessionPathOr404(id, req);
    if ("response" in resolved) return resolved.response;
    const filePath = resolved.filePath;
    const kind = isSidebarSessionPath(filePath) ? "sidebar" as const : undefined;

    const cwd = resolveSpawnCwd(readSessionHeader(filePath)?.cwd);

    const { session } = await startRpcSession(id, filePath, cwd, undefined, undefined, undefined, undefined, kind, undefined, { timeZone });
    await checkpointBeforePrompt(cwd, body);
    return await sendWithAckBound(session, body);
  } catch (error) {
    return commandErrorResponse(error);
  }
}

// GET /api/agent/[id] - Get current agent state
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const clientMessageIds = new URL(req.url).searchParams.getAll("clientMessageId");
    if (clientMessageIds.length > 0) {
      // A page that still holds an old id of a chat that moved between engines asks the session the chat runs on.
      const session = getRpcSession(currentSegmentId(id)) as (EngineSession & {
        getDeliveryLedger?: (ids: string[]) => Array<{ clientMessageId: string; status: string; [key: string]: unknown }>;
      }) | null;
      const deliveries = session?.getDeliveryLedger
        ? session.getDeliveryLedger(clientMessageIds)
        : clientMessageIds.map((clientMessageId) => ({ clientMessageId, status: "unknown" }));
      return NextResponse.json({ deliveries });
    }

    const session = getRpcSession(id);
    if (!session || !session.isAlive()) {
      // Nothing is resolved unless a per-chat engine is installed (a cached,
      // free check): without one the answer is what it always was.
      return NextResponse.json(perChatEngines().length > 0 ? { running: false, engine: engineInfo(engineForSession(id)) } : { running: false });
    }

    // The adapter the session was started on; a session from before that was
    // recorded resolves it the ordinary way.
    return NextResponse.json({ ...(await getStateBounded(session)), engine: engineInfo(getSessionEngine(session) ?? engineForSession(id)) });
  } catch (error) {
    return commandErrorResponse(error);
  }
}
