# Subagent integration

← Back to [AGENTS.md](../../AGENTS.md) · Full text of the sections AGENTS.md summarizes, moved verbatim; AGENTS.md keeps a short summary of each.

### Subagent integration (`lib/subagent-types.ts`, `lib/subagent-history.ts`)
- **Lifecycle + progress, never "events"** (`SUBAGENT_SUBSCRIPTION_LEVEL` in
  lib/rpc-manager.ts). omp's events level forwards every child's streaming
  delta as a `subagent_event` carrying the FULL message so far (~70 KB each).
  Measured on a real session: five children thinking at once wrote 5.3 GB in
  five minutes. omp spills output Cody has not read yet to a temp file
  (`/tmp/omp-rpc-output-*/output`) and drains it at a few hundred KB/s, so
  every later frame of that session — replies, `agent_end`, the answer to
  `get_subagents` — arrived hours late and the roster could never refresh.
  Progress frames (omp-throttled to ~7/s per child, ~11 KB) carry what the UI
  shows. If a session looks frozen, check that temp file's size first.
- **Live detail**: `subagent_progress` frames carry the full `AgentProgress`
  object — `lib/subagent-types.ts` parses it defensively into
  `SubagentInfo.progress` (current tool/intent, tokens, cost, context
  gauge, resolved model, retry state, detached flag, agentSource). The
  composer chips surface the current activity + telemetry line; retry
  (`⟳ retrying N/M`) takes precedence over the tool line. The transcript
  dialog's activity list is derived from successive progress frames
  (`activityFromProgressChange`: tool started, model switch or fallback,
  reasoning change), and each frame bumps the child's transcript version so
  an open dialog follows new output. omp 18.4+ adds `currentToolIntent`
  (cleared per call, unlike the sticky `lastIntent`), `currentToolArgsKey`
  and `recentTools[].{intent,argsKey,isError}`; `subagentActivityIntent`
  prefers `currentToolIntent` for the chip and the dialog's tool line, and
  falls back to `lastIntent` on 18.3 frames.
- **The roster is run-scoped, on purpose** (`useAgentSession`): the composer
  panel is a live view of the CURRENT run, newest activity first (actives
  lead, then settled, both newest-first — `selectVisibleSubagents`). It is
  NEVER seeded from on-disk history: run end drops finished children and
  keeps ones still working (background/async tasks outlive the main turn).
  A progress frame for a RUNNING child the roster does not know adopts it —
  that is how a child reappears after a session switch or a missed
  `started` frame; `mergeSubagents` refuses terminal frames for unknown ids
  outside a run so late completions cannot resurrect chips. Seeding the
  roster from the parent file's task history is the removed design that
  bloated long conversations to 20+ stale chips — do not bring it back; past
  runs stay reachable through each task call's in-message summary
  (TaskResultPanel). `get_subagents` snapshots rehydrate the LIVE roster on
  mount of ANY live session (main agent idle or not), as soon as the event
  stream opens (a 600 ms timer is only the fallback for a slow stream; the
  server subscribes a live session's stream before answering, so no frame
  falls between snapshot and stream), after SSE reconnect, on send, and on
  the reconcile poll. The `/subagents` route is usage-only: it returns
  `subagentUsage` (`refreshSubagentUsage`) and never parses the parent file
  (its old roster payload had no reader and cost a second full parse of a
  running chat's file on every switch: 1.4–2 s on a 185 MB session).
  The transcript scan runs in slices (`lib/subagent-usage-service.ts`), joins a
  scan already running for the chat, and answers a chat it served before with
  its previous total plus `stale: true` if the rescan outlasts 250 ms; the
  per-file scan cache (8,192 files) is persisted as `cody-subagent-usage.json`
  in the agent dir and pruned of deleted transcripts.
- **Running helpers are replayed on attach** (`lib/subagent-live-frames.ts`):
  the session wrapper keeps the newest `subagent_lifecycle` and
  `subagent_progress` frame of every helper it saw start and not finish, and
  the events route sends them to each newly attached stream that asks
  (`?replay=1`; the web page does). A page opening a
  busy chat paints its panel as the stream opens instead of waiting for a
  `get_subagents` answer queued behind the engine's running command. Terminal
  frames drop a helper (a late progress frame cannot resurrect it), progress
  for a helper never seen starting is left to `get_subagents`, the map is
  capped at 64, and a restart or close clears it with the pending dialogs.
- **On-disk history** (`lib/subagent-history.ts`, `/api/sessions/[id]/subagents*`):
  omp persists each subagent's transcript to the parent session's sibling
  artifacts dir (`<session-dir>/<subagent-id>.jsonl`) and the parent file's
  task toolResults keep `progress[]`/`results[]` snapshots (read by each task
  call's in-message summary). The transcript route (`?tail=1` newest page,
  `?beforeByte=N` the page before N, `?fromByte=N` forward) reads ONLY the
  bytes a page needs (`readSubagentTranscriptPage`: fd range reads, 64 KB
  newline scans, one reusable buffer) — never the whole file, so there is no
  size cap any more (real transcripts are 14–21 MB; a page costs ~2–10 ms and
  ~110 KB whatever the file size). Every page is whole JSONL lines:
  `fromByte`/`nextByte` are line starts, `offsets[i]` names the line each
  message came from, `endByte` is the end of the last COMPLETE line (a line
  still being written is never returned). A page is ≤256 KB and ≤200 lines,
  except that one longer line comes back whole up to 8 MB (beyond that: one
  "Entry omitted" placeholder). `slimSubagentMessage` bounds each message
  before it ships: `providerPayload` and `thinkingSignature` (over half of a
  real assistant line, never rendered) are dropped, rendered strings over 64K
  chars get a visible "… truncated" marker, inline images over 512 KB become a
  note. `get_subagent_messages` (RPC-registry-gated, forward-only, starts at
  the OLDEST page) is only a fallback for a running child whose file the disk
  reader cannot find. The dialog reads the final output — `<id>.md` via
  `?mode=completion` (bounded read) with a live `get_subagents` snapshot
  fallback for header enrichment.
  **Tool-result images** (`read` of a PNG, `preview_screenshot`) are deferred like the main chat's (`deferMedia`, `isDeferrableToolResultImage`): `readSubagentTranscriptPage(..., { imageUrl })` replaces each with a url-source block pointing at `GET /api/sessions/[id]/subagents/[subagentId]/media?offset=<line byte>&entryId=<id>&index=<n>`, so `MessageView`'s normal `ClickableImage` shows the thumbnail and opens the lightbox. Before this, helper lines kept `data: "blob:sha256:<hex>"` (omp stores images in the blob store, and the page reader never resolved it) and the card drew a broken `data:…;base64,blob:…` image, i.e. only the "Read image file …" text. The media route reads ONLY the addressed line (`readSubagentTranscriptImage`: the offset must be a line start, the entry id must match, only `toolResult` images count, line cap 8 MB, blob ref resolved by `readBlobRefSync`, hash-checked), after the same `resolveSessionPathOr404` ownership check and `resolveSubagentArtifact` realpath confinement as the transcript route; unaligned or unknown refs are 404, malformed refs 400. Offsets are stable because transcripts are append-only, so the response is cached for a day. Images in `user` messages and the RPC fallback path are not deferred. Proof: `lib/subagent-history.test.mjs`, `lib/subagent-media-route.test.mjs`.
  IDs can be explicit task names with spaces/punctuation: validate a bounded safe
  filename component and retain realpath confinement, not an AdjectiveNoun regex.
- **Helpers hold `shared_browser`, and a helper's screenshot is not what `tab.screenshot()` returns.** omp gives host tools to the main chat only, so the shared browser is an omp EXTENSION (`lib/omp/extensions/cody-shared-browser.ts`, definition in `lib/display/shared-browser-definition.ts`, the same shape as `run_on_worker`): a helper inherits the chat's `CODY_SHARED_BROWSER_*` environment, its call reaches `/api/internal/display` with the chat's scratch-folder token, and the browser it opens is its PARENT chat's, the one in the Preview panel. It costs a helper with a shell one catalog line (about 238 characters per request) and a helper with neither `bash` nor `eval` (`scout`, `security-reviewer`) nothing: the extension switches it off at `session_start` there. Helpers that skipped it launched their own Chromium in `eval`, and `await tab.screenshot({})` returns a file PATH (omp's `emitScreenshot`), so `Bun.write(file, await tab.screenshot())` wrote path text into a `.png` and `read` of it showed `/tmp/…/omp-sshots-….png` as the file's one line (transcripts of 2026-12-16; not Cody's image deferral, which resolves real PNG reads fine). `tab.screenshot({path})` saves real bytes; the extension's result says so. Detail and measurements: `docs/agents/display-preview.md` (The shared browser).
- **The transcript dialog** (`SubagentTranscriptDialog` → `SubagentTranscript`,
  `useSubagentTranscript`, `useTranscriptScroll`). Top to bottom: fixed header,
  Result (once `<id>.md` exists; folded when long), Task (collapsed), Transcript,
  steer footer. The dialog body is the ONE scroll container (the old nested 50dvh
  scroller and its height/maxHeight flip are gone) and the popup has a fixed
  height, so nothing resizes when pages land or the child finishes. The
  transcript mounts with the dialog and fetches only while it is open.
  - **Same rows as the chat.** Rows are the main chat's `MessageView`
    (`activityDisplayMode="compact"`, thinking collapsed, tool calls as the
    normal cards with results attached by id; a toolResult is never a row of its
    own). `allowDistill={false}` plus no session/entry id: a subagent row can
    never request a summary or fetch anything. Row keys are the line's byte
    offset, never an array index — pages are PREPENDED.
  - **Bounded, not virtualized.** The window keeps at most `MAX_WINDOW_MESSAGES`
    (400) messages; past that `trimWindow` drops the page farthest from the
    reader (never the page under them) and "Show earlier" / the auto-load /
    "Jump to latest" bring pages back. Chosen over `content-visibility: auto`
    because a row's cost here is React script time, not layout (measured in dev
    for 22 rows: layout 20 ms, style 18 ms, script 688 ms) — which
    content-visibility cannot skip — and exact row geometry keeps the scroll
    anchor exact. The 20 MB file never costs more than the window.
  - **Paging.** ONE "Show earlier" control at the top, only while earlier
    content exists; the previous page also loads on its own once the reader is
    within 240 px of the top (rate-limited: 250 ms, 2 s for a flip of direction,
    so a window that renders almost nothing cannot loop). There is no forward
    button: a running child's new lines append through the throttled
    `transcriptVersion` (600 ms, one more fetch ~1 s after the child settles),
    and a trimmed window walks down by itself near its bottom.
  - **Follow vs read** (`lib/transcript-scroll.ts`). Pinned: every commit and
    every content resize re-pins the bottom with an INSTANT scroll. Reading:
    nothing scrolls the reader; the row at the top edge is held (stable key +
    offset) through a prepended page, a trimmed page or a row expanding above
    them. Our own writes are told apart by VALUE (`pinnedAfterScroll`), so there
    is no window in which the reader's scrolling is ignored; wheel up, a
    downward finger drag, Up/PageUp/Home or a scrollbar drag unpin at once,
    returning within 40 px re-pins, and a click on any control inside the
    scroller (opening a card, "Show earlier") unpins too so growth never drags
    the reader. "Jump to latest" shows when rows arrived while reading, or when
    the window was trimmed away from the live end (it reloads the newest page).
    The scroller sets `overflow-anchor: none` and `scroll-behavior: auto` so the
    browser's own anchoring and smooth scrolling never fight this.
  - **Entry point.** The dialog opens only from the live roster's composer
    chips. A finished session has no chips (the roster is run-scoped) and
    TaskResultPanel rows are not clickable, so past runs' transcripts have no
    way in today.
- **In-message task summary** (`components/MessageView.tsx` TaskResultPanel):
  the session reader allowlists a SIZE-BOUNDED subset of `task` toolResult
  details (telemetry only — no `output`/`stderr`, long text truncated to
  240 chars, `lib/session-reader.ts` `keepTaskToolResultDetails`), and
  expanded `task` tool calls render a per-subagent summary (status, agent,
  task, tokens/cost/duration/model, async marker) above the raw result text.
- **Chip extras**: agent-source labels (`user`/`project`), nested-subagent
  count (`inflightTaskDetails`/`extractedToolData.task` progress), and the
  `⤴` async marker (live `detached` flag or history `details.async`
  presence). Shared formatters live in `lib/subagent-format.ts`.

A `task` call is summarised on its card by `lib/task-call-preview.ts` (batch:
"N subagents: names", omp 18.19 `task.steps`: first step plus "(N steps)").
Since omp 18.18 a parent agent's message to a running subagent is a `user`
message carrying `parentIrc {from, body}` beside the model-facing `<irc …>`
wrapper; `lib/irc-display.ts` turns it into the same incoming-IRC card peers
use, so a subagent transcript shows the plain text and the sender. omp 18.17+
puts `progress`, `broadcast`, `replyTo` in the IRC message details; the card
shows them as small tags. `AgentProgress.stage`/`watch` (omp 18.19) come only
from the completion probe, which omp never runs under RPC, so Cody does not
read them.

**Live progress of a running helper.** At subscription level `progress` omp sends `subagent_progress` about once a second with `progress.currentTool`, `currentToolArgs` (a bash command, cut at ~100 chars), `currentToolStartMs` (epoch ms), `toolCount`, `tokens`, `cost`, `durationMs`. It does NOT stream a helper's tool output (`recentOutput` is assistant text, `recentTools` is empty while a command runs; omp forwards `tool_execution_update` only for nested `task` calls, and the only levels are `off|progress|events`), so a helper build cannot show a tail. Cody shows what is true: the chip appends `HelperToolClock` (`components/ElapsedClock.tsx`) once one tool has run 8 s, and `SubagentTranscriptDialog` renders a "Running now" strip (`HelperNowRunning`: tool, intent, command, clock, and for bash a note that output is not streamed). The dialog takes the live roster entry as `liveProgress` because its `subagent` prop is a click-time snapshot. Elapsed uses `helperToolStart(currentToolStartMs, firstSeenAt)` so a skewed browser clock cannot show a negative or huge time.

**Tier visibility: why an expensive helper started, and what each kind costs.** `lib/helper-tier.ts` (pure, no model call). `isExpensiveHelper` is true for `heavy-task`, `deep-task`, and any agent whose `progress.modelRole` (or a `modelOverride` entry) is `default` or `slow` (`pi/` and `@` prefixes ignored); `task`, `smol` and the rest are cheap. For those helpers the chip (`SubagentsPanel`) and the top of `SubagentTranscriptDialog` show one line, `HelperTierReason`: "Why this tier: <reason>", or "Why this tier: no reason given" in a muted warning colour (`--status-warning` mixed into `--text-dim`). `helperTierNote` reads the assignment text the live frames and `get_subagents` snapshots already carry (`assignment`, then `task`, which also holds the shared context of a batch call); until that text has arrived it returns null, so a chip never claims "no reason" before the frame that carries the text. `parseTierReason` accepts a labelled line ("Why heavy-task: …", "Why this tier — …", "Tier reason: …", "Reason for using deep-task: …", "Escalation: …", markdown marks stripped), a heading of that kind with the first paragraph underneath, or a sentence naming the tier with "because/since". A bare "Reason:" / "Why:" is NOT taken (a task's own text uses them for its work). Reasons are cut at 200 characters. The agent descriptions tell the parent to "state why in the assignment"; this is what makes that visible.

The Subagents panel header also totals `progress.cost` per agent kind of the CURRENT roster (`tierCostTotals`, dearest first, kinds with no cost left out; `formatTierTotals` for the `aria-label`/title): "heavy-task $8.40 · task $1.20". One line, ellipsis, expensive kinds in the stronger text colour; the roster is run-scoped, so the totals are too. Proof: `lib/helper-tier.test.mjs`, the tier tests in `components/ComposerPanels.test.mjs`; strings `helperTier.*` (en/ja/zh-CN).

### Helper agents: which model each kind runs on, and moving a running one

Settings > Models > Helper agents (`components/settings/models/HelperAgents.tsx`,
omp only, English-only like the rest of Settings) lists every agent kind and
edits `task.agentModelOverrides` (and `task.agentCompactionThresholdOverrides`
through `lib/helper-memory-limit.ts`). `GET /api/omp-agents` builds the roster:

- Built-ins come from the omp binary itself (`unpackBundledAgents`, cached per
  binary), never from a frozen list: 18.22 ships `reviewer scout
  security-reviewer sonic task`; 18.19 also has `seance`. `lib/routing/request.ts`
  `BUNDLED_AGENTS` and `lib/routing/agent-roles.ts` `DEFAULT_AGENT_ROLES` stay the
  routing-side facts (a row's `codyDefault` is read from the latter).
- Custom agents are the files omp itself would find: the nearest `.omp/agents`
  above a project, `<PI_CODING_AGENT_DIR>/agents` (`~/.omp/agent/agents` before
  18.18.8). Precedence project > user > extension/plugin > bundled, first wins.
  `.claude/agents` is NOT read for task agents. A file needs string `name` AND
  `description`; `main`/`sub` are reserved; unquoted `model: @slow` is invalid YAML
  and omp skips the file (real files quote it). Agents shipped by omp extensions
  or Claude plugins are not listed.
- A row's "why": the setting here > the agent file's own `model:` > the model of the
  chat that starts it. A file `model` of `default`/`@default`/`*`/`pi/default`
  follows the chat, while an override `@default` PINS the configured Default role's
  model (the LumaGame `heavy-task` case: `task: {agentModelOverrides: {heavy-task: "@default"}}`).
- Rows named in `DEFAULT_AGENT_ROLES` reset to that default role explicitly; other
  rows reset by deleting the override. A role keeps its fallback chain; an exact
  `provider/model` has none (the row warns). Cody never writes `model:` into an
  agent file. Writes go through `useConfigWriter().enqueue("settings", …)` so they
  never interleave with the Behavior/Assignments editors.

#### Reasoning level per helper kind

Each row also has a Reasoning dropdown: Auto (writes nothing), then the levels of
the model the row runs on, Off included only where the model can turn thinking off. How omp stores and applies one was proved
on a real omp 19.4.0 child (and staging 19.4.1) against a fake Anthropic server,
reading the helper's own `output_config.effort` request and the
`thinking_level_change` entry in the helper's session file
(`lib/omp/helper-reasoning.test.mjs`, lab `lib/omp/fixtures/model-controls/rpc-lab.mjs`):

- The task tool's own `effort` (`lo`/`med`/`hi`) is NOT a level name: omp maps it onto the
  model's supported range (`thinking/levels.ts` `resolveTaskEffortLevel`): lowest, middle,
  highest. On Sonnet 5.5 (low…max) `med` is high and `hi` is max, which a chat reported as a
  Cody bug on 2026-12-01. It outranks this row's level; `task.maxEffort` and the parent cap (below) clamp it.
- The level is the `:level` suffix of the override string:
  `task.agentModelOverrides.<agent>: "@task:medium"` or `"provider/model:medium"`.
  No other setting stores one (an agent file's `thinking-level` is not allowed here).
- No suffix: omp's own choice (the role's own level, else the model's default),
  nothing recorded. `@slow` runs at the role's own `:high`; `@slow:low` replaces it.
- `task.maxEffort` is NOT a ceiling on a stored level: `@task:xhigh` with
  `maxEffort: high` ran at `xhigh`. omp caps only an agent's own `effort` request
  (and a per-call model); that request also beats the stored level. So Cody
  disables the levels above `maxEffort` (read by `readTaskMaxEffort`) and flags one
  hand-written above it.
- omp 19.8.5+ never lets a helper think harder than the chat that starts it: the
  parent's current level caps the stored `:level`, `auto`, effort hints and later
  changes (a parent thinking `off` starts helpers with thinking off). Proved on
  19.8.9: `@task:xhigh` under a `high` chat ran at `high`. `task.capEffortAtParent:
  false` (19.8.7+) turns it off. `GET /api/omp-agents` reports `capsAtChatLevel`
  and the page then says so in one line; Cody never writes the setting.
- A level the model lacks is clamped by omp to the model's highest; on a model with
  no ladder it passes through. `off` sends no thinking
  (on a model that cannot turn thinking off, 19.8.8+ runs its lowest effort).
- A role with a level keeps its fallback chain (with `retry.fallbackChains.task`
  and a refused helper model the helper moved to the chain's model, level
  carried); an exact model has none, with or without a level.
- `@default:low` pins the Default role's model, not the chat's. A row that follows
  the chat therefore cannot hold a level, and its dropdown is locked with that
  reason. A row whose model comes from the agent file gets the file's model
  written as a setting when a level is chosen.
- "Change model" in the helper window still writes a bare selector, so keeping the
  setting there drops the row back to Auto.

"Change model" in the helper window (`components/SubagentModelSwitch.tsx`, shown
while the helper runs, omp chats only, hidden when `cancel_subagent` is
unsupported). No omp RPC changes a running helper's model (re-proved on real omp
19.1.0 frames: `set_subagent_model` and `set_subagent_thinking_level` are unknown
commands, a `subagentId` on `set_model` is ignored and the helper keeps its model,
`lib/omp/model-controls.test.mjs`), so
`POST /api/agent/[id]/switch-helper` (`lib/omp/agent-switch.ts`, `switchHelper`):

1. leaves the model choice first: checkbox on -> `setAgentModelOverride` (config
   override, works on every omp with `agentModelOverrides`, no restart);
   checkbox off -> a one-shot entry in `<CODY_SCRATCH>/cody-agent-switch.json`
   (30-minute expiry, 20 entries max);
2. `cancel_subagent` (answer `{cancelled:false}` -> `already_finished`; the entry
   is taken back, a setting already saved stays);
3. a steer `prompt` telling the main agent the user moved the helper and to start
   the job again with the same agent (with the helper's transcript path);
4. a `helper_switched` chat line (`lib/engine-crash.ts`, rendered as a calm status
   row, not the red crash alert) and a live `notice`.

The one-shot is read by `lib/omp/extensions/cody-agent-switch.ts` on
`before_subagent_spawn` (omp 18.19.0+; `SPAWN_HOOK_SINCE`). Older engines answer
`needs_setting` and the dialog forces the checkbox on. The extension is added to
every omp chat launch (`buildEngineRpcLaunch`), so a chat started before this
release does not have it. Limits: the one-shot keeps the ORIGINAL role's fallback
chain; if several helpers of one kind start together the first takes the entry; the
file is per chat; the extension registers no `tool_call`/`tool_result` handler
(those disable `task.speculativeLaunch`).

Proof: `lib/omp/agent-roster.test.mjs` (real engine when `CODY_OMP_BIN` is set),
`agent-model-overrides.test.mjs`, `agent-switch.test.mjs`, `lib/helper-agents.test.mjs`, `lib/omp-agents-route.test.mjs`, `lib/omp/helper-reasoning.test.mjs`;
end to end, a real omp child plus a mock Anthropic server held the helper's model
request open, then the switch showed the aborted request, the note in the main
agent's next request and the new helper naming the chosen model.

**omp 19.0.0 (proved on the real binary and a mock Anthropic server, 2026-11).** `before_subagent_spawn` is unchanged and still fires: with a pending-switch file for `agent:"task"` the helper's model request went to the switched model while the main chat stayed on its own, and the file's entry was consumed (also on 18.20.1). A helper still starts with three auxiliary "solution space" requests on both engines (not new). `lib/omp/agent-roster.test.mjs` passes against 19.0.0 and 18.20.1, so the roster, `set_subagent_subscription` and `subagent_lifecycle` frames are unchanged. The helper chip's "→ tool: intent" text and `lib/subagent-history.ts` read the tool call's `i` field, which omp 19 stops asking for in RPC; `cody-launch-defaults-intent-tracing.yml` turns it back on for Cody chats (a helper request then carries ~155 more tokens in its cached prefix). [INFERENCE] Not exercised: omp 19's model-generated `/tan` agent names and the Tern live cards (interactive-terminal features), the always-on shared LSP tool for helpers, and the reworked completion probes.

### Helpers of an ACP engine (`lib/harness/acp-subagents.ts`)
- One mapping, engine-neutral: an `AcpHelperSource` (spec field `helperSource`) says how to spot a spawn, list the engine's helpers and read what each wrote since the last look as Cody-shaped messages; `AcpSubagents` makes the chips, progress frames and transcript pages from that. Antigravity's source is `lib/harness/antigravity-helpers.ts` (it reads agy's own brain directory, never the token files). Details: docs/agents/engines.md "Helpers".
- It polls on its own (250 ms while a spawn waits for its helper, 1 s while a helper works or the turn is open, nothing when idle; timers `unref`'d, stopped at destroy). A chat with no helper source does nothing.
- The first version guessed `_meta` markers that no engine sends; that code is gone (`subagentMarker`, `settleAll`).
