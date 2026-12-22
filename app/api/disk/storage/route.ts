import { NextResponse } from "next/server";
import { jsonError, requireAdminOrOpenInstance, requireUserOrOpenInstance } from "@/lib/auth/http";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { startFreeRun } from "@/lib/disk/free-run";
import { previewRemove, removeOwn } from "@/lib/disk/remove-own";
import { readStorageOverview, startStorageScan } from "@/lib/disk/storage";
import type { FreeRequest } from "@/lib/disk/storage-types";
import { isRecord } from "@/lib/type-guards";

/**
 * Settings › Storage.
 *
 * GET: what the disk is used by and what can go, from the last scan
 * (`StorageOverview`). POST `{action}`: `scan` (start one, one at a time),
 * `free` (clear chosen folders and groups: 202 with the run, 409 while one is
 * going), `removePreview` / `remove` (move one of the person's own folders to
 * the trash). Admin-only, or open on an instance with no accounts: it names
 * everybody's folders and what it deletes is everybody's. Nothing is deleted on
 * the cached scan's word: every path is checked again on the live disk.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const MAX_BODY_BYTES = 512 * 1024;
const MAX_PATHS = 2_000;
const GROUPS: Record<FreeRequest["groups"][number], true> = { pictures: true, replay: true, trash: true };

function freeRequest(body: Record<string, unknown>): FreeRequest | null {
  const { paths, groups } = body;
  if (!Array.isArray(paths) || !Array.isArray(groups) || paths.length > MAX_PATHS) return null;
  if (!paths.every((entry): entry is string => typeof entry === "string")) return null;
  if (!groups.every((entry): entry is FreeRequest["groups"][number] => typeof entry === "string" && Object.hasOwn(GROUPS, entry))) return null;
  if (paths.length + groups.length === 0) return null;
  return { paths: [...new Set(paths)], groups: [...new Set(groups)] };
}

export async function GET(request: Request) {
  const resolved = requireUserOrOpenInstance(request);
  if ("response" in resolved) return resolved.response;
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;
  return NextResponse.json(await readStorageOverview(), NO_STORE);
}

export async function POST(request: Request) {
  const resolved = requireUserOrOpenInstance(request);
  if ("response" in resolved) return resolved.response;
  const denied = requireAdminOrOpenInstance(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await parseJsonWithinLimit<unknown>(request, MAX_BODY_BYTES);
  } catch {
    return jsonError("Invalid request body", 400, "invalid_request");
  }
  if (!isRecord(body)) return jsonError("Invalid request body", 400, "invalid_request");

  switch (body.action) {
    case "scan":
      if (startStorageScan() === "unavailable") return jsonError("This server cannot scan disk usage.", 503, "unavailable");
      return NextResponse.json(await readStorageOverview(), NO_STORE);
    case "free": {
      const chosen = freeRequest(body);
      if (!chosen) return jsonError("Nothing valid was chosen", 400, "invalid_request");
      const started = await startFreeRun(chosen);
      if ("busy" in started) return jsonError("A clean-up is already running.", 409, "busy");
      return NextResponse.json(started.run, { ...NO_STORE, status: 202 });
    }
    case "removePreview":
      return NextResponse.json(await previewRemove(body.path), NO_STORE);
    case "remove":
      return NextResponse.json(await removeOwn(body.path), NO_STORE);
    default:
      return jsonError("Unknown action", 400, "invalid_request");
  }
}
