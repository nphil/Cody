import { NextResponse } from "next/server";
import { jsonError, requireAdmin, requireUser } from "@/lib/auth/http";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { ANTIGRAVITY_APPROVAL_LEVELS, readAntigravityApprovals, writeAntigravityApprovals } from "@/lib/harness/antigravity-approvals";
import { perChatAdapterById } from "@/lib/harness/per-chat";

export const dynamic = "force-dynamic";

/**
 * How much Antigravity asks before it acts: the person's own agy setting
 * (`agentMode` and `toolPermission` in agy's settings.json, nothing else).
 * GET reads it; PUT writes it. Only meaningful once Antigravity is installed.
 */

export async function GET(request: Request) {
  const resolved = requireUser(request);
  if ("response" in resolved) return resolved.response;
  return NextResponse.json({ approvals: readAntigravityApprovals() }, { headers: { "Cache-Control": "no-store" } });
}

export async function PUT(request: Request) {
  const resolved = requireAdmin(request);
  if ("response" in resolved) return resolved.response;
  if (perChatAdapterById("antigravity")?.resolveBinary() == null) {
    return jsonError("Antigravity is not installed", 409, "engine_not_installed");
  }
  let body: { approvals?: unknown };
  try {
    body = await parseJsonWithinLimit(request, 512);
  } catch {
    return jsonError("Invalid request body", 400);
  }
  const level = ANTIGRAVITY_APPROVAL_LEVELS.find((candidate) => candidate === body.approvals);
  if (!level) return jsonError(`approvals must be one of ${ANTIGRAVITY_APPROVAL_LEVELS.join(", ")}`, 400, "bad_approvals");
  try {
    writeAntigravityApprovals(level);
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : String(error), 500, "write_failed");
  }
  return NextResponse.json({ approvals: level });
}
