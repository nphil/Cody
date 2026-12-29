import { readSessionHeader, resolveSessionPath, isSidebarSessionPath } from "@/lib/session-reader";
import { getRpcSession, resolveSpawnCwd, startRpcSession, unrestorableModelOf } from "@/lib/rpc-manager";
import { getRequestUser } from "@/lib/auth/guard";
import { canAccessSession } from "@/lib/auth/session-owners";
import { engineForSession } from "@/lib/harness/session-engine";
import { getEngineSession } from "@/lib/harness/engine-sessions";
import { currentSegmentId } from "@/lib/threads/store";
import { lateJobsFrame } from "@/lib/workers/chat-notes";

export const dynamic = "force-dynamic";

// GET /api/agent/[id]/events - SSE stream of agent events
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const replay = new URL(req.url).searchParams.get("replay") === "1";

  // Ownership gate: someone else's session answers the same 404 as a missing
  // one. This route streams full session content, so it cannot rely on the
  // resolveSessionPathOr404 helper the non-streaming routes share.
  if (!canAccessSession(id, getRequestUser(req))) {
    return new Response("Session not found", { status: 404 });
  }

  // Fast path: already-running session. Otherwise only resolve the session file
  // here (cheap, and a miss must still answer 404); the omp spawn itself happens
  // inside the stream so it cannot race the client's connect timeout.
  const existing = getRpcSession(id);
  const alive = existing?.isAlive() ? existing : undefined;
  // A non-omp engine keeps its transcript privately: the index row is what
  // proves the session exists, and it carries the cwd to resume it in.
  const harness = engineForSession(id);
  const engineMode = typeof harness.createSession === "function";
  let filePath = "";
  let engineCwd = "";
  let kind: "sidebar" | undefined;
  if (!alive) {
    if (engineMode) {
      const row = getEngineSession(id);
      // Another engine's row is not resumable here (see
      // resolveEngineSessionOr404) — same 404 as an unknown session.
      if (!row || row.engine !== harness.id) {
        return new Response("Session not found", { status: 404 });
      }
      engineCwd = row.cwd;
    } else {
      const resolved = await resolveSessionPath(id);
      if (!resolved) {
        return new Response("Session not found", { status: 404 });
      }
      filePath = resolved;
      kind = isSidebarSessionPath(filePath) ? "sidebar" : undefined;
    }
  }

  const encoder = new TextEncoder();
  // Hoisted so the stream's cancel() (half-open disconnects that never fire
  // the abort signal) can release the heartbeat and the RpcProcess listener.
  let streamCleanup: (() => void) | null = null;
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let unsubscribe: (() => void) | null = null;
      let offClose: (() => void) | null = null;
      // Backpressure slot: while the consumer is behind (desiredSize < 0),
      // replaceable `message_update` frames collapse to the latest one (omp
      // sends the FULL accumulated message each time, so latest-wins is safe).
      // Control/terminal frames are small and never dropped; they flush the
      // pending update first so ordering is preserved.
      let pendingUpdate: unknown | null = null;

      const flushPendingUpdate = (): boolean => {
        const data = pendingUpdate;
        pendingUpdate = null;
        if (data === null) return true;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
          return true;
        } catch {
          closed = true;
          return false;
        }
      };

      const encode = (data: unknown) => {
        if (closed) return;
        const type = (data as { type?: string } | null)?.type;
        // Coalesce while backpressured; never buffer unboundedly.
        if (type === "message_update" && controller.desiredSize !== null && controller.desiredSize < 0) {
          pendingUpdate = data;
          return;
        }
        if (!flushPendingUpdate()) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
        }
      };

      // Heartbeat every 30s to prevent server/proxy timeout (Next.js default ~120-150s)
      const heartbeat = setInterval(() => {
        if (closed) return;
        if (!flushPendingUpdate()) return;
        try {
          controller.enqueue(encoder.encode(":\n\n"));
        } catch {
          closed = true;
        }
      }, 30_000);

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe?.();
        offClose?.();
        try {
          controller.close();
        } catch {
          // controller already closed
        }
      };
      streamCleanup = cleanup;

      // Detect client disconnect via abort signal
      req.signal?.addEventListener("abort", cleanup);
      if (req.signal?.aborted) {
        cleanup();
        return;
      }

      // Announce the stream before starting omp: a cold spawn takes seconds
      // (extensions, LSP) and the client gives up waiting for `connected` long
      // before that. Commands sent right after this frame still block on the
      // same startRpcSession lock, so nothing runs against a missing process.
      //
      // `running` is the engine's ACTUAL run state, and it is what lets a
      // reconnecting client tell "my turn is still going" from "the engine died
      // and took my turn with it". An already-alive session answers for itself
      // (a turn in flight, a shell command, a compaction); anything we are about
      // to resume below is idle by definition — the spawn is a brand-new child
      // that inherited no turn, and no agent_end will ever arrive for the one
      // that died. A client waiting on that turn must stop waiting. `ended`
      // says this very process saw a run finish: nothing was lost with it.
      // A closed stream is re-opened by the browser after `retry` ms. It
      // closes on purpose when the session behind it closes (below), and the
      // default ~3 s would leave a restarted chat deaf for that long.
      try {
        controller.enqueue(encoder.encode("retry: 1000\n\n"));
      } catch {
        closed = true;
      }
      const running = alive?.isRunning() ?? false;
      encode({ type: "connected", sessionId: id, running, ...(!running && alive?.hasEndedRun?.() ? { ended: true } : {}) });

      // A chat that went on to another engine (lib/threads) keeps one row: a page
      // still on an earlier segment's id is told where the chat runs now, and the
      // earlier session is not started again for it.
      const threadHead = currentSegmentId(id);
      if (threadHead !== id) {
        encode({ type: "cody_session_moved", sessionId: threadHead, previousSessionId: id, reason: "switched" });
        cleanup();
        return;
      }

      void (async () => {
        let session = alive;
        if (!session) {
          try {
            const cwd = resolveSpawnCwd(engineMode ? engineCwd : readSessionHeader(filePath)?.cwd);
            ({ session } = engineMode
              ? await startRpcSession(id, "", cwd, undefined, undefined, id)
              : await startRpcSession(id, filePath, cwd, undefined, undefined, undefined, undefined, kind));
          } catch (error) {
            // A resumed chat whose saved model is gone: a structured event the
            // client turns into "pick another model", not a failure banner.
            const unrestorable = unrestorableModelOf(error);
            encode(unrestorable
              ? { type: "model_unrestorable", ...unrestorable, message: (error as Error).message }
              : { type: "notice", level: "error", message: `Failed to start agent: ${error}` });
            cleanup();
            return;
          }
        }
        if (closed) return;
        unsubscribe = session.onEvent((event) => encode(event));
        // A page that asks (`?replay=1`) gets what attaching mid-run cost it:
        // the running helpers' latest lifecycle/progress frames, so the panel
        // paints now instead of after a get_subagents round trip that a busy
        // engine answers late, then the run's latest finished messages, flagged
        // `replayed` (lib/attach-replay.ts: the page adds only what it lacks),
        // for the gap between its transcript read and this subscription.
        if (replay) {
          for (const frame of session.liveSubagentFrames?.() ?? []) encode(frame);
          for (const frame of session.liveMessageFrames?.() ?? []) encode({ ...frame, replayed: true });
          encode(lateJobsFrame(session.sessionId));
        }
        // A resume of an older copy opened the newer one (omp 18.13.2+ follows
        // the old file's `continuationOf` link), so this stream, asked for `id`,
        // is attached to a chat that runs as another id. Say so the way a live
        // move does: the page adopts it, and its next send, its transcript and
        // its stream follow the copy that is being written, not the frozen one.
        if (!engineMode && session.sessionId && session.sessionId !== id) {
          encode({ type: "cody_session_moved", sessionId: session.sessionId, previousSessionId: id, sessionFile: session.sessionFile, reason: "continued" });
        }
        // The session can close under an open stream: idle, a settings
        // restart, a crash. Staying subscribed to it would hear nothing from
        // the replacement the next command spawns, so end the stream instead;
        // the browser reconnects, and that reconnect starts the new child.
        offClose = session.onClose(cleanup);
      })();
    },
    cancel() {
      streamCleanup?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
