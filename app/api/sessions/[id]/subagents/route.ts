import { NextResponse } from "next/server";
import { resolveSessionPathOr404 } from "@/lib/api-utils";
import { readSubagentUsage } from "@/lib/subagent-usage-service";
import { getRpcSession } from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";

/**
 * GET /api/sessions/[id]/subagents
 *
 * `subagentUsage`: the tokens/cost a session's subagents actually reported,
 * summed from their own transcripts in the sibling artifacts dir. It is the
 * half of an orchestrated session's account that lives outside the parent
 * file, and the headline rollup adds it to the parent's own messages.
 *
 * Usage only, on purpose: the live roster comes from the engine
 * (get_subagents), and this route never parses the parent file. It runs on
 * every session switch, and a parse of a running chat's file blocked the
 * whole server for seconds.
 *
 * The transcript scan itself runs in slices (lib/subagent-usage-service.ts), so
 * it never holds the server. `stale: true` marks a total that is the chat's
 * previous one because the rescan was still running; a client may ignore it
 * (the next read has the new total) and an older client never looks at it.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const resolved = await resolveSessionPathOr404(id, req);
    if ("response" in resolved) {
      // A brand-new session's file can land just after the prompt
      // acknowledgement; while its RPC wrapper is alive that is "nothing on
      // disk yet", not "unknown session". The client treats no usage the
      // same as a 404, so answer 200 to keep the console clean.
      if (getRpcSession(id)?.isAlive()) {
        return NextResponse.json({ subagentUsage: null });
      }
      return resolved.response;
    }
    // `?fresh=1`, sent by the client's one follow-up read after a stale answer, waits for the scan.
    const fresh = new URL(req.url).searchParams.has("fresh");
    const { usage, stale } = await readSubagentUsage(resolved.filePath, fresh ? Number.POSITIVE_INFINITY : undefined);
    return NextResponse.json({ subagentUsage: usage, ...(stale ? { stale: true } : {}) });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
