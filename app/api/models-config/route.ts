import { NextResponse } from "next/server";
import { requireEngine } from "@/lib/engine-guard";
import { apiErrorResponse } from "@/lib/api-utils";
import { invalidateModelsCache } from "@/lib/models-cache";
import { disposeUtilityRpc } from "@/lib/omp/rpc-utility";
import { getOmpVersion } from "@/lib/omp/omp-cli";
import {
  ModelsConfigParseError,
  readModelsConfigFile,
  validateModelsConfig,
  writeModelsConfig,
  type ModelsFileConfig,
} from "@/lib/omp/models-config";
import { settleProviderChange } from "@/lib/provider-state";

export const dynamic = "force-dynamic";

/** omp's `models.yml` — its provider/model registry file, in its own schema. */
const SURFACE = "OMP's models.yml";

export async function GET() {
  const gate = requireEngine("omp", SURFACE);
  if ("response" in gate) return gate.response;
  const file = readModelsConfigFile();
  if (file.parseError) {
    // The editor must show the failure instead of an empty form — an empty
    // form invites a Save that would wipe the user's real providers.
    return NextResponse.json({
      providers: {},
      parseError: file.parseError,
      path: file.path,
      code: "models_config_unparseable",
    });
  }
  return NextResponse.json(file.config);
}

// PUT /api/models-config[?overwrite=true]
// Refuses to write while models.yml is unparseable unless ?overwrite=true.
export async function PUT(req: Request) {
  try {
    const gate = requireEngine("omp", SURFACE);
    if ("response" in gate) return gate.response;
    const overwriteUnparseable = new URL(req.url).searchParams.get("overwrite") === "true";
    const body = await req.json() as ModelsFileConfig;
    try {
      validateModelsConfig(body, await getOmpVersion());
    } catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
    }
    // A provider the file had and the new body no longer has is a REMOVAL (the
    // Providers drawer's Remove on a custom endpoint, or deleting it in the
    // editor). An engine child read models.yml at spawn, so an idle one would
    // keep offering the endpoint's models until it next restarted.
    const before = Object.keys(readModelsConfigFile().config.providers ?? {});
    try {
      writeModelsConfig(body, { overwriteUnparseable });
    } catch (error) {
      if (error instanceof ModelsConfigParseError) {
        return NextResponse.json(
          { error: `${error.message} — fix it by hand; Cody will not overwrite it`, code: "models_config_unparseable" },
          { status: 409 },
        );
      }
      throw error;
    }
    invalidateModelsCache();
    // The utility process loads models.yml once at startup. A cache flush alone
    // would still query that stale registry after a provider was added.
    disposeUtilityRpc();
    const kept = new Set(Object.keys(body.providers ?? {}));
    const removed = before.filter((name) => !kept.has(name));
    if (removed.length > 0) {
      const settled = await settleProviderChange({ engineId: gate.harness.id, removedProviders: removed });
      return NextResponse.json({ success: true, ...settled });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
