import { NextResponse } from "next/server";
import { jsonError, requireAdminOrOpenInstance } from "@/lib/auth/http";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { isRecord } from "@/lib/type-guards";
import { clearWorkerDisk, readWorkerDisks, WorkerDiskError } from "@/lib/workers/disks";

/**
 * Settings › Storage › Machines. GET: every worker's disk and how much of it
 * finished jobs left behind. POST `{id}`: remove those leftovers on one worker.
 * Admin-only (anyone, on an open instance): both open an ssh connection from
 * this server, and the machine is named by its id, never by an address.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const STATUS = { machine_unknown: 404, busy: 409, failed: 502 } as const satisfies Record<WorkerDiskError["code"], number>;

export async function GET(request: Request) {
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;
  return NextResponse.json(await readWorkerDisks(), NO_STORE);
}

export async function POST(request: Request) {
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await parseJsonWithinLimit<unknown>(request, 1_024);
  } catch {
    return jsonError("Invalid request body", 400, "invalid_request");
  }
  if (!isRecord(body) || typeof body.id !== "string" || body.id === "" || body.id.length > 64) return jsonError("Invalid request body", 400, "invalid_request");
  try {
    return NextResponse.json(await clearWorkerDisk(body.id), NO_STORE);
  } catch (error) {
    if (error instanceof WorkerDiskError) return jsonError(error.message, STATUS[error.code], error.code);
    throw error;
  }
}
