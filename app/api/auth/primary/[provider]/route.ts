import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/http";
import { requireCapability } from "@/lib/engine-guard";
import { getHarness } from "@/lib/harness";
import { settleProviderChange } from "@/lib/provider-state";

export const dynamic = "force-dynamic";

/**
 * Put one stored account first among its provider's ("Primary"), body
 * `{accountId}` (an `accounts[].id` from `GET /api/auth/providers`). It changes
 * the order every surface names accounts by, never which account the engine
 * uses, so no engine is restarted. 404 `not_found`: the list was out of date.
 */
export async function PUT(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  const auth = requireAdmin(req);
  if ("response" in auth) return auth.response;
  const gate = requireCapability("providerLogin", "Account order");
  if ("response" in gate) return gate.response;
  const engine = getHarness();
  const surface = engine.providerLogins;
  if (!surface?.makeAccountPrimary) {
    return NextResponse.json({ error: `${engine.displayName} keeps one account per provider.`, code: "unsupported" }, { status: 400 });
  }
  const body: unknown = await req.json().catch(() => null);
  const accountId = body && typeof body === "object" && "accountId" in body ? body.accountId : undefined;
  if (typeof accountId !== "string" || accountId.length === 0) {
    return NextResponse.json({ error: "accountId is required.", code: "invalid_request" }, { status: 400 });
  }
  try {
    const found = await surface.makeAccountPrimary(provider, accountId);
    await settleProviderChange({ engineId: engine.id, restart: false });
    return found
      ? NextResponse.json({ ok: true, provider, accountId })
      : NextResponse.json({ error: "That account is already gone — the list was out of date.", code: "not_found" }, { status: 404 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error), code: "order_failed" }, { status: 400 });
  }
}
