import { NextResponse } from "next/server";
import { jsonError, requireAdminOrOpenInstance } from "@/lib/auth/http";
import { getBackupStatus } from "@/lib/backup/status";

/**
 * What a backup job needs to know: where the data lives, when it last changed,
 * the exclude manifest and how healthy the disk snapshots are. Read-only.
 * Admin session, or a personal access token of an admin account
 * (`Authorization: Bearer cody_pat_...`), so a job on the host can call it.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;
  try {
    return NextResponse.json(await getBackupStatus(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : String(error), 500, "backup_status_failed");
  }
}
