import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { HandoffNotFoundError, prepareHandoff } from "@/lib/handoff";

export const dynamic = "force-dynamic";

/** GET /api/handoff?from=<sessionId> -> { seed }: writes the condensed copy of that chat; 404 when it is not found or not yours. */
export async function GET(request: Request) {
  const from = new URL(request.url).searchParams.get("from")?.trim();
  if (!from) return NextResponse.json({ error: "from is required" }, { status: 400 });
  try {
    const seed = await prepareHandoff(from, getRequestUser(request));
    return NextResponse.json({ seed });
  } catch (error) {
    if (error instanceof HandoffNotFoundError) return NextResponse.json({ error: error.message }, { status: 404 });
    throw error;
  }
}
