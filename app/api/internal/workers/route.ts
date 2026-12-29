import { NextResponse } from "next/server";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { verifyDisplayCapability } from "@/lib/display/capability";
import { findRpcSessionByScratch, getRpcSession } from "@/lib/rpc-manager";
import { isRecord } from "@/lib/type-guards";
import { scratchKeyOf } from "@/lib/workers/access";
import { RUN_ON_WORKER_NAME, WAIT_FOR_WORKER_JOB_NAME } from "@/lib/workers/definition";
import { tellMainAgent } from "@/lib/workers/chat-notes";
import { startJobCall, waitJobCall, workerJobs } from "@/lib/workers/jobs";
import { runOnWorker } from "@/lib/workers/tool";

export const dynamic = "force-dynamic";

/** A command, a few globs and a few paths: well under this. The cap only has to refuse a flood. */
const MAX_INTERNAL_WORKERS_BODY_BYTES = 256 * 1024;
/** A quiet job (a long compile) must not look like a dead connection to a proxy or the bridge. */
const HEARTBEAT_MS = 15_000;
const NO_STORE = { "Cache-Control": "no-store" };
const AGENT_NAME = /^[\w.-]{1,64}$/;
/** The longest a call may be asked to wait before it answers "still running". */
const MAX_YIELD_SECONDS = 600;

function invalidResponse(error: string, status = 400) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

/**
 * POST /api/internal/workers — run_on_worker (and wait_for_worker_job) for engines reached over MCP (bin/cody-display-mcp.js) and for omp's agents, helpers included (lib/omp/extensions/cody-run-on-worker.ts).
 *
 * The answer is application/x-ndjson, one JSON object per line:
 *   {"type":"progress","text":"..."}   the first non-empty line of text is a one-line status
 *   {"type":"heartbeat"}               keeps the connection alive while nothing else is said; ignore it
 *   {"type":"log","path":"..."}        a run started; its whole output grows in this file on the server
 *   {"type":"question","text":"..."}   the job is overdue and may hang: the agent that started it should read this now
 *   {"type":"result","text":"...","isError":false}   last line, then the stream closes
 * Anything refused before the job starts is a plain JSON {error} with a status code.
 */
export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  let capability = null;
  try {
    capability = verifyDisplayCapability(token);
  } catch {
    // The capability issuer is unavailable until Cody's internal secret exists.
  }
  if (!capability) {
    return NextResponse.json({ error: "Invalid session capability" }, { status: 401, headers: NO_STORE });
  }

  let body: unknown;
  try {
    body = await parseJsonWithinLimit(request, MAX_INTERNAL_WORKERS_BODY_BYTES);
  } catch {
    return invalidResponse("Invalid worker request body");
  }
  if (!isRecord(body) || typeof body.sessionId !== "string" || !body.sessionId) {
    return invalidResponse("sessionId is required");
  }
  if (body.sessionId !== capability.sid) {
    return invalidResponse("Session does not match the session capability", 403);
  }
  if (body.tool !== RUN_ON_WORKER_NAME && body.tool !== WAIT_FOR_WORKER_JOB_NAME) {
    return invalidResponse("Unknown worker tool");
  }
  // Set by the bridge of an engine that ends a tool call after a fixed time: answer "still running" before that, keep the job.
  const yieldMs = typeof body.yieldSeconds === "number" && body.yieldSeconds > 0 ? Math.min(body.yieldSeconds, MAX_YIELD_SECONDS) * 1000 : undefined;
  if (body.tool === WAIT_FOR_WORKER_JOB_NAME && yieldMs === undefined) {
    return invalidResponse("wait_for_worker_job is only for engines that end long calls early");
  }

  // The chat comes from the verified token, never from the request body. An
  // omp agent holds a token that names its chat's scratch folder instead of a
  // session id (lib/workers/access.ts).
  const scratchKey = scratchKeyOf(capability.sid);
  const session = scratchKey ? findRpcSessionByScratch(scratchKey) : getRpcSession(capability.sid);
  if (!session) {
    return invalidResponse("Session not found", 404);
  }
  const { cwd } = session;
  const scratchDir = session.scratchDir ?? null;
  const sessionId = scratchKey ? session.sessionId : capability.sid;
  const toolArgs: Record<string, unknown> = isRecord(body.arguments) ? body.arguments : {};
  /** The helper that made the call, as omp names it: only shown and named, never trusted for anything. */
  const agent = typeof body.agent === "string" && AGENT_NAME.test(body.agent) ? body.agent : undefined;

  // Stopped when the bridge hangs up (the agent cancelled the call) as well as when the request itself aborts.
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal]);
  const encoder = new TextEncoder();
  let heartbeat: NodeJS.Timeout | undefined;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (line: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
        } catch {
          // The reader is gone; the job is already being stopped through the signal.
        }
      };
      heartbeat = setInterval(() => send({ type: "heartbeat" }), HEARTBEAT_MS);
      const onProgress = (text: string) => send({ type: "progress", text });
      const onLog = (path: string) => send({ type: "log", path });
      const onQuestion = (text: string, times: number) => {
        send({ type: "question", text });
        // A helper that lets it run on may be right, but by now the agent that waits for the helper should know as well.
        if (agent && times > 1) void tellMainAgent(sessionId, agent, text);
      };
      const run: Promise<{ text: string; isError: boolean }> = yieldMs === undefined
        ? runOnWorker(toolArgs, { cwd, sessionId, scratchDir, signal, onProgress, onLog, onQuestion, ...(agent ? { agent } : {}) })
        : body.tool === RUN_ON_WORKER_NAME
          ? startJobCall(workerJobs, { owner: sessionId, yieldMs, signal, onProgress }, (jobSignal, voice) => runOnWorker(toolArgs, { cwd, sessionId, scratchDir, signal: jobSignal, ...voice }))
          : waitJobCall(workerJobs, { owner: sessionId, yieldMs, signal, onProgress }, typeof toolArgs.jobId === "string" ? toolArgs.jobId : "", toolArgs.cancel === true);
      void run.then(
        (result) => send({ type: "result", text: result.text, isError: result.isError }),
        // None of these reject; this keeps the contract if that ever slips.
        (error) => send({ type: "result", text: error instanceof Error ? error.message : String(error), isError: true }),
      ).finally(() => {
        clearInterval(heartbeat);
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // Already cancelled.
        }
      });
    },
    cancel() {
      closed = true;
      clearInterval(heartbeat);
      stop.abort();
    },
  });

  return new Response(stream, {
    headers: {
      ...NO_STORE,
      "Content-Type": "application/x-ndjson; charset=utf-8",
      // Tells nginx-style proxies not to hold the lines back.
      "X-Accel-Buffering": "no",
    },
  });
}
