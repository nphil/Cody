# Disk and storage: growth bounds, janitor, low-disk gate, checkpoints

← Back to [AGENTS.md](../../AGENTS.md) · Full text of the sections AGENTS.md summarizes, moved verbatim; AGENTS.md keeps a short summary of each.

Sections in this file:
- Nothing Cody or its engine writes may grow without bound
- Disk hygiene: per-chat scratch, the janitor, the low-disk gate (`lib/disk/`)
- Disk exhaustion is a first-class failure (`lib/disk-space.ts`)
- Checkpoints must never snapshot a home directory or Cody's own state

### Nothing Cody or its engine writes may grow without bound
- Every store that grows per turn, per spawn or per screenshot needs an owner
  that prunes it, inside Cody (see `lib/harness/housekeeping.ts`) — never a
  host cron. Measured on the owner's instance before this rule: 21 GB of leaked
  checkpoint packs, a 5.2 GB memory DB, ~75 screenshots a day in /tmp, ~50 temp
  dirs per `npm test`, and 7,700 memories (88% of the store) that were Cody's own
  one-shot jobs (plan keeper, Distill, session namer, model planner) retained
  because their overlay's memory switch was ignored. Those junk memories were
  also RECALLED into real chats. When adding anything that writes per event,
  add its pruning in the same change.

### Disk hygiene: per-chat scratch, the janitor, the low-disk gate (`lib/disk/`)
On 2026-11-04 the owner's server hung when its disk filled: Cody's /tmp held
208 GB (50,193 top-level leftovers: test temp dirs, a cargo target dir per
attempt, toolchains) and /data 162 GB. Every chat inherited the shared /tmp and
nothing owned what it left. The host now only has native ZFS quotas (no cron,
no script, by the owner's choice), so Cody's own janitor is the ONLY cleanup.
- **Per-chat scratch** (`scratch.ts`). Every MAIN chat's engine (omp rpc and ACP;
  never sidebar, one-shots, terminals or logins) runs with
  `TMPDIR`/`TMP`/`TEMP`/`CODY_SCRATCH` = `<tmp>/cs/<12 hex>` (`CODY_SCRATCH_ROOT`
  moves the root). Short on purpose: unix sockets under TMPDIR are capped at 108
  bytes. The index `cody-scratch.json` (0600) maps a dir to every id the chat had
  (temp id → real id, omp's move to a new id), so a restart, resume or reboot
  reuses the same dir. Never removed on engine exit or idle dispose (a resumed
  chat still needs its venv or build dir); removed on chat delete unless another
  live engine runs in it, and by the janitor. `engineChildEnv(extra, { timeZone,
  scratchDir })` applies it and always sets `CODY_DISK_AREAS` (what the extension
  probes). Every main chat's engine also gets `CODY_DATA_SCRATCH=<data root>/<the same 12
  hex>` (`dataScratchRoot()`: env `CODY_DATA_SCRATCH_ROOT`, else `<agent
  dir>/cody-data-scratch`; the agent dir is on the data volume). It exists
  because per-chat `TMPDIR` is on /tmp, a different filesystem from the code
  checkouts, and some test harnesses need temp space on the SAME disk as the
  code (agents had been pointing `TMPDIR` at `~/tmp`, which then filled with
  killed runs' leftovers). `scratchEnv(dir)` makes it (0700, lazily, on every
  spawn) and refuses a root that is the temp dir, home, agent dir or scratch
  root. Lifetime = the tmp scratch's: kept across restarts, removed by
  `removeScratchDir` together with the tmp dir (chat delete, janitor), and a
  data dir that no index entry and no tmp dir owns is an orphan
  (`listOrphanDataScratch`) that the janitor removes after `scratchIdleDays`
  (never a live chat's, never one a process uses, only with a readable process
  table). A chat whose tmp dir a reboot emptied keeps its data twin until its
  index entry is forgotten (30 days). The Settings disk card's per-chat size is
  tmp + data bytes; the janitor's disk budget pass now looks at both disks and
  only removes a chat's scratch if it holds something on a disk that is over
  budget. Tests that start real sessions must point `CODY_SCRATCH_ROOT` inside
  their private root. `lib/bash-output.ts` also accepts
  `<scratchRoot>/<12 hex>/pi-bash-*.log`.
- **The janitor** (`janitor.ts`, `sweep.ts`, `walk.ts`, `transcripts.ts`,
  `mentions.ts`; settings in `cody-disk.json` via `settings.ts`; last report in
  `cody-janitor-report.json`). Hourly, single-flight, never throws. Removes the
  scratch of chats idle `scratchIdleDays` (default 3; a live chat's never),
  orphan scratch dirs, top-level entries of the temp dir idle `tmpIdleHours` (24)
  and top-level DIRECTORIES of `~/tmp` idle `homeTmpIdleHours` (72; files there
  are helper scripts and tokens and are kept), and checkpoint shadow repos past
  `checkpointMaxAgeDays`/`checkpointMaxGb` (never a live workspace's). Inside `~/tmp` only, top-level directories whose NAME looks like a killed test
  run's leftover are swept after `testLeftoverIdleHours` (default 6, never
  longer than `homeTmpIdleHours`) instead of 72 h, under every other check
  (nothing inside changed, no process names it, no recent transcript names it,
  not a dot-entry/special/protected). `looksLikeTestLeftover` (`sweep.ts`)
  matches (a) a stand-alone 3–7 digit number that is not a pid in the process
  table now (`lumashow-ui-test-123456-abc`; a 4-digit 1970–2100 number is a
  year, not a pid; no process table → this shape never matches), or (b) a
  mkdtemp suffix: `-` or `.` then exactly six `[A-Za-z0-9]` with a digit and a
  letter (`paneldim-a1B2c3`). Everything else in `~/tmp` keeps 72 h. A temp
  entry goes only when ALL hold: nothing inside changed (mtime AND ctime) in the
  window, no process references it (one /proc scan per run: cwd, exe, root, fds,
  maps, cmdline, environ, bound unix sockets — environ matters because a venv's
  python resolves to /usr/bin), no chat file changed in 72 h names it in its
  recent tail (128 MiB per run), and it is not a dot-entry, special file, mount,
  symlink, the scratch root, the agent/home dir, the server cwd or `<tmp>/jiti`
  (the server's transpile cache: deleting it crashes the next import). Any doubt
  (truncated walk, `find` error, unreadable /proc) keeps the entry, and a second
  look runs just before the first removal. Above `budgetPercent` (70) used it also
  removes scratch of non-live chats idle ≥ 6 h, oldest first. Deletion is a
  separate niced `rm -rf`: Node's recursive rm floods the libuv pool every chat
  shares (measured 2.4 s stalls). Live chats are read from
  `globalThis.__ompSessions`; a registry that cannot be read keeps everything.
- **The low-disk gate** (`gate.ts`, thresholds in `status.ts`: low < 15 % free,
  critical < 5 %). At critical, `/api/agent/[id]` and `/api/agent/new` answer
  507 `disk_full` with a plain sentence before anything starts; commands that
  start NEW work are refused, while steer/abort into a running turn pass so a
  person can tell an agent to clean up. The outbox treats it as a final failure
  (Retry/Edit stay); scheduled sends and run recovery postpone and retry without
  using up an attempt. `describeEngineError` names ENOSPC/EDQUOT in plain words.
- **Model-only notes are hidden messages, never a `systemPrompt`.** The HomeLabber
  gate procedure (`cody-gate-guidance`, `cody-homelabber-gate.ts`), the disk rule
  (`cody-disk-rule`), the safety rule (`cody-safety-rule`, `cody-safety-rule.ts`:
  ask once before destructive work on other machines, ~512 bytes), the helper
  memory line (`cody-context-budget`) and the
  on-demand restore note (`cody-on-demand-restore`) reach an agent as ONE hidden
  custom message, `{ customType, content, display: false, attribution: "agent" }`,
  returned from `before_agent_start` (the clock, `cody-local-time`, does the same
  on every prompt). Why: omp treats ANY `before_agent_start` result that carries a
  `systemPrompt` as a replaced prompt (its `baseXdevCatalogDelivered` goes false)
  and then re-announces every xd:// and MCP tool as a user message ("device
  inventory changed": about 6.6k tokens with the usual roster, 19k in the lgtv
  chat) on 18.8.3 and 18.19.0 alike, so each such prompt carried the whole tool
  list a second time. A handler therefore returns a `message` and nothing else,
  and only when the note is not live: `noteIsLive(ctx, customType, content)`
  reads `ctx.sessionManager.getBranch()` from the end, and the note is live when
  the newest `custom_message` of that type has equal content with no
  `compaction`/`reset_boundary` entry after it (those drop what came before from
  the model's view); a branch it cannot read means "inject". The helper is copied
  into each extension (omp loads them with no Cody imports) and the tests pin the
  copies together. Costs: a note kept verbatim past a compaction is given once
  more, and a one-prompt subagent that compacts mid-run gets it again with its
  next prompt. Every type is in `HIDDEN_CUSTOM_TYPES` and `isModelOnlyNote`
  (`lib/message-display.ts`): the reloaded transcript hides it and
  `AgentSessionWrapper` drops its live `message_start`/`message_end`
  (`lib/rpc-manager.test.mjs` feeds each extension's own constant). A new note
  type goes in both lists.
- **The agent rule** (`lib/omp/extensions/cody-disk-budget.ts`, a fourth
  `--extension` for main omp chats, inherited by subagents): gives the
  "Scratch and disk budget" rule as ONE hidden message (`cody-disk-rule`, see
  "Model-only notes" above; sizes read once per process, so the text is fixed;
  it says those figures override any remembered one), and below 15 % free adds
  a hidden `cody-disk-low` line per
  prompt and an `additionalContext` note on tool results (throttled). Trap: in
  omp ANY extension that registers `tool_call`/`tool_result` vetoes
  `task.speculativeLaunch`, so the `tool_result` handler is registered lazily,
  only once a disk has been seen low. Constants mirror `status.ts` (tested). When `CODY_DATA_SCRATCH` is set the rule gets one more fixed line: tests that
  need temp space on the code's disk use `${CODY_DATA_SCRATCH:?}`, never `~/tmp`,
  `/data/home/tmp` or another fixed folder (text is fixed per process, so a
  live note is not repeated).
- **Helper-agent memory limit** (`lib/omp/extensions/cody-context-budget.ts`, a
  fifth `--extension` for main omp chats): for SUBAGENTS only, gives one hidden
  message (`cody-context-budget`) saying at what size omp summarises their history and to
  keep `context_notes` current. The size is what omp itself applies to that helper's model, read from
  `<agent dir>/config.yml` (re-read when its mtime changes: one `statSync` per
  helper start) by `resolveHelperLimit` in `lib/helper-memory-limit.ts`; the
  extension passes the live `ctx.model` (provider, id, contextWindow) so the
  per-model thresholds apply (Bun-only, no config → a generic line). The text is fixed per agent+model window+config (a changed line is added again, newest last) and it registers no `tool_call`/`tool_result` handler (see the disk
  note: that vetoes `task.speculativeLaunch`). The Behavior › Context card
  "Helper agents' memory limit" (`components/settings/engine/HelperMemoryCard.tsx`,
  logic in `helper-memory.ts`) edits that map through `/api/omp-settings`, which
  reads and replaces the `task.agentCompactionThresholdOverrides` map WHOLE
  (so the client spreads it and unknown agents survive), and toggles
  `compaction.experimentalContextManagement` (all chats, not only helpers).
- **Helper memory limit: one implementation.** The helper memory limit has ONE
  implementation: `lib/helper-memory-limit.ts` (`resolveHelperLimit`,
  `effectiveHelperLimit`, `limitTokens`, `clampPercent`, `parseOverride`). It
  mirrors omp 18.9+ `resolveCompactionPoint`, in this order: the agent's
  `task.agentCompactionThresholdOverrides[<agent>]` (a token count or "N%");
  else the entry for the helper's model in `compaction.modelThresholds`
  (`enabled` not false; exact `provider/id` key beats the longest prefix
  pattern ending in `*`; the value is `"f<N>"` = N% of the window shown as a
  fixed-size trigger, `"N%"`, or a plain number = a base token count with
  optional `reserveTokens`); else root `compaction.thresholdTokens`; else root
  `thresholdPercent`. `limitTokens` follows the engine's arithmetic: a token
  limit at or above the model's window means "window minus the reserve"
  (`max(15 %, reserveTokens ?? 16384)`; an impossible reserve falls back to
  15 %), a share is clamped to 1-99 % and floored. The model is optional:
  without it (the subagent chips and transcript header, whose progress events
  carry no provider/id: `subagentContextGauge` in `lib/subagent-format.ts`,
  config from `hooks/useHelperLimitConfig.ts`) only the override, root
  keys and the new window-minus-reserve and clamp rules apply; the helper's own
  prompt line (`lib/omp/extensions/cody-context-budget.ts`, which imports the
  module by relative path — its only Cody import) knows the model and so also
  honours `modelThresholds`. The Settings card
  (`components/settings/engine/helper-memory.ts`) uses the same module; never
  write a second copy. `compaction.modelThresholds` and
  `compaction.reserveTokens` have no `ui` in omp (hidden), so they stay out of
  the schema and the panel; a per-model editor belongs to the Models hub, not
  Behavior. `readNativeSettings` returns `compaction.thresholdTokens` /
  `thresholdPercent` (validated, round-tripped on write).
- **Settings › System › Disk space** (`components/settings/DiskSection.tsx`,
  `/api/disk`: GET for any signed-in user, POST `{action:"clean"}` and PUT
  settings admin-only): meters against the quotas, the five largest scratch
  folders by chat title, the undo-snapshot total, the last clean, "Clean idle
  scratch now", and the idle-days setting (the rest, including `testLeftoverIdleHours`, under Advanced).
- **What is using space (Settings › System › Disk space).** Admin-only (or an open instance); non-admins are told so, because the tree names every user's project folders. Files: `bin/cody-disk-usage.mjs` (scanner process: `scan --spec --out --partial`, `measure <path>`; allocated bytes, lstat only, one device, bounded tree), `lib/disk/usage.ts` (scan state, cache, labels, `readUsage`, `previewClear`, `clearUsageItem`, `clearOlderThan`, `pruneUsageCache`), `usage-rules.ts` (`REBUILD_RULES`, marker and candidate names, `labelFor`), `usage-types.ts`, `usage-chats.ts` (biggest/oldest chats), `lib/omp/gc-blobs.ts` (`omp gc --blobs --json [--apply]`), `lib/show-in-files.ts`, UI `components/settings/DiskUsage*.tsx`. Routes: `/api/disk/usage` (GET `?volume=data|temp`; POST `scan`, `preview`, `clear`, `clearOlder`), `/api/disk/chats?sort=size|oldest`, `/api/disk/blobs` (GET dry run, POST apply).
  - **Scan.** One at a time (the state is in the cache file's neighbour `.partial.json`), result cached at `<agentDir>/cody-disk-usage-<volume>.json` with its age; the Rescan button and a stale-page refetch are the only triggers. `pruneUsageCache` runs first in the janitor job: a dead scan's partial file goes, a result nobody read for 30 days goes. `data` = the filesystem holding the agent dir and home (plus the temp dir when it is on the same device).
  - **Labels** (`labelFor`): "Rebuilds itself" (build output), "Cache, downloads again", "Cody / engine data" (chats, checkpoints, scratch, blobs), "Engine files, keep" (tools, anything else in the agent dir), everything else "Your files, review yourself" with NO delete button.
  - **Clear refusal chain** (`previewClear` then `clearUsageItem` repeat it live): absolute normalized path, real directory not a link, parent realpath equals the path, inside home or temp but not equal to them, not inside or holding the agent dir, no `.git` segment, not the server's cwd, live label must be deletable, not a live chat's folder, not mentioned by a running process, measured complete and quiet 15 min. The confirm shows the exact measured size and what rebuilds. Single-flight; the batch ("clear all build output older than N days", default 14) is capped at 100 items / 8 min and reports `stoppedEarly`.
  - **Chats / checkpoints / scratch / blobs.** Never deleted by path: chats use `DELETE /api/sessions/<id>`, checkpoints and scratch point at "Clean idle scratch now", blobs use the engine's own sweep.
  - **Tests.** `usage-rules.test.mjs`, `usage.test.mjs` (a real scanner run, on tmpfs when there is one: some disks, ZFS especially, compress and report a fresh file's size late), `usage-chats.test.mjs`.
- **Background services (Settings › System › Services).** `lib/omp/services.ts` wraps `omp ps --all --json`: list + stop/kill of the background services an agent started (a bash call with a `name`). It reads BOTH answer shapes by data shape, never by version. omp ≤ 18 prints an array of per-project service managers (stop by name + folder). omp 19 prints `{daemon, reports:[{scope, units}]}` from ONE per-user daemon: stop by the unit's `id`; only `kind:"proc"` units in a project or machine-wide scope count as services (live-chat terminals `external`, engine modules and session-scoped units are not listed) and the `__omp_worker_shell_process --source … --` wrapper is stripped from the command. `omp ps` never starts the daemon (with none running 19 prints `{"reports":[]}`). `app/api/services/route.ts` is admin-only and validates the request against the live list (19: by `id`; ≤18: by name, folder and scope) before stopping anything.
- **Old service managers after an in-place engine update.** omp 19 does not adopt the per-project managers (`__omp_worker_daemon_broker`) an 18 engine left running, and its `omp ps` cannot list them. When the answer has the 19 shape, `readServiceBoard()` counts those processes (a whole `__omp_worker_daemon_broker` argument in `/proc/<pid>/cmdline`, same uid) as `oldManagers`; the card then shows a notice and **Stop old services** (`POST {action:"stopOld"}` → SIGTERM via `stopLegacyBrokers`). A stopped manager shuts its non-`detached` services down (2 s grace); `detached` ones survive and stay invisible. A host update that restarts the container needs none of this (`docker stop` ends every old process, so the update scripts have no cleanup step). Optional tidy of the old state: `rm -rf /data/home/.omp/run/daemons`.
- **Replay data (Settings › System › Disk).** `lib/omp/gc-strip.ts` + `app/api/disk/replay-data/route.ts` drive `omp gc strip-replay-data` (18.19+; feature-detected, hidden on 18.8.3): GET previews bytes saved, POST applies. Admin only. `gc.autoCompress` is deliberately not exposed (APFS/NTFS only, no-op on Linux).

### Disk exhaustion is a first-class failure (`lib/disk-space.ts`)
- The instance data dir is finite and often quota-capped (a ZFS dataset on
  Unraid appdata). When it fills, npm dies with `errno -122` — EDQUOT, which
  libuv has no name for, so npm prints "Unknown system error -122" and the
  admin sees what looks like a Cody bug. `describeDiskError()` matches the
  NUMERIC errno (-122 linux, -69 macOS) as well as EDQUOT/ENOSPC text,
  because the unnamed form is the one that actually shows up.
- Engine installs preflight both filesystems they touch — the tools prefix AND
  the npm cache (`$npm_config_cache` else `$HOME/.npm`), which are frequently
  different mounts and where the cache is the one that filled in the field.
  Unreadable free space NEVER blocks an install: unknown is not empty.
- `/api/info` serves `storage` for the agent dir and the Info panel turns the
  row warning-colored under 2 GB, so the condition is visible before it bites.
- **The preflight threshold is measured, not fixed.** npm updates a package by
  renaming the old tree aside and unpacking the new one, so an update needs
  room for BOTH. omp is ~1.4 GB installed (two ~160 MB native addons among the
  rest), which a flat 512 MB floor waved straight through into the failure it
  existed to prevent. `requiredFreeBytes()` measures the installed tree and
  demands `size + 256 MB`, falling back to the floor only for a first install
  or an unmeasurable tree.
- **An interrupted install poisons every later one.** npm leaves its
  rename-aside tree (`@scope/.name-XXXXXX`) behind, then tries to rename onto
  that exact path next time and fails `ENOTEMPTY` forever — one out-of-disk
  install permanently blocked updates on a real instance until the directory
  was deleted by hand. `cleanStaleInstallDirs()` sweeps them before every
  install, matching npm's pattern for that package only.
- **npm exiting 0 is not proof the engine runs.** A disk-full install left a
  TRUNCATED native addon that loaded fine as a file and then killed the
  process with a Bus error on every invocation — Cody had reported the engine
  as installed. Installs now probe `<binary> --version` before reporting
  success and fail with the probe's own error otherwise, which also surfaces
  the revert affordance.
- **Trap — `formatBytes` lives in `lib/format-bytes.ts`, not `disk-space.ts`.**
  The latter imports `node:fs`; a CLIENT component importing from it pulls
  `fs` into the browser bundle and fails the build with "Can't resolve 'fs'".
  Typecheck and unit tests both pass — only `next build` (or loading the page)
  catches it.

### Engine database health (`bin/cody-engine-db.mjs`, `lib/omp/engine-db.ts`, `/api/engine-db`, `components/settings/EngineDbSection.tsx`)
- **Why.** omp keeps saved logins, credential blocks, settings, caches and usage history in one SQLite file, `<agent dir>/agent.db`. On 2026-11-07 the indexes of its `cache` and `usage_history` tables were damaged (84 `integrity_check` problems). omp could no longer save a fresh usage report for one login, kept serving a five-day-old one, and nothing said so. Likely cause: omp before 18.16.0 used process-wide POSIX locks, so any second open of the file inside the engine process (its read/search tools, eval, `cp`) released the engine's own locks (omp issue #15586; 18.16.0 moved to OFD locks).
- **The check.** `bin/cody-engine-db.mjs check <db>` runs the full `PRAGMA integrity_check` on a read-only connection in ITS OWN process (never in the server: it would stall every request; never in an engine: see above). `classifyIntegrity` maps each line to a table through the tree's root page or the index name: `ok`; `derived` when every blamed table is in `DERIVED_TABLES` (`cache`, `usage_history`, `client_usage`, `notice_claims`: data the engine refills) and nothing is unattributed except unused pages; `critical` for any other table, a tree or index the schema does not know, a line it does not recognise, or a check SQLite itself gave up on ("check stopped early"); `unreadable`; `absent`.
- **The repair** (`repair <db> <backup dir>`), only for `derived`: a page-level backup first (`node:sqlite` `backup`, newest `KEEP_BACKUPS` = 3 kept in `<agent dir>/cody-engine-db-backups/`), then ONE `BEGIN IMMEDIATE` transaction: for each damaged table read every row that still reads, remove the table's and its indexes' rows from `sqlite_master` with `writable_schema` (NOT `DROP`: DROP walks the damaged trees to free their pages and fails on a page two indexes both claim), recreate the table and indexes from their own SQL, reinsert. It commits only when `integrity_check` then blames no table and a SHA-256 over every row of every other table equals the one taken before; anything else is `ROLLBACK` and the file is as it was. The abandoned pages are reclaimed by a `VACUUM` after the commit. No file is renamed, so engines holding the store open keep working and SQLite's locking orders them behind the transaction. Proven on a copy of the damaged live file: `repaired`, 96,407 cache rows and 1,351 usage rows kept, logins and settings identical, about one second.
- **When.** `lib/omp/engine-db.ts` `checkEngineDbIfDue` runs from `lib/harness/housekeeping.ts` (first pass a minute after boot, then when the last check is older than 6 h) with automatic repair; `watchEngineCrashesForDbCheck` runs one 30 s after an engine crash (once per burst). One run at a time (`globalThis.__codyEngineDb`). The last check and repair are stored in `<agent dir>/cody-engine-db.json` (0600, atomic).
- **What the owner sees.** `critical`/`unreadable`, or a repair that failed, pushes notification kind `engineDbDamaged` once per distinct fault (`describeEngineDbFault`; remembered only when someone was actually told). Settings › System › "Engine database" shows the verdict in plain words, last check, last repair with rows kept, backups, a warning when the installed omp is older than 18.16.0 (`ENGINE_DB_SAFE_OMP`), "Check now", and "Repair now" only when the damage is `derived`. Cody never repairs damage that reaches logins or settings; that needs the owner (offline rebuild or signing in again).
- **Prevention.** The disk rule every agent gets (`cody-disk-budget.ts` `budgetRule`) now says never to open, read, search or copy the engine's data files with the agent's own tools. Cody's own readers of `agent.db` (`lib/openrouter/key.ts`, the `bin/cody-omp-*.mjs` helpers, this checker) all run outside the engine process through SQLite.
- **Traps.** The helper must stay plain `.mjs` with Node built-ins only (it is spawned with `process.execPath`). Node's bundled SQLite words tree problems `Tree <root> page <n>`; a build that words them differently lands in `critical`, the safe side. Tests corrupt real temp databases (`bin/cody-engine-db.test.mjs`).

### Checkpoints must never snapshot a home directory or Cody's own state
- Shadow repos live under the AGENT dir, keyed by a hash of the workspace
  path. Two consequences bit a production instance hard:
  - A session that opened `/data/home` as its workspace grew a **3.5 GB**
    shadow repo out of `.npm`, `.gradle` and a node_modules tree — those roots
    carry no `.gitignore`, so nothing was excluded. `isUncheckpointableRoot()`
    now refuses home, filesystem roots, and the agent/data dir (which would
    otherwise feed on its own output). Refusal returns null, the established
    "no checkpoint here" answer every caller already tolerates.
  - `checkpoints.test.mjs` created workspaces in `/tmp` but the shadow repos
    followed `getAgentDir()`, so every test run inside the container leaked
    into live appdata — **465** stale `cody-ckpt-*` repos. The test now sets
    `PI_CODING_AGENT_DIR` to a temp dir BEFORE importing the module. Any test
    touching agent-dir state must do the same.
- A second production failure was /data/home/LumaShow: it is not a git repo,
  has no .gitignore, and contains about **4.3 GB** of untracked files (including
  a ~1 GB Android NDK under tools/, 148 MB of tarballs under downloads/, a
  538 MB disk image under backups/, and Rust target/ trees). Every 15-second
  git add -A timeout left another 400–530 MB temporary pack/object behind:
  **52 leaked packs used 21 GB**, and there were **zero successful checkpoints**.
  Each send waited 15 seconds or longer before reaching the agent.
- New shadow repos exclude common dependency, compiler and cache dirs:
  node_modules/, target/, .gradle/, .venv/, venv/, __pycache__/,
  .pytest_cache/, .mypy_cache/, .ruff_cache/, .next/, .nuxt/, .svelte-kit/,
  .vite/, .output/, .turbo/, .cache/, dist/, and coverage/. NOT `build/`: in
  plenty of projects that name holds source, and an excluded directory quietly
  drops out of every undo snapshot.
  Each snapshot measures untracked files and excludes files larger than 20 MB using
  escaped, workspace-root-anchored literal patterns in the shadow repo's info/exclude.
  Those per-file rules are regenerated every time, so a file that shrinks can be
  captured later. Never exclude tracked files that grow; restore must be able to
  put those back.
- Sends spend at most 14 seconds on a snapshot. A timeout returns null and starts
  one low-priority warm-up (up to 10 minutes); further sends skip immediately
  while it runs. Restore uses the same per-workspace queue and waits for that
  warm-up. If it fails, cody-backoff.json skips snapshots for six hours; a later
  successful snapshot clears the marker.
- After a timed-out git process is killed, temporary tmp_pack_*, tmp_obj_*, and
  the fresh index.lock it left are removed. The first shadow-repo use in each
  process also sweeps those leftovers and removes an index.lock older than the
  snapshot timeout.


Deletes by an agent outside its workspace go through the delete guard (trash, audit log): `docs/agents/safety.md`. Cody's own scratch cleanup uses the real `rm` (`removeTree` in `lib/disk/walk.ts`).
