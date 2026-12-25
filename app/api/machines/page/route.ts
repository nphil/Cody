import { NextResponse } from "next/server";
import { jsonError, requireAdminOrOpenInstance, requireUserOrOpenInstance } from "@/lib/auth/http";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import type { WorkersPagePayload } from "@/lib/machines/types";
import { isRecord } from "@/lib/type-guards";
import { PageConfigError, readPageConfig, removePageConfig, writePageConfig } from "@/lib/workers/page-config";
import { pageReporter } from "@/lib/workers/page-report";

/**
 * The workers page (Settings › System › Machines, and the link in the Machines
 * panel): its address, whether it answers, and its token, which is only ever
 * written.
 *
 * GET answers any signed-in person with the state; the address is included only
 * for someone who may change it, as machine addresses are. PUT is admin-only
 * (anyone, on an open instance): `{url, token?}` saves (a token left out keeps
 * the saved one for the same host), `{url: ""}` removes the page.
 */

export const dynamic = "force-dynamic";

function answer(canEdit: boolean): NextResponse {
  const body: WorkersPagePayload = { url: canEdit ? (readPageConfig()?.url ?? null) : null, state: pageReporter().state(), canEdit };
  return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
}

export function GET(request: Request) {
  const resolved = requireUserOrOpenInstance(request);
  if ("response" in resolved) return resolved.response;
  return answer(requireAdminOrOpenInstance(request) === null);
}

export async function PUT(request: Request) {
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await parseJsonWithinLimit<unknown>(request, 4_096);
  } catch {
    return jsonError("Invalid request body", 400, "invalid_request");
  }
  if (!isRecord(body) || typeof body.url !== "string") return jsonError("Invalid request body", 400, "invalid_request");

  try {
    if (body.url.trim() === "") removePageConfig();
    else writePageConfig(body.url, body.token);
  } catch (error) {
    if (error instanceof PageConfigError) return jsonError(error.message, 400, error.code);
    throw error;
  }
  pageReporter().reload();
  return answer(true);
}
