# Cody architecture: start here

This is the one document that explains how Cody works as a whole, for a reader (human or LLM) who has never seen the repository. It is a map with explanations; the detail, the rules and the reasons behind them are in `AGENTS.md` (a compact per-area map that loads into every agent chat) and in `docs/agents/<topic>.md` (the full text per area). Each section below names the files and the detail document to open next. A test (`lib/docs-drift.test.mjs`) fails when a path cited here stops existing, so the citations stay honest; whether the prose is still true is on whoever changes the code (see [How to work on Cody](#12-how-to-work-on-cody)).

Contents: 1 What Cody is · 2 Runtime topology · 3 The engine seam · 4 Life of a message · 5 Sessions and storage · 6 Tools given to agents · 7 Models · 8 Automation and safety nets · 9 Settings, accounts, display, hardware, statistics · 10 Frontend map · 11 Invariants · 12 How to work on Cody · 13 Where to read next

## 1. What Cody is

Cody is a self-hosted web workspace for coding agents: a browser UI (chat, files, git, terminals, tasks, settings, a live preview of what the agent builds) over an **engine** it does not contain. An engine is an installed coding-agent program. Cody starts it as a child process, speaks its protocol, and turns what it says into one event stream the UI draws. The engines:

| Engine | Id | How Cody talks to it | Scope |
| --- | --- | --- | --- |
| oh-my-pi (omp) | `omp` | `omp --mode rpc-ui`, NDJSON over stdio ("rpc-ui") | founding engine, every feature |
| Pi | `pi` | Pi's own rpc dialect, same transport code as omp | experimental, fewer features |
| Claude Code | `claude` | Agent Client Protocol (ACP) through the `claude-agent-acp` adapter | per-chat, can also be app-wide |
| Codex | `codex` | ACP through the `codex-acp` adapter | per-chat, can also be app-wide |
| Antigravity | `antigravity` | ACP, `agy acp` | per-chat only, interactive-only (Google's terms; see section 8) |

One engine is the **app-wide engine** (a persisted choice in `cody-engine.json`, else `CODY_HARNESS`, else omp). Claude Code, Codex and Antigravity can additionally run **single chats** beside it ("per-chat engines"), and a chat can **move to another engine in place** (threads, section 5). Credentials, models and sessions of omp stay omp's: Cody never reads or writes omp's `agent.db` in-process.

**Who uses it.** One owner or a few people on a trusted network; accounts are app-level identities (section 9), not operating-system users. Cody is meant to be **shared software**: a stranger must be able to install it with an empty data directory and reach a working first chat, so nothing may assume the author's hosts, paths or providers (section 11).

**Deployment shapes.**
- **Container image** (the supported, primary way and the only release channel): `docker/Dockerfile`, `docker/entrypoint.sh`, `docker/compose.yml`, `docker/unraid-template.xml`. The image ships Cody only; engines install from the UI into a persistent tools prefix under the data volume and update independently. Two mounts matter: the data volume (accounts, engines, settings, sessions) and the workspace volume (the user's repositories). The image carries `bin/`, `lib/`, `scripts/`, `public/`, the built `.next/`, `node_modules/`, `package.json`, `next.config.ts` and a Bun binary (the memory worker and some omp helpers run under Bun). Not shipped as source: `app/`, `components/`, `hooks/` (they are compiled into `.next`).
- **From a checkout** (`npm run dev`, port 30178; `npm start`, port 30177). Cody is not published to npm.
- **Windows desktop** (`desktop/`, `docs/windows.md`): a Tauri shell over WebView2 showing the same UI, with the server inside a dedicated WSL2 distro flattened from the image. Android helper material is in `android/` and `docs/android.md`.
- **Worker containers** (`docker/worker/`, `docs/unraid.md`): the same image started as an ssh target for `run_on_worker` (section 6).

**Main directories.**

| Path | What lives there |
| --- | --- |
| `app/` | Next.js App Router: `page.tsx`, `layout.tsx`, `login/`, `statistics/`, `display/`, `dev/` pages and `app/api/**/route.ts` (about 160 routes, listed in `docs/api.md`) |
| `components/`, `hooks/` | React UI and its hooks (section 10); `components/ui/` is the UI kit |
| `lib/` | all server and shared logic; subfolders per system (`harness/`, `omp/`, `auth/`, `threads/`, `scheduled/`, `run-recovery/`, `routing/`, `usage/`, `workers/`, `display/`, `devices/`, `disk/`, `memory/`, ...); `docs/agents/file-map.md` names every entry |
| `bin/` | the custom server `cody-server.js`, the launcher `cody.js`, stdio MCP bridges, separate-process helpers |
| `proxy.ts`, `instrumentation.ts` | Next perimeter (auth redirect) and boot hook |
| `docs/` | `docs/api.md` (HTTP contract), `docs/agents/` (per-area rules), the release, Windows and Unraid guides, hardware and design notes |
| `docker/`, `desktop/`, `android/`, `.github/workflows/`, `.gitea/workflows/` | packaging and CI |
| `scripts/` | `test.mjs` (test runner), `engine-bringup.mjs`, `engine-turn-check.mjs`, `settings-audit.mjs`, `mock-model-server.mjs` |

Product principles and the licence/attribution contract are in `DESIGN.md`. User-facing description is `README.md`.

## 2. Runtime topology

```mermaid
flowchart LR
  B[Browser<br/>React UI] -- "HTTP, SSE, WebSocket" --> S
  subgraph S[Node process: bin/cody-server.js]
    N[Next.js routes<br/>app/api/**]
    G["globalThis registries<br/>sessions, stores, timers"]
    N --- G
  end
  S -- "NDJSON stdio" --> O[omp child<br/>--mode rpc-ui<br/>one per active chat]
  S -- "NDJSON stdio" --> P[pi child]
  S -- "ACP JSON-RPC stdio" --> A["ACP engine child<br/>claude-agent-acp / codex-acp / agy acp"]
  A -- "MCP stdio" --> M["bridges<br/>bin/cody-display-mcp.js<br/>bin/cody-extras-mcp.js"]
  M -- "HTTP + capability token<br/>/api/internal/*" --> S
  S -- stdio --> W["memory worker (Bun)<br/>lib/memory/worker.mjs"]
  S -- "spawn, one-shot" --> H["helpers<br/>bin/cody-engine-db.mjs<br/>bin/cody-omp-credentials.mjs<br/>bin/cody-disk-usage.mjs"]
  S -- ssh --> R["worker machines<br/>(run_on_worker, meters)"]
  O -- "extensions loaded by omp" --> S
```

**The server.** `bin/cody-server.js` is a plain CommonJS Node program (not Next's own server) so it can also handle three WebSocket upgrades on the same port and origin: terminals (`/api/terminals/<id>/socket`), the display stream (`/api/display/socket`) and the hardware bridge (`/api/devices/socket`). It loads Next, then loads server modules from `lib/` **through jiti** (a TypeScript loader without path aliases). It mints the per-boot secret used for internal capability tokens (`CODY_INTERNAL_DISPLAY_SECRET`), starts the long-running background jobs after listening (engine housekeeping, quota watch, memory watch, scheduled-message sender, run recovery) and stops them on SIGINT/SIGTERM. `instrumentation.ts` runs at Next boot: HTTP dispatcher setup and a warm-up of the active engine's shared utility process. `proxy.ts` is the auth perimeter (section 9). `bin/cody.js` is the launcher; `bin/cody-options.js` is the CommonJS twin of `lib/env.ts`.

**Next routes** under `app/api/` are thin: they authenticate, resolve which session/engine, and call into `lib/`. Almost all behaviour is in `lib/`.

**Engine child processes.** One child per *active chat* (not per app). The session registry is `globalThis.__ompSessions` in `lib/rpc-manager.ts` (the name is historical; it holds every engine's sessions, keyed by session id). `startRpcSession()` in that file creates the right kind of session for the chat's engine:
- omp and pi: `lib/omp/rpc-process.ts` (`RpcProcess`) spawns the binary and runs the NDJSON protocol (v2 chunked frames negotiated when the engine advertises it). The wrapper class is `AgentSessionWrapper` (same file).
- ACP engines: `lib/harness/acp-session.ts` (`AcpEngineSession`) runs a long-lived stdio JSON-RPC server per chat, one `session/new` and a `session/prompt` per turn, and translates ACP updates into the omp event vocabulary (`lib/harness/acp-translate.ts`).
Both implement the engine-neutral `EngineSession` interface in `lib/harness/types.ts`.

**Utility processes.** Things that need an engine but not a chat (model lists, settings schema, one-shot summaries) use a shared sessionless omp process (`lib/omp/rpc-utility.ts`) or an isolated one-shot with an empty MCP config (`lib/omp/isolated-agent-dir.ts`), so a user's MCP servers do not slow every helper job.

**Helper processes.**
- MCP bridges for ACP engines: `bin/cody-display-mcp.js` (the whole tool set, section 6) and `bin/cody-extras-mcp.js` (`load_tools`, `skill`). They hold no secrets; they call back into the server over `/api/internal/*` with a per-session capability token.
- Memory worker `lib/memory/worker.mjs`: a Bun child that opens omp's memory store (section 6).
- Engine database checker `bin/cody-engine-db.mjs` (section 8), credential helpers `bin/cody-omp-credentials.mjs`, `bin/cody-omp-auth-api.mjs`, `bin/cody-omp-claude-credits.mjs`, `bin/cody-omp-unblock.mjs`, `bin/cody-omp-reset-credits.mjs`, `bin/cody-omp-reset-cli.mjs`: Bun programs that use omp's own `AuthStorage` so Cody never opens `agent.db` itself. `bin/cody-pi-login.mjs` does the same for Pi. `bin/cody-disk-usage.mjs` runs the disk scan out of process. `bin/cody-session-tail.js` powers the first terminal of a workspace.
- Machines and workers over ssh (`lib/machines/`, `lib/workers/`): CPU/memory meters and `run_on_worker` jobs.

**State on `globalThis`.** Next hot-reloads modules in dev and may load a module twice in different bundles, so every singleton (session registry, schedulers, caches, guards) lives on `globalThis` under a `__cody...` or `__omp...` key (for example `__codyRunRecovery`, `__codyBurnGuard`, `__codyScheduledSender`, `__codyChatMessages`, `__codyPerChatEngines`, `__codyDisplayBus`, `__codyWorkerScheduler`). A module-level `Map` would be duplicated and split state. When you add a singleton, follow that pattern.

Detail: `docs/agents/session-runtime.md`, `docs/agents/core.md`.

## 3. The engine seam (`lib/harness/`)

Everything engine-specific sits behind `HarnessAdapter` (`lib/harness/types.ts`), registered in `lib/harness/index.ts` (`omp.ts`, `pi.ts`, `claude.ts`, `codex.ts`, `antigravity.ts`). An adapter declares identity, capability flags, how to find/install/version-check the binary, the settings schema it supports, provider sign-in, usage and (for non-rpc engines) a `createSession` factory.

```mermaid
flowchart TB
  UI["UI, routes, engine-neutral lib/"] --> IDX["@/lib/harness (index.ts)"]
  IDX --> AD["HarnessAdapter<br/>omp / pi / claude / codex / antigravity"]
  AD -- "rpcUi spec" --> RPC["RpcProcess<br/>lib/omp/rpc-process.ts"]
  AD -- "createSession" --> ACP["AcpEngineSession<br/>lib/harness/acp-session.ts<br/>AcpEngineSpec = data"]
  RPC --> E1[omp / pi binary]
  ACP --> E2[claude-agent-acp / codex-acp / agy]
  UI -. "never imports" .-> OMPLIB["lib/omp/*"]
```

**Transports.** Two shapes are live. *rpc-ui* (omp, pi): the engine speaks Cody's native vocabulary. *ACP* (Claude Code, Codex, Antigravity): `AcpEngineSpec` (in `acp-session.ts`) is a data description of one engine (binary, argv, env, which optional features it supports); the session class is shared. ACP is the only transport with a real approval channel (`session/request_permission`), so an ACP turn can stop and ask.

**App-wide versus per-chat.** `getHarness()` is the active app-wide engine. `engineForSession(id)` (`lib/harness/session-engine.ts`) is the engine of one chat: its row in the engine-session index, else exactly `getHarness()`. Any per-session path must use `engineForSession`, never `getHarness()`. `perChatEngines()` is empty when no per-chat engine is installed or `CODY_SECONDARY_ENGINES=0`: zero cost for engines nobody installed. `appWide: false` (Antigravity) engines are refused as the app-wide choice; the app-wide picker offers omp and pi plus the currently active one (`appWideChoices`).

**Capability flags versus route guards.** `HarnessCapabilities` flags (`models`, `skills`, `plugins`, `mcp`, `nativeSettings`, `chatExtras`, `fastMode`, `advisor`, `subagents`, `providerLogin`, ...) only decide what the UI shows. They are not a security boundary: the **route** is. A route that serves omp-only data must call `lib/engine-guard.ts` (`requireEngine`) or an adapter method, or refuse `400 unsupported`; otherwise omp's data is served as another engine's. Which models a session can pick is reported as data (`catalogSource: "global" | "session"` from `/api/models`, `availableModels` in an ACP session's `get_state`), never as a flag.

**What is engine-neutral.** Session registry and wrapper, the event vocabulary, the outbox and delivery ledger, threads, scheduled messages, chat-to-chat messages, run recovery, notifications, statistics, the display surface, the device bridge, workers, accounts. `lib/architecture.test.mjs` fails CI when engine-neutral code imports `lib/omp/*` instead of going through `@/lib/harness`, or when an adapter is imported outside `lib/harness`. Cody never imports `@oh-my-pi/*` or `@earendil-works/*` (Bun-only packages): live work goes through the installed binary, plus a few separate Bun processes that load omp's own modules.

**Where Cody's own state lives.** Always in the instance data directory `getAgentDir()` (`lib/omp/paths.ts`; `PI_CODING_AGENT_DIR`, default `~/.omp/agent`) and never inside an adapter's own directory, so it survives engine switches. Browser keys that name an engine's things (`cody:composer-models`, ...) are scoped with `engineScopedKey()` (`lib/storage-keys.ts`).

**Install and version.** Claude Code and Codex are an ACP adapter package plus a CLI; Cody installs and version-checks both (`engineOwnVersion()` shows the CLI's). `verifiedVersion` (`lib/harness/omp.ts`) is the newest omp audited end to end (section 12).

Detail: `docs/agents/engines.md` (long; rules per engine), `docs/harnesses.md` (the adapter contract and a new-engine checklist; written earlier and partly out of date, so check it against `lib/harness/types.ts`).

## 4. Life of a message

```mermaid
sequenceDiagram
  participant U as Composer (ChatInput)
  participant H as useAgentSession
  participant R as POST /api/agent/[id]
  participant W as session wrapper (rpc-manager / acp-session)
  participant E as engine child
  participant V as GET /api/agent/[id]/events (SSE)
  U->>H: Enter
  H->>H: outbox row (sending), clear composer
  H->>R: command + clientMessageId (+ streamingBehavior)
  R->>R: guards: moved? disk gate, time zone, checkpoint
  R->>W: startRpcSession if no live session, then send
  W->>W: ledger row queued/started
  W->>E: prompt (or steer / follow_up)
  R-->>H: ack {delivery, clientMessageId} or 202 pending
  E-->>W: event frames (message_update, tool_execution_*, agent_end)
  W-->>V: onFrame, cody_delivery frames
  V-->>H: SSE data frames
  H->>H: reduce into transcript, settle outbox by id
```

0. **A new chat** goes through `POST /api/agent/new` (`app/api/agent/new/route.ts`) instead of step 2: the same disk gate, then the project's folder is brought up to date when that is safe (`lib/fresh-checkout.ts`), then the snapshot, the engine and the first message.
1. **Composer.** `components/ChatInput.tsx` collects text, images and attachments. `hooks/useAgentSession.ts` (very large: it owns the whole live chat state of the open session) puts the message in the client outbox (`lib/outbox.ts`, per-session `sessionStorage`) and clears the box at once. Each row moves `sending`, `queued`/`started`, `delivered` or `failed` (with Retry and Edit). Every send carries a `clientMessageId`.
2. **Route.** `POST /api/agent/[id]` (`app/api/agent/[id]/route.ts`): parses the command (bounded body), answers `409 session_moved` when the id belongs to an earlier segment of a thread, handles `switchTo` (section 5), resolves the sender's time zone, applies the **disk gate** (`507 disk_full` for commands that start new work; stop and steer are never gated), takes a workspace checkpoint before a prompt, then either hands the command to the live session or starts one (`startRpcSession`). The route waits a bounded time for the engine's ack and otherwise answers `202 pending` while the command stays in flight (`sendWithAckBound`).
3. **Session wrapper.** `AgentSessionWrapper` (omp/pi, `lib/rpc-manager.ts`) or `AcpEngineSession` (ACP) sends the command, keeps the **delivery ledger** (`clientMessageId` to status, settled rows age out after an hour; a row the engine has not finished with is never pruned, otherwise it would read `unknown` and be sent twice), and emits frames.
4. **Frames to the browser.** The wrapper's `onFrame` listeners feed `GET /api/agent/[id]/events` (`app/api/agent/[id]/events/route.ts`), a Server-Sent Events stream: first a `connected` frame, `retry: 1000`, a heartbeat, then `message_update`, `message_end`, `tool_execution_*`, `agent_start`/`agent_end`, `cody_delivery` (status by id), `permission_*`, `notice` and more. `?replay=1` makes a page that attaches mid-run first receive the finished messages of the current run (`replayed: true`, `lib/live-message-frames.ts`, `lib/attach-replay.ts`). The sidebar's running state is a separate stream, `GET /api/agent/running/events`, consumed through `lib/live-stream.ts`.
5. **Browser reduction.** `useAgentSession` reduces frames into the transcript (`components/ChatWindow.tsx` renders it with `components/MessageView.tsx`). The outbox row settles by delivery id, never by matching text.
6. **Steer versus follow-up.** To an existing session the client always sends `prompt` with `streamingBehavior` (`steer` or `followUp`, from a preference). The engine decides whether to start a run (idle) or queue the message (running); a plain prompt during a run would be acked and then fail with a busy error and vanish. Steers go in at once; follow-ups wait in the engine's queue. On ACP engines no agent emits a live user message, so `echoUserMessage` in `acp-session.ts` emits one for every message handed to the agent.
7. **Stop.** The composer's stop sends `abort` through the queue-restoring path (`abortRestoringQueue`), so queued follow-ups return to the composer instead of running. An omp run paused on background work ends with a terminal `agent_end`.
8. **Reconnect and wake.** A viewed session stays warm (idle disposal skips sessions with an attached stream), and so does one whose agent left a job running. A sleeping phone is handled by one signal, `usePageWake` (`hooks/usePageWake.ts`, `lib/page-wake.ts`): visibility, focus, online and clock-jump events fold into one debounced event and every live surface refetches or reconnects from it. While running, the hook also polls `GET /api/agent/[id]`, catching a missed `agent_end`. On resume, unfinished outbox entries first ask the ledger (`GET /api/agent/<id>?clientMessageId=`) and only unknown ones are retried; a failed lookup never causes a blind resend. Switching sessions paints from `lib/session-transcript-cache.ts` and never waits on the engine.

Frames, ledger and outbox rules are in `docs/agents/turn-flow.md`; event differences from pi in `docs/agents/session-runtime.md`; the UI side in `docs/agents/chat-ui.md` and `docs/agents/composer.md`.

## 5. Sessions and storage

**omp sessions.** omp owns its transcripts: `<agent dir>/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`. Line 1 is a 256-byte title slot (old Pi files lack it); the entries form a tree (`id`, `parentId`) so one file holds branches. Cody reads them in pure Node (`lib/session-reader.ts`, `lib/omp/session-files.ts`, `lib/session-parse-cache.ts`) without a child process, and tolerates unknown entry types. Direct writes are narrow (rename, archive, delete, branch-parent upkeep) and a live process owns its file. Two kinds of branching: a *fork* is a new independent file (`parentSession`); an in-session *branch* shares the file (`/api/sessions/[id]/context?leafId=`). Format: `docs/agents/session-format.md`.

**Engine-owned chats.** Claude Code, Codex and Antigravity keep their transcripts themselves. Cody keeps an **index row** per chat in `cody-engine-sessions.json` (`lib/harness/engine-sessions.ts`: id, engine, cwd, title, `updatedAt`). An ACP engine's live history is in memory in `AcpEngineSession`. Antigravity replays its whole history when a session is loaded (`replaysHistory`), so Cody collects that as history (`lib/harness/acp-replay.ts`, never as a run) and saves it in `cody-engine-transcripts/` (`lib/harness/engine-transcript-cache.ts`, 8 MiB cap, 30-day prune); `readEngineMessages(id, { coldStart: true })` starts an ended chat to read it. Claude Code and Codex chats have no saved copy once they stop. Export of an engine chat is Markdown (`lib/engine-markdown.ts`, `app/api/sessions/[id]/export/route.ts`).

**Threads (in-place engine switching).** A chat can move to another engine without leaving its window (`lib/threads/`, `docs/agents/threads.md`). A thread is a chain of *segments*, each a real session, stored in `cody-threads.json` (`lib/threads/store.ts`); thread id is the first segment's id, the sidebar row is the current (last) segment and earlier ids sit in `standsInFor`. The server composes one transcript with a divider row per move. The model menu of an open chat lists other engines' models; only the person's Send performs the move: `POST /api/agent/[id]` with `switchTo` runs `lib/threads/switch.ts`, which writes a `pending` note first, starts or resumes the target session, attaches the conversation (`lib/handoff/`, 60k character cap; the handoff file is `cody-handoffs/<id>.md`), applies the model, sends, then commits. A crash or failed commit is repaired by `settlePendingSwitches` (housekeeping, session list, next switch). A send to an old id answers `409 session_moved`. Scheduled and chat-to-chat messages resolve the thread's **current** segment when delivered, so the interactive-only rule follows a switch.

**The agent data directory.** Everything Cody owns sits beside the engine's files, named `cody-*`. Owner module and cleanup (all pruning is inside Cody; there is no host cron):

| File or folder | Holds | Owner module | Bounded by |
| --- | --- | --- | --- |
| `cody-accounts/` | accounts, session secret, tokens | `lib/auth/users.ts` | small |
| session owners sidecar | session id to account | `lib/auth/session-owners.ts` | follows chats |
| `cody-engine.json` | persisted app-wide engine | `lib/harness/state.ts` | one value |
| `cody-engine-sessions.json` | engine-chat index | `lib/harness/engine-sessions.ts` | rows removed on delete |
| `cody-engine-transcripts/` | saved Antigravity history | `lib/harness/engine-transcript-cache.ts` | housekeeping, 30 days |
| `cody-threads.json` | thread chains | `lib/threads/store.ts` | housekeeping `threads` job |
| `cody-handoffs/` | handoff transcripts | `lib/handoff/store.ts` | housekeeping, 14 days |
| `cody-acp-trace/` | ACP frame-shape traces | `lib/harness/acp-trace.ts` | housekeeping, 3 days |
| `cody-scheduled.json` | scheduled messages | `lib/scheduled/store.ts` | sent items removed |
| `cody-run-journal.json` | runs in flight, and cut-off chats that still have to be told | `lib/run-recovery/journal.ts` | entries cleared; 1 day, 3 days |
| `cody-server-life.json` | when the server was last alive and how it ended | `lib/run-recovery/server-life.ts` | one record |
| `cody-waiting-messages/` | copies of messages a chat has not read yet | `lib/run-recovery/waiting-messages.ts` | removed when read; housekeeping, 3 days |
| `cody-plan/` | plan-keeper ticks per chat | `lib/plan-keeper/config.ts`, `lib/rpc-manager.ts` | follows chats |
| `cody-checkpoints/` | pre-prompt undo snapshots | `lib/checkpoints.ts` | janitor (`lib/disk/janitor.ts`) |
| `cody-scratch.json`, `cody-scratch/`, `cody-data-scratch/` | per-chat scratch bookkeeping and folders | `lib/disk/scratch.ts` | janitor, chat delete |
| `cody-janitor-report.json`, `cody-disk.json` | janitor result and settings | `lib/disk/janitor.ts`, `lib/disk/settings.ts` | one record |
| `cody-statistics/` | derived usage index and job logs | `lib/statistics/` | monthly log retention (housekeeping) |
| `cody-quota-history.json` | quota calibration history | `lib/usage/quota-history.ts` | hourly prune, 90 days, 4 MB |
| `cody-route-memory.json` | routing blackouts | `lib/routing/route-memory.ts` | expiry = reset time |
| `cody-provider-keys.json` | per-engine provider API keys | `lib/harness/provider-keys.ts` | one per provider |
| `cody-account-order.json` | which signed-in account is Primary, Secondary, … | `lib/harness/account-order.ts` | 20 accounts per provider |
| `cody-archive.json` | folders moved to the archive disk, with their old and new place | `bin/cody-archive.mjs`, `lib/disk/archive.ts` | one row per folder |
| `cody-model-*.json`, `cody-price-fill.json`, `cody-claude-credits.json`, `cody-settings-seen.json`, `cody-*-models.json` | model visibility, presets, research runs, price backfill, Claude API-key backup, "new" ledgers, cached per-chat model lists | `lib/model-visibility.ts`, `lib/model-presets/`, `lib/model-price-fill.ts`, `lib/omp/claude-credits-store.ts`, `lib/harness/` adapters | small, one record each |
| `cody-on-demand-mcp.json`, `cody-on-demand-chats.json`, `cody-machines.json`, `cody-workers-page.json` (0600), `cody-worker-memory.json`, `cody-forge.json` | load-on-demand MCP registry and chat state, machines/workers, code hosts | `lib/on-demand-mcp/registry.ts`, `lib/omp/on-demand-chats.ts`, `lib/machines/`, `lib/forge/config.ts` | small; worker memory history capped |
| `cody-push-permissions.json` | which typed message allowed which force-push, refusals, fingerprints of messages an agent scheduled | `lib/approvals/own-words.ts` | 12 hours |
| `cody-engine-db.json`, `cody-engine-crashes.json`, `cody-sidebar-chats/`, `cody-device-artifacts/`, `cody-ble-trace/`, `cody-bluetooth-protocol/` | database check record, crash lines, sidebar chats, hardware artifacts and traces | `lib/omp/engine-db.ts`, `lib/engine-crash-log.ts`, `app/api/sidebar-chats/route.ts`, `lib/devices/` | small / follows chats / artifact retention in `lib/devices/` |
| `cody-distill.json`, `cody-plan-keeper.json`, `cody-refusal-policy.json`, `cody-agent-switch.json`, `cody-local-routing*.json`, `cody-antigravity-mode.json`, `cody-backoff.json` and similar | small per-feature settings and caches | the module named by the filename under `lib/` | one record each |

The full growth rules and the janitor's exact behaviour are in `docs/agents/disk.md`. The single rule: anything that grows per turn, spawn or screenshot needs a pruner in Cody in the same change.

## 6. Tools given to agents

The same capabilities reach every engine through whichever mechanism the engine can use, defined once.

- **omp host tools.** omp lets a client register tools over RPC (`set_host_tools`); Cody does so for the **main chat** only (omp gives host tools to nobody else). The roster must be identical at every spawn of a chat, regardless of which browser is attached, because a changed tool list rewrites the model's cached prompt prefix; `lib/browser-host-tools.ts` is the one list (`open_url`, `open_file`, executed in the attached browser through `lib/browser-host-calls.ts`, and `notify`, which also pushes to the owner's phone) and `lib/server-host-tools.ts` the server ones (`preview_screenshot`, `read_app_logs`, `forge`). Cross-chat tools (`lib/session-tools.ts`), scheduled messages (`lib/scheduled/`), `send_to_chat` (`lib/chat-messages/tools.ts`), `switch_model` (`lib/model-switch/tool.ts`) and hardware tools (`lib/devices/`) are registered the same way.
- **omp extensions** (`lib/omp/extensions/`) are TypeScript files omp itself loads under Bun, so they import nothing from Cody except a few pure relative modules: `cody-run-on-worker.ts` (`run_on_worker`, which helper agents also get), `cody-shared-browser.ts` (`shared_browser`, the same for helper agents: it opens the parent chat's browser), `cody-on-demand-mcp.ts` (`load_tools`), `cody-agent-switch.ts`, `cody-left-jobs.ts` (a job that outlives its turn wakes the chat when it ends), `cody-context-budget.ts`, `cody-disk-budget.ts`, `cody-local-time.ts`, `cody-embed-context.ts`, `cody-refusal-guard.ts`, `cody-homelabber-gate.ts`. Launch-time omp settings Cody wants (`lib/omp/cody-launch-defaults*.yml`) ride `PI_CONFIG_FILES`, a layer above `config.yml`, so the user's file is never written.
- **ACP bridge.** For ACP engines, `lib/harness/engine-mcp.ts` (`codyAcpMcpServers`) builds the `mcpServers` of `session/new`: `cody_display` (`bin/cody-display-mcp.js`: preview, screenshots, app logs, forge, session/scheduling/messaging/model-switch/device/worker tools, browser tools), `cody_extras` (`bin/cody-extras-mcp.js`), then the user's own `mcp.json` servers. Each bridge call becomes `POST /api/internal/<x>` with a per-session capability token (`lib/display/capability.ts`); the server runs the tool, so secrets never reach the bridge. Tool definitions are written once (`lib/server-host-tools.ts`, `lib/workers/definition.ts`, `lib/display/shared-browser-definition.ts`, `lib/memory/definition.ts`) and `bin/cody-display-mcp.test.mjs` fails on drift. Skills for ACP engines come from the engine's own folders plus Cody's `skill` tool (`nativeSkillRoots`).
- **Load on demand.** A heavy MCP server marked "Load on demand" leaves omp's `mcp.json` for Cody's registry (`cody-on-demand-mcp.json`); every chat gets one small tool `load_tools {server, unload?}` that starts the server and registers its tools as `mcp__<server>_<tool>` for that chat (omp: extension; ACP: `cody_extras`, `lib/engine-extras/`). Cost per request is the one tool description until used.
- **Skills and plugins.** Skills are folders with a skill definition file discovered by the engine; Cody lists, installs and updates them (`/api/skills*`, `lib/skill-updates.ts`). omp plugins go through the `omp plugin` CLI (`lib/omp/plugin-cli.ts`), marketplaces are read in pure Node (`lib/omp/marketplace.ts`).
- **Workers.** `run_on_worker` copies the project to an ssh machine switched on as a worker, runs the command niced, streams output as tool progress, copies named results back and deletes the copy; one FIFO queue per server, falls back to running locally and says so (`lib/workers/`, `lib/machines/`). Definition only in `lib/workers/definition.ts`. An optional outside "workers page" is told about jobs and answers with orders (`lib/workers/page-report.ts`, `page-board.ts`): stop a job, close a machine, and the state of a machine "on call", which Cody never connects to unless the page says it is ready. Detail: `docs/agents/workers.md`.
- **Shared memory.** `recall` and `retain` for non-omp engines through a Bun child over omp's Mnemopi store (`lib/memory/`); on only when omp's `memory.backend` is `mnemopi`; never `agent.db`. The worker imports omp's *internal* memory modules, so `lib/memory/real-omp.test.mjs` belongs to every omp audit. Detail: `docs/agents/memory.md`.
- **Browser tools, shared browser, preview.** The agent can open a preview of a loopback URL (`lib/preview-url.ts`), take screenshots in a bundled headless Chromium (`lib/preview-screenshot.ts`, every result must fit one 1 MiB frame) and read the previewed app's console (`lib/logs/`). `shared_browser` hands the agent the DevTools endpoint of the very Chromium the human watches (`lib/display/shared-browser.ts`). Detail: `docs/agents/display-preview.md`.
- **Hardware.** Browser-hosted USB, serial, BLE and wireless-ADB tools (`lib/devices/`), gated by one chat-card trust grant per device. Brief: `docs/agents/hardware.md`.

## 7. Models

- **Roles.** omp resolves models by *role* (`default`, `smol`, `slow`, ...) from `config.yml` `modelRoles`; the role list comes from the engine, never a frozen list in Cody. The planner (`lib/model-plan/`, `/api/model-plan`) reads omp's live registry and writes roles. Subagents resolve through `@alias` roles (`lib/routing/agent-roles.ts`). Helper agents' models are edited in Settings, Models, Helper agents (`lib/helper-agents.ts`, `lib/omp/agent-roster.ts`).
- **Catalog and curation.** `/api/models` serves the engine's catalog; omp applies the `enabledModels` globs itself and Cody adds no second filter. New models stay visible only through three things together: the seen ledger, `provider/**` globs and the hide-set (`lib/model-visibility.ts`). Prices omp does not know are backfilled from models.dev (`lib/model-price-fill.ts`).
- **Usage, quota and routing.** `lib/usage/` polls plan-quota windows per signed-in provider account (`/api/usage`); `lib/usage/availability.ts` is the single "can this account serve" verdict. `lib/routing/` observes, remembers blackouts (a provider's reset time is the expiry), and, only when auto-bind is on (`CODY_ROUTE_AUTOBIND=1`), rebinds roles. Readings carry their own age; a credential block outranks a usage percentage. Antigravity's quota is display only and never routing input. Detail: `docs/agents/routing.md`, `docs/agents/usage-monitoring.md`.
- **Presets.** Per-conversation role overlays (`lib/model-presets/`) applied as an extra omp config layer at spawn, never written to `config.yml`; research runs use a sandboxed omp child with only `web_search`.
- **Claude API credits.** A backup behind a Claude plan: one extra provider per saved key (`anthropic-api`, `-2`, ...), appended to the chain at launch only (`lib/omp/claude-credits.ts`, `lib/routing/credits-cover.ts`).
- **Per-chat engine models** are session state: ACP engines report `availableModels` after `session/new`, cached by `lib/harness/per-chat-models.ts`. Local-only routing for local models: `lib/local-model-routing.ts`.

Detail: `docs/agents/models.md`, `docs/agents/composer.md` (the composer's model and tools controls).

## 8. Automation and safety nets

All of these run inside the server, observe or deliver through the ordinary session paths, and are engine-neutral unless stated.

- **Scheduled messages** (`lib/scheduled/`, sender started by `bin/cody-server.js`): a due message is an ordinary user turn delivered through `lib/scheduled/delivery.ts` under a stable id; claimed before sending and removed only once the chat has started it; creating one never calls a model. Detail: `docs/agents/automation.md`.
- **Chat-to-chat messages** (`lib/chat-messages/`, tool `send_to_chat`): one chat sends a message to another with a header naming the sender; held while the target is busy; the target's current thread segment is resolved at delivery.
- **Run recovery** (`lib/run-recovery/supervisor.ts`, `journal.ts`): observes every run. A run cut off by a stall, a dead engine, an engine update or a server that went down puts its chat on a list on disk; one loop starts those chats again one after the other and tells each agent what happened and what it lost, and a chat leaves the list only when it was told. Idle chats are left alone. Capped per chat at 3 engine restarts in 12 hours and 3 server failures in 2 hours (`CODY_RUN_RECOVERY=0` disables). The server's own notes (`lib/run-recovery/server-life.ts`) say why it went down; messages that were waiting are kept on disk (`lib/run-recovery/waiting-messages.ts`).
- **Burn guard** (`lib/run-recovery/burn-*.ts`): stops loops and cache storms by reading transcripts (omp main chats only); cancels a runaway helper or aborts the main run (`CODY_BURN_GUARD=0` disables).
- **Memory guard** (`lib/machines/memory-watch.ts`, `lib/machines/memory-relief.ts`): warns the person and the working chats before Cody's memory limit, and ends the biggest command a chat runs on this server instead of letting every chat freeze (`CODY_MEMORY_GUARD=0` disables).
- **Processor watch** (`lib/machines/cpu-watch.ts`): when Cody's programs wait too long for a core, it asks the chat that uses the most to move its work to a worker, and notifies the person once when it lasts. It only reads.
- **Plan keeper** (`lib/plan-keeper/`): a small model proposes which to-do items the activity log proves finished; `evidence.ts` decides; ticks are written with `set_todos` and recorded in `cody-plan/`.
- **Notifications** (`lib/notifications/`): browser notifications and push (answer buttons post a signed single-use token to the public `/api/notifications/action`), quota watch (started by the server).
- **Disk hygiene** (`lib/disk/`, `lib/disk-space.ts`, `lib/harness/housekeeping.ts`): per-chat scratch folders, the janitor (the only cleanup), a low-disk gate that refuses new turns with `507`, and hourly housekeeping jobs (temp files, handoffs, traces, transcripts, thread repair, statistics logs, quota history). Detail: `docs/agents/disk.md`.
- **Engine database health** (`bin/cody-engine-db.mjs`, `lib/omp/engine-db.ts`): omp's `agent.db` is checked by a *separate process* a minute after boot, every 6 hours and 30 seconds after an engine crash; derived tables are repaired in place in one transaction, damage to logins or settings is never auto-repaired and is reported.
- **Interactive-only rule (Antigravity).** Google's terms for a consumer login allow only a person typing in an interactive client to drive `agy acp`. So: argv is exactly `agy acp`, no system prompt or `_meta`, Cody never reads agy's token file, and omp's own `antigravity-cli` provider is refused for chats. **No server-originated prompt may enter such a chat**: scheduled delivery, `send_to_chat`, session acquire, run recovery, burn guard, plan keeper and model-switch all call `lib/interactive-only.ts` (`isInteractiveOnlySession`, `409 interactive_only`). The check sits in the *service that would deliver*, not on the tool route, so an Antigravity chat can still use a tool that acts elsewhere. Enforcement points: `lib/harness/session-engine.ts`, `lib/harness/antigravity.ts`, `lib/interactive-only.ts`. Never test against the real `agy` on the owner's login; use the stub `lib/harness/acp-agent-stub.mjs` (`CODY_AGY_BIN`).
- **Approvals.** ACP turns block on an inline permission card (`permission_resolved` is the single removal path; `get_state.pendingPermissions` restores cards after a reload). omp's approval and `ask` cards are in `docs/agents/approvals.md`. HomeLabber approvals show state only; Cody never approves.

## 9. Settings, accounts, display, hardware, statistics

- **Settings are schema-driven.** Each engine declares its own settings through `HarnessAdapter.settings` (`readSchema()` / `write(patch)`; omp's schema is read from its package, pi's from its docs). The UI (`components/settings/`, sections in `registry.ts` `SETTINGS_SECTIONS`) draws what the engine declares, so a setting added upstream appears without a Cody release. Never hand-list engine keys or switch on engine ids; writes are read, mutate, write of the whole file (`hooks/useConfigWriter.ts` is the one writer of `config.yml`). Visibility of sections is decided only in `getVisibleSections`. Detail: `docs/agents/settings.md`.
- **Accounts and auth** (`lib/auth/`). Accounts are identities, not OS users. Auth is required iff a password is set or any account exists (the container forces it with `CODY_REQUIRE_ACCOUNTS`; first signup becomes admin). Credentials: signed-cookie session, personal access token (`Authorization: Bearer cody_pat_...`) or HTTP Basic with `CODY_PASSWORD`; `lib/auth/guard.ts` is the one "who is this request" answer. `proxy.ts` redirects unauthenticated pages to `/login` and answers API calls `401`; its public list includes the `/api/internal/*` routes, which carry capability tokens instead. `lib/request-security.ts` blocks cross-site fetch/XHR but allows cross-site GET/HEAD navigations. Per-session routes must pass the request to `resolveSessionPathOr404`: an owned session is visible to its owner only, even to admins. Detail: `docs/agents/accounts-auth.md`; the HTTP contract is `docs/api.md`.
- **Display and preview** (`lib/display/`). A fidelity ladder offers `direct` (the browser loads the loopback app), `native` gateway, or `stream` (always last). Capability tokens, the display bus and providers are process-local. The agent opens previews through the display route; URLs must pass `normalizePreviewUrl` (loopback only, the SSRF guard).
- **App panels** (`lib/app-panels*.ts`, `components/AppPanel.tsx`): an admin registers a web app (`<agent dir>/cody-app-panels.json`); it is a right-panel tab in a sandboxed iframe whose origin joins CSP `frame-src` only. A small postMessage bridge (`lib/app-panel-bridge.ts`) lets it put text and images in the message box, never send, and a live tool result linking to it opens it (one the page missed only selects its tab). A panel with `chat` may frame `/embed/chat` back: Cody's own chat window, the one framable page, with its own bridge (`lib/embed-chat-bridge.ts`) and per-thing chat records (`lib/embed-chats-store.ts`). Detail: `docs/agents/display-preview.md`.
- **Hardware** (`lib/devices/`, `components/devices/`): a browser-hosted bridge (`/api/devices/socket`) gives agents USB, serial, BLE and wireless-ADB tools on the human's own machine, one explicit trust grant per device (Qualcomm EDL, a single MediaTek chip and a single Rockchip chip, the RK3576, are among the protocols; `lib/devices/hardware-protocols.ts` is the one list of them); emulator-tested, not verified on real hardware. Detail: `docs/agents/hardware.md` and the other `docs/hardware-*.md`.
- **Statistics** (`lib/statistics/`, `app/statistics/`, `components/statistics/`): a derived index (`cody-statistics/index.json`) over omp transcripts and per-job usage logs; ACP engine turns append token usage logs; billing rules decide plan versus pay-as-you-go. Detail: `docs/agents/usage-monitoring.md`.
- **Machines** (`lib/machines/`): live CPU/memory meters over ssh, sampled only while a page watches; worker facts and scheduling.
- **Other surfaces**: Distill summaries (`lib/distill/`), the sidebar chat (small, local-model friendly side conversation, `docs/agents/sidebar-chat.md`), side questions `/btw`, time zones (`lib/time-zone.ts`: the device that sent the message decides), daily active-time limit (`lib/daily-limit/`), i18n (`lib/i18n/`, English, Chinese, Japanese).

## 10. Frontend map

- `app/page.tsx` mounts `components/AppShell.tsx` (layout, selected project and session, panels). `components/SessionSidebar.tsx` is the sidebar; `components/ChatWindow.tsx` the transcript, `components/MessageView.tsx` one message, `components/ChatInput.tsx` the composer; panels: `FileExplorer`, `GitPanel`, `TerminalPanel`, `TasksPanel`, `PreviewPanel`, `DisplayWindow` (all under `components/`).
- `hooks/useAgentSession.ts` is the live-chat state machine (loading, SSE, reconcile, outbox, steering, model); other hooks each cover one concern. Client helpers: `lib/agent-client.ts`, `lib/live-stream.ts`, `lib/outbox.ts`, `lib/storage-keys.ts` (all browser keys under `cody:`).
- Design system: tokens in `app/globals.css`, kit in `components/ui/` (one dropdown, `Select.tsx`; no native `<select>`). Settings shell: `components/settings/`. Rules: `docs/agents/ui-kit.md`, `docs/agents/chat-ui.md`.

## 11. Invariants an improver must not break

1. **Engine-neutral code never binds to one engine.** Go through `@/lib/harness`; prefer an adapter method over `getHarness()` id branches; a per-session path uses `engineForSession`. A capability flag hides UI; the route enforces (`lib/engine-guard.ts`). CI: `lib/architecture.test.mjs`.
2. **Prompt-cache prefix stability.** A chat's request prefix must be byte-identical at every spawn: the host-tool roster never depends on an attached browser, and Cody-added prompt text goes in as data. A shrinking roster rewrote whole chats into the cache. Regression: `lib/omp/restart-cache-prefix.test.mjs`.
3. **The server boot graph has no `@/` imports and uses only image-shipped folders.** `bin/cody-server.js` loads `lib/**` through jiti, which has no path alias; a `@/` import in a module reachable from boot passes tests and then the server will not start. The same goes for `lib/scheduled/`, `lib/workers/`, `lib/model-presets/`. Reach nothing from `components/`, `hooks/` or `app/` in server-boot code (the image ships `bin`, `lib`, `scripts` only as source).
4. **Nothing grows without bound.** Every per-turn, per-spawn or per-screenshot store gets a pruner inside Cody (`lib/harness/housekeeping.ts`, the janitor) in the same change.
5. **Zero footprint for engines nobody installed.** No process, file read or request work for a per-chat engine that is not installed (`CODY_SECONDARY_ENGINES=0` means none).
6. **Never ship the owner's environment.** No hardcoded hosts, addresses, data paths, registries, MCP servers or provider plans; use an env var with a default or a first-run step. A model `models.yml` entry with no endpoint is an override, not a provider. Verify on an empty data dir with no engine and no credentials.
7. **Tests never touch the real agent directory.** `npm test` runs under a private `TMPDIR` and agent dir; a test that starts a session sets `PI_CODING_AGENT_DIR` itself. A verification server must set `PI_CODING_AGENT_DIR` to a scratch folder (isolating only accounts is not isolation).
8. **Never open omp's `agent.db` in-process**, and never touch its files from a tool. Credentials go through the Bun helpers in `bin/`; health through `bin/cody-engine-db.mjs`.
9. **Never reproduce a provider's refusal or safety text** in memory, docs, fixtures or commit messages; describe it structurally (`docs/agents/ground-rules.md`).
10. **Scale of frames.** Anything crossing omp's RPC must fit a 1 MiB line (screenshots, results); the utility process must negotiate protocol v2; subscribe helper events at lifecycle level only.
11. **Credentials and secrets never reach the browser or logs.** API-key status routes return presence only; MCP secrets are sentinel-masked (`lib/mcp-secrets.ts`).
12. **Documentation changes in the same change as the code** (section 12).

## 12. How to work on Cody

**Documentation rule (binding).** Every change to Cody or to how it works updates the docs in the **same change**: this file when a system, flow or invariant changes; the `docs/agents/<topic>.md` file for the full rule; one line in `AGENTS.md` plus a File Map entry for new files; `docs/api.md` for any route. A release is not done until the docs match the code, and an agent that delegates work to helper agents tells them to do the same. `lib/docs-drift.test.mjs` fails CI on the mechanical part (cited paths exist, every route is in `docs/api.md`, every `bin/` and top-level `lib/` entry is in `docs/agents/file-map.md`); the prose is a review duty.

**Setup and loop.**
- `npm install`; `npm run dev` (port 30178, loopback). The server needs the `omp` binary (on `PATH`, or `CODY_OMP_BIN`); session browsing works without it.
- Never run `next build` during development: it pollutes `.next/` and breaks the dev server.
- Checks: `npm run typecheck`, `npm run lint` (zero warnings), `npm test` (`scripts/test.mjs`; add new test globs to its `SUITES`), one file with `npm test -- <file>`. Tests on engine behaviour use stubs (`lib/harness/acp-agent-stub.mjs`, fixtures under `lib/fixtures/`, `lib/harness/fixtures/`); schema tests need a real omp (`CODY_OMP_BIN`).
- Cody is developed through Cody: the agent may be running inside the app it edits. The playbook (do not kill your own session, verify on an isolated second instance with its own `PI_CODING_AGENT_DIR`) is `.claude/skills/improving-cody/SKILL.md`. Owner preferences (release discipline, delegation) are in `CLAUDE.md`. Priorities: stability first (every push to `main` is a release), then robustness, then flexibility.
- `main` is the only long-lived branch.

**Release gate.** `npm run typecheck && npm run lint && npm test && npm run build`, then push. `.github/workflows/docker.yml` (and the Gitea twin in `.gitea/workflows/`) builds the image, runs a **smoke test of the image** (locked first boot, first-run admin signup, in-container engine install, engine bring-up with `scripts/engine-bringup.mjs`, preview screenshot, SSH bring-up, boot on a half-empty `/data`, the safety guard's own smoke script) and publishes only if it passes. Image-only failures (missing folder in the image, a `@/` import in the boot graph) are exactly what the smoke test exists to catch. Docs must match the code before a release is called done. Procedure and traps: `docs/release.md`.

**omp update audits.** omp moves fast. For each new omp release, run the real binary: re-check the settings schema loader (`lib/omp/settings-schema.ts`, `scripts/settings-audit.mjs`), the RPC vocabulary and session entries, `lib/memory/real-omp.test.mjs`, the per-request token cost of the main chat and a helper, then bump `verifiedVersion` in `lib/harness/omp.ts` and record the audit in `docs/agents/session-runtime.md` and `docs/agents/settings.md`. Engine-specific differences are recorded as fixtures, never guessed.

**Recipes.** *Add a route*: `app/api/<path>/route.ts`, resolve sessions with `resolveSessionPathOr404`, gate engine-specific data with `requireEngine`, bound request bodies, add it to `docs/api.md`. *Add an agent tool*: define once (`lib/server-host-tools.ts`, `lib/workers/definition.ts`), register for omp as host tool or extension and for ACP through `bin/cody-display-mcp.js` plus an `/api/internal/<x>` route that checks the capability token and `isInteractiveOnlySession` in the delivering service. *Add an engine*: a `HarnessAdapter` in `lib/harness/<id>.ts` registered in `lib/harness/index.ts`; for ACP an `AcpEngineSpec`, not a class. *Add a setting*: let the engine declare it; Cody-owned settings get a `cody-*.json` store with a pruner and a section in `components/settings/registry.ts`. *Add a persisted file or background job*: owner module, atomic write, a pruner, a row in section 5; jobs start/stop from `bin/cody-server.js`, keep state on `globalThis` and fail soft.

## 13. Where to read next

| If you want to... | Read |
| --- | --- |
| orient in every area, with the rules that already caused bugs; find any file | `AGENTS.md`, `docs/agents/file-map.md` |
| change engine launch, the session registry, SSE or warm sessions | `docs/agents/session-runtime.md`, `docs/agents/core.md` |
| change sending, the outbox, steering, plan keeper | `docs/agents/turn-flow.md` |
| change or add an engine; per-chat engines; threads; Antigravity rules | `docs/agents/engines.md`, `docs/agents/threads.md`, `docs/harnesses.md` |
| change approvals or `ask` forms | `docs/agents/approvals.md` |
| change the composer, transcript, UI kit | `docs/agents/composer.md`, `docs/agents/chat-ui.md`, `docs/agents/ui-kit.md` |
| change settings | `docs/agents/settings.md` |
| change models, roles, presets, routing, quota | `docs/agents/models.md`, `docs/agents/routing.md`, `docs/agents/usage-monitoring.md` |
| change scheduled messages, run recovery, chat-to-chat messages | `docs/agents/automation.md` |
| change helper agents, workers, shared memory | `docs/agents/subagents.md`, `docs/agents/workers.md`, `docs/agents/memory.md` |
| change disk, janitor, checkpoints, growth bounds | `docs/agents/disk.md` |
| change MCP, plugins, skills, load-on-demand | `docs/agents/mcp-plugins.md` |
| change preview, display, screenshots | `docs/agents/display-preview.md`, `docs/streaming.md` |
| change hardware | `docs/agents/hardware.md` |
| change notifications, time zones, daily limit | `docs/agents/notifications.md`, `docs/agents/time-and-limits.md` |
| change accounts, auth; call the HTTP API | `docs/agents/accounts-auth.md`, `docs/api.md` |
| change projects, files, worktrees; Distill; the sidebar chat | `docs/agents/projects-and-files.md`, `docs/worktrees.md`, `docs/agents/distill.md`, `docs/agents/sidebar-chat.md` |
| ship a release; deploy | `docs/release.md`, `docs/unraid.md`, `docs/windows.md`, `docs/android.md` |
| product principles, licence attribution | `DESIGN.md` |
