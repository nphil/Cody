import { NextResponse } from "next/server";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { verifyDisplayCapability } from "@/lib/display/capability";
import { handleExtras } from "@/lib/engine-extras/service";
import { extrasDeps } from "@/lib/harness/engine-extras";
import { isRecord } from "@/lib/type-guards";

export const dynamic = "force-dynamic";

/** Tool arguments for a relayed MCP call; a request carries nothing else of size. */
const MAX_INTERNAL_EXTRAS_BODY_BYTES = 1024 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

function invalidResponse(error: string, status = 400) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

// POST /api/internal/extras — on-demand MCP servers and skills for engines reached over MCP (bin/cody-extras-mcp.js).
// No interactive-only check: nothing here prompts a chat. It acts for the chat that asks.
export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  let capability = null;
  try {
    capability = verifyDisplayCapability(token);
  } catch {
    // The capability issuer is unavailable until Cody's internal secret exists.
  }
  if (!capability) {
    return NextResponse.json({ error: "Invalid session capability" }, { status: 401, headers: NO_STORE });
  }

  let body: unknown;
  try {
    body = await parseJsonWithinLimit(request, MAX_INTERNAL_EXTRAS_BODY_BYTES);
  } catch {
    return invalidResponse("Invalid extras request body");
  }
  if (!isRecord(body) || typeof body.sessionId !== "string" || !body.sessionId) {
    return invalidResponse("sessionId is required");
  }
  if (body.sessionId !== capability.sid) {
    return invalidResponse("Session does not match the session capability", 403);
  }

  try {
    return NextResponse.json(await handleExtras(capability.sid, body, extrasDeps(), request.signal), { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers: NO_STORE });
  }
}
