// Engine-seam boundary ratchet.
//
// Cody's core invariant: the UI shell is engine-agnostic, and everything
// omp-specific lives behind `lib/harness/` (the adapter seam) or inside
// `lib/omp/` (omp's own plumbing). See docs/harnesses.md. The seam only stays
// real if crossing it is a deliberate act, so this test freezes today's set
// of files that import `lib/omp/*` from outside the seam and fails on ANY
// change to that set:
//
//   - a NEW importer fails — either route the code through the harness
//     (capabilities, adapter methods, engine dispatch like
//     app/api/sessions/route.ts) or, if the file is a genuinely omp-only
//     surface, add it here WITH a reason;
//   - a REMOVED importer fails too — delete its entry, so the list only ever
//     ratchets downward and never carries dead weight.
//
// It also keeps engine adapters private: outside `lib/harness/`, nothing may
// import the adapter/translator modules directly — engine access goes through
// `@/lib/harness` (getHarness) or the engine-neutral submodules.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Files outside lib/omp + lib/harness that import lib/omp/*, with the reason
 * each crossing is intentional. Keys are posix paths relative to the repo
 * root. Shrink freely; grow only with a written justification. */
const OMP_IMPORT_ALLOWLIST = {
  "lib/memory/client.ts": "omp-only by design: starts a Bun child over the omp install (resolveOmpBin) so every engine shares omp's Mnemopi store",
  "lib/memory/settings.ts": "omp-only by design: reads omp's config.yml (memory.backend, mnemopi.*) to decide whether the shared memory is on",
  // --- omp-only API surfaces, hidden by capability flags client-side ---
  "app/api/auth/all-providers/route.ts": "omp utility RPC: provider/model catalog",
  "app/api/claude-credits/route.ts": "omp-only: the Claude API credits are API keys in omp's own credential store plus an `anthropic-api` block in omp's models.yml; gated by requireEngine('omp')",
  "app/api/engine-db/route.ts": "omp-only: health and guarded repair of omp's own SQLite store (agent.db); answers `unsupported` unless omp is the active engine",
  "components/settings/EngineDbSection.tsx": "type-only import of the status shape; the data comes from the omp-only /api/engine-db route",
  "app/api/services/route.ts": "omp-only: lists and stops the background services `omp ps` tracks (and asks omp 18 service managers left over after an engine update to exit); answers `unsupported` unless omp is the active engine",
  "components/settings/ServicesSection.tsx": "type-only import of the services row shape; the data comes from the omp-only /api/services route",
  "lib/app-panels-store.ts": "instance data dir via omp/paths (cody-app-panels.json, Cody's own file, every engine)",
  "lib/embed-chats-store.ts": "instance data dir via omp/paths (cody-embed-chats.json, Cody's own file, every engine) and the path of the on-demand registry a panel's `tools` name",
  "lib/threads/store.ts": "instance data dir via omp/paths (cody-threads.json, Cody's own sidecar of chats that moved between engines, kept beside cody-engine-sessions.json)",
  "lib/threads/switch.ts": "moving a chat to or from omp in place: omp's session-file delete and on-demand-toolset bookkeeping for a session this call created and has to take back",
  "lib/terminal-manager.ts": "instance data dir via omp/paths (the config layer that pins `update.auto: false` for omp started in a Cody terminal — Cody's own file, never the engine's config.yml)",
  "app/api/mcp/route.ts": "omp project mcp.json conventions",
  "app/api/homelabber/route.ts": "reads the origin of the `homelabber` server in omp's user-level mcp.json for the approval card's backup-code link; answers the built-in default unless omp is the active engine (capabilities.mcp)",
  "app/api/model-plan/route.ts": "omp model roles + native settings writer",
  "app/api/model-roles/route.ts": "omp model-roles config",
  "app/api/omp-agents/route.ts": "omp-only: lists the helper agents omp can start (its agent files plus the built-in ones it unpacks) and writes task.agentModelOverrides in omp's config.yml; answers `unsupported` unless omp is the active engine",
  "app/api/agent/[id]/switch-helper/route.ts": "omp-only: moves a running helper to another model with omp's own cancel_subagent plus a steer message to the main agent (lib/omp/agent-switch.ts); answers `unsupported` unless omp is the active engine",
  "app/api/engines/select/route.ts": "engine switch tears down the shared utility RPC child so the old engine never answers for the new one",
  "app/api/provider-keys/route.ts": "a saved provider key changes which providers the utility RPC child can see, so it is torn down to respawn with the new environment",
  "app/api/models/new/route.ts": "rpc-dialect utility RPC: the catalog diffed against the seen ledger (dispatches on the active harness; an ACP engine answers empty before any child is spawned)",
  "app/api/models/visibility/route.ts": "reads omp's config.yml registry flag to report whether omp's instance hide (enabledModels) is writable; only when omp is the active engine",
  "app/api/models-config/route.ts": "omp models.yml editor",
  "app/api/models-config/test/route.ts": "omp models.yml probe",
  "app/api/omp-settings/route.ts": "omp native config.yml settings",
  "app/api/omp-settings/schema/route.ts": "engine-neutral now (schema + writes come from HarnessAdapter.settings); still drops the shared omp utility RPC child after a settings write",
  "app/api/omp-update/route.ts": "explicitly omp-scoped update check",
  "lib/prompt-asset-index.ts": "plugin-management cache stores prompt files for sidebar chat's thinking distillation without invoking the OMP CLI at request time",
  "app/api/plugins/route.ts": "shells out to `omp plugin` CLI",
  "app/api/plugins/marketplace/route.ts": "shells out to `omp plugin marketplace`/`omp plugin install` CLI",
  "app/api/providers/enable/route.ts": "omp model-roles provider toggle",
  "app/api/providers/verify/route.ts": "drops the shared utility RPC child before re-reading the catalog, so a key saved a moment ago is the one checked (dispatches on the active harness; refuses a non-rpc engine)",
  "hooks/useConfigWriter.ts": "type-only import of omp's compaction method names (lib/omp/compaction-methods.ts, the one list shared with the server); this hook is the sole writer of omp's config.yml",
  "components/settings/engine/RecommendedSettings.tsx": "omp's compaction method list and default order (lib/omp/compaction-methods.ts) for the omp-only Recommended card; one copy instead of a hand-written list that missed omp 19.7's new methods",
  "hooks/useSchemaIndex.ts": "evaluates the engine's ui.condition predicates (lib/omp/settings-conditions) once, so a Recommended card and its schema row hide together; the one component-facing module that reads lib/omp, so no settings component needs this list",

  // --- session storage: omp owns the on-disk transcript format ---
  // Turn engines keep metadata in cody-engine-sessions.json instead; these
  // routes serve the omp .jsonl format and are the next candidates for the
  // engine dispatch pattern used by app/api/sessions/route.ts.
  "app/api/sessions/import/route.ts": "writes into omp's sessions dir layout",
  "app/api/sessions/[id]/route.ts": "omp .jsonl read/patch/delete",
  "app/api/sessions/[id]/archive/route.ts": "omp .jsonl archive + artifacts",
  "app/api/sessions/[id]/auto-name/route.ts": "omp title slot rewrite",
  "app/api/sessions/[id]/export/route.ts": "shells out to `omp --export`",
  "app/api/sessions/[id]/media/route.ts": "omp .jsonl deferred image extraction",
  "lib/session-reader.ts": "IS the omp session-file reader",
  "lib/subagent-history.ts": "omp subagent .jsonl sibling layout",
  "app/api/sidebar-chats/route.ts": "omp sidebar-session storage in cody-sidebar-chats/ beneath omp's session directory",

  // --- engine lifecycle: omp is one of the engines ---
  "app/api/agent/new/route.ts": "maps omp RpcCommandError to HTTP",
  "app/api/agent/[id]/route.ts": "maps omp RpcCommandError to HTTP",
  "app/api/engines/changelog/route.ts": "omp changelog path (id === 'omp' gated)",
  "app/api/engines/install/route.ts": "invalidates omp CLI cache after omp install",
  "lib/rpc-manager.ts": "hosts the omp RPC wrapper beside the neutral registry",

  // --- Cody-level state in the instance data dir (paths.ts only) ---
  // getAgentDir() is the documented home for engine-independent state.
  "lib/checkpoints.ts": "instance data dir via omp/paths",
  "lib/subagent-usage-service.ts": "instance data dir via omp/paths (the helper-usage per-file scan cache, Cody-owned JSON beside its other state, never the engine database)",
  "lib/forge/config.ts": "instance data dir via omp/paths (code hosts + tokens)",
  "lib/workers/page-config.ts": "instance data dir via omp/paths (the workers page's address and token)",
  "lib/workers/page-report.ts": "instance data dir via omp/paths (the disk Cody's data is on, reported to the workers page)",
  "lib/project-registry.ts": "instance data dir via omp/paths",
  "lib/auth/paths.ts": "instance data dir via omp/paths (accounts store)",
  "lib/model-catalog-seen.ts": "instance data dir via omp/paths",
  "lib/settings-seen.ts": "instance data dir via omp/paths (the engine-settings New badge ledger)",
  "lib/model-visibility.ts": "instance data dir via omp/paths",
  "lib/backup/manifest.ts": "instance data dir via omp/paths (backup-manifest.json, Cody's own published exclude list)",
  "lib/backup/status.ts": "instance data dir and sessions dir via omp/paths (last-write times for the backup status endpoint; stats only, never reads engine files)",
  "lib/guard/trash.ts": "instance data dir via omp/paths (the delete guard's audit log beside Cody's other state)",
  "lib/local-model-profile-store.ts": "instance data dir via omp/paths",
  "lib/local-model-profile-runtime.ts": "omp models.yml plus settings-overlay paths for an omp-only launch profile",
  "lib/local-model-routing.ts": "Cody-owned Local-only sidecars and omp launch overlays",
  "lib/distill/config.ts": "instance data dir via omp/paths (Distill's model chain and its per-session summary cache; the summaries are Cody's own derived state and never go near the engine's session files)",
  "lib/plan-keeper/config.ts": "instance data dir via omp/paths (the plan keeper's enabled flag and its per-session subtask/auto-mark overlay directory — Cody's own derived state, never the engine's session files)",
  "lib/refusal/config.ts": "instance data dir via omp/paths (the safety-refusal policy the wrapper applies to omp's refusal-guard extension — Cody's own state, never the engine's config.yml)",
  "lib/openrouter/key.ts": "instance data dir via omp/paths, and reads omp's own auth_credentials store read-only: `omp /login openrouter` is where most users' key actually lives, and omp exposes no command that prints one, so the environment alone would report 'no key' for an account that is spending right now",
  "lib/scheduled/store.ts": "instance data dir via omp/paths (the messages waiting to be sent — Cody's own state, 0600, never the engine's session files)",
  "lib/run-recovery/journal.ts": "instance data dir via omp/paths (the chats that had a run in flight, so a restart can resume them — Cody's own state, 0600, never the engine's session files)",
  "lib/handoff/store.ts": "instance data dir via omp/paths (the condensed chat copies a handoff to another model reads: directory 0700, files 0600, pruned after 14 days — Cody's own state, never the engine's session files)",
  "lib/engine-crash-log.ts": "instance data dir via omp/paths (the last few engine-crash lines per chat, shown in the transcript — Cody's own state, 0600, never the engine's session files)",
  "lib/model-switch/switch.ts": "writes omp's modelRoles.default for switch_model's scope 'everywhere': model roles exist only in omp, and the tool refuses that scope under any other engine",
  "lib/devices/artifact-vault.ts": "instance data dir via omp/paths (the device artifact vault: the verified copies of a chat's device files, directories 0700 and files 0600 — Cody's own state, never the engine's)",
  "lib/machines/store.ts": "instance data dir via omp/paths (the machines the top bar shows meters for: names and ssh destinations, never key material — Cody's own state, 0600, never the engine's)",
  "lib/machines/memory-store.ts": "instance data dir via omp/paths (the job memory ledger: per-command peak memory, recent out-of-memory events, jobs per place — Cody's own state, never the engine's)",
  "lib/disk/settings.ts": "instance data dir via omp/paths (how hard Cody's own disk janitor works: idle windows, budget, checkpoint caps — Cody's own state, 0600, never the engine's)",
  "lib/disk/status.ts": "instance data dir via omp/paths: the data filesystem whose free space the low-disk gate and the janitor's budget read",
  "lib/disk/usage.ts": "instance data dir via omp/paths: the agent dir the disk-usage scan measures and labels as Cody / engine data, and where it saves its own scan results",
  "lib/disk/engine-sweeps.ts": "Settings › Storage's two engine sweeps (unused pictures, replay data): omp's own `omp gc`, previewed only when omp is the active engine; its preview cache sits beside the scan results",
  "lib/disk/archive.ts": "instance data dir via omp/paths (the archive ledger cody-archive.json, Cody's own state written by bin/cody-archive.mjs; read only here)",
  "lib/usage/quota-history.ts": "instance data dir via omp/paths (the quota log: percent used and reset time per account window over time — Cody's own state, 0600, never the engine's)",
  "lib/disk/scratch.ts": "instance data dir via omp/paths (the index of per-session scratch dirs: which session owns which dir and when it was last used — Cody's own state, 0600)",
  "lib/disk/janitor.ts": "instance data dir via omp/paths (the janitor's last-run report, the session files whose recent text names a temp entry, and the checkpoint store it prunes — Cody's own state and read-only views of the engine's)",
  "lib/statistics/paths.ts": "instance data dir and transcript roots via omp/paths (the Statistics index and the background-job usage logs are Cody's own state, 0600; omp's transcripts are only read, never written)",
  "lib/statistics/labels.ts": "instance data dir via omp/paths plus omp's session-header reader, for a side chat's title and its scratch directory (read-only; the Statistics page's labels)",

  // --- omp-only features behind their own surfaces ---
  "lib/model-catalog-full.ts": "omp utility RPC: the unrestricted catalog behind a PI_CONFIG_FILES overlay, omp's own --config mechanism (served only under requireEngine('omp'))",
  "lib/models-effective.ts": "rpc-dialect utility RPC: the effective sessionless catalog behind /api/models and the per-provider counts of /api/providers (dispatches on the active harness; utilityRpcLaunchFor refuses a non-rpc engine)",
  "lib/model-plan/planner.ts": "omp model-roles planning (omp CLI probe)",
  "lib/model-plan/roster.ts": "omp utility RPC: model roster",
  "lib/session-namer.ts": "reads omp's `tiny` model role, and only when omp is the active engine",
  "lib/distill/runner.ts": "spawns the installed omp binary for each chain attempt (the rpc dialect's print-mode CLI, the same one-shot mechanism the session namer uses), in an isolated agent dir shared with it via lib/omp/isolated-agent-dir.ts",
  "lib/plan-keeper/keeper.ts": "reads omp's smol/tiny model roles for the cheap-model plan-keeper check, the same lib/omp/model-roles.ts rule lib/session-namer.ts follows for tiny, and runs that check in the isolated agent dir Distill and the session namer share (lib/omp/isolated-agent-dir.ts)",
  "lib/skills-service.ts": "reads omp's foreign-user-source opt-ins and the installed omp's version (lib/omp/foreign-config.ts: omp 19.3.0 dropped those roots and the .github one) to mirror which skill roots it loads, and only when omp is the active engine",
  "lib/usage/omp-usage.ts": "omp usage/stats reader (explicitly omp-scoped)",
  "lib/routing/role-binding.ts": "writes omp's modelRoles: usage-aware role binding is omp-only (no other engine has roles or fallback chains), and the write is what reaches subagent spawns",
  "lib/routing/route-memory.ts": "instance data dir via omp/paths (remembered provider blackouts, role and fallback-chain baselines)",
  "lib/routing/chain-binding.ts": "writes omp's retry.fallbackChains: omp's reactive chain walk dials a candidate without asking about quota, so spent providers are left out of the written chain; omp-gated by reconcile.ts",
  "lib/routing/reconcile.ts": "reads omp's retry.fallbackChains and writes task.agentModelOverrides; omp-gated by getHarness().id",
  "lib/routing/request.ts": "instance data dir via omp/paths, to find omp's user-level agent definitions for role-alias enforcement",
  "lib/model-pricing-overlay.ts": "writes omp's models.yml modelOverrides so omp itself prices a prepaid provider's models; omp-gated by the caller",
  "lib/model-price-fill.ts": "writes omp's models.yml modelOverrides with models.dev prices for models omp's bundled catalog does not list yet; omp-gated by its own entry point",
  "lib/model-presets/store.ts": "Cody-owned preset store: validates presets against omp's live role vocabulary and reads the base modelRoles for copy-from-base and Smart resolution; served only under requireEngine('omp')",
  "lib/model-presets/overlay.ts": "writes per-conversation preset overlays (omp config layers passed via PI_CONFIG_FILES) into the instance data dir",
  "app/api/model-presets/route.ts": "reads the base modelRoles so the preset editor can show what an unset role inherits; requireEngine('omp')",
  "lib/model-presets/research.ts": "spawns the installed omp binary as the web-research child, in an isolated agent dir built from omp's own agent-dir layout",
  "app/api/model-presets/research/route.ts": "reads the base modelRoles to brief the research child on what each preset inherits; requireEngine('omp')",

  // --- types only ---
  "lib/fast-mode.ts": "OmpModel type for tier matching",
};

/** Adapter/translator modules that are private to the seam. `types`,
 * `state`, `engine-bin`, `engine-sessions`, `errors`, `install`, `updates`, and
 * the `@/lib/harness` index are the public engine-neutral surface; these are
 * not. */
const PRIVATE_HARNESS_MODULES = new Set(["omp", "pi", "claude", "codex", "acp-session"]);

const SCAN_DIRS = ["app", "components", "hooks", "lib", "bin"];
const SOURCE_RE = /\.(ts|tsx)$/;

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      yield* walk(full);
    } else if (SOURCE_RE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      yield full;
    }
  }
}

function posixRel(file) {
  return relative(ROOT, file).replaceAll("\\", "/");
}

/** Every module specifier a file imports/re-exports/requires. */
function importSpecs(file) {
  const text = readFileSync(file, "utf8");
  const specs = [];
  const re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
  for (let m; (m = re.exec(text)); ) specs.push(m[1]);
  return specs;
}

/** Resolves a specifier to a repo-relative posix path, or null for packages. */
function resolveSpec(file, spec) {
  if (spec.startsWith("@/")) return spec.slice(2);
  if (spec.startsWith(".")) return posixRel(resolve(dirname(file), spec));
  return null;
}

function collect() {
  const ompImporters = new Map();
  const harnessViolations = [];
  for (const dir of SCAN_DIRS) {
    for (const file of walk(join(ROOT, dir))) {
      const rel = posixRel(file);
      const insideSeam = rel.startsWith("lib/omp/") || rel.startsWith("lib/harness/");
      for (const spec of importSpecs(file)) {
        const target = resolveSpec(file, spec);
        if (!target) continue;
        if (!insideSeam && (target === "lib/omp" || target.startsWith("lib/omp/"))) {
          if (!ompImporters.has(rel)) ompImporters.set(rel, []);
          ompImporters.get(rel).push(target);
        }
        if (!rel.startsWith("lib/harness/")) {
          const sub = /^lib\/harness\/([a-z-]+)$/.exec(target)?.[1];
          if (sub && PRIVATE_HARNESS_MODULES.has(sub)) harnessViolations.push(`${rel} -> ${target}`);
        }
      }
    }
  }
  return { ompImporters, harnessViolations };
}

const { ompImporters, harnessViolations } = collect();

test("no new lib/omp importers outside the harness seam", () => {
  const unlisted = [...ompImporters.keys()].filter((f) => !(f in OMP_IMPORT_ALLOWLIST)).sort();
  assert.deepEqual(
    unlisted,
    [],
    `These files import lib/omp/* but are not on the seam allowlist:\n  ${unlisted
      .map((f) => `${f} (imports ${[...new Set(ompImporters.get(f))].join(", ")})`)
      .join("\n  ")}\n\nRoute the code through lib/harness (capabilities, adapter methods, engine\ndispatch) instead — see docs/harnesses.md. If the file is a genuinely\nomp-only surface, add it to OMP_IMPORT_ALLOWLIST in ${posixRel(fileURLToPath(import.meta.url))} with a reason.`,
  );
});

test("the omp-importer allowlist carries no dead entries", () => {
  const stale = Object.keys(OMP_IMPORT_ALLOWLIST).filter((f) => !ompImporters.has(f)).sort();
  assert.deepEqual(
    stale,
    [],
    `These allowlist entries no longer import lib/omp/* — delete them so the\nboundary only ever ratchets down:\n  ${stale.join("\n  ")}`,
  );
});

test("engine adapters stay private to lib/harness", () => {
  assert.deepEqual(
    harnessViolations.sort(),
    [],
    `Adapter/translator modules are seam-internal; import from "@/lib/harness"\nor an engine-neutral submodule instead:\n  ${harnessViolations.join("\n  ")}`,
  );
});

test("the scan itself sees the tree", () => {
  // Guards against a silent no-op (renamed dirs, broken glob): the scan must
  // keep finding both a healthy population of files and the known seam users.
  assert.ok(ompImporters.size >= 10, `scan found only ${ompImporters.size} lib/omp importers — walker broken?`);
  assert.ok(ompImporters.has("lib/rpc-manager.ts"), "rpc-manager should always be an omp importer while the omp wrapper lives there");
});
