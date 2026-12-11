# Cody — Product & Architecture Contract

How Cody works, file by file, is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). This document is the short contract: what Cody is for, the principles that do not change, and the boundaries a change must not cross.

## Purpose

Cody is a self-hosted, browser-based workspace for coding agents. The interface (sessions, chat, files, git, terminals, tasks, settings, a live preview) stays constant while the coding agent underneath is an **engine** Cody drives but does not contain: [oh-my-pi](https://github.com/can1357/oh-my-pi) (`omp`, the founding engine), Pi, Claude Code, Codex and Antigravity. One engine is app-wide; Claude Code, Codex and Antigravity can also run single chats beside it, and a chat can move to another engine in place. It lets a user continue live work, configure what the engine supports and inspect project files without a second agent runtime or a second source of truth.

Cody is a downstream of [kahme247/ompweb](https://github.com/kahme247/ompweb)
(MIT), which itself originated from [agegr/pi-web](https://github.com/agegr/pi-web)
(MIT). We preserve the license and attribution at both levels, and selectively
learn from upstream improvements; we do not assume that ompweb- or Pi-specific
implementation changes can be merged unchanged.

## Product principles

1. **The engine stays authoritative for what it owns.** Sessions, credentials, providers and agent behaviour of an engine belong to that engine's installed CLI. Cody must not invent a parallel format or credential store for them. What Cody itself owns (accounts, the per-chat engine index, threads, schedules, routing memory, ...) lives in its own `cody-*` files in the instance data directory, never inside an engine's files, so it survives engine switches.
2. **One interface, many engines.** Engine-neutral code never binds to one engine; everything engine-specific sits behind the adapter seam in `lib/harness/`. Capability flags decide what the UI shows, routes decide what is allowed.
3. **Shared software, empty by default.** A stranger installs the container image, creates the first account (the administrator), picks an engine from the UI and reaches a working chat. Nothing may assume the author's hosts, paths, providers or credentials.
4. **Container first, locked by default.** The image is the release channel and ships engine-free; engines install into a persistent tools prefix and update independently. The instance is locked from its first request. A development checkout binds `127.0.0.1`; remote access is an explicit choice behind a trusted network boundary and HTTPS.
5. **Native compatibility over imitation.** Prefer an engine's CLI and documented on-disk formats to copied SDK internals. If a capability cannot be had safely through those boundaries, leave it out rather than emulating it speculatively.
6. **Nothing grows without bound, nothing is lost silently.** Every store Cody writes has a pruner inside Cody; messages are delivered at most once and acknowledged by id.
7. **A calm, capable workspace.** The UI shows active work, history, configuration and project context without hiding the agent's state or turning into a general remote-control plane.

## Distribution and identity

- Released as a container image (`ghcr.io/nphil/cody`) and a Windows desktop shell; run from a checkout for development. Default server address `http://127.0.0.1:30177` (development `30178`).
- `CODY_*` is the configuration prefix (`CODY_HOSTNAME`, `CODY_PASSWORD`, `CODY_HARNESS`, `CODY_OMP_BIN`, ...); each also accepts its pre-fork `OMP_WEB_*` spelling, the `CODY_*` name winning. New configuration is added under `CODY_*` only.
- Browser storage lives under one `cody:` namespace (`lib/storage-keys.ts`); engine-specific keys are scoped by engine.
- `PI_CODING_AGENT_DIR` and the engine's own directory conventions identify the existing state Cody must respect.
- The UI shows its own version separately from each engine's.

## Runtime shape

```
Browser ── HTTP / SSE / WebSocket ──▶ Cody (Node server + Next.js routes)
                                        ├─ engine child per active chat
                                        │    omp / pi: NDJSON over stdio
                                        │    Claude Code / Codex / Antigravity: ACP over stdio
                                        ├─ bundled MCP bridges for ACP engines
                                        └─ helper processes (memory, database checks, credentials)
```

### Why the CLI boundary is locked

OMP SDK packages are Bun-only TypeScript. Importing `@oh-my-pi/*` or `@earendil-works/*` into the Node/Next server would make the application unreliable or non-runnable, so production code must not depend on them. Live work goes through the user's installed engine binary, which keeps agent version, providers, extensions and session behaviour aligned with the CLI they already trust. Code that needs omp's own modules runs as a separate Bun process.

## Data and mutation boundaries

- An engine's own state (sessions, configuration, models, skills, credentials) is read and changed through its CLI, RPC process or documented files. omp's `agent.db` is never opened inside the server or an engine.
- A live engine process owns writes to its session file. Cody never races a live rewrite; direct session mutation is limited to rename/title, archive, delete and branch-parent upkeep.
- Allow-listed settings use surgical updates that preserve unrelated content. Settings are schema-driven by the engine, not hand-listed.

## Security contract

- Authentication is required as soon as a password or an account exists; the first account becomes the administrator. Per-chat privacy is enforced by an ownership sidecar, engine-agnostic.
- Cross-site requests are refused; do not add browser-to-host execution paths that bypass that boundary.
- Agent tools that touch the host are explicit, bounded and gated (per-device trust for hardware, capability tokens for the internal bridge routes, loopback-only preview URLs).
- File APIs are not a general filesystem browser: they are limited to selected workspaces, valid worktrees, session-referenced directories and explicitly selected roots, canonicalised against traversal and symlink escapes.
- Secrets, raw API keys and credential database contents never appear in API responses, logs or the browser.
- Google's terms for Antigravity on a consumer login limit it to a person typing in an interactive client; no server-originated prompt may reach such a chat (`lib/interactive-only.ts`).

## UX contract

- The sidebar is the durable navigation model: projects, sessions, branches, worktrees and files agree about the selected workspace.
- Streaming state is explicit; the UI reconciles event streams with server state so a background tab cannot stay falsely "running", and a sent message is never silently lost or sent twice.
- Desktop and mobile share the core workflow, with usable touch targets and a visible loading state.
- Accessibility and motion preferences are first class; components use the shared tokens and UI kit.
- Expensive rendering is deferred; responsiveness and bundle size are part of the contract.

## Upstream and release strategy

`agegr/pi-web` is the historical source and a source of UI ideas and tests; verify that an upstream change does not depend on Pi runtime behaviour or Bun-only APIs and port the behaviour, not the implementation. `main` is the only long-lived branch and every push to it is a release: gate (typecheck, lint, tests, production build), then the image build with its smoke test. The procedure is in [docs/release.md](docs/release.md). Documentation must match the code before a release is done.

## Non-goals

- Reimplementing any engine, its provider registry or credential store.
- Embedding Bun-only SDK packages in the Node server.
- Turning a workspace into an unauthenticated internet-facing service.
- Unrestricted filesystem browsing or arbitrary browser-triggered host tools.
- Automatic bulk synchronisation from `agegr/pi-web`.

When a proposed feature conflicts with one of these boundaries, preserve the boundary unless the design is intentionally revised first.
