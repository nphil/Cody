import { NextResponse } from "next/server";
import { approvalKeyOf } from "@/lib/approvals/access";
import { approvalBroker, approvalChatKey, parseApprovalInput, type ApprovalEvent } from "@/lib/approvals/broker";
import { checkOwnWords, noteRefusal } from "@/lib/approvals/own-words";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { verifyDisplayCapability } from "@/lib/display/capability";
import { engineCrashSentence, type EngineCrashNotice } from "@/lib/engine-crash";
import { recordEngineCrash } from "@/lib/engine-crash-log";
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
 *   200 {approved: true}, with `by: "own_words"` when no card was needed: the body's `words` are from a message in
 *       which the person allowed this push in this chat (lib/approvals/own-words.ts)
 *   200 {approved: false, reason: "denied" | "timeout" | "client_gone" | "too_many" | "no_chat"}, with `why` when
 *       such words came along and did not count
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

  const { input, claim } = parsed;
  let why: string | undefined;
  if (claim) {
    const verdict = await checkOwnWords(session, claim);
    if (verdict.allowed) {
      const at = Date.now();
      const quoted = claim.words.length > 70 ? `${claim.words.slice(0, 69).trimEnd()}…` : claim.words;
      const notice: EngineCrashNotice = { reason: "push_allowed", detail: `${claim.project} ("${quoted}")`, recovery: "automatic", at, disk: null, quota: false, code: null, signal: null };
      recordEngineCrash(session.sessionId, notice, at);
      session.announce?.({ type: "notice", level: "info", reason: "push_allowed", message: engineCrashSentence(notice), crash: notice });
      console.info(`[approvals] ${input.kind} in chat ${chat}: allowed by the person's own message of ${new Date(verdict.at).toISOString()} for ${claim.project}`);
      return NextResponse.json({ approved: true, by: "own_words" }, { headers: NO_STORE });
    }
    ({ why } = verdict);
    input.detail = `The agent says you allowed this already, but ${why}.\n${input.detail}`;
  }

  const outcome = await approvalBroker.request(chat, input, {
    notify: (event: ApprovalEvent) => session.announce?.(event),
    signal: request.signal,
  });
  console.info(`[approvals] ${input.kind} in chat ${chat}: ${outcome.approved ? "approved" : `not approved (${outcome.reason})`}`);
  if (outcome.reason === "denied") noteRefusal(session.sessionId);
  return NextResponse.json(outcome.approved || !why ? outcome : { ...outcome, why }, { headers: NO_STORE });
}
