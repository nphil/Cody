# MCP, plugins, skills and update notifications

← Back to [AGENTS.md](../../AGENTS.md) · Full text of the sections AGENTS.md summarizes, moved verbatim; AGENTS.md keeps a short summary of each.

Sections in this file:
- MCP configuration (`lib/omp/mcp-config.ts`, `/api/mcp`, `components/McpConfig.tsx`)
- Plugins and skills
- Update notifications (`/api/omp-update`, `/api/app-update`)

### MCP configuration (`lib/omp/mcp-config.ts`, `/api/mcp`, `components/McpConfig.tsx`)
- Project MCP config resolution order: `.omp/mcp.json`, `.omp/.mcp.json`,
  `mcp.json`, `.mcp.json` at the git top level (falls back to cwd for
  non-git dirs). Server definitions support `stdio`, `http`, and `sse`;
  exactly one of `command`/`url` is required and validated before any write.
- Writes are atomic (temp file + rename), preserve unrelated top-level keys
  (`disabledServers`, `enabledServers`, `$schema`, ...), and support rename via
  `previousName`.
- **Both writable scopes go through one target.** `writeMcpServer(target, …)`
  and `deleteMcpServer(target, …)` take `{scope: "user" | "project", cwd?}`:
  `"project"` resolves `cwd` as above and REQUIRES it, `"user"` is
  `getUserMcpPath()` (`<agent dir>/mcp.json`) and ignores it. Same cross-process
  lockfile mutex, same atomic rename for both. `/api/mcp` POST/DELETE default to
  `scope: "project"`, so a caller written before user scope existed is unchanged.
- **A user-level secret never reaches the browser** (`lib/mcp-secrets.ts`, a
  pure module because `components/` may not import `lib/omp/*`). GET serves the
  user config with every `headers`/`env` value replaced by
  `MCP_SECRET_SENTINEL`; `writeMcpServer` merges each sentinel back from the
  same locked snapshot it writes, and REFUSES the write when nothing is stored
  for that key — a save can never blank a credential the form did not show. The
  editor renders the sentinel as `••••••••` and swaps it back on submit. Project
  configs are served raw: that file lives in the repo the user can already read.
- **User scope is admin-only** (`userScopeDenied` in the route): every session
  loads those servers, and a stdio entry there is a command that runs in
  everyone's sessions; the `url` cannot be masked and can itself be the
  credential (an ha-mcp webhook). So the full user config rides GET only for an
  admin, user-scope POST/PUT/DELETE answer 403 `admin_required` otherwise, and
  a member gets the name/status rows plus `canManageUser: false`, which hides
  the Add button. The no-accounts open instance is exempt, as `/api/models/seen`
  already is: the viewer there IS the administrator. Project scope stays open —
  that file lives in a workspace the member can already edit from a session.
- **Enable/disable is the user file's `disabledServers`**, not the server's own
  `enabled` flag: omp reads that denylist from the USER path only and it always
  wins (`src/mcp/config.ts`). `setUserServerDisabled(name, disabled)` owns it —
  the key is dropped when the list empties, a rename carries the entry, and a
  delete removes it (otherwise the name keeps a ghost row and silently
  suppresses a future server). Reached over PUT `{action, scope:"user", name}`;
  PUT without `action` is still the validate-only check.
- The MCP settings live under Settings › Extensions › MCP. A `SegmentedControl`
  picks the scope ("This project" / "All sessions"); only the project scope is
  workspace-gated, because a user-level server is exactly what is configurable
  without a project. Server list rows
  show a config-derived status dot
  (valid+enabled / disabled / invalid) — no live-connectivity probe exists in
  the RPC protocol, so failures surface as toasts (`toast.error`) from the
  editor actions, not inline text.
- The endpoint is guarded by the same allowed-root rules as `/api/files` — for
  the project scope. A user-scope call carries no cwd and is not root-checked.
- **omp 19.0.0 MCP behavior Cody leaves to the engine** (proved on the real binaries with a mock stdio server). (1) *Built-in transforms*: with `mcp.builtinTransforms` on (default) and eval JS active, omp 19 drops a stdio server whose command basename is `node_repl` (Codex's JS REPL, which eval replaces) from every chat. It matches the COMMAND, never the server name, and an explicit enable overrides it; 18.x always offers it. `/mcp list` over rpc-ui still prints the server as `enabled`, so the MCP panel shows it as configured: a known limitation, not worked around (the setting's own text is in Settings › Tools). (2) *Deadlines*: a `tools/call` waits 10 minutes by default, restarted by progress up to an hour and never shorter than the call's own wait + 30 s; a configured server `timeout` (or env `OMP_MCP_TIMEOUT_MS`) is a hard cap; handshake and listing 30 s. `validateMcpServer` accepts `timeout` 0..600000 ms (= the new default) and no panel copy states a deadline (read from 19's `src/mcp/timeout.ts`, not run live). Cody's own on-demand client keeps its deadlines (call 300 s, connect 90 s) on purpose. (3) *`mcp.evalNamespaces`*: every server also becomes an eval namespace (`<server>.<tool>({...})`, docs at `xd://eval/<server>`).

### Load on demand (`lib/on-demand-mcp/`, `lib/omp/on-demand-mcp.ts`, `lib/omp/on-demand-chats.ts`, `lib/omp/extensions/cody-on-demand-mcp.ts`)
- **Why.** omp puts every tool of every configured MCP server into every request of every chat. `rea` (reverse engineering, ~229 tools) costs ~14,038 tokens per request (56,152 characters on omp 18.8.3, 55,007 on 18.19.0); omp 18.19.0 with `computer.enabled` inlines another ~22,000 characters into the `eval` tool description. Load on demand turns those into one ~100-token tool plus a pay-when-used mount.
- **Registry.** `<getAgentDir()>/cody-on-demand-mcp.json`: `{"version":1,"servers":{"<name>":{"purpose":"one line telling when to load it","config":{<an omp mcp.json server entry>}}}}`. omp never reads it. `lib/omp/on-demand-mcp.ts` is the store (`readOnDemandServers`, `writeOnDemandServer`, `deleteOnDemandServer`, `setServerOnDemand`; same lock/atomic-rename helpers and secret masking as `mcp.json`; a corrupt file is never overwritten; a bad entry becomes a `problems` line and never hides the others). `setServerOnDemand` writes the destination before it removes the source, so an interrupted move leaves the server in both places, not neither. stdio and http servers only (legacy sse stays in `mcp.json`); a disabled server must be enabled first.
- **Extension.** Loaded by omp with `--extension` on omp engines only. It depends on `lib/on-demand-mcp/*` (Node built-ins only; the repo's own small MCP client `mcp-client.ts`). `load_tools {server}` connects, lists tools and `registerTool`s each as `mcp__<server>_<tool>` (same name omp would mint; omp shows them under its xd:// devices and adds a one-time `<system-notice>` inventory to the next prompt). The mount is recorded with `appendEntry("cody-on-demand-mcp", {server, action})` in the chat's own session file; `session_start/switch/branch/tree` replay those entries and remount, and `before_agent_start` waits up to 25 s (omp caps a handler at 30 s) so the first request after a resume already has the tools. A restore that fails adds ONE hidden `cody-on-demand-restore` custom message (guarded by `noteIsLive`), NEVER a replaced system prompt: omp re-announces the whole xd:// catalog (~6.6k tokens) whenever a handler returns a `systemPrompt`. The extension registers no `tool_call`/`tool_result` handler (that would turn off `task.speculativeLaunch`).
- **`computer`.** Not an MCP server: omp builds its tool set (and the long `eval` description) at engine start, so only a restart changes it. `lib/omp/cody-launch-defaults-computer.yml` (per-key layer, dropped when config.yml says `computer.enabled: true`) keeps it off; `load_tools {computer}` returns `details.codyOnDemand = {server:"computer", action}`; `AgentSessionWrapper.applyOnDemandSignal` (from the `tool_execution_end` frame, parser `onDemandSignalFromEvent`) stores the flag per chat in `<agent dir>/cody-on-demand-chats.json` and calls `restartForRoutingWhenIdle`, which waits for `agent_end`; the relaunch passes `lib/omp/cody-on-demand-computer-on.yml` as the LAST `PI_CONFIG_FILES` layer and `CODY_ON_DEMAND_COMPUTER=on`. The restart interrupts nothing mid-turn but the tools exist from the user's NEXT message, so the agent tells the user to send the request again. The flag follows a fork (`copySessionToolsets`) and a rename onto omp's real id, and is forgotten when the chat is deleted.
- **API/UI.** `GET /api/mcp` adds `onDemand {path, servers[{name,type,purpose,valid,config?}], problems, computer{onDemand,supported}}` (`config` admin-only, masked). PUT `{action:"ondemand", scope:"user", name, onDemand, purpose?}` moves a user-level server; PUT `{action:"computer", onDemand}` writes `computer.enabled` (false = on demand) and answers 400 when the engine has no such setting; POST/DELETE take `onDemand:true` for registry entries. All admin-only like user scope. Settings > Extensions > MCP shows a "Load on demand" switch per user-level server, an "On demand" section (edit purpose, move back, delete) and a built-in "Desktop control" row.
- **ACP engines: unsupported.** They take MCP servers from their own config, never load the omp extension, and hide the MCP surface (`capabilities.mcp` false). `bin/cody-display-mcp.js` and its drift test are unchanged.
- **Known limits.** (1) A subagent (omp `task`) loads the extension too, but a `computer` signal from inside a subagent never reaches the host chat. (2) `rea`-style servers cost a start-up (npx) on first load and on every resume that remounts them. (3) An instance whose config.yml already says `computer.enabled: true` gets no saving until it is set to false (the Desktop control switch writes it).
- **Eval namespaces and `load_tools`.** With `mcp.evalNamespaces` on, a mounted on-demand server has NO `xd://mcp__<server>_<tool>` path (`write` answers "No such tool"); the namespace is the sanitized server name (an `_mcp` suffix when it is reserved). The `load_tools` result now says so ("call `<namespace>.<tool>({...})` from eval instead, and read xd://eval/<namespace>"; asserted in `lib/omp/cody-on-demand-mcp.test.mjs`). Proved on real 19.0.0 with the setting on (eval `mini.echo` returned `pong`, the old `xd://` path failed) and off, and on 18.20.1.

### Tool commands and the MCP daemon (omp 19.1)
- A tool whose `loadMode` is discoverable (Cody's RPC host tools, `mcp__*`, extension tools registered without one) is a BASH command while `bash` is active and `tools.commands` is on: `<tool> --help`, `<tool> -j '{…}'`. Docs moved from `xd://<tool>/<topic>` to `help://<tool>/<topic>`. `run_on_worker`, `load_tools`, `ask`, `todo`, `grep` and `web_search` stay top-level; `--no-tools` (the minimal local profile) keeps everything top-level.
- Measured with a mock model on a Cody main chat: 19.1.0 and 19.0.0 both send 12 top-level tools, ~21.1 KB of tool JSON and a ~38.7 KB request body. Tool commands do NOT shrink the request against 19.0's `xd://`; they keep it from growing (feature off: 36 tools, ~49 KB, +28 KB or ~7k tokens per request on either engine).
- 19.1.1 (real binary, every Cody extension and launch default): the same 12 top-level tools in the same order, tool JSON 21,586 bytes (+466 against 19.1.0: `ask` +281, `eval` +133, `read` +44, `bash` +8), request body 35,927 bytes. The growth is prompt wording, not a new tool.
- 19.2.0 (real binary, every Cody extension and launch default): the same 12 top-level tools in the same order, tool JSON 22,273 bytes in the main chat (+519 against 19.1.0: `ask` +348, `eval` +190, `read` +44, `bash` +40, `task` -103), request body 39,298 bytes after the cross-instance launch layer (39,443 without it; 19.1.0: 36,238). `--no-tools` is strict on 19.2: no extensions, MCP or memory load and the flag cannot be sent next to `--extension` (session-runtime.md "omp 19.2.0"). `load_tools`'s engine check still reads `pi.pi.VERSION` (still exported by 19.2.0's `src/index.ts`; read from source, not driven in a live chat).
- `host_tool_call` is unchanged (`toolName`, `arguments`; `toolCallId` is `<bashCallId>:cmd:<n>`), so every host tool answers as before. The `bash` result carries `details.toolCommands: [{tool, mode, exitCode, args, tier, inner?}]`; an MCP record adds `inner.structuredContent`. Cards: docs/agents/session-runtime.md.
- MCP servers live in omp's shared per-user daemon (`mcp.shared`, `mcp.idleStopMinutes`): `omp ps` lists them as units `kind: "mcp"`. `/mcp list` prints the same lines on 19.1 and 19.0 (`parseMcpListOutput` unchanged); the Services card shows `kind: "proc"` units only and ignores them. The on-demand registry keeps its own `connectMcp` client, independent of the daemon.
- `load_tools` words its result by the engine (`pi.pi.VERSION`, readable on 19.0.0 and 19.1.0): 19.1+ says to run the tool as a bash command and read `help://eval/<ns>`; older or unversioned engines keep the `xd://` text (`toolsRunAsCommands`, `runToolText`). On 19.8+ (`foldsLargeServers`) a server with more than 12 tools (`MCP_NAMESPACE_THRESHOLD`) is worded as the one folded command `mcp-<server> <group> <command>` that omp builds for it (`mcp.namespaceThreshold`; the card reads it through the engine's record, session-runtime.md "omp 19.8.2").

### Plugins and skills
- `/api/plugins` shells out to the user's `omp plugin` CLI (`list/install/uninstall/enable/disable/upgrade`, `--json` where available) — never the Bun-only SDK. `lib/omp/plugin-cli.ts` holds the shared `execFile`/loose-JSON-parse helpers (`runOmpCli`, `parseJsonLoose`), used by both `/api/plugins` and `/api/plugins/marketplace`.
- **`plugin upgrade` targets.** omp 18.4.5+ accepts a bare marketplace plugin name and npm/git-installed plugins; 18.3.x accepts only `name@marketplace` (anything else exits with "Invalid plugin ID"). `/api/plugins` `update` already forwards the source verbatim (works on both, 18.3.x just refuses npm plugins), and the marketplace route's `parsePluginId` check is an input guard, not a workaround, and stays so a bare name never reaches an 18.3.x engine.
- **Plugin marketplace** (`/api/plugins/marketplace`, `lib/omp/marketplace.ts`, `components/PluginMarketplace.tsx`): browse data is a pure-Node read of `marketplaces.json` (the registry of `omp plugin marketplace add`ed catalogs, at `getMarketplacesRegistryPath()`) plus each marketplace's cached `marketplace.json` catalog (`getPluginsDir()`'s cache dir, `~` expanded) — no child process. `lib/omp/paths.ts`'s `getOmpDataRoot()` is the shared root for both (`~/.omp`, or its XDG equivalent): omp's own `DirResolver` gates XDG activation on the SAME `PI_CODING_AGENT_DIR`-override check for config-root-scoped paths (plugins, marketplaces) as for agent-scoped ones, so `getOmpDataRoot()` reuses the existing `xdgDataAgentRoot()` value rather than re-deriving a separate check — the override disables XDG resolution instance-wide, not per-category. Installed-state (which catalog plugins are already installed, at what version/scope) comes from `omp plugin list --json`, same as `/api/plugins`. Every mutation (add/remove/update marketplace, install/uninstall/upgrade a plugin) shells out to the CLI; name/id segments are validated against omp's own `^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$` rule before reaching argv.
- **Bundled plugin versions.** `readMarketplaceCatalog` now shows a bundled (`source: "./…"`) plugin's own `.claude-plugin/plugin.json` / `plugin.json` version before the catalog entry's, matching what `omp plugin upgrade` installs (18.11+).
- `/api/skills` uses `lib/skills-service.ts`, a pure-Node scanner mirroring the ACTIVE engine's discovery. omp: project `.omp/skills` (walk-up), `~/.omp/agent/skills`, then the `.claude` / `.agent(s)` / `.codex` / `.github` compat dirs and managed skills. pi: a narrower set (`buildPiScanRoots`).
- **The scan is one level deep.** Every root sits inside a repo or a user config dir, so a recursive walk would list every vendored, checked-out or archived `SKILL.md` as a loaded skill.
- Skill toggling edits only the `disable-model-invocation` frontmatter key on the target `SKILL.md`; keep that surgical so user formatting survives.
- `/api/skills/install` shells through `npx skills add ... --agent universal`, which installs into the ecosystem-standard `.agents/skills` dirs omp reads; project installs run with the selected cwd.
- **The surface reports what it can do.** `GET /api/skills` returns `installScopes` and `canToggle` beside the skills, so the store hides a scope selector or a Check button for an engine whose installer cannot honour them, rather than rendering a control that fails.
- **The composer's skill lookup is capability-gated.** `ChatInput` fetches `/api/skills` to dim dormant skills in the `/` palette; it reads `capabilities.skills` off the flag set AppShell threads down. Without that gate, Claude Code and Codex (`skills: false`) ran a full filesystem scan on every `/` keystroke.
- The skill store (`components/SkillsStore.tsx`, `/api/skills/store`, `lib/skills-registry.ts`) talks to skills.sh's public endpoints — `/api/search` (fuzzy for one word, semantic over descriptions for phrases) and `/api/download/{owner}/{repo}/{slug}` for SKILL.md details. The documented `/api/v1/*` surface needs a Vercel OIDC token, so browse views are category-seeded searches, never a scraped ranking. Well-known (non-GitHub) sources install as whole-provider bundles (`https://<domain>`) because the CLI has no per-skill selector for them; the UI says so.

### Update notifications (`/api/omp-update`, `/api/app-update`)
- Automatic in-app self-updating has been removed in favor of explicit user notifications and manual terminal commands.
- `GET /api/app-update` returns `updateAvailable`, the exact terminal command, and `managedBy` naming the channel that ships to this deployment. A container install (detected via `/.dockerenv`) is compared against the latest `nphil/Cody` GitHub release and updated with `docker pull ghcr.io/nphil/cody:latest`; anything else queries the npm registry for `@nphil/cody` and uses the detected install manager (`bun` vs `npm` via `detectInstallMethod`), e.g. `npm install -g @nphil/cody` or `bun add -g @nphil/cody`.
- `POST /api/omp-update` (`action: "check"`) runs `omp update --check` and returns `updateAvailable` plus `updateCommand: "omp update"`.
- `POST /api/omp-update` (`action: "restart"`) restarts active OMP sessions after a manual CLI update.
- Notifications in `AppShell` and the Cody card in Settings › System
  (`components/settings/SystemUpdates.tsx`) present the update notification
  alongside copyable terminal update commands.

