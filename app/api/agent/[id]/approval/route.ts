import { NextResponse } from "next/server";
import { approvalBroker, approvalChatKey } from "@/lib/approvals/broker";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { canAccessSession } from "@/lib/auth/session-owners";
import { getRequestUser } from "@/lib/auth/guard";
import { getRpcSession } from "@/lib/rpc-manager";
import { isRecord } from "@/lib/type-guards";

export const dynamic = "force-dynamic";

// POST /api/agent/[id]/approval - The person's tap on a one-tap approval card of this chat
// (lib/approvals/broker.ts). Body: { approvalId, approved }. The answer reaches the waiting
// caller exactly once; { answered: false } means the card was already gone (answered in
// another tab, timed out, or its caller gave up), which is not an error.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!canAccessSession(id, getRequestUser(request))) {
    return NextResponse.json({ error: "Session not found", code: "session_not_found" }, { status: 404 });
  }
  let body: unknown;
  try {
    body = await parseJsonWithinLimit(request, 1024);
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body", code: "invalid_json" }, { status: 400 });
  }
  if (!isRecord(body) || typeof body.approvalId !== "string" || !body.approvalId || typeof body.approved !== "boolean") {
    return NextResponse.json({ error: "approvalId and approved are required", code: "invalid_body" }, { status: 400 });
  }
  const chat = approvalChatKey(getRpcSession(id)?.scratchDir);
  const answered = chat !== null && approvalBroker.answer(chat, body.approvalId, body.approved);
  return NextResponse.json({ success: true, data: { answered } });
}
