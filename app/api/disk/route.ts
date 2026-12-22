import { NextResponse } from "next/server";
import { jsonError, requireAdminOrOpenInstance, requireUserOrOpenInstance } from "@/lib/auth/http";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { isDiskJanitorRunning, readLastJanitorReport, runDiskJanitor } from "@/lib/disk/janitor";
import { DiskSettingsError, readDiskSettings, writeDiskSettings } from "@/lib/disk/settings";
import { readDiskAreas } from "@/lib/disk/status";
import type { DiskLastRun, DiskPayload } from "@/lib/disk/types";
import { isRecord } from "@/lib/type-guards";

/**
 * How full the temp and data disks are, the janitor's settings and its last
 * pass.
 *
 * GET answers any signed-in person (everyone shares the disk). POST (clean now)
 * and PUT (the janitor's settings) are admin-only, or open to anyone on an
 * instance with no accounts, like /api/machines: they change what is deleted
 * for everybody. The list of removed paths is left out for someone who may not
 * change them.
 */

export const dynamic = "force-dynamic";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const REMOVED_CAP = 50;

function answer(canEdit: boolean, freedBytes?: number): NextResponse {
  const report = readLastJanitorReport();
  const lastRun: DiskLastRun | null = report && {
    trigger: report.trigger,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    freedBytes: report.freedBytes,
    removedCount: report.removed.length,
    removed: canEdit ? report.removed.slice(0, REMOVED_CAP) : [],
    errorCount: report.errors.length,
  };
  const body: DiskPayload = {
    areas: readDiskAreas(),
    settings: readDiskSettings(),
    lastRun,
    checkpointBytes: report?.checkpointBytes ?? 0,
    running: isDiskJanitorRunning(),
    canEdit,
    ...(freedBytes === undefined ? {} : { freedBytes }),
  };
  return NextResponse.json(body, NO_STORE);
}

export async function GET(request: Request) {
  const resolved = requireUserOrOpenInstance(request);
  if ("response" in resolved) return resolved.response;
  return answer(requireAdminOrOpenInstance(request) === null);
}

export async function POST(request: Request) {
  const resolved = requireUserOrOpenInstance(request);
  if ("response" in resolved) return resolved.response;
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await parseJsonWithinLimit<unknown>(request, 1_024);
  } catch {
    return jsonError("Invalid request body", 400, "invalid_request");
  }
  if (!isRecord(body) || body.action !== "clean") return jsonError("Unknown action", 400, "invalid_request");

  const report = await runDiskJanitor({ trigger: "manual" });
  return answer(true, report.freedBytes);
}

export async function PUT(request: Request) {
  const resolved = requireUserOrOpenInstance(request);
  if ("response" in resolved) return resolved.response;
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await parseJsonWithinLimit<unknown>(request, 4_096);
  } catch {
    return jsonError("Invalid request body", 400, "invalid_request");
  }
  if (!isRecord(body)) return jsonError("Invalid request body", 400, "invalid_request");

  try {
    writeDiskSettings(body);
  } catch (error) {
    if (error instanceof DiskSettingsError) {
      return NextResponse.json(
        { error: error.message, code: "invalid_disk_settings", field: error.field },
        { status: 400, headers: NO_STORE.headers },
      );
    }
    throw error;
  }
  return answer(true);
}
