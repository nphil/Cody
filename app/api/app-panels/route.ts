import { NextResponse } from "next/server";
import { AppPanelsError, type AppPanelsPayload } from "@/lib/app-panels";
import { putAppPanel, readAppPanels, removeAppPanel } from "@/lib/app-panels-store";
import { jsonError, requireAdminOrOpenInstance, requireUserOrOpenInstance } from "@/lib/auth/http";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { unknownPanelTools } from "@/lib/embed-chats-store";

/**
 * The web apps registered as right-panel tabs. GET answers any signed-in person
 * (their page frames these addresses); PUT (add or change one whole entry by id)
 * and DELETE ?id= are for an admin, or anyone on an open instance: the list is
 * instance-wide and widens the page's `frame-src`.
 *
 * GET ?check=<id> asks a registered app's address from this server, so a panel
 * can say the app is not answering: a browser shows a refused connection or a
 * proxy's error page inside a frame without telling the page around it.
 */

export const dynamic = "force-dynamic";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const CHECK_TIMEOUT_MS = 5_000;

function answer(request: Request, panels = readAppPanels()): NextResponse {
  const body: AppPanelsPayload = { panels, canEdit: requireAdminOrOpenInstance(request) === null };
  return NextResponse.json(body, NO_STORE);
}

async function answers(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    void response.body?.cancel().catch(() => {});
    // 502/503/504 is a reverse proxy saying the app behind it is down.
    return response.status < 502 || response.status > 504;
  } catch {
    return false;
  }
}

export async function GET(request: Request) {
  const resolved = requireUserOrOpenInstance(request);
  if ("response" in resolved) return resolved.response;
  const check = new URL(request.url).searchParams.get("check");
  if (check === null) return answer(request);
  const panel = readAppPanels().find((entry) => entry.id === check);
  if (!panel) return jsonError("No such app panel", 404, "not_found");
  return NextResponse.json({ answered: await answers(panel.url) }, NO_STORE);
}

function failed(error: unknown): NextResponse {
  if (error instanceof AppPanelsError) return jsonError(error.message, error.code === "invalid_panel" ? 400 : 409, error.code);
  throw error;
}

export async function PUT(request: Request) {
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await parseJsonWithinLimit<unknown>(request, 8_192);
  } catch {
    return jsonError("Invalid request body", 400, "invalid_request");
  }
  const unknown = unknownPanelTools(body);
  if (unknown.length > 0) return jsonError(`Not an on-demand toolset: ${unknown.join(", ")}`, 400, "invalid_panel");
  try {
    return answer(request, putAppPanel(body));
  } catch (error) {
    return failed(error);
  }
}

export async function DELETE(request: Request) {
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return jsonError("id is required", 400, "invalid_request");
  try {
    return answer(request, removeAppPanel(id));
  } catch (error) {
    return failed(error);
  }
}
