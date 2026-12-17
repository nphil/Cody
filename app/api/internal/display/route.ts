import { NextResponse } from "next/server";
import { publishDisplayRequest } from "@/lib/display/bus";
import { sharedBrowserText, startSharedBrowser } from "@/lib/display/shared-browser";
import { verifyDisplayCapability } from "@/lib/display/capability";
import { parseDisplayRequestInput } from "@/lib/display/validation";
import { findRpcSessionByScratch } from "@/lib/rpc-manager";
import { isRecord } from "@/lib/type-guards";
import { scratchKeyOf } from "@/lib/workers/access";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  let capability = null;
  try { capability = verifyDisplayCapability(token); } catch { /* server not initialized */ }
  if (!capability) return NextResponse.json({ error: "Invalid display capability" }, { status: 401 });
  // The chat comes from the verified token, never from the body. An omp agent,
  // a helper included, holds a token that names its chat's scratch folder
  // instead of a session id (lib/display/shared-browser-access.ts).
  let sessionId = capability.sid;
  const scratchKey = scratchKeyOf(capability.sid);
  if (scratchKey) {
    const chat = findRpcSessionByScratch(scratchKey);
    if (!chat) return NextResponse.json({ error: "Session not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
    sessionId = chat.sessionId;
  }
  try {
    const body: unknown = await request.json();
    const input = parseDisplayRequestInput(body);
    // `shared: true` means the caller wants to DRIVE the surface, not merely
    // show it — the answer then carries the DevTools endpoint. Anything else
    // is the plain publish this route has always done.
    if (isRecord(body) && body.shared === true) {
      const handle = await startSharedBrowser(sessionId, { ...input });
      return NextResponse.json({ accepted: true, requestId: handle.request.id, url: handle.request.source.url, endpoint: handle.endpoint, text: sharedBrowserText(handle) }, { headers: { "Cache-Control": "no-store" } });
    }
    const display = await publishDisplayRequest(sessionId, input);
    return NextResponse.json({ accepted: true, requestId: display.id }, { status: 202, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Invalid display request" }, { status: 400 });
  }
}
