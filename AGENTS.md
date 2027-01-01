# Cody - Development Notes

> Owner workflow preferences (release discipline, delegation/token strategy,
> deployment context) live in **CLAUDE.md**; this file is the codebase map.

> **This file is a map, not the manual** — it loads into every chat. It keeps the architecture, the File Map and,
> per area, the rules whose breach already caused a bug. The full original text of each section is in
> `docs/agents/<topic>.md`, named on that block's `Details:` line: open it before changing that area. New or
> changed rules go in full into that file, with one short line here; list new files in the File Map.
>
> **New here? Read `docs/ARCHITECTURE.md` first** — the whole system in one document (topology, engine seam, life of a message, storage, tools, invariants, "where to read next").
>
> **Docs stay current (binding).** Every change updates the docs in the SAME change: `docs/ARCHITECTURE.md` when a system or flow changes, the full rule in `docs/agents/<topic>.md`, one line here plus a File Map entry, `docs/api.md` for any route. A release is not done until the docs match the code; tell helper agents the same. `lib/docs-drift.test.mjs` enforces the mechanical part.

## Git Workflow (project rule)

`main` is the only long-lived branch and is always the latest, up-to-date state.
Commit and push directly to `main` — do not open feature branches, and delete any
that appear once their work is merged. Keep the branch list clean: `main` locally,
`origin/main` remotely, nothing else.

## Quick Start

```bash
npm run dev   # port 30178
```

Typecheck: `node_modules/.bin/tsc --noEmit`  
Lint: `npm run lint`  
Tests: `npm test` (`scripts/test.mjs`) — runs the whole suite under a private
`TMPDIR` that is deleted afterwards, because many tests `mkdtemp` and never
remove what they made (one run used to leave ~50 dirs in `/tmp`), and a private
agent dir (a chat's own `PI_CODING_AGENT_DIR` is the REAL one). Add new test
globs to its `SUITES` list. One file, same isolation: `npm test -- <file>`; a test that
starts a session sets `PI_CODING_AGENT_DIR` itself (`PI_CONFIG_DIR` does not override it).
**Never run `next build` during dev** — pollutes `.next/` and breaks `npm run dev`.

The dev server needs the `omp` binary installed (on `PATH`, or set `CODY_OMP_BIN`).
All live-agent features go through it; session browsing works without it.

## Improving Cody with Cody (self-development)

Cody is developed through Cody: the agent reading this may be running inside
the app it is editing, with Cody's host tools available (`open_preview`,
`preview_screenshot`, `read_app_logs`) to see and verify its own work. This is
intended — use it. The playbook, including the do-not-kill-your-own-session
rule and how to verify on an isolated second instance, is the committed skill
`.claude/skills/improving-cody/SKILL.md` (discovered by Claude Code natively
and by omp via its `.claude` compat provider). Priorities when changing this
codebase: stability first (every push to `main` is a release), then
robustness, then flexibility — never bind engine-neutral code to one engine.

---

## Architecture

Cody never imports `@oh-my-pi/*` or `@earendil-works/*` packages (they are
Bun-only and cannot run inside Node/Next). See `DESIGN.md` for the full porting
contract.

```
Browser                Next.js Server                    omp child process
  │                        │                                    │
  ├─ GET /api/sessions ────▶ reads ~/.omp/agent/sessions/       │
  ├─ GET /api/sessions/[id] reads .jsonl file directly          │
  ├─ GET /api/agent/running/events ───▶ running id SSE          │
  │                        │                                    │
  ├─ send message ─────────▶ POST /api/agent/[id]               │
  │                        │   startRpcSession() ── spawn ─────▶│ omp --mode rpc-ui
  │                        │   sendCommand({type:"prompt"}) ───▶│ (NDJSON stdio)
  │                        │                                    │
  ├─ SSE connect ──────────▶ GET /api/agent/[id]/events         │
  │                        │   onFrame() ◀── event frames ──────│
  │◀── data: {...} ─────────│                                    │
```

**Session browsing** (read-only): pure-Node parsing of omp session `.jsonl`
files via `lib/session-reader.ts` — no child process involved.  
**Sending a message**: `startRpcSession()` in `lib/rpc-manager.ts` spawns
`omp --mode rpc-ui` (one process per active session) through
`lib/omp/rpc-process.ts`.

Shared foundations in `lib/omp/`:

- `paths.ts` — Node port of omp's directory resolution (`~/.omp/agent`,
  profiles, XDG, session dir slugs).
- `omp-cli.ts` — locate/probe the installed `omp` binary (`resolveOmpBin`,
  `getOmpVersion`).
- `rpc-process.ts` — process + NDJSON protocol layer (`RpcProcess`).

---

## File Map

Every path, one line each; the full descriptions are in `docs/agents/file-map.md`.

```
docs/ARCHITECTURE.md              start-here architecture overview (cited paths are test-checked)
docs/backups.md                   backup handover for Natekup: what to keep, the manifest, GET /api/backup/status, snapshots, dataset-layout proposal
lib/docs-drift.test.mjs           fails when docs/ARCHITECTURE.md cites a missing path, a route is absent from docs/api.md, or a bin/ or top-level lib/ entry is absent from docs/agents/file-map.md
app/api/
  sessions/route.ts  GET list sessions
  sessions/[id]/route.ts  GET/PATCH/DELETE session
  sessions/[id]/context/route.ts  GET ?leafId= leaf context
  sessions/[id]/export/route.ts  GET export HTML
  sessions/[id]/media/route.ts  GET deferred tool-result image
  sessions/[id]/subagents/[subagentId]/media/route.ts  GET one deferred helper-transcript image
  sessions/[id]/scheduled/route.ts  GET/POST scheduled messages
  sessions/[id]/scheduled/[itemId]/route.ts  PATCH/DELETE item
  sessions/[id]/scheduled/[itemId]/send-now/route.ts  POST send now
  sessions/[id]/btw/route.ts  GET /btw topics (omp only)
  preview/screenshot/route.ts  POST loopback URL screenshot
  embed/chats/route.ts  GET/POST a host app thing's chats (embedded chat)
  agent/new/route.ts  POST start agent
  agent/[id]/route.ts  GET state / POST RPC command
  agent/[id]/events/route.ts  GET SSE stream
  agent/[id]/recover-model/route.ts  POST reopen chat, model gone
  agent/[id]/switch-helper/route.ts  POST move a running helper to another model (omp only)
  agent/running/events/route.ts  GET SSE running session ids
  agent/[id]/display/route.ts  POST/GET display request (auth-gated)
  agent/[id]/display/events/route.ts  GET SSE display requests
  sidebar-chats/route.ts  GET sidebar chats
  sidebar-chats/[id]/route.ts  DELETE sidebar chat
  internal/display/route.ts  POST engine MCP display (internal/*: capability-token auth)
  internal/scheduled/route.ts  POST ACP scheduling tools
  internal/messaging/route.ts  POST ACP send_to_chat
  internal/model-switch/route.ts  POST ACP switch_model
  internal/extras/route.ts  POST ACP cody_extras (on-demand toolsets, skills)
  internal/server-tools/route.ts  POST ACP preview_screenshot/read_app_logs/forge
  auth/**  omp login flow via RPC; `unsupported` unless omp
  auth/primary/[provider]/route.ts  PUT make one signed-in account Primary (admin)
  cwd/validate/route.ts  POST validate cwd
  cwd/browse/route.ts  GET list subdirectories
  cwd/mkdir/route.ts  POST create folder
  default-cwd/route.ts  POST create ~/omp-cwd-YYYYMMDD
  files/[...path]/route.ts  GET file for viewer
  git/status/route.ts  GET repo status
  git/diff/route.ts  GET one file's patch
  info/route.ts  GET Info panel facts
  todo/route.ts  GET/POST .cody/todo.json
  tasks/route.ts  GET .cody/tasks.json
  tasks/run/route.ts  POST run task in terminal
  home/route.ts  GET home directory
  models/route.ts  GET models; ?catalog=full omp only
  models/new/route.ts  GET never-shown models; ?cached=1 no spawn
  models/seen/route.ts  GET/POST seen ledger (POST admin)
  models/visibility/route.ts  GET/PUT model hide/pin; instanceHidden not on omp
  models-config/route.ts  GET/PUT models.yml (omp only; settleProviderChange)
  models-config/test/route.ts  POST test model (omp only)
  omp-settings/route.ts  GET/PUT omp config.yml (configEditor)
  omp-agents/route.ts  GET helper-agent roster; PUT one agent's model override (omp only)
  omp-settings/schema/route.ts  GET/PUT engine-neutral settings schema
  settings-seen/route.ts  GET/POST new engine settings
  mcp/route.ts  GET/POST/PUT/DELETE MCP servers
  homelabber/route.ts  GET HomeLabber origin (CODY_HOMELABBER_URL)
  provider-keys/route.ts  GET key catalogue / PUT key (admin)
  providers/route.ts  GET Providers hub list; ?cached=1 no spawn
  providers/verify/route.ts  POST Check models (admin, not ACP)
  providers/enable/route.ts  POST clear disabledProviders (omp only)
  plugins/route.ts  GET/POST plugins (`omp plugin`)
  plugins/marketplace/route.ts  GET/POST marketplaces, installs
  projects/route.ts  GET/POST/DELETE projects
  skills/route.ts  GET skills / PATCH enable
  skills/install/route.ts  POST install (npx skills add)
  skills/store/route.ts  GET/POST skills.sh store
  worktrees/route.ts  GET/POST/DELETE git worktrees
  forge/route.ts  GET code hosts, tokens redacted / PUT/DELETE admin
  forge/[id]/test/route.ts  POST test connection
  distill/route.ts  POST SSE summary (canAccessSession)
  distill/config/route.ts  GET/PUT Distill model chain (not ACP)
  notifications/route.ts  GET/PUT push settings
  notifications/test/route.ts  POST test push
  notifications/presence/route.ts  POST chat tab shows
  notifications/action/route.ts  POST PUBLIC ntfy button (signed token)
  daily-limit/route.ts  GET/PUT daily time limit
  daily-limit/beat/route.ts  POST active-use stretch
  machines/route.ts  GET/PUT metered machines (PUT admin)
  machines/stream/route.ts  GET SSE machine status
  machines/test/route.ts  POST ssh sample (admin)
  machines/worker-check/route.ts  POST read a worker's /etc/cody-worker.json over ssh (admin)
  machines/storage/route.ts  GET the workers' disks; POST clear what finished jobs left on one (admin or open instance)
  machines/memory/route.ts  GET the week's memory events + jobs per machine in 24 h (any signed-in person)
  machines/page/route.ts  GET/PUT the workers page's address and write-only token (PUT admin)
  internal/approvals/route.ts  POST the guard's one-tap question (force-push): long-poll, approval-token auth, chat from the token
  agent/[id]/approval/route.ts  POST the person's tap on that card
  internal/workers/route.ts  POST run_on_worker for ACP engines and omp agents incl. helpers (ndjson progress; capability-token auth, scratch-folder capability for omp)
  statistics/route.ts  GET usage stats / ?session=
  ../statistics/page.tsx  Statistics page
  disk/route.ts  GET disk meters; POST clean, PUT (admin)
  disk/storage/route.ts  Settings › Storage: GET the overview; POST scan / free / removePreview / remove (admin or open instance)
  disk/chats/route.ts  GET biggest and longest-untouched chats (admin)
  trash/route.ts  GET the delete guard's trash; POST restore one entry, never overwriting (admin)
  backup/status/route.ts  GET backup status for Natekup: last writes, the exclude manifest, snapshot health (`readable`), trash (admin or open instance)
  snapshots/route.ts  GET snapshot health (`admin` flag) / ?path= earlier versions; POST restore (confined; admin or open instance anywhere on a snapshotted disk)
  engine-db/route.ts  GET status / POST check|repair of omp's agent.db (admin, omp only)
  engines/per-chat/route.ts  GET/POST per-chat engines (Antigravity): status, install, update, refresh_models (admin)
  claude-credits/route.ts  GET/PUT/DELETE Claude backup keys (omp, admin)
lib/
  omp/  shared omp foundations: paths, CLI probe, RpcProcess, marketplace.ts, plugin-cli.ts, isolated-agent-dir.ts, homelabber-base.ts, cody-launch-defaults.ts (+ .yml layers), gc-strip.ts (omp gc --strip), services.ts (omp ps), foreign-config.ts (omp 19.3 dropped foreign-config import: `readsForeignConfig(version)`)
  fixtures/  real engine entries recorded from omp runs that parser tests replay (ask results 18.19 / 18.20 / 19.0.0, a 19.0.0 burn-guard transcript); record a new one from the real binary, never hand-write it
  claude-credits.ts  browser-safe Claude API credits types/selectors; server half omp/claude-credits.ts, omp/claude-credits-store.ts, omp/claude-credits-overlay.ts, routing/credits-cover.ts
  agent-client.ts  typed fetch helper for /api/agent
  time-zone.ts  pure zone rules: resolveTimeZone, formatLocalTime, describeLocalNow
  time-zone-prefs.ts  server only: stored zones, zoneForMessage, ownerTimeZone
  tool-time.ts  formatToolTime(): how host tools write a time
  notifications/  ntfy push; catalog.ts browser-safe, server only: store.ts, recipients.ts, presence.ts, observer.ts, compose.ts, dispatch.ts, ntfy.ts, tokens.ts, answer.ts, quota-watch.ts, describe.ts, agent-notice.ts (the `notify` tool)
  device-time-zone.ts  browser: deviceTimeZoneField()
  daily-limit/  daily time limit; pure: active-time.ts, ledger.ts, state.ts, view.ts; store.ts server only
  draft-store.ts  composer drafts: memory plus sessionStorage text
  start-chat.ts  open a new chat with its first message typed, not sent (AppShell listens)
  homelabber-approval.ts  pure half of HomeLabber approvals in chat
  tool-preview.ts  pure: the one-line tool-card preview (relayed MCP calls as server · tool)
  tool-command.ts  pure: a tool run as a bash command (omp 19.1 `details.toolCommands`) for cards and approvals
  image-compress.ts  browser-side image batch preparation
  image-attachments.ts  server validation of base64 image payloads
  context-usage.ts  idle/reconnect gauge usage from messages
  env.ts  readEnv(): CODY_* config with OMP_WEB_* fallback
  display/  universal display/preview surface
    types.ts  DisplayRequestV1, DisplayCandidate, bus events
    validation.ts  loopback http(s) URL normalization
    bus.ts  per-session latest+listeners; publish/subscribe/alias
    capability.ts  HMAC session-scoped display/to-do tokens
    provider.ts  RasterWebProvider: puppeteer-core JPEG WS stream
    native-gateway.ts  candidate ranking; CODY_PREVIEW_BASE_URL proxy
    engine-tools.ts  display/to-do MCP launch descriptors
    access.ts  authorizeDisplaySession()
    shared-browser.ts  startSharedBrowser(): the shared browser's DevTools endpoint + sharedBrowserText()
    shared-browser-definition.ts  SHARED_BROWSER_TOOL (no imports; omp extension and MCP bridge share it)
    shared-browser-access.ts  sharedBrowserEnv(): the engine's CODY_SHARED_BROWSER_* (the chat's scratch token)
    csp.ts  buildContentSecurityPolicy() for proxy.ts
  forge/  code hosts: GitHub and Gitea
    config.ts  cody-forge.json: hosts, tokens, update source
    client.ts  fetch-based client over both hosts
    tool.ts  `forge` host tool (omp via lib/rpc-manager.ts; ACP engines via lib/server-host-tools.ts)
  disk/  disk hygiene: scratch.ts, janitor.ts, sweep.ts, walk.ts, transcripts.ts, mentions.ts, gate.ts, status.ts, settings.ts; Settings › Storage: storage-types.ts (contract), storage.ts, usage*.ts, projects.ts, free-run.ts, remove-own.ts, tidy.ts, engine-sweeps.ts, uv.ts, live-sessions.ts, archive.ts (folders moved by bin/cody-archive.mjs); no `@/`
  guard/  delete guard's Node half: trash.ts (list/restore/prune/`moveToTrash`), audit.ts (log pruning); no `@/`. The wrappers and rules are `docker/guard/` (cody_guard.py, rm/find/rsync/git wrappers, sitecustomize_cody.py, cody-trash, smoke-test.sh)
  backup/  backups for Natekup (docs/backups.md): cachedir.ts (CACHEDIR.TAG writer), manifest.ts (what to keep / exclude; refreshBackupMetadata hourly), status.ts (getBackupStatus); no `@/`
  snapshots/  ZFS "Earlier versions": roots.ts (discovery of snapshot dirs, `CODY_SNAPSHOT_ROOTS`), index.ts (listVersions, restore, getSnapshotHealth), access.ts (who may restore where), tool.ts (`restore_from_snapshot` host tool); relative imports, no `@/`
  machines/  top-bar meters + worker state; browser-safe types.ts/present.ts; server only proc.ts, cgroup.ts, ssh.ts, store.ts, sampler.ts, jobs.ts (job counts + checks on globalThis), memory.ts (pure memory rules), memory-store.ts (ledger `cody-worker-memory.json`), memory-watch.ts (this server's cgroup watch: `memoryHigh`, ends the biggest command before Cody freezes), memory-relief.ts (finds and ends a chat's commands), memory-chats.ts (tells the chat), cpu-watch.ts (who hogs the processor: tells that chat, `serverBusy` push), psi.ts (kernel pressure: memory/disk waits + memory fullness, `currentPressureReason()`; the one reader recovery, the scheduler, the nudge and the spawn wait share); no `@/` (bin/cody-server.js)
  approvals/  one-tap approvals: access.ts (`approvalEnv`: `CODY_APPROVAL_ENDPOINT`/`TOKEN`), broker.ts (server: waiting requests, answered once, 10 min timeout), card.ts (page: card type + list helpers), own-words.ts (the person allowed it in the chat already: no card); relative imports, no `@/`
  workers/  `run_on_worker`: definition.ts (the words the agent reads), access.ts (omp agents' token), tool.ts (parser + runOnWorker), run.ts (one job), scheduler.ts (FIFO queue), placement.ts, health.ts (check + monitor), facts.ts, tidy.ts (keeps worker disks from filling), files.ts, tarball.ts, transfer.ts, execute.ts, overdue.ts (is a running job stuck?), activity.ts (what it does right now), late-jobs.ts + chat-notes.ts (what page and main agent hear of it), remote.ts (incl. same-path `JOB_WRAPPER`), shell.ts (the ssh seam), output.ts, progress.ts, local.ts, format.ts, live.ts, types.ts, page-report.ts (reports to the workers page), page-board.ts (jobs + its orders), page-config.ts, pause.ts, job-what.ts; no `@/`; tests use local-shell.mjs
  live-tool-output.ts  live tail of a running tool: server slim + throttle (`ToolUpdateThrottle`, in rpc-manager) and the page store (`LiveToolOutputStore`); browser-safe, no `@/`. UI: hooks/useLiveToolOutput.ts, components/LiveToolTail.tsx, components/ElapsedClock.tsx
  engine-guard.ts  requireEngine()/requireCapability(): omp-only routes 400
  interactive-only.ts  409 `interactive_only` refusal for server-originated prompts into Antigravity chats
  subagent-usage-service.ts  async /subagents usage scan: slices, shared in-flight scan, stale total, persisted `cody-subagent-usage.json`
  handoff/  index.ts `writeHandoff`/`handoffPromptParts`; store.ts `cody-handoffs/` files, 14-day pruner
  threads/  in-place engine switching: store (`cody-threads.json`), compose, list, transcript, switch; rules in `docs/agents/threads.md`
  file-access.ts  allowed file roots for /api/files and worktrees
  distill/  Distill server half
    config.ts  cody-distill.json: fallback chain
    prompts.ts  prompts, head/tail clamp, thinking normalizer
    cache.ts  finished summaries per session
    runner.ts  engine support, fallback chain, queue
  distill-preferences.ts  browser-local Distill preferences
  harness/  pluggable engine seam: adapters, transports, probe/install (docs/harnesses.md); optional-command.ts finds an optional per-chat engine's binary without ever failing
    engine-mcp.ts  the one builder of ACP `mcpServers` (bridge, cody_extras, user mcp.json)
    engine-extras.ts  server side of cody_extras (mounts singleton, skills lookup)
    housekeeping.ts  hourly cleanup: lib/disk/janitor.ts, lib/omp/temp-files.ts
    pi-settings.ts  pi settings from its docs/settings.md; HarnessAdapter.settings
    provider-catalog.ts  provider → env-var catalogue; providersForEngine()
    provider-keys.ts  Cody provider credentials store; engineChildEnv()
    cli-login.ts  runCliLogin(): engine login in node-pty
    session-engine.ts  `engineForSession`/`engineForNewChat`: per-chat engine beside the active one
    per-chat.ts  per-chat adapter lookup and Settings facts; per-chat-auth.ts  `?engine=` auth-route dispatch
    antigravity.ts  Antigravity `agy acp` adapter; antigravity-install.ts  manifest/sha512 installer; antigravity-login.ts  `agy acp --login` pty + `agy usage --json`
    claude-login.ts  `claude auth` login/status/logout
    codex-login.ts  `codex login` device auth/status/logout
    omp-credentials.ts  omp credentials via bin/cody-omp-credentials.mjs; lib/omp/provider-login.ts
    account-order.ts  which signed-in account is Primary, Secondary, … (`cody-account-order.json`)
    omp-claude-credits.ts  Claude API keys in omp store; bin/cody-omp-claude-credits.mjs
    pi-login.ts  pi OAuth flows via bin/cody-pi-login.mjs
    login-channel.ts  FIFO channel for pasted sign-in values
  file-paths.ts  client/server path encoding helpers
  markdown.ts  shared markdown helpers; markdown-math.ts prices are no formula
  message-rate.ts  the one output-token throughput computation
  model-display.ts  display-only model-label formatter
  npx.ts  npx runner for skill install
  permission-request.ts  client readers for ACP approval requests
  pi-types.ts  structural types for agent/RPC objects
  preview-url.ts  loopback preview URL normalize/extract/probe
  preview-autoopen.ts  when a mentioned URL auto-opens Preview
  app-panels.ts, app-panels-store.ts  registered app panels: validator; `<agent dir>/cody-app-panels.json`
  app-panel-bridge.ts, app-panel-autoopen.ts  iframe message validator; a result's `Viewer: <address>` line opens its panel
  embed-chats.ts, embed-chats-store.ts  the embedded chat's shapes; `<agent dir>/cody-embed-chats.json`
  embed-chat-bridge.ts, embed-context-resource.ts  its postMessage validator and colours; the ACP form of "where the person writes from"
  session-list.ts  the session list a person sees (sidebar and embedded chat)
  panel-focus.ts  each chat's own Preview/app tab; what this device missed
  preview-screenshot.ts  server-side Chromium capture of loopback apps
  server-host-tools.ts  preview_screenshot/read_app_logs/forge: one definition + handler for omp AND the ACP bridge
  browser-host-calls.ts  one pending-call table for open_url/notify/open_file: omp's wrapper and every ACP session use it
  engine-markdown.ts  an ACP-engine chat as Markdown (the export route's non-omp branch); acp-elicitation.ts (lib/harness) turns an agent's question schema into the form card and its answer back into typed content; acp-diff.ts (lib/harness) makes the unified patch a tool result's DiffView draws
  project-ordering.ts  pure project sort/group/activity helpers
  page-wake.ts  one debounced "page woke up" event (visible/focus/pageshow/online/resume/clock jump)
  live-stream.ts  EventSource that reopens after refusal/silence; reopen() on wake
  sidebar-prefs.ts  sidebar prefs parse/serialize + PrefStore
  on-demand-mcp/  load-on-demand registry + small MCP client (extension-side, Node built-ins only)
  omp/on-demand-mcp.ts, omp/on-demand-chats.ts  on-demand registry store; per-chat computer flag
  omp/extensions/cody-on-demand-mcp.ts  `load_tools` extension
  omp/extensions/cody-embed-context.ts  hidden "where the person writes from" line
  omp/agent-roster.ts  which helper agents exist (built-in unpacked from the binary + agent files); omp/agent-model-overrides.ts  `task.agentModelOverrides` read/write; omp/agent-switch.ts  move one running helper
  omp/extensions/cody-agent-switch.ts  one-shot model for the next helper start (`before_subagent_spawn`, omp 18.19+)
  omp/extensions/cody-left-jobs.ts  a job started with `&` that outlives the turn: status line, a turn for the agent when it ends
  omp/model-controls.test.mjs + omp/fixtures/model-controls/rpc-lab.mjs  omp 19.1 model-control proofs: recorded frames (`lib/fixtures/omp-19.1.0-{model,queue}-controls.json`, `omp-19.0.0-model-controls.json`) and a real omp child against a fake Anthropic server
  omp/step-aside.ts  stepsAside(): a directly called extension tool gives way when a person writes, its work goes on as a background job
  omp/extensions/cody-safety-rule.ts  the standing safety rule as ONE hidden message (`cody-safety-rule`, ~720 bytes): ask once before destructive work on other machines or changes to the Unraid host
  omp/extensions/cody-run-on-worker.ts  `run_on_worker` for the main chat AND helper agents (calls /api/internal/workers with CODY_WORKERS_*)
  omp/extensions/cody-shared-browser.ts  `shared_browser` for the main chat AND helper agents (calls /api/internal/display with CODY_SHARED_BROWSER_*); lib/display/shared-browser-definition.ts is its one definition
  omp/engine-db.ts  engine database health service (check, guarded repair, push)
  usage/reading-age.ts  age of a usage reading from omp's own fetchedAt
  project-registry.ts  managed-project registry (projects.json)
  provider-brand.ts  provider id → brand/mark; modelBrand()
  provider-directory.ts / provider-directory-server.ts  Providers hub rows; composeProviderDirectory is server-only
  provider-state.ts  settleProviderChange: forget provider caches; called by providers/enable
  model-allow-list.ts  omp `enabledModels` helpers; modelKey()/providerGlob()
  model-catalog-full.ts  unrestricted omp catalog (`/api/models?catalog=full`)
  model-catalog-seen.ts  "seen" ledger for new models
  settings-new-keys.ts  pure Settings "New" badge rules
  settings-seen.ts  Settings "New" ledger
  settings-new-reporter.ts  browser batching/dwell for New reports
  model-visibility.ts  hidden/pinned models, admin and per user
  models-effective.ts  curated catalog loader; flags `unpriced` rows
  models-dev.ts  the one models.dev reader (hourly cache)
  model-price-fill.ts  fills models.dev prices into models.yml
  composer-model-visibility.ts  browser mirror of the visibility file
  rpc-manager.ts  session registry, host tools, startRpcSession; isolated sidebar chats
  session-tools.ts  cross-session tools: list_sessions, session_status, read_session
  devices/wireless-tools.ts, wireless-workspace.ts  chat-selected wireless ADB agent tools and confined workspace transfers
  devices/wireless-origin.ts  verifies wireless browser ingress at the launcher's actual connection
  devices/hardware-protocols.ts, rockchip*.ts, transfer-throughput.ts  the one list of hardware protocols and download modes; the Rockchip RK3576 protocol (USB commands, loader file, MaskROM stages, session, backup sets); the transfer ladder MediaTek and Rockchip share
  session-acquire.ts  live engine session for unattended work; SessionUnavailableError
  engine-exit.ts  a chat's engine died on its own: classify, file, announce (omp and ACP)
  run-recovery/  unattended-run recovery: supervisor.ts journal.ts server-life.ts cut-off.ts waiting-messages.ts judge.ts limits.ts text.ts notify.ts shutdown.ts; token-burn guard: burn-detect.ts burn-trail.ts burn-guard.ts
  scheduled/  scheduled send; browser-safe: types.ts client.ts ui.ts sync.ts; server: store.ts service.ts scheduler.ts delivery.ts quota.ts tools.ts notify.ts access.ts
  chat-messages/  chat-to-chat messaging: types.ts registry.ts header.ts delivery.ts tools.ts
  sidebar-context-tools.ts  sidebar workspace tools + session tools
  sidebar-context-budget.ts  per-tool-result size cap for small model windows
  session-active-models.ts  models in use in the current run (quota popup)
  session-namer.ts  model-written session names; omp tiny role only
  session-reader.ts  session .jsonl parsing, resolveSessionPath, listAllSessions
  lazy-blocks.ts  stubs for oversized persisted thinking / tool-call args / generic tool-result text, plus 64 KiB pages
  lazy-pager.ts  one-page-at-a-time state machine for the "Show full" viewer
  btw.ts  /btw side questions, pure + browser-safe
  btw-history.ts  server-only reader of omp's btw-history sidecar
  sidebar-mode.ts  Side Bar view state reducer, browser-safe
  skills-service.ts  skill discovery per active engine; getSkillsSurface()
  engine-capabilities.ts  client read of /api/info: capabilities, engine
  skills-registry.ts  client for the skills.sh registry
  storage-keys.ts  cody: storage namespace; engineScopedKey()
  thinking-level-labels.ts  reasoning-level to label-key map
  project-todo.ts  .cody/todo.json schema + mutation (human panel only)
  workspace-tasks.ts  .cody/tasks.json validation + grouping
  tool-presets.ts  PRESET_NONE/DEFAULT/FULL, getPresetFromTools()
  transcript-anchor.ts  reader-pin anchor by transcript identity
  transcript-units.ts  which messages stand by themselves and which fold into "steps"
  transcript-scroll.ts  pin/unpin and row-anchor scroll rules
  subagent-transcript.ts  bounded page window of the subagent transcript
  types.ts  shared TypeScript types
  normalize.ts  normalizeToolCalls(): field names, narration as text, showable result blocks
  worktree.ts  project/worktree resolution, git worktree ops
  fresh-checkout.ts  a new chat's project folder is brought up to date first, when that is safe
  statistics/  Statistics page server half; scan.ts, indexer.ts, joblog.ts, oneshot.ts, engine-usage.ts, query.ts, days.ts, sunburst.ts, workers.ts, test-helpers.mjs (plus access/billing/labels/paths/present/rates/request/service/store/types)
  usage/  quota readers; block-scope.ts (what one omp block refuses; the only scope reader), client-merge.ts (browser keeps last good), credential-health.ts (ended logins), last-good.ts (server keeps last good), quota-copy.ts (plain words), reading-age.ts (how old a reading is, when it is out of date)
  model-switch/  agent-requested model switch: resolve.ts (pure), switch.ts, tool.ts
  engine-crash.ts / engine-crash-events.ts / engine-crash-host.ts / engine-crash-log.ts  why an engine stopped on its own; who hears it; cgroup facts; the chat's crash line
  model-presets/roster-check.ts  exact-id check against omp's live roster
  plan-keeper/fold.ts  the plan as a person reads it (checked, summarised, current phase)
  scheduled/model-ui.ts  Send menu "Model" row logic, no React
  notifications/signed-out.ts  notice for a provider login that ended, or ends within three days
  ask-result.ts  `ask` call/result normalised for the transcript card
  ask-form.ts  omp 19.1 `ask` form rules: defaults, per-field problems, the answer `data` omp accepts (port of omp's own HTML-form checks); ask-form-parse.ts / -dom.ts / -entities.ts are its parser; ask-form-view.ts the view's draft and answer helpers
  bash-output-meta.ts  omp's meta for cut-down shell output
  extension-title.ts  dock header + body text from a multi-line engine prompt (`extensionPrompt`)
  helper-memory-limit.ts  how big a helper's history may grow (browser- and Bun-safe)
  helper-agents.ts  Helper agents rows + dropdown choices + status words (browser-safe); `helperLevels` (the Reasoning choices); agent-model-selector.ts  role/model/custom selector parse with its `:level` suffix
  irc-display.ts  parent-to-subagent IRC messages shown plainly
  task-call-preview.ts  counted phrases for the task-call preview
  helper-tier.ts  which helpers are expensive (heavy-task/deep-task or default/slow role), the reason the parent gave, cost per helper kind
components/
  AppShell.tsx  layout, URL state, tabs
  devices/DevicesSection.tsx  the Devices list: heading, ONE Add button, the device cards, the Wi-Fi tablet rows, the Add and pairing sheets
  devices/AddDevice.tsx  Add a device: USB, serial, Bluetooth and Wi-Fi tiles, what this browser can do, the catch row; `AddDeviceCard` is the same as the empty state
  devices/DeviceHead.tsx  the header every device row shares: icon, name, one state word, Trusted, the ⋯ menu
  devices/DeviceCard.tsx  one granted device: header, tab strip with only the actions its mode has, Details sheet, DownloadModeCard for edl/mtk/rockchip
  devices/DownloadModeCard.tsx  the ONE download-mode card for edl, mtk and rockchip: Loader row, Connect (also reads the partition table), partition checklist, action bar
  devices/DownloadModeSheets.tsx  its Write, Erase, Restore, Whole disk and second-file sheets
  devices/download-spec.ts  per-protocol DATA for that card (command parser, partition classifier, guarded option, text keys); a new download-mode protocol is a row here
  devices/download-plan.ts  its pure decisions: partition table, connect stage, backup plan, fit advice, Connect chain
  devices/PanelSheet.tsx  sheets over the panel (`Sheet`, host provider); the panel's own scroll goes `inert` while one is open
  devices/FilePickerSheet.tsx  panel-level "Choose a file" sheet (add a file, use one from the list)
  devices/CatchOption.tsx  "Catch on power-on": one slim row under the USB tile of Add (arm, countdown, cancel, first-time grant) and `CatchStatus`, one strip in the Devices list while armed; no card of its own (lib/devices/catch.ts)
  devices/WirelessCard.tsx  Android wireless: a paired tablet is a normal row (`WirelessDeviceCard`), pairing is a sheet (`WirelessPairSheet`), forget
  devices/WirelessRootRequests.tsx  page-only approval of one exact Android command
  devices/WirelessShell.tsx  the chat owner's manual Android command and result
  SessionSidebar.tsx  session tree + FileExplorer
  ChatWindow.tsx  chat composition + completion sound
  ChatInput.tsx  input bar + model/thinking controls
  SendPill.tsx  Send button; ▾ opens ScheduleMenu
  ScheduleMenu.tsx  send now / quota reset / send-at menu
  ScheduledBar.tsx  scheduled messages bar
  DailyLimitRing.tsx  daily-limit ring + shared glyph
  DailyLimitNotice.tsx  "limit reached" bar
  SidebarChatPanel.tsx  Side Bar shell; images via lib/image-compress.ts
  SidebarSideQuestions.tsx  Side Bar "This chat" view (/btw)
  ComposerPanels.tsx  goal/todo/subagent panels
  GoalPanel.tsx  Goal row of ComposerPanels
  TodoList.tsx  todo phase grid
  SubagentTranscriptDialog.tsx  subagent dialog + steer footer
  SubagentModelSwitch.tsx  "Change model" control in the helper window
  HelperTierReason.tsx  the "Why this tier" line (chip + helper window)
  LateJobLine.tsx  a helper's worker job that runs far longer than usual (chip + helper window)
  SubagentTranscript.tsx  transcript section of that dialog
  MessageView.tsx  one message
  LazyDetailText.tsx  paged viewer + "Show full" stub for those blocks (state only, dropped on close)
  HomelabberApproval.tsx  approval index, useApprovalCard
  CommandPalette.tsx  ⌘K palette (cmdk)
  ImageLightbox.tsx  chat image lightbox
  BranchNavigator.tsx  branch switcher
  DiffView.tsx  unified-diff renderer
  GitPanel.tsx  right-panel Git tool
  todo/
    TodoPanel.tsx  right-panel To-do UI
    TodoItemRow.tsx  memo'd row
    TodoQuickAdd.tsx  top-bar quick add
    useTodoDocument.ts  /api/todo hook
  TasksPanel.tsx  runner for .cody/tasks.json
  PreviewPanel.tsx  right-panel Preview (iframe or stream)
  AppPanel.tsx  a registered web app as a right-panel tab (iframe + bridge)
  embed/  Cody's chat framed by a registered app (app/embed/chat)
  StreamedDisplay.tsx  streamed-display client
  DisplayWindow.tsx  /display/<sessionId> pop-out
  InfoPanel.tsx  right-panel Info tool
  ChatMinimap.tsx  scroll minimap
  MarkdownBody.tsx  markdown renderer
  InputDock.tsx  non-modal question panel (`ask` walk; one scroll area, sticky buttons)
  ExtensionDialog.tsx  extension select/input requests; lib/ask-walk.ts
  AskHtmlForm.tsx  omp 19.1 `ask` form (dialog method `form`): one scroll area, sticky Cancel/Submit
  PermissionRequestCard.tsx  ACP approval card in InputDock
  OneTapApprovalCard.tsx  the guard's "Allow once / Don't allow" card in InputDock (force-push)
  ProviderIcon.tsx  vendored brand marks; never hotlinked
  ModelsConfig.tsx  models.yml editors; in settings/providers/ProviderDetail
  McpConfig.tsx  MCP server editor
  PluginsConfig.tsx  Plugins settings; opens PluginMarketplace
  PluginMarketplace.tsx  marketplace dialog
  SkillsConfig.tsx  Skills settings; opens SkillsStore
  SkillsStore.tsx  skills.sh dialog
  FileExplorer.tsx  sidebar file tree
  FileViewer.tsx  file tab content
  EarlierVersions.tsx  "Earlier versions" dialog + viewer button (restore from a snapshot)
  SnapshotBanner.tsx  admin-only quiet strip when snapshots are missing, unreadable or stale
  TabBar.tsx  Chat + file tabs
  SettingsTabs.tsx  shared types/constants only
  SettingsConfig.tsx  entry to settings/SettingsShell
  settings/EngineDbSection.tsx  System "Engine database" card (/api/engine-db)
  settings/PerChatEngines.tsx  Settings > Engines per-chat rows (per-chat-engines.ts data, per-chat-changed.ts refresh); providers/PerChatSignIn.tsx  Antigravity sign-in
  settings/  Settings dialog ("Settings shell")
    registry.ts  SETTINGS_SECTIONS hub table
    shell-context.tsx  useSettingsShell/useSettingsOpener
    SettingsShell.tsx  dialog, search, leave guard
    SettingsSidebar.tsx / MobileStack.tsx  rail; phone stack
    SettingsSearch.tsx / search-index.ts  search UI + index
    Drawer.tsx  nested-surface primitive
    Directory.tsx  sectioned-row-list primitive
    DangerZone.tsx  destructive-row block
    SaveStatus.tsx  per-hub save indicator
    SegmentedControl.tsx  switch control
    primitives.tsx  NativeSetting, SettingsHighlightContext
    new-badges.ts  "New" badge logic
    EngineRoster.tsx  engine install/update; mode="pick"
    AccountSettings.tsx / AccessTokensSection.tsx / account-controls.tsx  Account hub
    SystemUpdates.tsx  Cody update card
    RetryFallbackPanel.tsx / ModelPlanPanel.tsx  retry chain; plan wizard
    ProviderLoginFlow.tsx  sign-in state machine (SSE)
    panels/  one file per hub, exports SEARCH_ENTRIES
    providers/  Providers hub: ProviderDetail, ClaudeCreditsSection
    models/  Models hub: ModelCatalog, DistillAssignment, HelperAgents (per-agent model + memory limit)
    engine/  Behavior hub: RecommendedSettings, SchemaSettingsList
    panels/StoragePanel.tsx, storage/  Settings › Storage: meter, tabs Free up / Projects / Machines (selection.ts ticks, useStorage.ts data)
    BackupsSection.tsx  System "Backups & undo" card: snapshot health + Recently deleted (/api/snapshots, /api/trash)
    MachinesSection.tsx  System Machines card (/api/machines); "Use as worker" switch + Check worker
    ServicesSection.tsx  System Services card (omp ps background processes; after an engine update, a "Stop old services" notice for omp ≤ 18 managers)
    engine/list-draft.ts  list-setting text box to saved list, no React
  machines/  top-bar meters: MachineMeters.tsx, MachinesPanel.tsx (running jobs per worker); machineDisplayName (lib/machines/present.ts)
  statistics/  Statistics page parts: StatisticsPage, ControlsBar, ChartSection, Sunburst, Timeline, Summary, Insights, DeepDive, NodeDetail, StatsTable, Breadcrumb, BottomSheet, Segmented, StatisticsStates, parts.tsx, statistics-css.ts, statistics-query.ts, useStatisticsData.ts
  AskResultPanel.tsx  answers of an `ask` call in the card
  NoticeActions.tsx  buttons under a notice-shelf message
  QuotaAutoSpend.tsx  "spend saved resets automatically" switches in the quota popover
  ScheduleModelPicker.tsx  Send menu's model view
  engine-crash-toast.ts  pop-up for an `engine_crashed` frame
  ui/  shared primitives: Dialog, Tooltip, toast
hooks/
  useSettingsData.ts  Settings route cache (useSettingsRoutes)
  useConfigWriter.ts  sole writer of omp config.yml; useNativeSettings
  useSchemaIndex.ts  indexed engine settings schema; Behavior + search
  useSettingsNewKeys.ts  "New" badge seen/changed reporters
  useSessionEngine.ts  capabilities of a chat's own engine; useThreadSwitch.ts  pending engine-switch pick of an open chat; useHelperLimitConfig.test.mjs  helper limit chip config
  useModelCatalog.ts  Settings Models row shape
  useLocalAiScan.ts  client for /api/local-ai
  useSettingsHistory.ts  phone settings stack in browser history
  useAgentSession.ts  messages, streaming, SSE, fork
  useWirelessAdb.ts  chat-bound wireless status and user actions (lib/devices/wireless-browser.ts)
  useHelperChoices.ts  models + roles for the Helper agents dropdowns
  claude-credits-notices.ts  pure plan-limit to API-credits notices
  useAudio.ts  completion sound, AudioContext unlock
  useDragDrop.ts  shared drag/drop state
  useEngineInfo.ts, useChatDisplayPrefs.ts  engine and chat display state (AppShell and embed)
  useDisplayRequests.ts  display-request SSE to request state
  usePageWake.ts  run a callback when the page wakes
  useSnapshotHealth.ts  GET /api/snapshots on mount, every 10 min, on page wake
  useStoredPref.ts  stored flags / id sets over sidebar-prefs
  useMachineMeters.ts  machines SSE page-wide store
  useMoreSideways.ts  edge fade of sideways scrollers
  useDailyLimit.ts  daily limit store; useDailyLimitTracker
  useNotificationPresence.ts  POST /api/notifications/presence
  useScheduledMessages.ts  scheduled messages; lib/scheduled/sync.ts
  useSideQuestions.ts  chat's /btw topics; one memoised object
  useSideQuestionsBridge.ts  /btw topics bridge to Side Bar
  useDistill.ts  client store over POST /api/distill
  useIsMobile.ts  responsive breakpoint hook
  useSubagentTranscript.ts  subagent transcript data window
  useTranscriptScroll.ts  follow, reader anchor, edge auto-load
  usePrefersReducedMotion.ts  OS reduce-motion preference
  useTheme.ts  theme state, saved per account
  agent-model-switch.ts  page side of the switch_model tool
  auto-redeem-controls.ts  which auto-spend switches the quota popover offers
  credential-notices.ts  omp's no-sign-in / saved-reset messages as plain facts
  useEngineVersion.ts  active engine version from /api/info
  useHelperLimitConfig.ts  config.yml slice for helper history size
bin/
  cody-server.js  custom server; /api/display/socket WS upgrade
  cody-engine-db.mjs  check/repair omp's agent.db in its own process
  cody-display-mcp.js  stdio MCP server for ACP engines (incl. run_on_worker → /api/internal/workers, forge/preview_screenshot/read_app_logs → /api/internal/server-tools)
  cody-extras-mcp.js  stdio MCP `cody_extras` for ACP engines: load_tools + skill
  engine-extras/  mounts.ts, skills.ts, service.ts: on-demand MCP toolsets and skills for ACP engines
  cody-pi-login.mjs  pi sign-in helper for lib/harness/pi-login.ts
  cody-omp-credentials.mjs  omp credential list/remove under Bun; never a token
  cody-omp-auth-api.mjs  AuthStorage surface for omp Bun helpers
  cody-omp-claude-credits.mjs  list/add Claude API keys (stdin key)
  cody-session-tail.js  read-only session view; lib/terminal-manager.ts
  cody-archive.mjs  move a folder to the archive disk and back (compares every file, leaves a link)
  cody-omp-reset-cli.mjs  spends a saved reset via `omp usage reset`
```

`desktop/` is a separate top-level tree, not part of the Next.js app above:
a Tauri 2 Rust shell over WebView2, running the server inside a dedicated
WSL2 distro flattened from this image. Own CI
(`.github/workflows/desktop.yml`); full architecture in `docs/windows.md`.

---

## User accounts & auth (`lib/auth/`)
- Accounts are identities, not OS users; `guard.ts` is the one "who is this request" answer; auth required iff password set or any account exists.
- `lib/request-security.ts` blocks cross-site fetch/XHR but ALLOWS cross-site GET/HEAD navigations (else any link into Cody got 403).
- Pass the request to `resolveSessionPathOr404` in every per-session route — owned sessions are owner-only, even admins (else 404).
Details: docs/agents/accounts-auth.md

## Pluggable engines (`lib/harness/`)
- Engine-neutral code never imports `lib/omp/*`; go through `@/lib/harness` (CI: `lib/architecture.test.mjs`); prefer an adapter method over `getHarness()` id branches.
- Capability flags only hide UI; the ROUTE is the boundary (`lib/engine-guard.ts`): use an adapter method or refuse 400 `unsupported`, else omp's data is served as another engine's.
- Antigravity's helpers are read from agy's own brain logs (`lib/harness/antigravity-helpers.ts` → engine-neutral `acp-subagents.ts`); ACP carries none of their work. Details: docs/agents/engines.md.
- Shared memory: `recall`/`retain` for every non-omp engine through a Bun child over omp's Mnemopi store (`lib/memory/`), never `agent.db`. The worker imports omp's INTERNAL memory modules (19.4.9 moved them and broke it; 19.8 needs the mnemopi packages loaded BEFORE omp's own modules, see memory.md "Load order"): `lib/memory/real-omp.test.mjs` runs it on the installed omp and belongs to every omp audit. Details: docs/agents/memory.md.
- Transports: omp rpc-ui; ACP (`acp-session.ts`, `AcpEngineSpec` data; Claude Code/Codex; only one with approvals). Per-turn (`turn-session.ts`) is dead code.
- Cody state lives in the instance `getAgentDir()`, never the adapter's; engine-named browser keys use `engineScopedKey()`.
- Two-package engines (ACP adapter + CLI): show `engineOwnVersion()`, check both registries, revert pins both. After login/key removal call `settleProviderChange`.
- `undefined` launch means omp only (`utilityRpcLaunchFor` throws for non-rpc engines) — else omp's models showed as Claude Code's. ACP models/modes are session state.
- `verifiedVersion` (`lib/harness/omp.ts`) is the newest engine version audited end to end; npm `latest` moves first (19.0.0 did), so the roster says "Ahead of Cody" until someone runs the real binary and bumps it.
Details: docs/agents/engines.md

### Per-chat engines: Antigravity (`lib/harness/session-engine.ts`)
- A chat's engine is `engineForSession(id)`; without a per-chat row it MUST equal `getHarness()`. Never add `getHarness()` to a per-session path.
- Google's terms (consumer login): only a person typing in an interactive client may drive `agy acp`. argv is exactly `agy acp`, no `_meta`/system prompt, never read agy's token file, never use omp's `antigravity-cli` provider.
- No server-originated prompt (scheduled, send_to_chat, recovery, burn guard, plan keeper, session-acquire, model-switch) into an interactive-only chat: `lib/interactive-only.ts`, 409 `interactive_only`.
- Every ACP engine gets the same tools and skills as an omp chat through ONE neutral path (`lib/harness/engine-mcp.ts` builds ACP `mcpServers`: bridge, `cody_extras`, user `mcp.json`; skills via `nativeSkillRoots`); no tool is withheld, the service that acts refuses any prompt into the chat. Rules in engines.md. An outbox row is never auto-resent; slash text is literal.
- Not installed or `CODY_SECONDARY_ENGINES=0` means zero per-request work. Tests use the stub (`CODY_AGY_BIN`), never the real `agy` on nphil's login.
- Claude Code and Codex are per-chat engines too (`perChat.appWide: true`, `interactiveOnly: false`, npm install/Remove via `per-chat-npm.ts`, models cached by `per-chat-models.ts`). They can still be the app-wide engine (existing installs, `CODY_HARNESS`; `canBeAppWide`), but the app-wide picker (`appWideChoices`) offers only omp and pi, plus the active one. Only `appWide: false` engines (Antigravity) are refused app-wide. Picker: each per-chat engine is ONE collapsed row.
- Antigravity replays its whole history on `session/load`: `replaysHistory` keeps it as chat history (`acp-replay.ts`, never a run), saves it in `cody-engine-transcripts/`, and `readEngineMessages(id, { coldStart: true })` (session detail + context routes) starts an ended chat to read it. Details in engines.md.
- Tool-result pictures on ACP chats go through the media route's `entryId=sha256(toolCallId)[:16]` path and omp's `omitToolResultBase64Images`, never inline in history; edits carry a generated patch in `details.diff`; export is `app/api/sessions/[id]/export/route.ts` (Markdown, from `readEngineMessagesNoStart`). Details in engines.md.
- Antigravity modes come from agy's `mode` option and are never forced; only a person's pick is remembered. The Approvals setting writes only `agentMode`/`toolPermission`. Its quota is display only (never in `usageProviderFor`). ACP frame-shape tracing is on by default for Antigravity only (`CODY_ACP_TRACE=0` off; `=1` for other ACP engines; see engines.md).
- An ACP agent's questions (`elicitation/create` form, advertised via `AcpEngineSpec.elicitation`) are the omp `ask` form card: `acp-elicitation.ts` converts schema <-> HTML, the answer is the request's reply (accept/decline/cancel), never a prompt (docs/agents/engines.md item 11).
- The `/` menu lists an ACP agent's own commands and skills (`available_commands_update` → `get_commands`, source `engine`); Cody lists, never runs or expands them, so they are allowed in interactive-only chats. Browser tools (`open_url`/`notify`/`open_file`) reach every ACP engine through the bridge (engines.md item 6).
- A chat switches engine in place: the model menu of an open chat lists the other engines' models, the person's Send starts or resumes that session and attaches the conversation (`lib/threads/`, `lib/handoff`). A thread is a chain of segments in `cody-threads.json`; the sidebar row is the current segment (earlier ids in `standsInFor`); the server composes one transcript with a divider per move. The move is noted `pending` before the send and committed after delivery (`settlePendingSwitches` repairs a crash). Chat-messages and scheduled sends resolve the CURRENT segment at delivery, so `interactive_only` follows the switch. Archive refuses the whole thread when any segment is engine-owned; export is the whole thread through `renderEngineMarkdown`. Rules in docs/agents/threads.md.
- Details: docs/agents/engines.md

## Settings shell (`components/settings/`)
- `registry.ts` `SETTINGS_SECTIONS` is the source of truth; gate visibility only in `getVisibleSections`/`getVisibleSubViews`, never in a panel.
- Never open a second `Dialog` in a hub — use `Drawer.tsx`/`Directory.tsx`/`DangerZone.tsx` (breaks Escape/focus).
- `useConfigWriter.ts` is the one config.yml writer; `useSettingsData.ts` caches `unsupported` so nothing retries.
- New models stay visible only with all 3: seen ledger (`lib/model-catalog-seen.ts`), `provider/**` globs, hide-set (`lib/model-visibility.ts`).
- `tools.approval.extension` auto-approve never answers provider safety-check or restricted-folder prompts.
- "New in this update" first: the All-settings list snapshots the badged keys ONCE per open (`components/settings/engine/new-first.ts`, same rule/ledger as the chip, no second ledger) and moves them to a top group; a setting stays there until the next open, never reorders mid-edit.
Details: docs/agents/settings.md

## Settings: schema-driven, not hand-listed
- Settings come from the ENGINE's declaration via `HarnessAdapter.settings` (`readSchema()`/`write(patch)`); never switch on engine ids — it wrote omp's `config.yml` for others.
- Never hand-list keys; pi is parsed from the settings doc shipped inside the pi package (not a file of this repo); writes are read→mutate→write the WHOLE file.
- `package-source.ts` reads omp source via jiti: stub must return `undefined` for `then` (else hangs); keep `jiti` in `serverExternalPackages`.
- Schema tests MUST run on a REAL omp (`CODY_OMP_BIN`) — they once all skipped.
- A list of rule OBJECTS (`bash.patterns`: the engine declares `pathScoped.itemType: "object"`) is `readOnly` with a reason: shown as JSON lines, `writeSchemaSettings` refuses any write — saving it as lines used to flatten the rules to text. Engines ≤ 18.19 do not declare it (no guard there).
- A key the engine REMOVED (omp 19: `ida.enabled`/`maxOpen`/`idleCloseSec`) must appear in no hand-listed file; the one allowed mention is the 18.19.0 floor fixture `lib/harness/fixtures/omp-schema-keys.json`.
Details: docs/agents/settings.md

## Key Design Decisions & Traps

### Sidebar chat: a tiny baseline, context on demand, sized for a local GPU
- Small LOCAL models: "hi" once sent 133,559 tokens (AGENTS.md + MCP schemas), now ~726; no omp flag, so need BOTH `sidebarBareCwd()` and `sidebarAgentDir()` (empty `mcp.json`).
- `this.cwd` is the bare dir; real workspace is `WrapperEngineContext.contextCwd`. Budget every tool result (`lib/sidebar-context-budget.ts`); unknown window = SMALLEST.
- System prompt must say the model has NO context yet and must ask.
Details: docs/agents/sidebar-chat.md

### Never reproduce a provider's safety text
- Never write a provider's refusal wording into memory or injected files (`CLAUDE.md`, `RULES.md`) — it returns in later prompts and makes sessions refuse at turn one.
- Paraphrase or name the stop reason/error code; DELETE stored text; tests assert SHAPE, never the wording.
Details: docs/agents/ground-rules.md

### Cody is meant to be SHARED — never ship the owner's environment
- Never hardcode this deployment (hosts, `/data/agent`, registry, MCP servers); use env vars with defaults or a first-run step.
- Never seed config with a provider the user lacks (`seedPayAsYouGoPricesOnce`); a `models.yml` entry without endpoint/models is an OVERRIDE.
- Use Cody's own messages (`isOmpBinMissing`), not engine CLI advice.
- Verify on an EMPTY agent dir, no engine, no credentials.
Details: docs/agents/ground-rules.md

### Human terminal engine launch is entrypoint-scoped
- Engine wrapper only on New Terminal browser PTYs (`TerminalManager.create()`); never in shell profiles/global env — tasks, servers, tool calls stay plain.
- SSH auto-launch guarded in `docker/entrypoint.sh` (`SSH_CONNECTION`, TTY, `CODY_NO_AUTO_ENGINE`).
- Terminal omp pins `update.auto: false` (no self-update).
Details: docs/agents/session-runtime.md

### RPC session lifecycle (`lib/rpc-manager.ts`)
- One wrapper per id in a `globalThis` registry; concurrent `startRpcSession()` share one promise and wait for a RETIRING child (`waitForRetiringChild`) — else a 2nd child split a chat.
- Every awaited ack bounded (`PROMPT_ACK_TIMEOUT_MS`); on timeout recycle child, answer `session_unresponsive` — else `session_busy` forever.
- Never forward a client `sessionId` to a fresh spawn (`/api/agent/new` strips it).
- Live session can MOVE to a new id/file (`notice` `session-persistence`): copy owner/preset state, never rename; re-key once (`noteIdentityChange`).
- Paused on background work (omp 18.21+): a non-terminal `agent_end` with `awaitingAsyncWork:true` sets `pausedOnWork` — follow-ups go in at once (not held), `isRunning()` stays true; cleared by `agent_start`, a terminal end, `settleAfterStop`, restart.
- omp 19.0.0, proved on the real binary (docs/agents/session-runtime.md "Notes for maintainers (omp 19.0.0…)"): Stop on a paused run ends it with a terminal `agent_end` and the job's later result is dropped (18.20.1 sent no frame and the result still woke the model); `bash notify` wakes an idle or paused chat as an ordinary run (`async-notify`, shown as Background activity); `/handoff` is background compaction; `set_model` keeps the chat's thinking level; `tools.intentTracing` is OFF in RPC, so `cody-launch-defaults-intent-tracing.yml` turns it back on (helper chips, plan keeper, ask labels).
- omp 19.1.0, proved on the real binary (session-runtime.md "Notes for maintainers (omp 19.1.0…)", fixtures `lib/fixtures/omp-19.1.0-{approval-records,redirect-job,retry,wait}.json`, test `lib/omp-19.1-runtime.test.mjs`): session files gain `custom` entries `tool_approval_requested` / `tool_approval_resolved` (the reader ignores them; "waiting for approval" for chats Cody does not stream is NOT built, it needs `omp session lease`); redirected background-job output is in no RPC frame (empty `LiveToolTail`, unchanged); retry frames are unchanged and a failed attempt stamped `retryRecovery` with zero usage is hidden by `entryToUiMessage` (one with usage stays, the cost total sums those messages); the 4-min first `wait` is TUI-only, rpc-ui still returns after 5 s.
- omp 19.1.1 (patch), audited on the real binary, no run-time code change (docs/agents/session-runtime.md "omp 19.1.1", settings.md "Settings in omp 19.1.1"): `ask` now refuses a fieldset of radios that each carry their own `name` INSIDE the engine (no form frame, no dock; the result is an `Error:` text with `answers:[]`, fixture `lib/fixtures/omp-19.1.1-ask-split-radios.json`); `computer.backgroundFallback` became `computer.takeover` (Cody only uses `computer.enabled`); `todo.backend` is new (Cody installs no backend, so it has a note); `model_change` may carry `@upstream` (not stripped: Vertex ids contain `@date`). Tool descriptions grew +466 bytes (~115 tokens) per request, with no setting to turn it off.
- omp 19.2.0 (minor), audited on the real binary (docs/agents/session-runtime.md "omp 19.2.0", settings.md "Settings in omp 19.2.0"): `ask` no longer refuses an answer that breaks `required` / `pattern` / `min` / `max` (flags it and sends on), so `askFormEnforcesRules(version)` in `lib/ask-walk.ts` (false from 19.2) gates the rule check in `lib/ask-form.ts` and the form view; fixtures `lib/fixtures/omp-19.{1,2}.0-ask-form-cases.json` are both replayed. `--no-tools` is strict and cannot sit next to `--extension` (a usage error), so `buildEngineRpcLaunch` drops Cody's extensions from a `--no-tools` launch on 19.2+. 19.2 imports in-package modules by relative path, which the schema loader stubs: when a settings row loses options or a key looks removed after an update, add the module to `SETTINGS_DATA_MODULES` in `lib/omp/package-source.ts`. `task.crossInstance` now defaults on (a prompt sentence about `agent://peers` that rpc-ui never serves), so `cody-launch-defaults-cross-instance.yml` is a fifth launch layer. Static prompt text grew about +3,060 bytes (~765 tokens) per main-chat request after that layer, with no setting for it.
- omp 19.3.0 / 19.4.0 (two minors), audited on the real 19.4.0 binary beside 19.2.1 (docs/agents/session-runtime.md "omp 19.3.0 / 19.4.0", settings.md "Settings in omp 19.4.0"; `verifiedVersion` was 19.4.0 then, 19.4.1 now): the main chat's request grew about +853 tokens (+3,413 bytes) and a `task` helper's shrank about -279 (its `task` tool is gone: `task.maxRecursionDepth` now defaults to 1, so helpers cannot start helpers; Cody leaves the config alone and the setting has a `SETTING_NOTES` entry); no setting removes the new text and no launch layer was added. System prompts and command templates are Jinja-style, but Cody's `--system-prompt` texts go in as data under `{{customPrompt}}`: never put `{{`, `{%` or `{#` in a SYSTEM.md or command template expecting it to stay literal. 19.3 removed foreign-config import (the Claude, Codex and GitHub-convention skill folders other tools use, and GEMINI.md; paths in those tools, not this repo): Cody mirrors that by engine version in `lib/omp/foreign-config.ts` (`readsForeignConfig`, used by `lib/skills-service.ts`, `lib/omp/mcp-config.ts`, `lib/omp/settings-values.ts`; `installedOmpVersion()` in `package-source.ts`). Every new omp hidden `display:false` custom type needs a `HIDDEN_CUSTOM_TYPES` entry (19.4 added `mcp-instructions-notice` and `python-memory-notice`; fixture `lib/fixtures/omp-19.4.0-session-entries.json`). Settings: 485 keys (+20/-6), loader unchanged, `composer.providerIcon` is terminal-only. bash/eval `cwd` and RPC `logout.disconnect` do not touch Cody. The auth store moves to schema v9 on the first 19.4 open (a 19.2.1 binary still runs on it).
- omp 19.4.1 (patch), audited on the real 19.4.1 binary beside 19.4.0 (docs/agents/session-runtime.md "omp 19.4.1", settings.md "Settings in omp 19.4.1"; `verifiedVersion` is now 19.4.1): +154 tokens on both the main chat and a helper (static text), loader unchanged (487 keys; `toolInterceptor.enabled` and `ssh.multiplexing` are shown). rpc sessions now join the agent mesh, and with `task.crossInstance` on, an rpc-ui child spawns the omp daemon: `lib/omp/cody-launch-defaults-cross-instance.yml` stays, and `isTerminalOnlySetting(key, engineVersion)` is false for that key from 19.4.1. A new visible (not hidden) `session-move` entry comes from `/move`; fixture `lib/fixtures/omp-19.4.1-session-entries.json`. The `task` result attributes and spawn-event fields were already in 19.4.0.
- omp 19.4.2 / 19.4.3 / 19.4.4 (three patches), audited on the real 19.4.4 binary beside 19.4.1 (docs/agents/session-runtime.md "omp 19.4.4", settings.md "Settings in omp 19.4.4"; `verifiedVersion` is now 19.4.4): +929 bytes (about +232 tokens) on the main chat and +1,239 bytes (about +310 tokens) on a `task` helper, all static text. Loader unchanged (501 keys, +15 / -1). `images.autoResize` became `images.noAutoResize` (Cody never wrote it; only the 18.19 floor fixture keeps the old key); `secrets.enabled` is now an enum (`auto`/`on`/`off`) and `coerce()` in `lib/omp/settings-values.ts` reads a leftover boolean as `on`/`off` like omp's migration. Terminal-only now: `input.confirmExit/Clear/Interrupt`, `tools.approvalKeys`, `live.sleepPrevention`; `providers.anthropic.cacheKeepalive` has a note (omp's own 30-second renewal call, separate from `providers.cacheWarming`). RPC `switch_session` still takes `sessionPath` on 19.4.4 (and `sessionId`; sending BOTH is an error), 19.4.1 only reads the path: Cody has no sender, so nothing was changed and a future sender must send the path. Parallel tool calls interleave `tool_execution_start/end` frames; Cody keys running tools by `toolCallId` everywhere, so it is unaffected. No new session entry or custom type.
- omp 19.4.5 (one patch), audited on the real 19.4.5 binary beside 19.4.4 (docs/agents/session-runtime.md "omp 19.4.5", settings.md "Settings in omp 19.4.5"; `verifiedVersion` is now 19.4.5): **no per-request token change** (main chat 44,284 bytes on both; a `task` helper 34,983 to 34,979 bytes). No RPC change (`modes/rpc` is byte-identical). Loader unchanged: +2 keys (`usage.refreshInterval`, `autolearn.maxTurns`) and `treeFilterMode` (already terminal-only) gained a `branches` choice and default. No Cody code change.
- omp 19.4.9 (four patches, 19.4.6 to 19.4.9), audited on the real 19.4.9 binary beside 19.4.5 (docs/agents/session-runtime.md "omp 19.4.9", settings.md "Settings in omp 19.4.9"; `verifiedVersion` is now 19.4.9): per-request cost **main chat +130 bytes (about +33 tokens), `task` helper +270 bytes (about +68 tokens)**, all prompt wording. One Cody fix: omp now writes a taken-back queued prompt's own `prompt_result` (`aborted`) BEFORE it answers `remove_queued_message`, so `withdrawQueued` marks the row in `withdrawing` and the frame no longer fails it (the answer decides `withdrawn`). RPC otherwise additive: `get_state.continueShortcuts`, `prompt_result` for drops/queued edits, `session_settled` holds, JSON-line escaping of U+2028/2029. Settings +5 (`input.continueShortcuts` terminal-only, `relocateForeignReasoning`, `task.pendingJobs`, `task.agentMcp`, `exa.searchMode`), -1 (`encourageEdits`, now always on). New `custom` session entry `job_result` (not a message, nothing to hide).
- Every omp update goes through the skill `cody-omp-update` (audit command: `scripts/omp-audit.mjs`).
- omp 19.8.15 (from 19.8.14), audited on the real binary (docs/agents/session-runtime.md "omp 19.8.15", settings.md "Settings in omp 19.8.15"; `verifiedVersion` is now 19.8.15): about +9 tokens per request. A `read` of a video or sound file returns `video` / `audio` blocks: `showableResultBlocks` (`lib/normalize.ts`) turns a video into its preview picture, and whoever numbers a result's pictures uses `deferrableToolResultImages`. Claude logins have an end date (`loginEndsAt`).
- `thinkingTitles` and `omitThinking` may never reach a chat: the provider then withholds what the agent writes to the person between two steps (a headline or nothing instead of the text). The layer `cody-launch-defaults-whole-answers.yml` applies whatever config.yml says.
- omp 19.8.14 (from 19.8.12), audited on the real binary (docs/agents/session-runtime.md "omp 19.8.14", settings.md "Settings in omp 19.8.14"): about -381 tokens per main-chat request (helper -173), RPC identical. Automatic compaction now tries `handoff` before `snapcompact`, so the default order depends on the engine: `defaultCompactionMethodOrder(version)` in `lib/omp/compaction-methods.ts`, never a constant.
- omp 19.8.12 (from 19.8.10), audited on the real binary (docs/agents/session-runtime.md "omp 19.8.12", settings.md "Settings in omp 19.8.12"): about +12 tokens per request. Tool calls a model writes as plain text no longer run; omp asks once ("Dangerously enable …", saved for good), and such a lasting grant never gets a notification button or a token answer (`isLastingGrantSelect`, notifications.md). The new defaults `steeringTarget: aside` and `btw.inject: true` do not reach Cody.
- omp 19.8.10, audited on the real binary (docs/agents/session-runtime.md "omp 19.8.10"): 0 extra bytes per request, RPC and settings identical; `omp usage reset` now names the exact saved reset, read from the engine's help text (`usageHelpResetSupport`), never from its version.
- omp 19.8.9 (from 19.8.2), audited on the real binary (docs/agents/session-runtime.md "omp 19.8.9", settings.md "Settings in omp 19.8.9"): about +30 tokens per request (main and `task` helper). Host tool names must not start `mcp__`; omp 19.8.5+ caps a helper's thinking at the chat's level unless `task.capEffortAtParent: false`.
- omp 19.8.2 (three releases, 19.8.0 to 19.8.2), audited on the real 19.8.2 binary beside 19.7.1 (docs/agents/session-runtime.md "omp 19.8.2", settings.md "Settings in omp 19.8.2"; `verifiedVersion` is now 19.8.2): per-request cost **main chat +0 bytes, `task` helper +3 bytes (about +1 token)**, and an MCP server over 12 tools now costs far less (85 tools: -8,878 bytes, about -2,220 tokens). One real change: omp folds an MCP server with more than `mcp.namespaceThreshold` (12) tools into ONE bash command `mcp-<server> <group> <command>`, and the engine's record then names the registry tool (`mcp__<server>_<tool>`), not the command. `lib/tool-command.ts` accepts that form on a record (so HomeLabber approval cards keep working; a still-running call shows as plain bash), and the on-demand `load_tools` result words it for 19.8+ (`foldsLargeServers`). `steeringTarget` is terminal-only; a `btw-inject` message shows as "btw → main"; the model editor knew neither new runner api (`xiaomi-tts` 19.7.1, `stencil-systemone` 19.8.0), now both in `lib/model-kinds.ts`. RPC is byte-identical to 19.7.1.
- omp 19.7.1 (one patch), audited on the real 19.7.1 binary beside 19.7.0 (docs/agents/session-runtime.md "omp 19.7.1", settings.md "Settings in omp 19.7.1"; `verifiedVersion` is now 19.7.1): per-request cost **main chat +257 bytes (about +64 tokens, +0.6%), `task` helper +163 bytes (about +41 tokens)**. No Cody code change: RPC additive only (a tool approval `select` carries `toolCallId` and, for eval/bash-tool calls, `parentToolCallId`; Cody forwards the event whole and draws the approval in the dock, not on the tool card), one config-only setting, no new session entry type, `/refresh` is now `/reload` (`/reload-plugins` is `/reload keep`; Cody sends neither). The 63 real-binary tests (memory, run_on_worker, shared browser, restart prefix, ask forms, on-demand MCP, model controls) pass on it.
- omp 19.7.0 (seven releases, 19.4.10 to 19.7.0), audited on the real 19.7.0 binary beside 19.4.9 (docs/agents/session-runtime.md "omp 19.7.0", settings.md "Settings in omp 19.7.0", memory.md; `verifiedVersion` is now 19.7.0): per-request cost **main chat +351 bytes (about +88 tokens, +0.8%), `task` helper +94 bytes (about +24 tokens)**. RPC additive only (`select.approval`, `advisor_catchup_*`, compaction actions `spotlight`/`smolscan`, `persistent` effort). Settings 692 to 707 (+26, -11): `compaction.methodOrder` now has 7 methods, so Cody's list is ONE shared module `lib/omp/compaction-methods.ts` (three hand copies had dropped `spotlight`/`smolscan`); `live.*`, `composer.bar` and `composer.predictionTimeoutMs` are terminal-only; removed keys (`async.enabled`, `bash.autoBackground.*`, `bash.reapBackground`, `out.enabled`, `provider.appendOnlyContext`, `display.showTokenUsage/showTurnTime`) keep version-gated test notes. New hidden notice `image-description-notice`; new metadata entry `model_preset`; `committed-head` custom entries make session files grow. The shared memory worker passes `lib/memory/real-omp.test.mjs` on 19.7.0 and now passes `mnemopi.denseMinCosine` through. `rpc-lab.mjs` stops omp's detached `__omp_worker_daemon` of its own HOME before removing it (it leaked a process per lab and made teardown fail with ENOTEMPTY). Mid-chat `load_tools` mounts still run at once under the new `context.applyToolChangesImmediately=false` default. New omp defaults to know: idle compaction and Anthropic cache keepalive on, edit mode `sloppy`.
- omp 19.4.0 providers (docs/agents/engines.md "omp 19.4.0: providers and Google models"): the sign-in roster no longer lists the Gemini CLI and Antigravity sign-ins (`antigravity-cli` replaced them; omp's route is refused for chats since 0.83.0, Antigravity is its own per-chat engine; `google` is a Gemini API-key sign-in over RPC reading `GEMINI_API_KEY` only), and 19.4.0 rejects the WHOLE models.yml if any entry names `api: google-gemini-cli` (`CHAT_API_REMOVED_IN` in `lib/model-kinds.ts`, probed by `lib/model-kinds.test.mjs`, enforced by `validateModelsConfig(config, engineVersion)`). Stored credentials for providers the roster no longer lists show as removable "no longer offered by omp" rows. Moonshot reads only `MOONSHOT_API_KEY`; `KIMI_API_KEY` is Kimi Code's. Vendored `antigravity` mark; Gemma and `refuseless`/`verda` have none.
- Retired sign-ins stay billable as plan logins for old transcripts: `RETIRED_SUBSCRIPTION_IDS` in `lib/statistics/billing.ts` (`google` and `google-vertex` pay per use, `antigravity-cli` subscription); `antigravity-cli` turns cost $0 ("included") and read as "Price unknown" in Statistics, a known low gap.
- A `wait` call in flight gets the six-hour silence bound in `lib/run-recovery/supervisor.ts` (`waitInFlight`): omp 19.4 stretches an idle `wait` to 30 minutes and `wait.idleTimeout` `1h`/`none` can be silent longer, with no frame in between. `lib/openrouter/key.ts` reads `agent.db` with SQL and cannot read a credential omp sealed with `auth.encrypt` (OS-vault machines only; this host has none).
- Ask decks (omp 19.4): `parseHtmlForm(html, decks)` / `askFormHasDecks(version)` (true from 19.4.0); answers are booleans and a skipped card is omitted; fixtures `lib/fixtures/omp-19.{4.0,2.1}-ask-*.json` are recorded by `lib/omp/fixtures/ask-forms/record.mjs`, and `lib/omp/ask-forms.test.mjs` replays every case on the real `CODY_OMP_BIN`. Details: docs/agents/approvals.md.
- The request prefix must be byte-identical at every spawn of a chat: the host-tool roster Cody publishes NEVER depends on an attached browser. `lib/browser-host-tools.ts` is the one list (browser and server import it); a browser's `set_host_tools` can only ADD. A roster that shrank at a restart re-wrote whole chats into the 1 h prompt cache (44 of 49 losses after 4-60 min idle, ~17M tokens in 12 days). Regression: `lib/omp/restart-cache-prefix.test.mjs`. omp's idle cache warming never covers the 1 h tier (30 min window, no warm-now RPC): keep-warm was replayed and left alone (docs/agents/session-runtime.md "Restarts and the prompt cache"). The browser tools' round trip (`lib/browser-host-calls.ts`) serves omp and every ACP engine alike (bridge route `/api/internal/server-tools`); a call with no page attached is refused, never reshapes the roster.
Details: docs/agents/session-runtime.md

### A tool never holds a message back (`lib/omp/step-aside.ts`)
- **Rule for every new tool:** a person can always interject; the agent reads the message at once and the work goes on. A tool that runs as a shell command (host tools, MCP, `discoverable`: the default) gets this from omp's `bash`. An extension tool the model calls directly (`loadMode: "essential"`) MUST make its `execute` with `stepsAside()`; never publish a host tool as `essential`. `lib/omp/step-aside.test.mjs` checks every extension.
Details: docs/agents/session-runtime.md

### Push notifications (`lib/notifications/`)
- Answer buttons post a signed token to PUBLIC `/api/notifications/action`; one request/answer/recipient, once; route rebuilds the command from the pending request, never the token.
- A button can only grant ONCE: `toolApprovalSelect` offers only once/deny rows, `cleanUiAnswer` re-checks; never session-wide or ACP `*_always`; a "Dangerously …" dialog (`isLastingGrantSelect`) gets none.
- `observeEvents` is NOT a listener — a permanent listener keeps children alive and hangs host tools.
- `notify` (every main chat, any engine) pushes to the chat owner's topic, page or no page, at most 6 an hour (`agent-notice.ts`), and tells the agent the truth; never give a chat the topic or token.
- Traps: no `@/` imports (bare jiti); state on `globalThis`; ntfy calls fire-and-forget, 10 s timeout, never follow redirects.
Details: docs/agents/notifications.md

### Time zones: the device that sent the message decides (`lib/time-zone.ts`, `lib/time-zone-prefs.ts`)
- Zone = browser that sent THIS message; `resolveTimeZone`: chosen > sender > last-seen > server `TZ` > UTC. Compare canonical names (`normalizeTimeZone`), not raw strings.
- Child `TZ` set only in `engineChildEnv(extra, { timeZone })`; a running process can't change it, so `alignSessionTimeZone` restarts it, never mid-turn.
- omp gets time via hidden `cody-local-time` tail message, never a system-prompt edit (breaks prompt cache); ACP engines: `TZ` + idle respawn only.
- Hide via `isHiddenFromTranscript`; entry readers must use `entryToUiMessage`.
Details: docs/agents/time-and-limits.md

### Agent-driven Preview panel (`lib/preview-url.ts`, `lib/preview-autoopen.ts`)
- Every trigger POSTs `/api/agent/[id]/display`; URLs must pass `normalizePreviewUrl` (loopback only).
- Auto-open once per (session, url); only live `message_end` frames, never history/hydration — so a closed panel doesn't reopen.
Details: docs/agents/display-preview.md

### App panels (`lib/app-panels*.ts`, `components/AppPanel.tsx`)
- An admin registers a web app; it is a right-panel tab. Its exact origin joins CSP `frame-src` ONLY, never `connect-src`.
- With `chat: true` it may frame `/embed/chat` (the real `ChatWindow`): ONLY `/embed/*` is ever framable, by exact origin. No second chat UI, nothing app-specific in code.
- A bridge message counts only from that iframe AND that origin; `compose` fills the message box, never sends.
- Auto-open: only LIVE tool results (`message_end`); same address never reopens. A result missed while the page was cut off (newest turn, once per device) selects the app's tab, never opens the panel. Only a line `Viewer: <address>` counts: an address merely mentioned put the app over Preview.
- Preview and app tabs belong to a chat (`lib/panel-focus.ts`): switching chats selects its own; a display request missed while the phone slept selects Preview once, never opens the panel.
Details: docs/agents/display-preview.md

### Preview screenshots (`lib/preview-screenshot.ts`)
- Every capture must fit one RPC frame (1 MiB NDJSON, a dropped result hangs the tool): ladder vs `SCREENSHOT_MAX_BYTES` PNG→WebP→1280→800, else `ScreenshotError("too_large")`.
- Loopback-only via `normalizePreviewUrl` is the SSRF guard — never widen.
- Media route must enumerate images with `isDeferrableToolResultImage` or indexes drift.
Details: docs/agents/display-preview.md

### Universal display/preview surface (`lib/display/`)
- Fidelity ladder `candidates`: `direct` (loopback rung dropped by `ladder.ts` for other clients, never by probe) > `native` gateway > `stream` (always last).
- Do NOT fix auth-gated gateway targets by passing set-cookie through — session fixation.
- CSP (`csp.ts`): no CIDR, emit exact per-interface hosts; not applied to `/api/` responses.
- H.264 traps: `configure` without `description`; close every `VideoFrame`; crop padding; pointer space is CSS px.
- Bus and capability secret are process-local; `displayMcpAcpServer` throws without secret — adapter must catch (a throw aborts `session/new`).
- `.cody/todo.json` is human-only; no agent path.
Details: docs/agents/display-preview.md

### The shared browser (`lib/display/shared-browser.ts`)
- `shared_browser` hands the agent the DevTools endpoint of the Chromium the human watches; published `mode: "stream"` (one candidate), never auto.
- Raster, never H.264 — H.264 can degrade into a different Chromium, stranding the agent's endpoint.
- Nothing is captured while no viewer is seen (no socket, or only tabs in the background, which say `watching: false`): screencast and encoder stop, the page and the agent go on (`viewers.test.mjs`).
- One definition (`lib/display/shared-browser-definition.ts`, no imports), two doors: the omp EXTENSION `lib/omp/extensions/cody-shared-browser.ts` (main chat and helpers; `discoverable`, so one catalog line, never a schema; off for agents with neither `bash` nor `eval`; no `tool_call`/`tool_result` handler, it would veto `task.speculativeLaunch`) and `bin/cody-display-mcp.js` for ACP (`bin/cody-display-mcp.test.mjs` fails on drift). Both POST `/api/internal/display` with `shared: true` and read the route's `text` (`sharedBrowserText`); the chat comes from the scratch token, never the body.
- omp's `tab.screenshot()` returns a PATH string (omp behaviour, undocumented in its prompt): the extension appends `OMP_SCREENSHOT_NOTE` to each result; never write its return value to a file.
Details: docs/agents/display-preview.md

### Cross-session awareness (`lib/session-tools.ts`)
- Resolve sessions by exact id, then name substring; several matches return candidates, never a guess — a wrong guess is undetectable.
- Snapshot-only; phase from `getLiveSessionPhases()`, never RPC to the other child — it may be wedged and hang the asker.
- Ownership: `filterSessionsForUser`/`canAccessSession`; no recorded owner → `user: null` + `restrictToUnowned`.
- `send_to_chat` (main chats only): `next_step` (default) = steer, `after_turn` = held follow-up; 20 sends/10 min; ACP via `/api/internal/messaging`, trusting `capability.sid` only.
Details: docs/agents/automation.md

### Scheduled messages (`lib/scheduled/`)
- Due message = ordinary user turn via `delivery.ts`; stable `sched-<id>[-<n>]` id; claimed `pending`→`sending` first, removed only once chat STARTED it.
- Queued ≠ delivered: held follow-up dies with engine loss/restart (2 lost 2026-10-08); queued send stays `sending`, `checkHandedOver` asks the ledger.
- Create NEVER calls a model; `putChatOnModel` switches at delivery; a refused switch fails the message, never sent elsewhere.
- No `@/` under `lib/scheduled/`; `scheduler.ts` imports `delivery.ts` lazily; Send is `aria-disabled`, not `disabled` (long press).
Details: docs/agents/automation.md

### Machine meters in the top bar (`lib/machines/`, `components/machines/`)
- Sample only while someone watches (`GET /api/machines/stream`); live state is a page-wide store, never `AppShell` state.
- `checkMachineDestination` is a WHITELIST (value feeds ssh argv and a shell line); remote command is constant `SAMPLE_COMMAND`.
- Never add `-n` to ssh or give its stdin to anything outliving the server — Cody holds that pipe; EOF kills the far loop, even on SIGKILL.
- Errors only a person can fix retry every 5 min (login loops get Cody banned); sampler on `globalThis`; no `@/` in `lib/machines/`.
- Two readings per machine: `/proc` is the WHOLE host (even in Docker/LXC), Cody's own share is its cgroup (`cgroup.ts` locally, `cg1`/`cg2`/`up` lines in `SAMPLE_COMMAND`); top bar draws Cody's (`barFigures`), the tapped panel layers Cody over the machine.
Details: docs/agents/usage-monitoring.md

### Workers: heavy jobs on other machines (`lib/workers/`, `lib/machines/`)
- `run_on_worker` copies the project to an ssh machine switched on as a worker (Settings › Machines › "Use as worker"), runs the command there niced (at the SAME absolute path when the worker lists `mapPaths` and mirrors the toolchains), streams output as tool progress, copies the named `results` back and deletes the copy. It is an omp EXTENSION (`lib/omp/extensions/cody-run-on-worker.ts`), not a host tool: omp gives host tools to the main chat only, and helper agents ran 89% of the heavy commands. Definition lives ONLY in `lib/workers/definition.ts`; `bin/cody-display-mcp.js` repeats it for ACP and `bin/cody-display-mcp.test.mjs` fails on drift. Details: `docs/agents/workers.md`.
- A worker = ssh destination + `/etc/cody-worker.json` + writable `/srv/cody-work`; facts go through `checkWorkerFacts`, never trusted raw. Same ssh rules as the meters: whitelisted destination, constant/`shQuote`d remote commands, NEVER `-n`; the job's ssh stdin is the far side's dead-man's switch.
- Only the exit marker proves a command ended. No start marker = never ran (next worker); start but no exit = dropped: rerun ONCE elsewhere or here, second loss = error. Never report a half result as success.
- Results come back through Cody's own tar reader (`tarball.ts`): regular files/dirs under the named `results` paths only; never `..`, absolute, `.git` or a link out.
- A machine on call is woken when the job ends a minute sooner there, or nothing else has room; a short job only when no always-on worker could ever take it (`needsOnCall`); the server's own off-PATH tools are named in `CODY_TOOLS_EXTRA`, packages that must survive an update in `CODY_PACKAGES` (`docker/entrypoint.sh`, background, never blocks boot). That script runs in dash: no `[[`, no `=~`, and check it with `/bin/dash`, because `sh` in an omp shell is not dash.
- A job goes where it should END first (`expectedMs`): how long its kind of work ran before (`jobKind`, ledger `kinds`), how fast the machine is, free cores, whether the project was built there. All machines are judged by the SAME runs (`forecastMs`; each by its own few was close to chance) and their speed is learned from real work (`timesAsLong`); memory is PROMISED per running job (`spareMemoryMB`), so a job that fits nowhere for now waits. Change the rules only against a simulation of old vs new with the real sizes (docs/agents/workers.md).
- One queue per server (`globalThis.__codyWorkerScheduler`), chats take turns; busy + `fallbackLocal` (default true) runs here and says so, but waits up to 5 min for a worker while this server's machine is at 50% CPU, where only one job at a time runs then (its own worker included; the next waits 10 min at most). Local runs are budgeted: at most 2 at once (`LOCAL_JOBS_MAX`), and under pressure (`psi.ts`) a job waits up to 5 min for a worker or calm, then runs here ONE at a time. No `@/` under `lib/workers/`.
- Processor watch (`cpu-watch.ts`): judges by how long Cody's programs WAIT for a core, not by how busy it is; tells the chat whose commands take a fifth of the cores, pushes `serverBusy` when it lasts, ends nothing. Whoever else is told gets a program's name, never a command line.
- Memory guard: `memory.high` freezes the SERVER too, so it is the limit everything here counts from; from 80% chats with big commands are told, from 92% the biggest COMMAND is ended, never an engine (`CODY_MEMORY_GUARD=0`). A new way to start an engine or a job must keep `findCommands` right (memory-relief.ts): what omp starts without `CODY_SCRATCH` (eval's Python kernel, Ghidra/IDA databases under its shared daemon) is found by `TMPDIR`.
- What a job started is known by THREE marks (`MINE_FUNCTION` in `remote.ts`: its mounts, `CODY_JOB_DIR`, its session); never look for its processes by one alone (Chromium wipes its environment: 126 leftovers filled a worker for two days). A job's memory is `RssAnon` + `RssShmem`, never `VmRSS`.
- `slots` is no ceiling: up to twice as many jobs go to a machine that plainly has room (`hasRoomForMore`), judged by the kernel's waiting figures (`cpuWait`, `ioWait`), never by the load average. A machine that missed a check or is short of disk is `soon`, not `none`: the job waits.
- Memory never refuses a job, it reorders and delays: need = biggest of the last 3 runs × 1.2 (fewer runs: the most its kind took in the project); of two jobs choking a worker the newer stops itself and reruns elsewhere; a worker that ran out of memory goes last for 5 min; a job killed for memory reruns only on a machine with MORE memory. A worker on Cody's own machine (`sameHost`, same boot id) ranks 2 cores lower. While that machine is at 50% CPU or more it is the last choice, after a machine on call too (which is woken for that). A worker with under 3 GB free disk (plus the copy), or under 1 GB on a system disk of its own (2 GB for `docker` jobs: Docker 29 keeps images there), takes no job.
- A job's `TMPDIR` is its own and goes with it; `/tmp/<name>` and `CODY_SCRATCH` stay for the chat (warm builds). `tidy.ts` keeps worker disks from filling (a chat's scratch entry by entry, also while it works: only what a running job has open, names or may have changed stays; `CACHEDIR.TAG` folders one by one; job-made `~/.cache` folders, warm targets, downloads, docker data). It deletes on other machines: change a rule only with its test in `tidy.test.mjs`. Tools stay because `<work root>/.mirrored` names them (written from `CACHES` in `scripts/sync-worker-mirror.sh`).
- A change to the machine list names the machine it changes (`add` / `change {id}` / `remove`): never send or apply a whole list (a stale page deleted a worker that way).
- The workers page (optional, `page-report.ts`/`page-board.ts`, `cody-workers-page.json`): no config = nothing runs; never a command line or path in a job's name; page silent 15 s = as without it. A machine "on call" (`onCall`) is NEVER connected to unless the page says `ready`, and its sleeping is never an error; `paused` stops every job limit, `no` mid-job is a lost run (one rerun).
- Sibling Cargo path dependencies outside the repository are copied too: each sibling git repository whole, or only its crates when the whole would pass the 1 GiB / 100,000-file limit.
- A worker beside Cody = Cody's image with entrypoint `docker/worker/cody-worker` (+ `listen.py`, template `docker/unraid-worker-template.xml`): Cody's home read-only, caches in its OWN list writable, sshd on a Unix socket. A remote worker's toolchains: `scripts/sync-worker-mirror.sh` (needs rsync both ends).
Details: docs/agents/workers.md
- `run_on_worker` with no `command` lists the workers (cores, memory, state, `tools`) from cached facts, no ssh (`lib/workers/list.ts`). omp only: on a struggling server a lazy `tool_call` gate refuses a whole build or suite (`commands.ts`; escape `CODY_RUN_HERE=1`), and `lib/workers/nudge.ts` + `cody-run-on-worker.ts` add ONE line (as `additionalContext`) to a heavy local `bash`/`eval` command when load > cores or the kernel reports pressure (`psi.ts`), or ALWAYS for a whole build/test suite (cargo, gradle, `npm test`, `next build`: `isWholeBuild`) while a worker is on; once per agent per 10 min. The `tool_result` handler is lazy because omp cannot remove one (it vetoes `task.speculativeLaunch`): added when a turn starts on a struggling server, or by a `tool_execution_start` observer (does not veto) at the first whole build with a worker on. `before_subagent_spawn` (also no veto) holds a new helper up to 20 s while under pressure: omp awaits it but cuts an extension handler off at 30 s.
- An overdue job (3 times its usual run AND silent, `overdue.ts`) is a QUESTION to the agent that started it, never a verdict; from the second time its parent hears it too. New ways to wait for a job must pass `onQuestion`/`onLog` on. A helper's late job shows at its row (`cody_late_jobs`).
- Engines with a tool-call time limit (agy: 3 min) get `wait_for_worker_job`: the bridge hands a long job back after limit − 30 s and the job keeps running (`lib/workers/jobs.ts`). Details: docs/agents/workers.md.

### Statistics page (`lib/statistics/`, `components/statistics/`, `app/statistics/`)
- Index `cody-statistics/index.json` is derived state; rows and read offsets share one file so a crash never counts bytes twice.
- Subscription = "Plan · estimate"; unknown price = tokens + "Price unknown", never 0 (`billing.ts`, prices learnt in `rates.ts`).
- ACP-engine chats are counted from Cody's own per-turn log (`engine-usage.ts` → `joblog.ts`, `engine` source), pruned by the indexer and by housekeeping `statisticsLogs`.
- `access.ts`: only own chats, others' answer 404; `service.ts` never throws; chart needs its `StatsTable.tsx` twin.
Details: docs/agents/usage-monitoring.md

### Overnight runs: stalls, crashes and restarts carry on (`lib/run-recovery/`)
- `superviseRun` observes only (`observeEvents`/`onClose`) — `onDestroy`/`onIdentityChange` are the registry's; state on `globalThis.__codyRunRecovery`.
- Journal entry kept on close only for server shutdown, engine crash or supervisor recycle. Caps per chat: 3 restarts of its own engine in 12 h, 3 failures of the server under it in 2 h; updates, restarts by hand and a machine that went down never count.
- Verdicts: overdue tool (omp only), no frame 10 min + `get_state` unanswered 10 more, no progress 60 min (6 h while paused on background work: `awaitingWorkMs`); `tool_execution_update` must never create a tracker entry.
- Every cut-off chat (stall, dead engine, engine update, server gone) goes on ONE list in the journal (`interrupted`) and leaves it only when its agent has the message (`tellInterrupted`); never start an idle chat, never drop one silently. Rounds start 15 s after boot: chats one after the other, 10 s apart, while `psi.ts` and the disk are calm; none waits for another to finish. A chat already in use is told in the middle of its turn.
- `server-life.ts` says why the server went down (update, restart, memory, frozen, machine, crash); `cut-off.ts` names the lost helpers and jobs from omp's own transcript lines (`real-omp.test.mjs` proves it on the installed omp); queued messages have copies in `cody-waiting-messages/` and are handed over under their own ids.
- `CODY_RUN_RECOVERY=0` disables; wedged tools: Docker pids limit — check `/sys/fs/cgroup/pids.events` first.
Details: docs/agents/automation.md

### Token burn: loops and cache storms are stopped (`lib/run-recovery/burn-*.ts`)
- `watchForTokenBurn` (beside `superviseRun`, omp main chats only) observes only; state on `globalThis.__codyBurnGuard`; frames are its clock (one look per 20 s), no timer.
- It reads transcripts, not frames: the chat's `.jsonl` and every helper `.jsonl` under `<session>/`; last 8 MB, re-read when size/mtime/inode changed (omp rewrites the file to stamp a compaction).
- Verdicts (`BURN_LIMITS`): `stuck` 5 useless compactions in a row within 60 requests, `churn` 6 within 12, `rate` 8 requests paying full price for 100k+ tokens in 10 min; evidence under 3 min old, newer than the watch and the last Stop.
- Helper: `cancel_subagent` + steer note; main: `abort` (stays stopped); 3 helpers in 60 min or an uncancellable one still burning stops the run. Chat line = engine-crash row, reason `token_burn` (never `engine_exit`); push = `error`.
- `CODY_BURN_GUARD=0` disables. The numbers were fitted on every transcript on the server (20 of 2,493 stopped): replay before changing one. Helper compaction limits are token counts (200000; deep-task 300000), never percentages; `compaction.experimentalContextManagement` stays off.
Details: docs/agents/automation.md

### Browser-hosted hardware (`lib/devices/`)
- Trust: ONE chat-card permission per device (`answerTrust`; key = USB vendor id + serial); no tool/option/frame grants it, trust PUT refuses `Authorization`; raw tools skip it. Never reuse/widen a grant across sessions; a new USB mode = fresh grant; a unit Cody restarted into another USB identity keeps ONE card (the dead entry is retired, trust never moves).
- Writes: never replay after disconnect/cancel/mode change. `context.confirm` declares risk; Fastboot partition flashing additionally needs the user's approval of the prepared target and image. ACK/CRC/progress is not readback proof; timeout means unknown completion.
- USB serial adapters + catch + Android hints: FTDI/CP210x/CH34x are WebUSB drivers (`lib/devices/usb-serial.ts` shape and rules, `usb-serial-ftdi.ts`, `usb-serial-cp210x.ts`, `usb-serial-ch34x.ts`) wrapped at borrow time into the same `kind:"serial"` transport as CDC; `lib/devices/catch.ts` + `components/devices/CatchOption.tsx` (a slim row under the USB tile of Add and one status strip while armed, never its own card) arm a timed, read-only identify on `navigator.usb` `connect` (only `mtk` ships; arming never authorizes a write; an agent arms it with `device_detect` protocol `mtk`, `options.catch` and no `device`, one window per page, the call returns the detect); `lib/devices/android-hints.ts` points to Latch's Hardware bridge. Register values are UNVERIFIED on silicon.
- Boundaries: never burn eFuses or write EDL boot0/boot1/rpmb or table-overlapping partitions; protected ESP/DFU/STM32/STK500 ranges need exact `allow-bootloader`/`allow-spi-boot`; MediaTek (`mtk`) is MT6768 only: no exploit payloads, SLA/DAA bypass, seccfg unlock, RPMB/boot-area writes, or writes to identity partitions (`nvram`, `persist`, ...); Rockchip (`rockchip`) is RK3576 only: sectors 0-16383, `security` and vendor storage are never written, `misc`/`uboot`/`trust`/`vbmeta*` only with `options.allowGuarded` naming that partition, no eFuse/OTP command exists (the closed table in `rockchip-usb.ts`), Cody ships no loader, and a restore says when it cannot prove the same unit (`details.identity`); CMSIS-DAP, UF2 not shipped.
- ADB forward/reverse: "Host" = Cody server `127.0.0.1` only, never LAN; server verifies rules (`riskDeclared`, 16/session); one device listen address = one rule.
- Wireless ADB: `device_list` discovers only this chat's selected tablet; `wireless_*` needs no browser. Structured actions run unprivileged; only a person in Devices can approve one exact shell/root command. No host ADB proxy or write replay.
- Wireless pairing and approval require direct loopback or HTTPS at an explicitly pinned proxy peer and public origin; caller-supplied forwarding headers are not proof.
- Operations: changing an operation tool means editing `DEVICE_OPERATION_TOOLS` AND `bin/cody-display-mcp.js`; pop-ups only via `noticeForOperation` (news, not progress); no hand-rolled packet loops in `eval`; BLE UUIDs via `canonicalBleUuid` ("0x18f0" breaks `requestDevice`).
- Cancelling acquisition ends the operation's wait, not the browser's native USB call. Keep the old handle reserved until cleanup. `operation-evidence.ts` formats the stop source/time, waiting stage, connection generation and confirmed vs unknown transfers; regressions are in `operation-cancellation.test.mjs`.
- Artifact import/list/export use the chat's workspace and browser, never a caller-chosen root; a factory image is not a device backup. Fastboot `DATA` may have one terminal NUL, never a different transfer length.
- MediaTek takes its handshake ONCE per power-on (real MT6768): `mtk-session.ts` remembers a handshaked boot stage per `HardwareTransport.connection` and the next operation sends no probe and no second `0xA0` (hardware.md).
- The protocol list lives only in `lib/devices/hardware-protocols.ts`; add a protocol there and migrate every reader, never a second list. MediaTek and Rockchip share the transfer ladder in `lib/devices/transfer-throughput.ts`.
- Evidence: emulator-tested only, unverified on real hardware; trust is no go-ahead for a test; `docs/hardware-host-helper.md` is design only.
Details: docs/agents/hardware.md

### Nothing Cody or its engine writes may grow without bound
- Every per-turn/spawn/screenshot store needs a pruner inside Cody (`lib/harness/housekeeping.ts`), never a host cron — leaks hit 21 GB packs, 5.2 GB memory DB.
- Add pruning in the same change as any per-event write; one-shot jobs must not retain memories (ignored overlay switch: 7,700 junk ones got recalled).
Details: docs/agents/disk.md

### Disk hygiene: per-chat scratch, the janitor, the low-disk gate (`lib/disk/`)
- MAIN chats get `TMPDIR`/`CODY_SCRATCH`=`<tmp>/cs/<12 hex>` (`scratch.ts`) plus `CODY_DATA_SCRATCH`; kept across restarts, removed on chat delete/janitor.
- Janitor (`janitor.ts`) is the ONLY cleanup (no host cron); removes a temp entry only if unchanged and unreferenced by process/chat; doubt keeps; never `<tmp>/jiti`.
- Gate (`gate.ts`, `status.ts`): below 5 % free, new work gets 507 `disk_full`; steer/abort still pass so agents can be told to clean up.
- Trap: in omp any extension `tool_call`/`tool_result` handler vetoes `task.speculativeLaunch`; `cody-disk-budget.ts` registers `tool_result` lazily.
- Trap: an extension's `before_agent_start` must NEVER return `systemPrompt` (omp then re-announces the whole tool catalog (xd:// or tool commands) as a user message, ~6.6k tokens, every time): return ONE hidden `message`, only when `noteIsLive` says the note is gone (gate, disk rule, context budget, on-demand restore); a new type goes in `HIDDEN_CUSTOM_TYPES` AND `isModelOnlyNote` (`lib/message-display.ts`).
- Settings › Storage: `bin/cody-disk-usage.mjs` scans in a SEPARATE low-priority process (lstat only, synchronous on purpose, never follows links or crosses devices); every delete re-checks the live disk (`lib/disk/usage.ts`) and never trusts the scan. Only a folder next to its project file (`target`/Cargo.toml, `node_modules`/package.json, `.next`, `build`, …) or a cache named in `usage-rules.ts` is clearable; refused if just changed (ctime counts), in use, or touching `agent.db`/the agent dir. A person's own folder only ever goes to the trash (`remove-own.ts`). Chat transcripts go through `DELETE /api/sessions/<id>`, never by path. Fixtures for tests must be random bytes on tmpfs (ZFS compresses and reports size late).
- The janitor also clears package caches idle 30 days and compiled build output of projects idle 21 days (`tidy.ts`; 0 = never). Cold folders move to `/archive` with `bin/cody-archive.mjs` (compared file by file, a link stays); caches may sit on a disk of their own, one mount per folder, never a link.
Details: docs/agents/disk.md

### Disk exhaustion is a first-class failure (`lib/disk-space.ts`)
- Full disk = npm `errno -122` (EDQUOT); `describeDiskError()` matches the number. Preflight checks tools prefix AND npm cache; unknown space never blocks.
- `requiredFreeBytes()` = installed size +256 MB; `cleanStaleInstallDirs()` unblocks updates; probe `--version` (npm exit 0 ≠ working).
- Trap: `formatBytes` is in `lib/format-bytes.ts`; client import of `disk-space.ts` pulls `fs`, breaking only `next build`.
Details: docs/agents/disk.md

### Snapshots and restore: "Earlier versions" (`lib/snapshots/`)
- The server's ZFS snapshots (`<mount>/.zfs/snapshot/*`, sanoid hourly/daily) are the undo for edits and deletes. `listVersions`/`restore` copy out of them; nothing is ever written INTO a snapshot. `CODY_SNAPSHOT_ROOTS` (JSON `[{mountpoint, snapshotDir, datasetRoot?}]`) replaces discovery, which is how tests run on temp dirs.
- Restore modes: `alongside` (default, `<name>.restored-YYYY-MM-DD_HHMM`), `replace` (current copy goes through `moveToTrash` first; a trash failure aborts, nothing is lost), `in-place` (409 if something is there). The copy is built under a temp name and renamed in.
- Confinement: absolute path only; refused on `.zfs`, a disk root, an unsnapshotted disk or a symlink escape. Admin/open instance: anywhere on a snapshotted mount; others and the agent tool: inside `getAllowedFileRoots()` (+ the chat cwd).
- Trap: every look INSIDE a snapshot (even `statSync` of its folder) makes ZFS attach it on the host. From a container whose `/data` mount is private it shows nothing AND can never be deleted again ("dataset is busy": 13 of them held 35 GB, 21-23 Dec 2026). So `SnapshotRoot.openable` is false there (no `shared:`/`master:` in mountinfo) and nothing opens one; list by NAME only, and `getSnapshotHealth` (polled) looks into one snapshot per run. The fix for `visible` but not `readable` is the host mount's RW/Slave access, not code.
- UI: file explorer row menu + viewer History button (`EarlierVersions.tsx`), Settings › System › Backups & undo, and ONE quiet admin banner (`SnapshotBanner.tsx`; no toast). Agent tool `restore_from_snapshot` (list versions when `snapshot` is omitted).
Details: docs/agents/safety.md

### Backups: what to keep, and the status route (`lib/backup/`)
- Cody never pauses for a backup: ZFS snapshots are atomic, SQLite WAL and rename-written JSON are crash-safe. It only says what to keep (`backup-manifest.json` in the agent dir, rewritten at boot and hourly by housekeeping) and how fresh the newest snapshot is (`GET /api/backup/status`, admin or open instance, `no-store`).
- Rebuildable folders Cody owns carry a `CACHEDIR.TAG` (`cachedir.ts`: per-chat scratch roots via `lib/disk/scratch.ts`, `<agent>/cache`, the ACP trace folder); backup tools skip them with the standard exclude-caches flag.
- Manifest rule: when unsure, KEEP. Engine installs in `tools/`, `.rustup`, venvs, the SQLite `-wal`/`-shm` and `cody-statistics/` stay in the backup on purpose. Add an exclude only for something provably rebuildable, with a reason string and a test line.
- `status.ts` imports `lib/snapshots` lazily and tolerates its absence (`snapshots.available:false`); the boot path never waits on any of this (`refreshBackupMetadata` never throws).
- Trap: `snapshots.readable:false` with `visible:true` means `/data` is not mounted RW/Slave (template `Mode="rw,slave"`); a snapshot restore cannot work until it is.
Details: docs/backups.md

### Delete guard (`docker/guard/`, `lib/guard/`; full rules in `docs/agents/safety.md`)
- The image wraps `rm`/`find -delete`/`rsync --delete`/`git push --force`: protected paths (every direct child of `/data`, home, agent dir, workspace root) are blocked, deletes outside the chat's workspace go to `/data/.cody-trash` (3 days, `cody-trash restore`, `/api/trash`) and are logged to `<agent>/cody-guard/audit.jsonl`; a force-push asks the owner only when it could overwrite a main version, a release, a tag or a whole project, or when there is doubt (git's own `--dry-run` says what it touches; a named side branch goes through and its old commit is logged). No card when they typed the OK in that chat within 12 hours: `CODY_OWNER_OK='<their words>' git push …`; Cody judges the whole message (`lib/approvals/own-words.ts`), one project, 3 pushes, a line in the chat each time. Python is covered by a sitecustomize hook. omp's shell has a built-in `rm` that runs before PATH: the image turns it off (`PI_DISABLE_RM_BUILTIN=1`, proved by `lib/omp/guard-shell.test.mjs`); `find -delete` and `rsync --delete` typed directly are NOT guarded. Tests use the `CODY_GUARD_<TOOL>_REAL` recorders, never a real delete. Agent text says `${CODY_SCRATCH:?}`, never bare `$CODY_SCRATCH`.

### Boot never depends on `/data` being whole (`docker/entrypoint.sh`)
- Every folder Cody expects is recreated at every boot (`_ensure_dir`); a folder that cannot be made is a warning, never an exit. Optional parts (SSH, a broken SSH host key, missing authorized_keys, tools) never block the boot; sshd starts in `_start_sshd`, called from an `if` where `set -e` is off, so each step there needs `|| return 1`.
- Smoke test pins this (half-empty `/data`, empty `~/.ssh`, empty SSH host key) in BOTH workflows. Tailscale's hook runs on the Unraid host before the entrypoint and cannot be tested in CI; the template's `<TailscaleParams>--timeout=120s</TailscaleParams>` is its only protection (docs/unraid.md).

### Engine database health (`bin/cody-engine-db.mjs`, `lib/omp/engine-db.ts`)
- omp's `agent.db` (logins, settings, caches) is checked by a SEPARATE process a minute after boot, every 6 h (housekeeping) and 30 s after an engine crash; never open it inside the server or an engine (omp < 18.16.0 drops its locks: the 2026-11 damage).
- Damage only in `DERIVED_TABLES` is repaired in place in ONE transaction: abandon the table's schema rows (never DROP: it walks the damaged trees), recreate, reinsert readable rows; commit only if `integrity_check` is clean and every other table hashes the same, else roll back.
- Damage touching logins/settings, an unknown tree or an aborted check is `critical`: never auto-repaired; push `engineDbDamaged` once + Settings › System › Engine database.
Details: docs/agents/disk.md

### Checkpoints must never snapshot a home directory or Cody's own state
- `isUncheckpointableRoot()` refuses home, fs roots, agent/data dir (returns null) — a home workspace made a 3.5 GB shadow repo.
- Tests touching agent-dir state MUST set `PI_CODING_AGENT_DIR` to a temp dir BEFORE importing the module (465 leaked repos).
- Exclude dependency/cache dirs and files >20 MB, NOT `build/`, never tracked files; on failure `cody-backoff.json` skips 6 h.
Details: docs/agents/disk.md

### Two kinds of branching — don't confuse them
- Fork = new independent `.jsonl` (`parentSession`); in-session branch = same file, shared `parentId`, via `/api/sessions/[id]/context?leafId=`.
- Fork-from-here is web command `fork_session`, never `fork` (that's `branch`); omp forks only an IDLE chat.
Details: docs/agents/session-runtime.md

### ToolCall field normalization
- Stored `{type:"toolCall", id, name, arguments}` differs from `ToolCallContent` `{toolCallId, toolName, input}`.
- `normalizeToolCalls()` in `lib/normalize.ts` converts — call it in `session-reader.ts` (file load) and streaming handling.
- It also turns a thinking block marked `narration` (text to the person that the provider returned as thinking) into a `text` block, so no reader has a case for it. Code that reads RAW engine frames or session lines goes through `narrationAsText` itself, or it misses about one answer in five.
Details: docs/agents/session-runtime.md

### Event protocol differences vs pi
- omp has no `prompt_done`/`prompt_error`/`compaction_start`/`compaction_end`; completion is `agent_end`, errors are failed RPC responses plus `notice`. Handle or ignore unknown frames.
- `agent_end` rewrite in `rpc-manager.handleFrame` only when `isTerminal !== false` (false = continuation: steer, auto-retry); never simplify.
- 18.22.x emits a non-terminal `agent_end` after EACH failed auto-retry (429 loop), then one terminal end; 18.22 `abort()` also ends a paused run (18.20.1 does not).
- Mount notices are for the model: never a toast (on-demand `load_tools` mounts made them spam); never show message `content`.
Details: docs/agents/session-runtime.md

### Todo reminder: quiet, and never over a question
- omp appends a `<system-reminder>` and emits `todo_reminder`; Cody cannot stop it, so `replyAsksUser` (`lib/reply-question.ts`) aborts the continuation when the agent asked; tie new cues to boundaries.
- `foldSystemReminder` renders a slim row at BOTH `entryToUiMessage` and live `message_end`; `display:false` messages are "Engine note" rows, never bubbles.
Details: docs/agents/turn-flow.md

### Live plan keeper (`lib/plan-keeper/`)
- Small model proposes done tasks; `evidence.ts` decides (quote in log, newer than task). Fails soft. Ticks go via `set_todos` AND `cody-plan/<sessionId>.json`.
- Engine keeps `set_todos` in memory only — `syncEngine` re-applies ticks first each pass; read list fresh, change only status, never reorder.
- Serve lists through `applyPlanOverlay`; keep accepting `blocked` (omp 18.8, old chats still have it).
Details: docs/agents/turn-flow.md

### Approval prompts: inline, and the agent owns the buttons
- ACP turn truly blocks on the card; `permission_resolved` is the single removal path; `get_state.pendingPermissions` is the reload path — adopt in `loadSession` and in `reconcileAgentState` BEFORE busy return.
- ACP questions (`elicitation/create`, a `form` card) use the same two paths: stream replay on attach AND `get_state.pendingUiRequests` (`adoptPendingUiRequests`, same two sites); never rely on the stream alone.
- Render agent's options in its order; `kind` is styling only, `optionId` is identity (two share `allow_always`) — never dedupe/reorder by kind.
- Double-click latch is a ref, not `disabled` state (3 answers measured); read `toolCall` fields defensively.
- omp 18.20 `ask` selects carry the form text before the last title line plus `initialIndex` / `selectionMarker` / `checkedIndices` / `markableCount`; `lib/ask-walk.ts` reads them (ticks come from `checkedIndices`, never guessed). The dock is ONE scroll area with sticky Cancel/Done. The ask is `write xd://ask` on engines that mount it there: test `isAskToolCall` (live) / `askCallInput` (transcript card), never `toolName === "ask"` alone.
- omp 19.1 `ask` is ONE HTML form: a plain top-level `ask` call plus a single `extension_ui_request` `{method:"form", html, timeout?}` (it arrives before `tool_execution_start`). The host replies `{type:"extension_ui_response", id, data:{<name>: string | string[]}}` or `{cancelled:true}` (a cancel ends the agent's turn). `components/AskHtmlForm.tsx` draws it; the parser and omp's acceptance rules are ported in `lib/ask-form*.ts` and proved against recorded engine verdicts (`lib/fixtures/omp-19.1.0-ask-form-cases.json`). On omp 19.1 and earlier a form that omp would refuse is never sent: inline problems, first bad field focused inside the tap; omp 19.2 only flags a broken `required`/`pattern`/`min`/`max` and sends it on, so from 19.2 (`askFormEnforcesRules`) the view shows the flags live and still sends (fixture `omp-19.2.0-ask-form-cases.json`). Engines < 19.1 keep the field-by-field walk. A notification answers a form only when `simpleChoice(form)` holds (one single-pick field); otherwise it says "Open the chat to answer.".
- omp 19.0.0 `ask`: same frames and entries as 18.20 (no `formDialog` in the RPC host, so the walk is unchanged). A steer sent while a dialog is open cancels it ("Ask interrupted by message"); a follow-up does not.
Details: docs/agents/approvals.md

### HomeLabber approvals in the chat (`lib/homelabber-approval.ts`, `components/HomelabberApproval.tsx`, `/api/homelabber`)
- Card shows state/links only; Cody never approves. Pending/denied arrive as errors; `useApprovalCard` draws recognised approvals, others stay red.
- `parseHomelabberApproval`: live `structuredContent` rules; never read `items[].data` (secrets); `uncertain` = inspect, never repeat.
- Past `expiresAt` card says "approval window has closed"; only HomeLabber's `expired` says expired. `useDeadlinePassed`: ONE timer only.
- omp MCP timeout 30 s: `approval_wait` `waitSeconds` 0..28. Other installs MUST set `CODY_HOMELABBER_URL`.
Details: docs/agents/approvals.md

### Long tool calls narrate themselves
- `tool_execution_update` text goes to `RunningToolInfo.statusText`; past ~8 s (`LONG_TOOL_THRESHOLD_MS`) status adds it plus elapsed — else `run_watch` looks hung.
- Trap: elapsed clock = plain sibling span, never inside `StatusTextCrossfade` text (per-second flicker).
- Live tail: the running-tool card shows the newest lines of a long `bash` (and async jobs, `run_on_worker`) from `tool_execution_update`. They live ONLY in `LiveToolOutputStore` (context `LiveToolOutputContext`), never in messages or the transcript cache; the server slims frames (last 8 KB, ≤4/s per call).
- Helpers: omp streams NO tool output for a helper (only `subagent_progress` with `currentTool`/`currentToolArgs`/`currentToolStartMs`), so chips and the dialog show the command + elapsed clock, never a tail.
Details: docs/agents/session-runtime.md

### Composer model + tools controls
- Smart row sends no `set_model` on a new session, so omp resolves `modelRoles.default`; `smartPinnedModel` keeps the label `Smart` while the model matches.
- Live `set_model` waits for a step boundary (`modelSwitchPending`), never mid-stream — on Codex WebSocket it ends the response as an error; `set_thinking_level` is safe any time.
- omp 19.1+ `get_state.configuredThinkingLevel`/`thinkingLevels` are authoritative (`resolveThinkingSelector`, `ThinkingModelMeta.engineLevels`); the remembered-Auto guess and the catalog ladder serve older engines only. 19.1's `get_model_picker`, `resume`, `abort_and_deliver_queue` and `set_model` `role`/`thinkingLevel` are proven but unused (19.0 silently ignores those two fields; an unknown level corrupts 19.1 state, so `switch.ts` validates). No omp RPC changes a helper's model or writes roles (`lib/omp/model-controls.test.mjs`, composer.md).
- Never reintroduce an invisible restriction: Core preset (`--tools read,bash,edit,write`) kills `task`/`todo`/`github`/`web_search`; `lib/tool-preset-preference.ts` resets unacked values.
- `classifyFallbackReason` tests refusal FIRST: a refusal pins the fallback for the rest of the run (only a manual re-pick returns); a quota clears itself at reset.
- Word completion (`predict_word`): `POST /api/agent/[id]` NEVER spawns (`getRpcSession`, not `startRpcSession`) — typing rate; `Unknown command`/`unsupported` disables it silently, other errors back off 30 s.
Details: docs/agents/composer.md

### Running state SSE + reconciliation
- Sidebar uses `/api/agent/running/events` through `openLiveStream` (`lib/live-stream.ts`: reopens after a refusal, watchdog on the 30 s heartbeat); `useAgentSession` also polls `GET /api/agent/[id]` while running — catches missed `agent_end`.
- A sleeping phone/tablet is handled by ONE signal: `usePageWake` (`lib/page-wake.ts`) folds visible/focus/pageshow/online/resume/clock-jump into one debounced event; every live surface refetches or reconnects from it. New live surfaces use `usePageWake`, never a private `visibilitychange`/`focus`/`online` listener.
- Sidebar choices persist per browser (`lib/sidebar-prefs.ts`, `cody:sidebar-*` keys); search text is not stored.
- Monotonic run id: ignore late SSE/reconcile replies from an old run — no stale streaming bubbles.
Details: docs/agents/session-runtime.md

### Sending during a run: one pipeline, an outbox, and no silent drops
- Always send `prompt` with `streamingBehavior` to an existing session; a plain prompt while streaming is acked, then fails AgentBusyError — message vanishes.
- Every send has `clientMessageId` and a ledger; never prune unsettled rows (reads `unknown`, gets resent); Resume/Retry check the ledger first, lookup failure never resends.
- ACP engines (Antigravity, Claude Code, Codex): the browser draws a send's bubble only from a user `message_end`, which no ACP agent sends live. `AcpEngineSession.echoUserMessage` must emit one for every message handed to the agent (idle prompt, steer, `_session/steering`); a mid-turn non-`followUp` `prompt` routes to `steer`, never cancels the turn.
- Outbox (`lib/outbox.ts`): a row always stays visible; settle by `cody_delivery` ID, never text.
- Steers go at once; only follow-ups wait in `heldQueue`; Stop uses `abortRestoringQueue` (plain abort runs every queued message).
- While `pausedOnWork` a follow-up is sent as queued at once; `heldQueue` only holds across a live run.
- Acks are bounded (202 `pending`); steer/follow-up ack timeout never recycles the child; GET routes bound `get_state` (`stale`) because omp serializes RPC commands.
Details: docs/agents/turn-flow.md

### A viewed session stays warm, and a closed one never leaves a deaf stream
- Idle disposal skips sessions with an attached stream (`resetIdleTimer`) — cold child costs ~7 s.
- omp drops the result of a `command &` job once the turn is over and calls the chat finished; closing its engine kills the job. Before Cody ends or restarts an engine on its own account it asks `isRunning()` AND `hasLeftJobs()` (`cody-left-jobs.ts` reports them, wakes the agent when one ends, asks after 12 h).
- Every close is announced (`EngineSession.onClose`); events route sends `retry: 1000` and ends, so the browser reconnects and starts the child — else stuck on "Sent".
- An idle engine on reconnect mostly means the turn ENDED while a phone slept: "Send it again" shows only when `turnWasLost` (`lib/stream-recovery.ts`) finds the turn cut off in the re-read transcript with no engine line explaining it — a wrong one made people send work twice.
Details: docs/agents/session-runtime.md

### Composer-attached panels (`components/ComposerPanels.tsx`)
- Todo plan + subagent roster are pinned ABOVE the input (`ComposerPanels`), not in the scrollable list; collapsible, start collapsed; `TodoList` keeps a non-collapsible default for SSR tests.
- Layout = full-width stacked rows, never fit-content side-by-side — headers stay aligned (`ComposerPanels.test.mjs`).
Details: docs/agents/composer.md

### Native goals (`lib/goal-state.ts`, `components/GoalPanel.tsx`)
- omp owns the goal, Cody mirrors; the `goal` KEY in `get_state` is the capability probe; never write the sessionStorage goal when native works.
- Fold via `adoptGoal`: newest `updatedAt` wins; null `get_state.goal` at `agent_end` must NOT erase a finished card.
- Auto-continue adds `rpc` to `goal.continuationModes` WITHOUT `applyNow` (a restart pauses an active goal).
Details: docs/agents/turn-flow.md

### Side questions: `/btw` (`lib/btw.ts`, `hooks/useSideQuestions.ts`, `hooks/useSideQuestionsBridge.ts`, `components/SidebarSideQuestions.tsx`)
- omp 18.7+ only (older omp: surface hidden); typed `/btw` is intercepted in `ChatInput.handleSend`, never sent as prompt text (it would reach the model literally).
- `btw_delta`/`btw_record` frames never touch run state or the ledger; `btw` is not outbox machinery; `useSideQuestions.applyFrame` runs BEFORE the coalescer.
- History read never spawns a cold chat (`lib/btw-history.ts`).
Details: docs/agents/sidebar-chat.md

### Context figure (top bar) and page freshness
- The context figure prefers the engine's live answer; idle falls back to `derivePersistedContextUsage()`. After a compaction it shows `?` until the engine answers, never the old number.
- Nothing on the chat page may need a reload: a change the open page cannot hear through its own stream needs a re-read trigger (list routes call `announceSessionListChange()`, outside runs reach a chat through `lib/session-run-watch.ts`, `usePageWake` covers sleep). Order concurrent answers with `lib/read-order.ts`.
Details: docs/agents/composer.md, docs/agents/session-runtime.md

### Daily time limit: active time only, one union across devices (`lib/daily-limit/`, `hooks/useDailyLimit.ts`)
- Counts only visible+focused+input in last 60 s; `scroll` is NOT input (agent auto-scroll would count forever). Never blocks a send or run.
- Beats are durations `{activeSeconds, endedSecondsAgo}` on the server clock (`parseBeat` caps 90 s); server keeps a merged interval UNION in `daily-limit.json`, not counters.
- Day = local date in person's zone via `localDayBounds` (searched, not offset-computed, for DST).
- One counter per page: `useDailyLimitTracker()` mounted once in AppShell.
Details: docs/agents/time-and-limits.md

### Token rate: measured from the engine's own numbers, never guessed
- `t/s` = output tokens over measured `duration` (`lib/message-rate.ts`); do NOT read `get_state`'s `tokensPerSecond` — only as fresh as the 15 s poll.
- No badge below `MIN_RATE_OUTPUT_TOKENS` (48) — a 4-token "ok" showed 2.3 t/s on a ~90 t/s model; the `chars / 4` fallback wears `~`.
- `message.timestamp` is request START; measure tool durations from `completedAt`.
Details: docs/agents/usage-monitoring.md

### Distill: summaries that never break with the engine
- One-shot children MUST use `getOneShotAgentDir()` (empty `mcp.json`, symlinked `agent.db`/`config.yml`) — user MCP servers cost 45-58 s per spawn, past the 20 s timeout.
- Trap: overlay keys must be NESTED; flat `memory.backend: off` is ignored (~4,400 omp processes/day). `one-shot.test.mjs` rejects dotted keys.
- Any failure tries the next chain selector, then engine default (no `--model`); original text stays untouched; `DistillQueueOverflowError` is not a failure.
- `unsupported` (ACP engine) is a permanent latch; 401/403 only pauses `AUTH_BACKOFF_MS`. `plain` is in both cache keys; state in data dir, not omp config.
Details: docs/agents/distill.md

### Subagent integration (`lib/subagent-types.ts`, `lib/subagent-history.ts`)
- Subscribe to lifecycle+progress, NEVER "events" (`SUBAGENT_SUBSCRIPTION_LEVEL`) — 5.3 GB in 5 min froze sessions (check `/tmp/omp-rpc-output-*`).
- Roster is run-scoped; never seed it from the parent file's task history (20+ stale chips). `GET /api/sessions/<id>/subagents` is usage-only (`subagentUsage`) and never parses the parent file; the live roster is `get_subagents`, read as soon as the event stream opens.
- Session-file parses (`loadSessionFileCached`, `getSessionEntries`) are append-aware: a grown file parses only its new lines (`extendLoadedSession`); never add a full uncached `loadSessionFile` to a per-switch or per-image route. All three caches share one 512 MB budget (`SESSION_PARSE_CACHE_BYTES`, `lib/session-parse-cache.ts`), and the memoized page parts (`memoizeForHistoryPage`) are charged to it too: a new cache of parsed sessions goes through `loadThroughParseCache`, never its own `Map` capped by entry count. Page routes (`page=1`+`deferMedia`, detail, media) read `loadSessionForHistoryPage`, the pruned parse; a field the page reads from an entry must survive `pruneEntryForHistoryPage`.
- Replay frames are bounded by size (`lib/live-message-frames.ts`): a finished message the session file already holds is dropped from memory and re-read from the file on attach (`readPersistedMessage`); never keep a raw `message_end` frame per run without that budget.
- A page attaches to a live chat from `/state?fast=1` (the wrapper's run phase, no `get_state`) in parallel with the transcript; its stream (`?replay=1`) gets the running helpers (`liveSubagentFrames`) and the run's last finished messages (`liveMessageFrames`, deduped and kept over the transcript landing by lib/attach-replay.ts). Never gate the stream or the helper panel on `get_state`/`get_subagents` again: a busy engine answers them seconds late.
- Transcript route reads only needed bytes (`readSubagentTranscriptPage`), never the whole 14–21 MB file.
- Helper-window tool-result images are deferred like the main chat's: pages carry url blocks to `subagents/[subagentId]/media?offset=&entryId=&index=` (`readSubagentTranscriptImage` reads one line; same `isDeferrableToolResultImage` index). A `blob:sha256:` ref in a helper line is NOT resolved by the page reader.
- Validate ids as safe filename components with realpath confinement, not an AdjectiveNoun regex.
- Helpers hold `shared_browser` through the omp extension (`cody-shared-browser.ts`; omp hands host tools to the main chat only): it opens the PARENT chat's browser (token = the chat's scratch folder), costs a helper with a shell one catalog line and a helper with no `bash`/`eval` nothing. `await tab.screenshot({})` returns a file PATH, not bytes: `Bun.write(file, await tab.screenshot())` writes path text into a `.png`; use `tab.screenshot({path})`. Details: docs/agents/display-preview.md.
- Tier visibility: an expensive helper (`isExpensiveHelper`: heavy-task, deep-task, or `progress.modelRole` default/slow) shows one "Why this tier: …" line on its chip and at the top of its window, parsed from the assignment text Cody already holds (`parseTierReason`, no model call); a stated-nothing assignment shows "no reason given" in a muted warning, and nothing shows until the assignment text has arrived. The Subagents header totals cost per helper kind (`tierCostTotals`, one ellipsised line). Tests: `lib/helper-tier.test.mjs`, `ComposerPanels.test.mjs`.
Details: docs/agents/subagents.md

### Worktrees and project grouping
- `lib/worktree.ts` maps linked worktrees to the main repo `projectRoot`; sessions in removed worktrees map back, not to a phantom row.
- `/api/worktrees` uses `/api/files` root rules; removing a dirty worktree returns `409` `{ dirty: true }` so the UI asks before `force`.
- A new chat first fast-forwards its project's main folder (`lib/fresh-checkout.ts`), only when it is clean, has no commits of its own and no chat works in it; it never fails the start and waits 8 s at most (`CODY_FRESH_CHECKOUT=0`).
Details: docs/agents/projects-and-files.md

### Managed projects sidebar (`lib/project-registry.ts`, `/api/projects`)
- Registry holds canonical `projectRoot`s (`resolveProject`); removing only hides (blocks re-discovery).
- `GET /api/projects` re-authorizes roots via `allowFileRoot()`; the allowlist doesn't survive restarts.
- Order = registration, not activity; prune `cody:expanded-projects` only after first fetch.
Details: docs/agents/projects-and-files.md

### File access allow-list
- `/api/files` is no general browser: roots = session cwds, project roots, `~/omp-cwd-*`, `allowFileRoot()`; `/api/cwd/browse` and `/api/worktrees` call it.
- One rule for every cwd operation: browsable via `/api/cwd/browse` means `/api/cwd/mkdir` may write there (and registers the new folder as a root).
Details: docs/agents/projects-and-files.md

### Session list caching — new sessions must appear immediately
- `invalidateSessionListCache()` MUST also call `invalidateSessionFileListCache()` — the walk cache keys on root mtime, which NTFS subdir writes don't bump.
- A new session has no `.jsonl` for ~5 s; `retainPendingSessions()` keeps its client-side row until the server lists it.
- `scanSessionInfo` rereads a 64 KiB prefix when 4 KiB has no user message — else chats read "(no messages)" and never get named.
Details: docs/agents/chat-ui.md

### Session switching: paint from cache, never wait on the engine
- `loadSession` releases the loading gate on the TRANSCRIPT, never on `/state` — state queues behind a running turn and left sessions blank.
- Revisits paint from `lib/session-transcript-cache.ts`; a switch aborts old requests; a `stale` state without a snapshot never finishes a running turn.
Details: docs/agents/chat-ui.md

### Chat scroll: a follower is pinned to the tail, a reader is pinned to their content
- What folds is planned in `lib/transcript-units.ts`. Text the agent wrote stays outside the "steps" fold when it answers a message sent mid-run, and where a run goes on into the next message its last text stays too; only steps fold.
- Following re-pins the bottom; reading runs NO programmatic scroll — reader pin (`lib/transcript-anchor.ts`) restores by `data-turn-index`/`data-block-index` identity, not DOM node.
- Nothing a reader looks at folds: `readerHoldsTail` keeps the last turn unfolded until the bottom is reached.
- Scroll events never unpin a FOLLOWER (a late clamp stranded one 180px up); smooth scroll honors `prefers-reduced-motion`.
Details: docs/agents/chat-ui.md

### MCP configuration (`lib/omp/mcp-config.ts`, `/api/mcp`, `components/McpConfig.tsx`)
- User secrets never reach browser (`lib/mcp-secrets.ts`): `MCP_SECRET_SENTINEL`; write REFUSES if no stored value backs a sentinel.
- User scope admin-only (`userScopeDenied`): stdio runs in everyone's sessions.
- Enable/disable = user `disabledServers` (`setUserServerDisabled`), not `enabled`; delete must remove entry.
- omp 19 drops a stdio server by COMMAND (`node_repl`, setting `mcp.builtinTransforms`) and can expose servers as eval namespaces (`mcp.evalNamespaces`: no `xd://mcp__…` path); the on-demand `load_tools` result names the eval call.
- omp 19.1 runs rarely-used tools (Cody host tools, `mcp__*`, extension tools) as BASH commands (`<tool> -j '{…}'`, docs `help://<tool>`) while `bash` is active and `tools.commands` is on (renamed from `tools.xdev`; likewise `commandDocs`, `commandInline`, `commandNotices`). Routing is unchanged (`host_tool_call` keeps `toolName`); `lib/tool-command.ts` relabels cards from `details.toolCommands`, never by guessing a first word; `isToolMountNotice` hides the mount notice (`source: "toolCommands"`).
- The minimal local profile's overlay writes BOTH `tools.commands` and `tools.xdev` false on purpose: an engine ignores a key it lacks (measured 19.0.0 and 19.1.0), so a sync writer needs no version gate for a renamed key. `load_tools` words its result by `pi.pi.VERSION`. MCP servers now live in omp's shared daemon (`omp ps` unit `kind: "mcp"`); Cody's Services card ignores them and `/mcp list` is unchanged.
Details: docs/agents/mcp-plugins.md

### Load on demand (heavy MCP servers + desktop control)
- Settings > Extensions > MCP "Load on demand": the server leaves omp's `mcp.json` for Cody's registry `<agent dir>/cody-on-demand-mcp.json` and costs nothing per request; every omp chat gets ONE small tool `load_tools {server, unload?}` (extension `lib/omp/extensions/cody-on-demand-mcp.ts`, desc ~100 tokens) that starts the server and registers its tools as normal `mcp__<server>_<tool>` tools for the rest of THAT chat (session entries `cody-on-demand-mcp`; resume/restart remounts).
- Built-in `computer` (omp desktop control, `computer.enabled`): a per-key launch default keeps it off; `load_tools {computer}` flags the chat (`lib/omp/on-demand-chats.ts`), Cody restarts that chat's engine when idle with a per-chat layer; the user re-sends. Explicit `computer.enabled: true` in config.yml wins (layer dropped, no saving).
- ACP engines: unsupported by design (they read MCP from their own config; no extension). A `computer` load from inside a subagent never reaches the host chat.
Details: docs/agents/mcp-plugins.md

### Plugins and skills
- `/api/plugins` shells out to `omp plugin` (`runOmpCli`), never the Bun-only SDK; `parsePluginId` keeps bare names from omp 18.3.x; marketplace browse is pure-Node.
- `lib/skills-service.ts` scans ONE level deep (else vendored `SKILL.md` listed); toggle edits only `disable-model-invocation`.
- Gate composer skill lookup on `capabilities.skills` — else Claude Code/Codex scan per `/` keystroke.
Details: docs/agents/mcp-plugins.md

### Helper agents (Settings > Models > Helper agents, "Change model" in the helper window)
- Settings > Models > Helper agents (omp only, English-only copy): one row per agent kind (omp's built-ins unpacked from the binary by `lib/omp/agent-roster.ts`, plus `<agent dir>/agents` and the nearest `.omp/agents` of each registered project). A row shows the model it runs on and why (set here / agent file / follows the chat) and edits `task.agentModelOverrides` (surgical, prunes empties) plus the memory limit (`agentCompactionThresholdOverrides`). A role keeps the role's fallback chain; an exact `provider/model` has none (the row warns). NEVER write `model:` into an agent file.
- Reasoning (one dropdown per row): the level is the `:level` suffix of the stored override (`@task:medium`, `provider/model:medium`), the only way omp stores one; Auto writes the bare selector and changes nothing. Offered levels = the resolved model's ladder (`/api/models` `thinkingLevels`, via a role's model); levels above `task.maxEffort` (GET `/api/omp-agents` `maxEffort`) are disabled with a reason because omp does NOT clamp a stored level (it caps only an agent's own `effort`), and a hand-written higher level is flagged. A row with no override that follows the chat, a list, a custom value or a no-reasoning model has nowhere to keep a level: locked with the reason. `:level` on a role keeps its fallback chain. Proof: `lib/omp/helper-reasoning.test.mjs`. "Change model" still writes a bare selector (drops the level to Auto).
- Roster rules from omp's own discovery: precedence project `.omp/agents` > user dir > extension/plugin > bundled; Claude's own agents folder (other tools' convention, not this repo's) is NOT read for task agents; files need `name` + `description`; plain `model: @slow` is invalid YAML (the file is skipped; real files quote it). Agents are rediscovered every spawn, so edits apply to helpers started after saving.
- "Change model" (`SubagentModelSwitch`, omp chats only): no RPC changes a running helper's model, so `lib/omp/agent-switch.ts` does cancel_subagent, then a steer `prompt` (the note tells the main agent to start the job again), then a `helper_switched` chat line (calm style, not the red crash row). The restart's model comes from the setting (checkbox on) or, with the checkbox off, a 30-minute one-shot entry in `<scratch>/cody-agent-switch.json` read by `cody-agent-switch.ts` on `before_subagent_spawn` (omp 18.19+; chats launched before this release do not load it, so use the setting there). The extension registers NO `tool_call`/`tool_result` handlers (they would disable speculative launch).
- Limits: the one-shot keeps the original role's fallback chain; with several helpers of one kind starting at once the first gets it; a helper already finished answers `already_finished`.
Details: docs/agents/subagents.md

### Update notifications (`/api/omp-update`, `/api/app-update`)
- No in-app self-updating: only notifications plus copyable terminal commands (`SystemUpdates.tsx`).
- `/api/app-update`: `/.dockerenv` → `nphil/Cody` release, else npm `@nphil/cody` (bun/npm via `detectInstallMethod`).
Details: docs/agents/mcp-plugins.md

### Usage-aware routing: one registry, blackouts, role binding (`lib/routing/`)
- Per usage poll: observe → remember → bind roles → bind agents; WRITING is opt-in (`autoBindEnabled()`, `CODY_ROUTE_AUTOBIND=1`) so an update never rewrites user roles.
- `lib/usage/availability.ts` is the single verdict (unknown is usable); `quota-tiers.ts` says which windows bind which model — use `isAccountWideWindow`, never `!window.tier`.
- Blackouts persist in `cody-route-memory.json`, provider's reset = expiry (prepaid `credits` has none); a failed read never lifts one.
- A usage reading carries its own age (`lib/usage/reading-age.ts`): omp re-serves a login's last saved report when its live fetch fails (Claude's usage endpoint 429s bursts), so every bound counts from the report's own `fetchedAt` (`UsageAccount.measuredAt`), never from Cody's read time. After 30 minutes an account is `outdated`: ring dimmed, "out of date · measured 5 days ago", no number when no window is left; a login's numbers never go back in time.
- A credential block (`applyCredentialBlocks`) outranks a usage percentage: an account at 4% used was blocked for 5 hours. What a block refuses is read ONLY through `lib/usage/block-scope.ts`: a `service-tier:` block is a refused Fast request, never a rate limit.
- The plan name (`UsageAccount.planType`) is `metadata.subscriptionPlan` (omp 19) else `metadata.planType`; omp 19's policy `state`/`scopedExhausted` only restate account-wide windows, so routing keeps reading `windows`.
- Subagents resolve via `@alias` roles (`agent-roles.ts`); a concrete model pin has no fallback chain.
- Quota calibration history (`lib/usage/quota-history.ts`, no UI): appended only from the engine's own read in `loadUsageSnapshot` (never a test loader seam, never a carried-over or out-of-date account), only when newer AND changed; pruned hourly in housekeeping (90 days, 4 MB, append stops at 8 MB). `calibrateQuota` returns `not-enough-data` with a reason, never a guess. Details: docs/agents/usage-monitoring.md.
Details: docs/agents/routing.md

### Claude API credits as the backup behind the Claude plans
- One extra provider PER KEY (`anthropic-api`, `-2`, …) that omp's chain walks to; a shared pool fails (omp rotates only on quota-like errors). omp only.
- omp ignores an `anthropic` API key while a plan is signed in; never list `anthropic-api*` as Providers rows; models.yml twins need `auth: none`.
- Chain rewrite is launch-only via `withClaudeCreditsOverlay`; config.yml and presets are never edited; Local-only comes last.
- `credits-cover.ts`: routing never jumps past a covered plan model until every saved key is itself blocked.
Details: docs/agents/routing.md

### Model orchestration: roles, plans, chains, resets
- Roles come from the engine (`getOmpModelRoleIds()`, `planRoleNames()`), never a frozen list — else `widget` leaks to old engines.
- One roster (`lib/model-plan/roster.ts`) = omp's `get_available_models`, already filtered by `enabledModels`; no second Cody filter.
- Config is read at spawn: plan apply and resets call `restartIdleRpcSessions()`; resets delete only Cody's overrides.
- Trap: `patchSettingsSection` must spread the SECTION, not the whole settings object (junk keys in config.yml).
Details: docs/agents/models.md

### Model presets: per-conversation role overlays, researched on the web (`lib/model-presets/`)
- Per conversation, never global: an omp config layer in `PI_CONFIG_FILES` at spawn, never `config.yml`; applied ONLY by direct pick.
- Research runs a sandboxed omp child: `web_search` only, EMPTY `mcp.json` (`--tools` alone doesn't stop user MCP) — untrusted web content must not reach file tools.
- Trap: the server import graph cannot use `@/` aliases — the server won't boot while tests pass.
Details: docs/agents/models.md

### Auth and model config
- Credentials live in omp's `agent.db`; Cody touches them only via `bin/cody-omp-credentials.mjs` (plus one read-only SELECT in `lib/openrouter/key.ts`).
- API-key status endpoints must never return the raw key.
- Gate new models.yml kinds/apis/tokenizers by engine version (`lib/model-kinds.ts`) — one future value in a closed enum (runner `api`, `tokenizer`) makes omp drop the WHOLE file.
Details: docs/agents/models.md

### RPC transport limit — the utility process MUST negotiate v2
- omp caps a frame at 1 MiB; v1 fails oversized replies, v2 chunks. `get_available_models` hit 1,058,841 bytes — `/api/models` failed.
- `startProcess` and `runIsolatedUtilityCommand` (`lib/omp/rpc-utility.ts`) must negotiate v2; never send it to engines not advertising v2 (pi).
Details: docs/agents/session-runtime.md

### Model curation (`enabledModels`) — omp filters, Cody does not
- omp applies the `enabledModels` globs in `get_available_models`; Cody MUST NOT add a second filter.
- Trap: a curated read can't see what it hides, so only the curation panel fetches `/api/models?catalog=full` (`enabledModels: []` overlay).
- Never write `config.yml` for that; `--models` doesn't work.
Details: docs/agents/models.md

### Brand marks (`components/ProviderIcon.tsx`, `lib/provider-brand.ts`)
- Marks are vendored path data, never hotlinked — the picker must render offline.
- Trap: models.dev returns 200 with a sparkle placeholder for unknown providers — eyeball each mark; keep the source viewBox, never rescale by hand.
- `ProviderIcon` = provider, `ModelIcon` = VENDOR (`modelBrand()`); a gateway is not a vendor.
Details: docs/agents/models.md

### Tables and prices in chat text (`components/MarkdownBody.tsx`, `lib/markdown-math.ts`)
- A table that does not fit scrolls in its own box, never squeezed: each cell's least width comes from its text. Use `useMoreSideways` for any new sideways scroller.
- Single dollars are math only by Pandoc's rule; `\(…\)` becomes double dollars, which always are.
Details: docs/agents/chat-ui.md

### Completion sound
- `hooks/useAudio.ts` stores the toggle in `localStorage` and reuses one `AudioContext`.
- Audio needs a user gesture: `ChatInput` calls the unlock hook from interactive controls; `ChatWindow` plays the tone from `onAgentEnd`.
Details: docs/agents/chat-ui.md

## omp Session File Format (v3)
- `~/.omp/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`; line 1 is a 256-byte title slot (old pi files lack it); tolerate unknown entry types.
- `model_usage` is billing, not messages: head is NOT the last entry — use `resolveSessionLeafId`; sum with `aggregateModelUsage`.
- Never render `preserveData` (up to 24 MB on one line); `entryIds[]` in `SessionContext` parallels `messages[]`.
Details: docs/agents/session-format.md

## Design Tokens & UI Kit (`app/globals.css`, `components/ui/`)
- Consume the CSS variables (`--bg`, `--text`, `--accent`, `--radius-card`, `--safe-*`); never hardcode colors — pairs are WCAG AA-verified.
- Use `components/ui/` primitives and `lucide-react` icons; never add inline SVGs.
Details: docs/agents/ui-kit.md

### One dropdown, and a placeholder is not a choice
- `components/ui/Select.tsx` is the only dropdown; zero native `<select>` — a new one is a regression (browser-painted, ignores theme).
- `placeholder` is NOT selectable: an "All/default/unset" row must be a real `{ value: "", label }` option; keep `|| undefined` transforms (else `""` lands in `models.yml`).
Details: docs/agents/ui-kit.md

### Standalone immersion and the safe-area variables
- Edges pad via `--safe-*` vars, never `env()` at call sites; a padded parent owns the inset; only the composer adds the bottom one.
- `theme-color` is `--bg-panel` (`preview.surface` in `lib/theme-catalog.ts`), not `--bg`; `theme-catalog.test.mjs` fails on drift.
- iOS `black-translucent` glyphs are ALWAYS white: key off the theme's mode, never `prefers-color-scheme`; top-bar `background` stays in the stylesheet, not inline.
- `html, body` stay `overflow: hidden` — iOS rubber-band isn't stopped by `overscroll-behavior`.
Details: docs/agents/ui-kit.md

### Phone composer: one row, nothing wraps
- Below 640px the row is `nowrap`; every fixed control is 38px `flex-shrink: 0` (Send 62px with its ▾ zone); only the model selector shrinks and ellipsises.
- `phoneBudget()` (`lib/scheduled/ui.ts`): a new control needs the budget redone first — at 360px with agent-mode the name has 7px left.
- State dots sit inside existing boxes; ChatInput's 16px sides ARE the gutter — docks add none.
Details: docs/agents/ui-kit.md

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
