/**
 * Which harness settings do nothing in a browser.
 *
 * The harness ships one settings schema for one program, and a good part of it
 * configures that program's terminal UI — its theme registry, status line,
 * glyph rendering, keybindings, desktop notifications. Cody draws its own
 * chrome and reads none of it. Those rows still belong in the settings panel,
 * because the same config file drives the CLI the user runs in a terminal, but
 * flipping one and seeing nothing change in the browser is a bug report waiting
 * to happen. So they are rendered and labelled rather than hidden.
 *
 * The schema carries no metadata for this — the harness has no notion of a
 * second front end — so this list is Cody's own judgement and the one place in
 * the settings pipeline that is hand-maintained. It is deliberately
 * conservative: a setting is listed only when it is clearly terminal chrome.
 * Mislabelling a setting that *does* reach the browser is worse than leaving a
 * terminal-only one unmarked, so anything ambiguous (share/collab endpoints,
 * magic keywords, git integration) is left alone.
 *
 * settings-surface.test.mjs asserts every rule still matches something in the
 * installed schema, so an upstream rename shows up as a failing test rather
 * than as a badge that quietly stops appearing.
 */
import { versionBelow } from "./omp-cli";

/** Exact dotted paths that only affect the harness's terminal UI. */
const TERMINAL_ONLY_KEYS = new Set([
  "symbolPreset",
  "colorBlindMode",
  "showHardwareCursor",
  "autoResume",
  "terminal.showImages",
  "terminal.showProgress",
  "task.showResolvedModelBadge",
  // Thinking-block rendering. Both are consumed only by the harness's
  // transcript components (assistant-message, chat-transcript-builder,
  // agent-hub, streaming-reveal) and by its Ctrl+T toggle; nothing on the
  // rpc-ui protocol reads either, so thinking blocks reach Cody unchanged and
  // Cody draws them itself. See "Expand thinking blocks" in Interface &
  // Behavior for the browser-side control.
  "hideThinkingBlock",
  "proseOnlyThinking",
  // Both ask the provider for less than the thinking text, and lose what the
  // agent writes to the person between two steps with it. Every Cody chat
  // starts with them off (cody-launch-defaults-whole-answers.yml), so here they
  // would be switches that do nothing.
  "thinkingTitles",
  "omitThinking",
  "power.sleepPrevention",
  // Input handling belongs to the TUI's own composer; Cody has its own.
  // `steeringMode`, `followUpMode` and `interruptMode` are deliberately NOT
  // here: the engine core reads them for rpc-ui sessions too (sdk.ts), and
  // Cody drives the live values through set_steering_mode /
  // set_follow_up_mode / set_interrupt_mode (hooks/useAgentSession.ts).
  "doubleEscapeAction",
  "treeFilterMode",
  "autocompleteMaxVisible",
  "emojiAutocomplete",
  "paste.largeMenuThreshold",
  "paste.autoFileThreshold",
  // omp 18.1.17: Up-arrow recall of prompts cleared with Ctrl+C in the TUI
  // composer; Cody's composer keeps its own drafts (lib/draft-store.ts).
  "composer.recallClearedDrafts",
  // Desktop/terminal notifications. Cody has its own completion sound.
  "completion.notify",
  "error.notify",
  "ask.notify",
  "recap.enabled",
  "recap.idleSeconds",
  // Voice input is a terminal-session feature.
  "stt.enabled",
  // omp 18.2.4: the TUI working row's own smoothed tokens-per-second readout.
  // Cody measures its own from the engine's per-message numbers and draws it
  // on the message (lib/message-rate.ts), so this one reaches nothing here.
  "composer.tokenRate",
  // omp 19.4.0: leads the model name in the Tern terminal's native composer bar
  // with the provider's icon (modes/interactive-mode.ts is the only reader).
  // Cody's composer is its own. The `providerIcons` map the terminal's /model
  // hub writes into models.yml stays untouched (lib/omp/models-config.ts keeps
  // every field it does not manage).
  "composer.providerIcon",
  // omp 18.4.4: TUI composer input behaviour (input-controller.ts) — bare
  // `exit`/`quit`/`q` on an empty session and bare slash-command words.
  // Cody's composer has neither.
  "input.bareExitOnEmptySession",
  "input.bareSlashCommands",
  // omp 19.4.2/19.4.3: confirmation prompts for the TUI's exit chord (Ctrl+D), Ctrl+C clear and Esc interrupt
  // (input-controller.ts is the only reader). Cody's composer has none of those keys.
  "input.confirmExit",
  "input.confirmClear",
  "input.confirmInterrupt",
  // omp 19.4.8: which of `.` and `c` resume the agent when sent alone (input-controller.ts, the collab host).
  // `--mode rpc-ui` only reports it in get_state; a host sends `resume` itself, and Cody's composer has no such shortcut.
  "input.continueShortcuts",
  // omp 19.4.3: which keys answer the TUI's approval dialog (ui/overlays/panels/approval-dialog.tsx). Cody's
  // approval card is its own and answers only to its buttons.
  "tools.approvalKeys",
  // omp 19.7.0: what the native composer bar (Tern's) shows beside the model (modes/interactive-mode.ts is the
  // only reader), and how long the TUI composer waits for its ghost-text prediction
  // (modes/controllers/composer-prediction-controller.ts, next to `composer.predictions` below).
  "composer.bar",
  "composer.predictionTimeoutMs",
  // omp 19.8.0: whether a message typed while the agent works steers it (`steer`) or goes to the /btw aside topic
  // (`aside`, the default in 19.8.12 only; `steer` again from 19.8.13, whatever the 19.8.15 changelog says). Read only by the TUI (input-controller.ts, btw-controller.ts, ui/shell/dock.ts); session/btw-turn.ts
  // mentions it in a comment, and nothing under modes/rpc does. Cody's own /btw sends `btw` over RPC and its composer
  // steers through its own queue, so the setting reaches nothing here.
  "steeringTarget",
  // omp 19.8.15: lets `/btw` answers open blocks and tabs in Tern. rpc-btw.ts asks for a Tern executable first
  // (tools/side-tern.ts), and Cody's rpc-ui child never runs in a Tern pane.
  "btw.ternActions",
  // omp 18.4.4: inside a Tern terminal pane (TERM_PROGRAM=tern) the browser
  // tool opens tabs as picture-in-pictures over omp's pane. Cody's rpc-ui child
  // never runs in one, so it only matters to a CLI started in a Tern terminal.
  "browser.tern",
  // omp 18.6.3: keeps finished thinking blocks expanded in a Tern terminal
  // pane (interactive-mode.ts setExpandThinkingBlocks). Nothing on the rpc-ui
  // protocol reads it; Cody has its own "Expand thinking blocks" control.
  "expandThinkingBlocks",
  // omp 18.8.6-18.17: switches that only the interactive terminal session (or
  // its CLI launch) reads. Checked against the omp 18.19.0 source: none of
  // them appears anywhere under src/modes/rpc or src/modes/acp, which is how
  // Cody drives it.
  //  - `update.auto`: omp's self-update at an interactive launch, so it never
  //    updates a Cody child;
  //  - `session.worktreeScope`: scopes the TUI's resume picker (Cody lists
  //    sessions itself);
  //  - `composer.predictions` / `composer.predictionAlternatives`: the TUI
  //    composer's ghost-text prompt predictions (omp 19.0.0 turned
  //    `composer.predictions` on by default; the RPC host never reads it, and
  //    Cody's composer completes words from `spelling.autocomplete`);
  //  - `terminal.programStatus`: the OSC 7501 status the TUI writes to the
  //    terminal it runs in;
  //  - `worktree.onStart` / `worktree.onExit`: only `maybeAutoCreateWorktree`
  //    at an interactive launch acts on them, and RPC hosts are pinned to
  //    their defaults (off / keep);
  //  - `extensionHandlers.modeControl`, `extensionRenderers.assistantText`,
  //    `extensionRenderers.transcriptPresenters`: `ctx.sessionModes` is only
  //    supplied by the TUI, and the renderers are only asked for by its
  //    transcript;
  //  - `btw.inject`: `/btw` drafting an <inject> prompt for Alt+I in the TUI (19.8.3+
  //    would apply it to RPC `btw` too, so Cody sends `inject: false`; on by default since 19.8.12);
  //  - `async.printWake`: makes print mode (`-p`) wait for background jobs (default true since omp 19.4). Cody's own `-p` children run with `--no-tools` or `--tools=web_search`, where nothing can be left running (checked on 19.4.0), so a chat never meets it.
  "update.auto",
  "session.worktreeScope",
  "composer.predictions",
  "composer.predictionAlternatives",
  "terminal.programStatus",
  "worktree.onStart",
  "worktree.onExit",
  "extensionHandlers.modeControl",
  "extensionRenderers.assistantText",
  "extensionRenderers.transcriptPresenters",
  "btw.inject",
  "async.printWake",
  // omp 18.14.1 `title.refreshAfterPrompts`: only a session the engine
  // auto-titles can be re-titled after N prompts, and `autoTitle` is on for the
  // interactive terminal host alone (main.ts: `options.autoTitle = isInteractive`;
  // `#titleRefreshEnabled("drift")` requires it). Cody names its chats itself
  // through set_session_name, which the engine treats as a name the user chose
  // and never replaces. (`title.refreshOnReplan` is NOT listed: the todo replan
  // path can still title an unnamed Cody session.)
  "title.refreshAfterPrompts",
  // omp 19.0.0 `task.crossInstance`: the agent mesh other omp instances are
  // found through was joined by bindAgentMesh only for an interactive launch,
  // never for `--mode rpc-ui`, so a Cody chat had no peer to read or message
  // whatever this was set to; turned on it only added one sentence about
  // agent://peers to the prompt. omp 19.4.1 binds the mesh for rpc and rpc-ui
  // too, so isTerminalOnlySetting() stops marking it from that version (RPC_MESH_SINCE).
  "task.crossInstance",
  // omp 19.2.1 turns leftover-process cleanup off for RPC sessions regardless of this setting.
  "bash.reapBackground",
]);

/** Dotted-path prefixes (matched at a segment boundary) that are terminal-only
 * wholesale: every setting the harness declares under them draws or drives its
 * text UI. */
const TERMINAL_ONLY_PREFIXES = [
  "theme.",
  "statusLine.",
  "tui.",
  "display.",
  "startup.",
  // The macOS prompt-editor spelling features (omp 18: typo detection,
  // autocorrect) act on the TUI composer; Cody's composer has the browser's
  // own spellcheck. `spelling.autocomplete` is the exception: Cody's composer
  // shows the same inline word completion (predict_word, omp 18.4+).
  "spelling.",
  // omp 18.2.5: `omp stream` livestreams the TERMINAL screen to a stream
  // server. Cody draws no such screen, but the CLI a user runs in a Cody
  // terminal does — which is exactly why these are labelled, not hidden.
  "stream.",
  // omp 18.22.1: the live voice conversation (`/live`) is a terminal-session
  // feature; over rpc-ui it needs a host that brings its own WebRTC client
  // (`live_connect`), which Cody does not. Every `live.*` key only configures
  // it (voice, endpoint, sleep prevention and, from omp 19.7.0, the microphone,
  // speaker and audio processing); `live.apiKey` is a credential setting, which
  // the schema skips anyway.
  "live.",
];

/** Whether a setting configures the harness's terminal UI and therefore has no
 * effect while working in Cody. `task.crossInstance` is the one that depends on the engine: from omp 19.4.1 an
 * rpc / rpc-ui session joins the agent mesh, so the row reaches a Cody chat there. */
export function isTerminalOnlySetting(key: string, engineVersion?: string | null): boolean {
  if (key === "spelling.autocomplete") return false;
  if (key === "task.crossInstance" && !versionBelow(engineVersion, RPC_MESH_SINCE)) return false;
  if (TERMINAL_ONLY_KEYS.has(key)) return true;
  return TERMINAL_ONLY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Settings whose BEHAVIOUR differs under Cody — not because Cody ignores
 * them, but because the engine takes a different path when it is driven
 * over RPC instead of from its own terminal. Rendered as a warning clause
 * beside the control.
 *
 * Same discipline as the terminal-only list: each entry names a mechanism
 * that was read in the installed engine's source, never a guess.
 */
const SETTING_NOTES: Record<string, string> = {
  // turn-recovery.ts: `shouldFallback = depleted || policy === "auto" || !confirmer`,
  // and setUsageFallbackConfirmer is wired only by the ACP agent and the
  // interactive TUI controller — never by `--mode rpc-ui`, which is how
  // Cody drives the engine. So "Confirm interactively" cannot ask anyone
  // here and always answers yes. auth-storage getModelUsageHealth rates
  // each account and calls the provider healthy while ANY account is, then
  // re-selects that account, so a second account is used before the chain.
  "retry.usageAwareFallback":
    "Before each request the engine moves to another signed-in account of the same provider when the current one is spent, and only walks the fallback chain once every account is. \"Confirm interactively\" cannot ask anyone in Cody and behaves as \"Auto-fallback\".",
  "retry.usageReservePolicy":
    "\"Confirm interactively\" is unavailable over Cody's connection to the engine and behaves as \"Auto-fallback\".",
  // omp 18.1.15 turn-recovery.ts: with `retry.waitForUsageReset` a provider-
  // stated usage-limit reset is slept through on the ordinary auto-retry path
  // (`auto_retry_start` with the full delayMs, abortable through the retry
  // controller), so Cody shows it as a retry countdown and "Abort retry" ends
  // it. Cody's usage-aware routing (lib/routing) re-points roles around an
  // exhausted provider before the request is made, so the two mechanisms
  // disagree about what a spent quota should do.
  "retry.waitForUsageReset":
    "In Cody the wait appears as an auto-retry countdown that can last until the provider's reset (hours to a week) and holds subagents; Abort retry ends it. Cody's routing already routes roles around exhausted providers, so leave this off unless you want turns to block instead.",
  // pi-mnemopi episodic-graph.ts ingestMemory(linkExisting: true): every new
  // memory is still scored against EVERY live stored memory (content re-read +
  // token Jaccard + entity overlap), synchronously on the engine's JS thread, so
  // the cost grows with the memory count. omp 18.9 (DC-MN-01) made it much
  // cheaper: one transaction per memory instead of one commit per edge (the
  // fsync storm that froze the loop for seconds), no edges to retired memories,
  // and the date-word edge growth is gone. Before that, measured on a real
  // install (omp 18.3.4): ~10k memories, 20.6 M graph_edges rows, a 5.2 GB
  // mnemopi.db, and each agent_end froze the whole session for 3 min 14 s.
  "mnemopi.proactiveLinking":
    "Still compares each new memory with every live stored memory while the whole session (subagents included) waits, so the delay grows with the number of memories. omp 18.9 made it much cheaper; before that a store of about 10,000 memories froze every reply for over 3 minutes and grew the memory database to 5 GB. Leave this off unless you have measured it on your own memories.",
  // omp 18.3.5 session/cache-warmer.ts + sdk.ts (refresh cost counted in session
  // usage since 18.4.5): the main agent loop re-sends its last request just
  // before the prompt-cache entry expires (a one-token replay; omp 19.0.0 sends
  // `max_tokens: 0` instead where the catalog says the provider's own endpoint
  // takes it, and replays when that answers 400). Default "idle" (no
  // `protocolDefault`, so `--mode rpc-ui` is NOT pinned off). Only models whose
  // catalog entry declares a `promptCache` lifetime are warmed, and each idle
  // refresh must clear an expected-savings floor of $0.05 (0.15 continuation
  // probability × miss cost − warm cost), so small prompts are never warmed.
  // Idle warming stops 30 min after the real request; 18.x also stops a
  // running request's refreshes at 60 min, while 19.0.0 drops that cap for ski
  // rental (it refreshes only while the spend so far stays within the cost of
  // letting the entry expire or of compacting, see providers.cacheWarmingStrategy).
  // A 1h cache entry is only warmed during a run. Refreshes are real provider
  // calls counted in session usage. Cody keeps an engine alive while any tab is
  // attached (rpc-manager resetIdleTimer), so the 30-minute window runs to its
  // end while the tab stays open; a session nobody has open is closed after 10
  // minutes, which also ends warming.
  "providers.cacheWarming":
    "Default \"Idle\". After a reply the engine re-sends the whole conversation to the provider just before its prompt cache would expire, to keep it cheap to continue. That is a real provider request each time and it spends quota or money. It only happens for models with a known cache lifetime, only when the saving beats the cost (about $0.05, so long conversations), and for at most 30 minutes after the last reply. While a long task is running, omp 19 keeps refreshing only until that would cost more than letting the cache expire; older engines stop after 60 minutes. Cody keeps a session you have open alive, so warming keeps running while its tab is open; a session nobody has open is closed after 10 minutes and warming ends with it. Set to Off to never spend on this.",
  // omp 19.0.0 session/cache-warmer.ts #compactCost/#act: while a run is
  // streaming and refreshing stops paying, "auto" prices re-writing the cache
  // after it expires against compacting the history before it expires (one
  // summarising call, then re-writing only the compacted context) and takes the
  // cheaper; "compact" compacts at the first decision; "keepalive" never
  // compacts. A bridge is only considered once the prompt reaches the lower of
  // cacheWarmingCompactPercent of the window and cacheWarmingCompactTokens.
  "providers.cacheWarmingStrategy":
    "Only matters while a long tool call runs on a big conversation (150,000 tokens or 60% of the model's window by default, whichever is lower). \"Auto\" may then summarise the older history before the cache expires instead of paying to refresh it again, and the chat continues from the summary; that costs one extra model request. \"Keepalive\" never summarises on its own and lets the cache expire once refreshing stops paying. Nothing happens while Cache Warming is Off.",
  // omp 18.4.3 speculation/host.ts + task/index.ts: with `task.batch` the
  // task tool starts each tasks[] item's subagent while the call is still
  // streaming. Vetoed (falls back to the normal launch) when the task tool's
  // approval is not auto-allow or any extension has tool_call/tool_result/
  // tool_approval_* handlers. Cody's own extension registers none of those.
  "task.speculativeLaunch":
    "Subagents of a batch task call start as soon as each item has streamed in, so they can appear in Cody before the assistant has finished writing the call. It does not apply when the task tool needs your approval or an extension watches tool calls; the call then launches normally.",
  // omp 18.5.0 task/completion-probe.ts: `isCompletionProbeEnabled` is
  // `parentDepth === 0 && isInteractiveHost() && task.completionProbe`. The
  // probe is a TUI-only readout, so a Cody session (`--mode rpc-ui`) never
  // asks a subagent for an estimate whatever this is set to.
  "task.completionProbe":
    "No effect in Cody: the engine only asks subagents for a completion estimate in its own terminal session, never when driven over RPC, so Cody shows none whatever this is set to.",
  // omp 18.4.11+ modes/rpc/rpc-goal.ts: `#continuationWanted()` re-reads this
  // setting at every decision (each terminal agent_end, `goal create`/`resume`),
  // and it continues only when the list includes "rpc" — omp's default is
  // ["interactive"], so a goal driven from Cody (`--mode rpc-ui`) never carries
  // on by itself until "rpc" is added. A running engine watches config.yml and
  // applies the edit live (verified on 18.7: the very next turn end continues),
  // so the Goal panel's "Keep working automatically" switch writes this key
  // without restarting anything (a restart would pause an active goal).
  "goal.continuationModes":
    "In Cody add \"rpc\" to let an active goal carry on by itself between turns (the Goal panel's \"Keep working automatically\" switch does exactly this). Without it a goal only works when you send a message, because Cody's engine runs in rpc mode, not interactive mode. It applies to every chat, takes effect at the next turn end without restarting anything, and the goal still stops when the agent makes no new progress, you press Stop, or its token budget runs out.",
  // omp 18.19.0 src/task/settings.ts + judgment/index.ts: each new top-level
  // prompt is sent to the native judge (the `judge` model role) to find
  // independent subtasks; "suggest" emits an info `notice` (source task) that
  // Cody shows as a chat notice, "on" also tells the agent to delegate in one
  // parallel task call. The setting has an RPC protocol default of "off", so
  // it only applies when it is written to config.yml (as Cody's panel does).
  "task.autoParallel":
    "Costs one extra request to your \"judge\" model for every new prompt you send, and does nothing when no judge model is configured. \"Suggest\" only shows the proposed split as a notice in the chat; \"On\" also tells the assistant to start those parts as parallel subagents, which can multiply model spend. It stays off in Cody until you turn it on here.",
  // omp 18.19.0 task/settings.ts: the model is accepted only when the
  // configuration already routes to it (role models, the agent's own model,
  // the parent's); a project config can only narrow, never approve a model.
  "task.perCallModel":
    "Lets the assistant name one exact model for a single subagent call instead of using that agent's usual model, bypassing the model Cody's routing picked for that agent. Only models your configuration already routes to are accepted, and the allowlist below narrows it further. The subagent chip and its dialog show the model it actually ran on.",
  // omp 19.4.0 task/settings.ts: the default fell from 2 to 1, and
  // task/executor.ts (`atMaxDepth = max >= 0 && childDepth >= max`) then strips
  // the `task` tool from every subagent, so a subagent cannot start subagents.
  // `protocolDefault: ["rpc","acp"]` pins the declared default only while
  // nothing configures the setting, so a value in config.yml (which Cody's
  // panel writes) still wins. The chat itself can still spawn; Cody draws
  // nested generations (lib/subagent-format.ts) and simply sees none by default.
  "task.maxRecursionDepth":
    "Since omp 19.4 the default is Single (older engines: Double): the chat you talk to can start subagents, but those subagents cannot start subagents of their own. Choose Double or higher to let a subagent hand work on to more subagents; every extra generation can multiply model spend.",
  // omp 18.14.0 internal-urls/out-protocol.ts `outRepliesActive`: a configured
  // `out.enabled` wins; unset, it follows the host — on in the interactive
  // terminal, off under rpc-ui — so the schema's declared `true` never reaches
  // a Cody chat (settings-schema.ts therefore shows Off as the unset value). On,
  // the system prompt advertises out:// and the model sends mid-task replies as
  // `write` calls to it; Cody has no out:// handling, so they draw as tool cards.
  "out.enabled":
    "Off in Cody until you turn it on here (the engine's own terminal switches it on by default). Turned on, the assistant posts mid-task replies as writes to out://, which Cody shows as ordinary tool cards rather than as chat messages.",
  // omp 18.14.0 session/settings-stream-fn.ts: `liveSteering` reaches the
  // provider stream only while `providers.openaiLiveSteering` is on (true by
  // default before 18.14, false since). Off, a message queued while a GPT-6
  // response streams waits for the next tool boundary like any other steer.
  "providers.openaiLiveSteering":
    "omp 18.14 changed the default to Off. While Off, a message you send during a GPT-6 reply waits for the next tool call or the end of the reply before the model reads it; On feeds it into the streaming reply over the Codex WebSocket. Only GPT-6 replies are affected.",
  // omp 18.12.3 sdk.ts + job-widgets/registry.ts: the model's own job/wait tool
  // calls `widgets.view(job)` in every mode (async/job-control.ts), and a viewed
  // job that has run 15 s then costs a widget-author call (shell jobs that
  // printed 3+ lines, subagent jobs that declared what to watch; at most 3
  // attempts) and, for a long shell command, one caption call. Both use the
  // `widget` model role (resolves like smol) and are recorded as session usage
  // (job-widget / job-caption). No widget crosses the rpc-ui wire.
  "async.widgets":
    "Cody draws no job widgets, but the engine still makes the small model calls for them: when the assistant waits on a background job or a long shell command that has run for 15 seconds, it asks the \"widget\" model role (your small model until you assign one) to design a widget (up to three tries) and to caption the command in one line. Turn off to skip that spend.",
  // omp 18.11.3 session/prewalk.ts: under `suggest`/`on` every new top-level
  // prompt is classified by the native judge (the `judge` model role); without
  // a judge nothing is classified. `suggest` emits an info `notice` (source
  // prewalk) that Cody shows as a chat notice; `on` arms a handoff to
  // `prewalk.autoTarget` at the first edit, so the chat's model changes mid-task
  // and the next task starts back on the planning model. Off in plan mode.
  "prewalk.auto":
    "Costs one extra request to your \"judge\" model for every new prompt you send, and does nothing when no judge model is set. \"Suggest\" only posts its verdict as a notice in the chat; \"On\" can hand a task over to the auto-prewalk target (your small model by default) at its first edit, so the model working on it changes mid-task, and the next task starts on the planning model again.",
  // omp spotlight/* (Developer group, env PI_SPOTLIGHT_EXPERIMENT): shapes the
  // text `read`, `bash`, `eval` and other tools hand the model, and ranks it by
  // `POST https://cloud.stencil.so/v1/spotlight` (request body carries the tool
  // output items) with a Stencil credential (/login Stencil or STENCIL_API_KEY).
  // Without one it still cuts by unranked fallback rules (spotlight/session.ts);
  // a random share of cuts is held out for measurement (holdout / scoreFree).
  "spotlight.experiment.enabled":
    "An omp developer experiment. It cuts down what the assistant sees from file reads and commands. When a Stencil login or STENCIL_API_KEY exists, it also sends that text to Stencil's cloud service (cloud.stencil.so) to rank which lines to keep; without one it still cuts output by plain rules. Some cuts are skipped at random for measurement. Leave this off unless you mean to take part.",
  // omp pi-ai openai-codex/access-programs.ts: while on (the default) a
  // ChatGPT-authenticated request asks for `access_programs.cyber =
  // "daybreak_blue"` whenever account discovery says the selected account may
  // use it on that model. 18.8.3 already did this unconditionally; 18.14.1 only
  // added the switch.
  "providers.openai-codex.daybreak":
    "On by default, and omp already behaved this way before the switch existed: requests from a ChatGPT account that OpenAI has made eligible ask for the Daybreak Blue cyber access program. OpenAI may use the content of Daybreak Blue sessions to improve its models. Turn this off to opt out. Models named gpt-daybreak-blue-* are separate and may still run as Daybreak sessions.",
  // omp 18.13.3, renamed `tools.commandNotices` in 19.1: off stops omp's own tool-inventory notice
  // (`xd://: mounted …` through 19.0, `Tool commands: added …` from 19.1). Cody hides that notice
  // everywhere (isToolMountNotice in lib/message-display.ts), so off removes nothing the user sees.
  "tools.xdevNotices":
    "Cody never shows these notices in the chat, so turning this off changes nothing you can see. The assistant still learns of a change with its next prompt.",
  "tools.commandNotices":
    "Cody never shows these notices in the chat, so turning this off changes nothing you can see. The assistant still learns of a change with its next prompt.",
  // omp 19.1.1 `todo.backend`: names an extension (`pi.registerTodoBackend`) that mirrors the todo list to
  // an outside store; its choices come from the terminal UI's runtime registry, so Cody can only offer a
  // text box. Cody installs no such extension, so only `native` does anything.
  "todo.backend":
    "Names an extension that copies the todo list to an outside store. Cody installs none, so leave this on native: any other name changes nothing unless you installed an omp extension that registers it.",
  // omp 18.16.0 hindsight backend: `retain` / `learn` may pass `scope: "global"`
  // only when this is on, and the memory scoping mode must be global or
  // per-project-tagged for it to take effect.
  "hindsight.globalScope":
    "Only has an effect when Hindsight's scoping is set to global or per-project-tagged. A global memory is stored without the project tag, so every project recalls it, including projects you would rather keep apart.",
  // omp 18.19.0 tools/ask.ts: at the deadline the form's current values
  // (preselected options, empty text) are submitted and the result carries
  // `timedOut: true`; plan mode has no timeout. The same setting also bounds
  // `cfg://` settings-approval prompts, but only the terminal UI registers a
  // host for those (cfg-protocol.ts refuses without one), so a Cody chat
  // never reaches that path. Older engines auto-selected the recommended answer.
  "ask.timeout":
    "When time runs out on a question the assistant asked, omp 18.19 and later send the form as it stands (preselected options, empty text boxes) and tell the assistant nobody answered in time; older engines pick the recommended answer instead. Questions asked in plan mode never time out. 0 means no time limit.",
  // omp 18.17.0 display.shellVisualization (default on) attaches a
  // `details.trace` — a copy of the shell's screen — to every bash progress
  // update and to the saved session; only the terminal UI draws it. Cody
  // launches every chat with it off (lib/omp/cody-launch-defaults.yml, dropped
  // when config.yml explicitly turns it on), and settings-schema.ts
  // CODY_DEFAULT_OVERRIDES makes the row read Off while nothing configures it.
  "display.shellVisualization":
    "Cody starts every chat with this off. omp's terminal UI is the only thing that draws the visualization, and with it on each bash progress update carries about 40 times more data. Turn it on only if you also resume these chats in the omp terminal and want the visualization there; it applies to chats started afterwards.",
  // omp 19.0.0 sdk.ts intentTracingActive: a configured `tools.intentTracing`
  // (any layer) or PI_INTENT_TRACING wins; unset, the `i` intent field is asked
  // for only in the interactive terminal UI, not under `--mode rpc-ui` (omp
  // 18 asked in every mode). Cody launches every chat with it ON
  // (lib/omp/cody-launch-defaults-intent-tracing.yml, dropped when config.yml
  // explicitly turns it Off), so the declared default (On) is what a chat runs.
  "tools.intentTracing":
    "omp 19 asks for this only in its own terminal; Cody starts every chat with it on, because a helper's activity line (\"bash: Checking disk space\") and the plan keeper's step labels are built from it. It costs about 180 prompt tokens per request and a dozen output tokens per tool call. Turn it off to save that, at the price of bare tool names there; it applies to chats started afterwards. omp 18 asks by default.",
  // omp 18.18.7 split Claude's single `autoRedeem` per window. Its in-memory
  // migration copies the old value into 5h and weekly only; the Fable window
  // is new and stays unset (src/config/settings.ts, "Fable window is new").
  "claudeResets.autoRedeem5h": "Fable is a separate consent: it is not copied from the old switch.",
  "claudeResets.autoRedeemWeekly": "Fable is a separate consent: it is not copied from the old switch.",
  "claudeResets.autoRedeemFable": "Fable is a separate consent: it is not copied from the old switch.",
};

/** The first omp whose `--mode rpc` / `--mode rpc-ui` sessions join the agent mesh (changelog 19.4.1; main.ts
 * `isInteractive || isRpcMode(mode)`). Checked on the real 19.4.1 binary: with `task.crossInstance` on, a Cody-style
 * rpc-ui child starts the detached omp daemon (daemon.lock, daemon.sock); 19.4.0 and earlier never did. */
const RPC_MESH_SINCE = [19, 4, 1] as const;

/** Notes that are true only on an engine of a given version or later. */
const SETTING_NOTES_SINCE: Record<string, { since: readonly [number, number, number]; note: string }> = {
  // omp 19.4.1 extensibility/extensions/wrapper.ts runs checkToolInterception for every tool call of every mode, rpc-ui
  // included, before the approval prompt; tools/tool-interceptor.ts: a rule with only a pattern blocks at once, a rule with
  // a question asks the `judge` role and fails open without one. Off by default; `toolInterceptor.rules` has no panel row
  // (an object list with no `ui`), so the built-in rules are what a Cody user gets.
  "toolInterceptor.enabled": {
    since: [19, 4, 1],
    note: "Off by default. Turned on, a tool call that matches one of omp's built-in rules (for example eval used only to run one shell command or read one file) is refused with a message naming the tool to use instead, before any approval prompt. A rule that carries a question is decided by your \"judge\" model role (one extra request when its pattern matches) and lets the call through when no judge is set or it times out. Custom rules are edited in config.yml (toolInterceptor.rules).",
  },
  // omp 19.4.3 pi-ai providers/anthropic-cache-keepalive.ts: for a Claude subscription (OAuth) request on the 1-hour cache
  // that the server answers with `anthropic-cache-keepalive: active`, a POST /v1/messages/cache_touch every 30 s keeps
  // the cache while the session counts as active (a request or activity within the last hour). It is separate from
  // omp's cache warmer (`providers.cacheWarming`, which re-sends the conversation); Cody has no cache warmer of its own.
  "providers.anthropic.cacheKeepalive": {
    since: [19, 4, 3],
    note: "Off by default. Claude subscription chats only, and only when Anthropic offers it for the account. Turned on, the engine sends a tiny renewal call every 30 seconds while the chat counts as active (a message or activity within the last hour), so the 1-hour prompt cache stays warm instead of lapsing. It is not a model request and adds no tokens, but it keeps going while the chat sits open and idle for up to an hour after the last message. It runs alongside \"Cache Warming\" (which re-sends the conversation) rather than replacing it.",
  },
  "task.crossInstance": {
    since: RPC_MESH_SINCE,
    note: "Cody starts every chat with this off (the engine's own default is on). Turned on, a chat joins omp's shared agent room: other omp sessions on this machine can see it and message it, each message can wake it to start a turn without you asking (at most 20 per 10 minutes per peer until you type in the chat), and omp starts a background helper process (the omp daemon) that keeps running after the chat ends. It applies to chats started afterwards.",
  },
};

/** The Cody-specific caveat for a setting, when one applies. `engineVersion` is the installed omp's version; an
 * unreadable one counts as the current engine. */
export function settingNoteFor(key: string, engineVersion?: string | null): string | undefined {
  const gated = SETTING_NOTES_SINCE[key];
  if (gated) return versionBelow(engineVersion, gated.since) ? undefined : gated.note;
  return SETTING_NOTES[key];
}

/** The notes themselves, for the test that keeps them matching the schema. */
export const SETTING_NOTE_KEYS = [...Object.keys(SETTING_NOTES), ...Object.keys(SETTING_NOTES_SINCE)];

/** The rules themselves, for the test that keeps them honest. */
export const TERMINAL_ONLY_RULES = {
  keys: [...TERMINAL_ONLY_KEYS],
  prefixes: [...TERMINAL_ONLY_PREFIXES],
};
