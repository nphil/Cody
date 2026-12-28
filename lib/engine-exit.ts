import { classifyEngineExit, cgroupDeltas, engineCrashSentence, type CgroupCounters, type EngineCrashNotice } from "./engine-crash";
import { publishEngineCrash } from "./engine-crash-events";
import { readCgroupCounters, readEngineCrashDisks } from "./engine-crash-host";
import { recordEngineCrash } from "./engine-crash-log";
import type { EngineSession } from "./harness/types";
import { crashRecoveryOutlook } from "./run-recovery/supervisor";

export interface EngineExit {
  code: number | null;
  signal: string | null;
  stderrTail: string;
}

/**
 * A chat's engine died and nobody asked it to: find out why, file it in the
 * chat, tell every open page, and return the notice the session puts on its
 * own stream, where the page, the push and run recovery hear it.
 * `running: false` is a chat that was idle, `listed: false` one that is not in
 * the session list (the side panel): it gets the notice and nothing more.
 */
export function reportEngineExit(session: EngineSession, exit: EngineExit, { atStart, title, running = true, listed = true }: { atStart: CgroupCounters; title: string | null; running?: boolean; listed?: boolean }): { type: "notice"; level: "error"; reason: "engine_exit"; message: string; crash: EngineCrashNotice } {
  const crash: EngineCrashNotice = {
    ...classifyEngineExit({ ...exit, cgroup: cgroupDeltas(atStart, readCgroupCounters()), diskAreas: readEngineCrashDisks() }),
    recovery: crashRecoveryOutlook(session),
    at: Date.now(),
  };
  const message = engineCrashSentence(crash);
  const { sessionId } = session;
  if (running) {
    console.warn(`[engine] the engine of running chat ${sessionId || "(new)"} exited unexpectedly (${crash.reason}${exit.signal ? `, ${exit.signal}` : ""}${exit.code !== null ? `, code ${exit.code}` : ""}): ${message}`);
  }
  if (listed && sessionId) {
    // Filed before the notice goes out, so a page that reloads on it finds the line.
    recordEngineCrash(sessionId, crash);
    publishEngineCrash({ sessionId, title, notice: crash });
  }
  return { type: "notice", level: "error", reason: "engine_exit", message, crash };
}
