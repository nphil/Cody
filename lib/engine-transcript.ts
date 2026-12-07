import { engineCrashRow, withEngineCrashRows } from "./engine-crash";
import { readEngineCrashes } from "./engine-crash-log";
import type { EngineSession } from "./harness/types";
import { getEngineSession } from "./harness/engine-sessions";
import { readEngineTranscript } from "./harness/engine-transcript-cache";
import { engineForSession } from "./harness/session-engine";
import { getRpcSession, resolveSpawnCwd, startRpcSession } from "./rpc-manager";
import type { AgentMessage } from "./types";

/** The persistent lines engine crashes left in this chat (lib/engine-crash-log.ts), laid among the messages by time. */
export function withCrashRows<C extends { messages: AgentMessage[]; entryIds: string[] }>(sessionId: string, context: C): C {
  const merged = withEngineCrashRows<AgentMessage>(context.messages, context.entryIds, readEngineCrashes(sessionId), engineCrashRow);
  return merged.messages === context.messages ? context : { ...context, ...merged };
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
  return { messages, alive, ...(historyPending ? { historyPending } : {}) };
}
