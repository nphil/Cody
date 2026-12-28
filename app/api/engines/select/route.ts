import { jsonError, requireAdmin } from "@/lib/auth/http";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { canBeAppWide, getHarness, getHarnessById, selectHarness } from "@/lib/harness";
import { clearEngineSessionsCache } from "@/lib/harness/engine-sessions";
import { invalidateModelsCache } from "@/lib/models-cache";
import { disposeUtilityRpc } from "@/lib/omp/rpc-utility";
import { restartAllRpcSessions } from "@/lib/rpc-manager";
import { getTerminalManager } from "@/lib/terminal-manager";
import { invalidateSessionListCache } from "@/lib/session-reader";
import { resetUsageCache } from "@/lib/usage/cache";
import { GET as getEngines } from "../route";

/**
 * Switch the active engine (admin only). The switch is instance-wide: the
 * selection is persisted, every live agent child is stopped so nothing keeps
 * running on the engine that was just replaced, and the browser reconnects on
 * demand against the new one.
 *
 * The response is the same payload GET /api/engines returns, so the picker and
 * the Settings card can swap their whole state in one round trip instead of
 * re-fetching after the switch.
 */

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const resolved = requireAdmin(request);
  if ("response" in resolved) return resolved.response;

  let body: { id?: unknown };
  try {
    body = await parseJsonWithinLimit(request, 1_024);
  } catch {
    return jsonError("Invalid request body", 400);
  }

  const id = typeof body.id === "string" ? body.id.trim() : "";
  const adapter = id ? getHarnessById(id) : undefined;
  if (!adapter) return jsonError(`Unknown engine "${id}"`, 400, "unknown_engine");

  if (!canBeAppWide(adapter)) {
    return jsonError(`${adapter.displayName} runs per chat beside your main engine and cannot be the app-wide engine.`, 400, "per_chat_engine");
  }

  // Re-selecting the engine that is already active is the onboarding
  // "decide later" path: nothing changes, the choice is just persisted. It
  // must work even before the engine is installed — the image ships no
  // engine, so on a fresh instance NOTHING is installed yet — and it must
  // not restart anything.
  const reaffirming = getHarness().id === adapter.id;

  if (!reaffirming && adapter.resolveBinary() === null) {
    return jsonError(
      `${adapter.displayName} is not installed. Install it before making it the active engine.`,
      409,
      "engine_not_installed",
    );
  }

  selectHarness(adapter.id);
  // The sidebar's session list is sourced from the ACTIVE engine's sessions
  // root (or its engine-session index); a cached list from the old engine
  // must not survive the switch.
  invalidateSessionListCache();
  // Same reasoning for the model catalog and the shared utility process that
  // serves it: both belong to the engine that was just replaced.
  invalidateModelsCache();
  disposeUtilityRpc();
  // Plan quota is one engine's account. A cached snapshot has a 60s TTL and is
  // served stale-while-revalidate past it, so without this the composer's
  // quota ring kept showing the previous engine's percentages after a switch —
  // the exact failure resetUsageCache's docstring names, which until now had
  // no caller at all.
  resetUsageCache();
  // The engine-session index is filtered by the active engine on every read,
  // so a stale cache is not a leak — but the switch is the one moment the
  // whole listing is about to be re-derived, and re-reading from disk here
  // costs one file read.
  clearEngineSessionsCache();
  // A terminal launched into an engine's CLI keeps that engine's binary — the
  // wrapper resolved it once at spawn time and the PTY outlives the reload.
  // Everything else belonging to the old engine is stopped below; a live REPL
  // of it sitting in the terminal panel, still named in the replay buffer, is
  // the one survivor, and anything typed there (a login, a config edit) goes
  // to the engine the user just switched away from. Plain shells are untouched.
  try {
    getTerminalManager().closeTerminalsForOtherEngines(adapter.id);
  } catch {
    // node-pty is optional at runtime; an instance with no terminal support
    // has nothing to close and must not fail the switch over it.
  }
  if (!reaffirming) {
    try {
      await restartAllRpcSessions("switched");
    } catch {
      // The selection is what had to stick. A child that refused to die
      // cleanly is already orphaned from the new engine and times out on its
      // own; failing the request here would report a switch that actually
      // happened as an error.
    }
  }

  return getEngines(request);
}
