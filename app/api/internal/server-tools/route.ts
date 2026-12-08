import { NextResponse } from "next/server";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { noBrowserWindowText } from "@/lib/browser-host-calls";
import { isBrowserHostTool } from "@/lib/browser-host-tools";
import { verifyDisplayCapability } from "@/lib/display/capability";
import { getEngineSession } from "@/lib/harness/engine-sessions";
import { getRpcSession, getSessionTimeZone } from "@/lib/rpc-manager";
import { findServerTool } from "@/lib/server-host-tools";
import { isRecord } from "@/lib/type-guards";

export const dynamic = "force-dynamic";

/** forge can upload and comment, so arguments may carry a markdown body; nothing else of size. */
const MAX_INTERNAL_SERVER_TOOLS_BODY_BYTES = 1024 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

function invalidResponse(error: string, status = 400) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

// POST /api/internal/server-tools — preview_screenshot, read_app_logs and forge, plus open_url, notify and open_file (answered by the chat's browser window), for engines reached over MCP
// (bin/cody-display-mcp.js). The handlers are the ones omp's host tools use (lib/server-host-tools.ts).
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
    body = await parseJsonWithinLimit(request, MAX_INTERNAL_SERVER_TOOLS_BODY_BYTES);
  } catch {
    return invalidResponse("Invalid tool request body");
  }
  if (!isRecord(body) || typeof body.sessionId !== "string" || !body.sessionId) {
    return invalidResponse("sessionId is required");
  }
  if (body.sessionId !== capability.sid) {
    return invalidResponse("Session does not match the session capability", 403);
  }
  if (typeof body.tool === "string" && isBrowserHostTool(body.tool)) {
    // open_url, notify, open_file: the chat's browser window does these (lib/browser-host-calls.ts).
    const session = getRpcSession(capability.sid);
    const result = session?.callBrowserTool
      ? await session.callBrowserTool(body.tool, body.arguments, request.signal)
      : { content: [{ type: "text", text: noBrowserWindowText(body.tool) }], isError: true };
    return NextResponse.json(result, { headers: NO_STORE });
  }
  const tool = typeof body.tool === "string" ? findServerTool(body.tool) : undefined;
  if (!tool) return invalidResponse("Unknown tool");

  try {
    const rpc = getRpcSession(capability.sid);
    const result = await tool.run(body.arguments, {
      sessionId: capability.sid,
      cwd: rpc?.cwd || getEngineSession(capability.sid)?.cwd || process.cwd(),
      timeZone: getSessionTimeZone(capability.sid),
    });
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers: NO_STORE });
  }
}
