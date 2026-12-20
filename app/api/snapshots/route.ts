import { NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/api-utils";
import { jsonError, requireCredential, requireUserOrOpenInstance } from "@/lib/auth/http";
import { snapshotAccessFor } from "@/lib/snapshots/access";
import { getSnapshotHealth, listVersions, restore, SnapshotError, type RestoreMode } from "@/lib/snapshots";

/**
 * Earlier versions of files from the server's disk snapshots.
 *
 *   GET  /api/snapshots            → health: visible, readable, count, newest, age, stale (+ `admin`: may this caller see the "stale" banner)
 *   GET  /api/snapshots?path=<abs> → the versions of that file or folder, newest first
 *   POST /api/snapshots {path, snapshot, mode?} → restore one ("in-place" | "replace" | "alongside")
 *
 * Any signed-in person may look and restore inside the folders the file
 * explorer lets them open; an administrator (or an instance with no accounts)
 * anywhere on a snapshotted disk. See lib/snapshots.
 */

export const dynamic = "force-dynamic";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

/** An administrator, or anyone on an instance with no accounts. */
function isAdminRequest(request: Request): boolean {
  const resolved = requireCredential(request);
  return "credential" in resolved ? resolved.credential.user.role === "admin" : resolved.response.status === 409;
}

async function accessFor(request: Request) {
  return snapshotAccessFor(isAdminRequest(request));
}

function failure(error: unknown): NextResponse {
  if (error instanceof SnapshotError) return jsonError(error.message, error.status, error.code);
  return apiErrorResponse(error);
}

export async function GET(request: Request) {
  const who = requireUserOrOpenInstance(request);
  if ("response" in who) return who.response;
  const target = new URL(request.url).searchParams.get("path");
  try {
    if (target === null) return NextResponse.json({ ...getSnapshotHealth(), admin: isAdminRequest(request) }, NO_STORE);
    const list = listVersions(target, await accessFor(request));
    return NextResponse.json({ ...list, readable: getSnapshotHealth().readable }, NO_STORE);
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  const who = requireUserOrOpenInstance(request);
  if ("response" in who) return who.response;
  const body = await request.json().catch(() => null) as { path?: unknown; snapshot?: unknown; mode?: unknown } | null;
  if (!body || typeof body.path !== "string" || typeof body.snapshot !== "string") {
    return jsonError("path and snapshot are required", 400, "invalid_body");
  }
  if (body.mode !== undefined && body.mode !== "in-place" && body.mode !== "replace" && body.mode !== "alongside") {
    return jsonError("mode must be in-place, replace or alongside", 400, "invalid_mode");
  }
  try {
    const result = await restore(body.path, body.snapshot, body.mode as RestoreMode | undefined, await accessFor(request));
    return NextResponse.json(result, NO_STORE);
  } catch (error) {
    return failure(error);
  }
}
