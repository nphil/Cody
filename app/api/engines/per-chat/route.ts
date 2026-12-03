import { NextResponse } from "next/server";
import { jsonError, requireAdmin, requireUser } from "@/lib/auth/http";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { listHarnesses } from "@/lib/harness";
import { describePerChatEngine, perChatAdapterById, perChatAdminOf } from "@/lib/harness/per-chat";
import { getRpcSession } from "@/lib/rpc-manager";
import { listEngineSessions } from "@/lib/harness/engine-sessions";
import { invalidatePerChatEngines, secondaryEnginesEnabled } from "@/lib/harness/session-engine";

export const dynamic = "force-dynamic";

/**
 * Per-chat engines (Antigravity): the ones that run a single chat beside the
 * active engine. GET lists them, installed or not, so Settings can offer an
 * install; an engine that is not installed costs nothing to list. POST
 * installs, updates, removes one, or refreshes its model list.
 */

export async function GET(request: Request) {
  const resolved = requireUser(request);
  if ("response" in resolved) return resolved.response;
  if (!secondaryEnginesEnabled()) return NextResponse.json([], { headers: { "Cache-Control": "no-store" } });
  const rows = await Promise.all(listHarnesses().filter((adapter) => adapter.perChat).map(describePerChatEngine));
  return NextResponse.json(rows, { headers: { "Cache-Control": "no-store" } });
}

type Action = "install" | "update" | "refresh_models" | "remove";
const ACTIONS: readonly Action[] = ["install", "update", "refresh_models", "remove"];

interface ActionResult {
  ok: true;
  version?: string;
  models?: number;
  removed?: boolean;
  detail?: string;
}

export async function POST(request: Request) {
  const resolved = requireAdmin(request);
  if ("response" in resolved) return resolved.response;
  if (!secondaryEnginesEnabled()) {
    return jsonError("Per-chat engines are switched off on this instance", 409, "secondary_engines_off");
  }

  let body: { id?: unknown; action?: unknown };
  try {
    body = await parseJsonWithinLimit(request, 1_024);
  } catch {
    return jsonError("Invalid request body", 400);
  }
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const adapter = perChatAdapterById(id);
  const perChat = adapter?.perChat;
  if (!adapter || !perChat) return jsonError(`"${id}" is not a per-chat engine`, 400, "unknown_engine");
  const action = ACTIONS.find((candidate) => candidate === body.action);
  if (!action) return jsonError(`action must be one of ${ACTIONS.join(", ")}`, 400, "unknown_action");
  const admin = perChatAdminOf(adapter);
  if ((action === "refresh_models" || action === "remove") && !admin) {
    return jsonError(`${adapter.displayName} does not support ${action}`, 400, "unsupported");
  }
  if (action === "refresh_models" && adapter.resolveBinary() === null) {
    return jsonError(`${adapter.displayName} is not installed`, 409, "engine_not_installed");
  }

  // Removing the engine under a running chat would kill that chat mid-turn.
  if (action === "remove" && listEngineSessions(adapter.id).some((row) => getRpcSession(row.sessionId)?.isAlive())) {
    return jsonError(`${adapter.displayName} has chats running. Stop them, then remove it.`, 409, "engine_in_use");
  }

  const run = async (onProgress: (line: string) => void): Promise<ActionResult> => {
    switch (action) {
      case "install":
      case "update": {
        const { version } = await perChat.install(onProgress);
        return { ok: true, version };
      }
      case "refresh_models":
        return { ok: true, models: await admin!.refreshModels() };
      case "remove": {
        const outcome = await admin!.remove();
        return { ok: true, removed: outcome.removed, ...(outcome.detail ? { detail: outcome.detail } : {}) };
      }
    }
  };
  // Installed, updated or removed: what "which engines are available" means just changed.
  const settle = <T,>(result: T): T => {
    if (action !== "refresh_models") invalidatePerChatEngines();
    return result;
  };

  if (request.headers.get("accept")?.includes("application/x-ndjson")) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (value: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
        try {
          const result = settle(await run((line) => write({ type: "progress", line })));
          write({ type: "result", ...result });
        } catch (error) {
          if (action !== "refresh_models") invalidatePerChatEngines();
          write({ type: "error", error: error instanceof Error ? error.message : String(error) });
        }
        controller.close();
      },
    });
    return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
  }

  try {
    return NextResponse.json(settle(await run(() => {})));
  } catch (error) {
    if (action !== "refresh_models") invalidatePerChatEngines();
    return jsonError(error instanceof Error ? error.message : String(error), 500, `${action}_failed`);
  }
}
