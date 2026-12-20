import { NextResponse } from "next/server";
import { approvalKeyOf } from "@/lib/approvals/access";
import { approvalBroker, approvalChatKey, parseApprovalInput, type ApprovalEvent } from "@/lib/approvals/broker";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { verifyDisplayCapability } from "@/lib/display/capability";
import { findRpcSessionByScratch } from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

/**
 * POST /api/internal/approvals — the one-tap question of a chat (force-push; docs/agents/safety.md "Approvals").
 *
 * `Authorization: Bearer <CODY_APPROVAL_TOKEN>`; body `{kind: "force_push", title, detail}`. The chat comes from the
 * token only. The call stays open until the person taps the card in that chat (up to 10 minutes, whether or not a
 * page is open: a page that attaches later is shown the card) and answers once:
 *   200 {approved: true}
 *   200 {approved: false, reason: "denied" | "timeout" | "client_gone" | "too_many" | "no_chat"}
 * 401 a missing, forged or expired token; 403 a valid token that is not an approval token; 400 a bad body.
 */
export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  let capability = null;
  try {
    capability = verifyDisplayCapability(token);
  } catch {
    // The capability issuer is unavailable until Cody's internal secret exists.
  }
  if (!capability) return NextResponse.json({ error: "Invalid approval token" }, { status: 401, headers: NO_STORE });
  const chat = approvalKeyOf(capability.sid);
  if (!chat) return NextResponse.json({ error: "This token cannot ask for approvals" }, { status: 403, headers: NO_STORE });

  let body: unknown;
  try {
    body = await parseJsonWithinLimit(request, MAX_BODY_BYTES);
  } catch {
    return NextResponse.json({ error: "Invalid approval request body" }, { status: 400, headers: NO_STORE });
  }
  const parsed = parseApprovalInput(body);
  if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });

  // A token outlives its engine; with no live chat there is nobody to show the card to.
  const session = findRpcSessionByScratch(chat);
  if (!session || approvalChatKey(session.scratchDir) !== chat) {
    console.warn(`[approvals] ${parsed.input.kind} in chat ${chat}: refused, the chat is not running`);
    return NextResponse.json({ approved: false, reason: "no_chat" }, { headers: NO_STORE });
  }

  const outcome = await approvalBroker.request(chat, parsed.input, {
    notify: (event: ApprovalEvent) => session.announce?.(event),
    signal: request.signal,
  });
  console.info(`[approvals] ${parsed.input.kind} in chat ${chat}: ${outcome.approved ? "approved" : `not approved (${outcome.reason})`}`);
  return NextResponse.json(outcome, { headers: NO_STORE });
}
