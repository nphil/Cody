import { NextResponse } from "next/server";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { jsonError, requireAdminOrOpenInstance } from "@/lib/auth/http";
import { listTrash, restoreTrash, TrashError } from "@/lib/guard/trash";

/**
 * The delete guard's trash (docs/agents/safety.md): what an agent's `rm` outside its own workspace moved
 * aside instead of deleting, kept 3 days. Admin only (or open on an instance with no accounts).
 * GET lists, POST puts one entry back, never overwriting: in place only when the old path is free.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const STATUS: Record<TrashError["code"], number> = { bad_id: 400, not_found: 404, exists: 409, missing: 409, other_filesystem: 409 };

export async function GET(request: Request) {
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;
  const entries = await listTrash();
  return NextResponse.json(
    {
      items: entries.map((entry) => ({
        id: entry.id,
        at: entry.at,
        session: entry.session,
        items: entry.items.map((item) => ({ original: item.original, files: item.files, bytes: item.bytes })),
      })),
    },
    NO_STORE,
  );
}

export async function POST(request: Request) {
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;
  let body: { id?: unknown; mode?: unknown };
  try {
    body = await parseJsonWithinLimit(request, 1_024);
  } catch {
    return jsonError("Invalid request body", 400);
  }
  if (typeof body.id !== "string") return jsonError("id is required", 400, "bad_id");
  if (body.mode !== "in-place" && body.mode !== "alongside") return jsonError('mode must be "in-place" or "alongside"', 400, "bad_mode");
  try {
    const restored = await restoreTrash(body.id, { alongside: body.mode === "alongside" });
    return NextResponse.json({ restored }, NO_STORE);
  } catch (error) {
    if (error instanceof TrashError) return jsonError(error.message, STATUS[error.code], error.code);
    return jsonError(error instanceof Error ? error.message : String(error), 500, "restore_failed");
  }
}
