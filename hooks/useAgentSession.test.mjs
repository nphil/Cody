import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/**
 * Self-healing chat turn state, pinned at the seam.
 *
 * The decisions themselves are pure and tested in lib/stream-recovery.test.mjs;
 * what cannot be unit-tested without a DOM is the WIRING inside this hook — and
 * the wiring is where the wedge lived. These are source-contract tests (the
 * house style of lib/rpc-manager.test.mjs) covering the three paths that must
 * never silently wait forever again.
 */

const hook = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const chatWindow = await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");

const locales = Object.fromEntries(
  await Promise.all(["en", "ja", "zh-CN"].map(async (name) => [
    name,
    JSON.parse(await readFile(new URL(`../lib/i18n/locales/${name}.json`, import.meta.url), "utf8")),
  ])),
);

test("a connected frame reporting an idle engine settles the believed-running turn", () => {
  assert.match(hook, /shouldClearLostTurn\(agentRunningRef\.current && runConfirmedRef\.current, event\)/);
  assert.match(hook, /lostTurnRecoveryRef\.current\?\.\(sid, event\.ended === true\)/);
  // The recovery settles the run through the same path a missed agent_end takes.
  // Only then, with the transcript read again, may it say that a message was lost.
  const recovery = hook.slice(
    hook.indexOf("const settleUnseenEnd = useCallback"),
    hook.indexOf("const waitForPromptSettlement"),
  );
  assert.match(recovery, /finishPromptWithoutStream\(sid, runId, ended \|\| !runConfirmedRef\.current \? undefined : /);
  // On wake the poll can settle the turn before the stream is back: it has to ask too,
  // or a message that really was lost disappears without a word.
  const reconcile = hook.slice(hook.indexOf("const reconcileAgentState = useCallback"), hook.indexOf("const refreshTodoState = useCallback"));
  assert.match(reconcile, /settleUnseenEnd\(sid, runId, data\.ended === true\)/);
  assert.match(recovery, /if \(turnWasLost\(before, transcript\)\) setStreamAlert\(\{ kind: "turn_lost" \}\)/);
});

test("a lost turn is never auto-resent", () => {
  // Re-sending a mutating instruction the user cannot see is worse than losing
  // it: the recovery path must not reach for the prompt command.
  const recovery = hook.slice(
    hook.indexOf("const settleUnseenEnd = useCallback"),
    hook.indexOf("const waitForPromptSettlement"),
  );
  assert.doesNotMatch(recovery, /sendAgentCommand/);
  assert.doesNotMatch(recovery, /type: "prompt"/);
});

test("an optimistic send cannot be mistaken for a lost turn", () => {
  // handleSend flips agentRunning BEFORE opening the stream and posting the
  // prompt, so that connection's connected frame honestly reports idle. Only a
  // server-acknowledged run may be declared lost.
  const send = hook.slice(hook.indexOf("const handleSend = useCallback"), hook.indexOf("const handleAbort"));
  assert.match(send, /runConfirmedRef\.current = false/);
  const agentStart = hook.slice(hook.indexOf('case "agent_start":'), hook.indexOf('case "agent_end":'));
  assert.match(agentStart, /runConfirmedRef\.current = true/);
  // A page load onto an already-streaming session counts as acknowledged too.
  assert.equal(hook.match(/runConfirmedRef\.current = true/g).length, 2);
});

test("the fatal-error reconnect backs off and gives up instead of looping", () => {
  const onerror = hook.slice(hook.indexOf("es.onerror = () => {"), hook.indexOf("const respondToExtensionUi"));
  assert.match(onerror, /shouldGiveUpReconnecting\(reconnectFailingSinceRef\.current, now\)/);
  assert.match(onerror, /setStreamAlert\(\{ kind: "stream_lost" \}\)/);
  assert.match(onerror, /reconnectDelayMs\(reconnectAttemptRef\.current\)/);
  assert.match(onerror, /reconnectAttemptRef\.current \+= 1/);
  assert.match(onerror, /\}, retryDelay\)/);
  // The old fixed 1000ms retry is gone.
  assert.doesNotMatch(onerror, /\}, 1000\)/);
  // A successful connection ends the streak, so a flapping-but-recovering
  // stream never exhausts the budget.
  assert.match(hook, /reconnectAttemptRef\.current = 0;\s*\n\s*reconnectFailingSinceRef\.current = null;/);
});

test("the watchdog runs off believed-running state and per-connection liveness", () => {
  const watchdog = hook.slice(
    hook.indexOf("const tick = () => {"),
    hook.indexOf("}, [agentRunning]);", hook.indexOf("const tick = () => {")),
  );
  assert.match(watchdog, /evaluateStreamHealth\(\{/);
  assert.match(watchdog, /readyState: eventSourceRef\.current\?\.readyState \?\? null/);
  assert.match(watchdog, /framesSeen: streamFramesRef\.current/);
  assert.match(watchdog, /setStreamDegraded\(health\.degraded\)/);
  // Frame counting is per connection: connectEvents resets it, onmessage bumps
  // it before parsing so even an unparseable frame proves liveness.
  const connect = hook.slice(hook.indexOf("const connectEvents = useCallback"), hook.indexOf("es.onerror = () => {"));
  assert.match(connect, /streamFramesRef\.current = 0/);
  assert.match(connect, /streamFramesRef\.current \+= 1;\s*\n\s*try \{/);
});

test("the degraded and lost states reach the UI with a retry affordance", () => {
  assert.match(hook, /streamDegraded, streamAlert, dismissStreamAlert, retryEventStream,/);
  const retry = hook.slice(hook.indexOf("const retryEventStream = useCallback"), hook.indexOf("const dismissStreamAlert"));
  assert.match(retry, /reconnectAttemptRef\.current = 0/);
  assert.match(retry, /reconnectFailingSinceRef\.current = null/);
  assert.match(retry, /connectEvents\(sid\)/);
  // Re-register what lived on the old connection, and re-check the run: the
  // stream may have been down across a turn that already ended.
  assert.match(retry, /reconnectActionsRef\.current\?\.\(sid\)/);
  assert.match(retry, /reconcileAgentState\(sid\)/);

  // The plain "Waiting for model…" label must not survive a degraded stream,
  // and an exhausted retry loop must not keep claiming to be reconnecting.
  assert.match(chatWindow, /streamAlert\?\.kind === "stream_lost"\s*\n\s*\? t\("agentStream\.disconnected"\)\s*\n\s*: streamDegraded\s*\n\s*\? t\("agentStream\.reconnecting"\)\s*\n\s*: phaseLabel\(agentPhase, activityDisplayMode !== "hidden"\)/);
  assert.match(chatWindow, /<StreamAlertBanner/);
  assert.match(chatWindow, /onRetry=\{retryEventStream\}/);
  assert.match(chatWindow, /onDismiss=\{dismissStreamAlert\}/);
});

test("the send-failure banner shows why, and offers no retry button", () => {
  assert.match(hook, /\| \{ kind: "send_failed"; detail\?: string \}/);
  assert.match(chatWindow, /alert\.kind === "send_failed"/);
  assert.match(chatWindow, /t\("agentStream\.sendFailed"\)/);
  // The reason (a named too-large attachment, a timeout) is the actionable half.
  assert.match(chatWindow, /alert\.detail/);
  // Only a lost stream gets the reconnect action; a refused send has nothing to retry.
  assert.match(chatWindow, /alert\.kind === "stream_lost" && \(/);
});

test("a send failure the transport refused arrives with a localized reason", async () => {
  // The transport rejects an oversized frame with RpcCommandError(code
  // frame_too_large); the route maps any RpcCommandError to 400 + code, and the
  // client renders errors.<code> from the dictionary.
  const process = await readFile(new URL("../lib/omp/rpc-process.ts", import.meta.url), "utf8");
  assert.match(process, /new RpcCommandError\(frame\.type, error\.message, "frame_too_large"\)/);
  const route = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  assert.match(route, /error instanceof RpcCommandError[\s\S]*code: error\.code \?\? "rpc_command_failed"[\s\S]*status: 400/);
  const client = await readFile(new URL("../lib/agent-client.ts", import.meta.url), "utf8");
  assert.match(client, /formatApiError\(body\)/);
  assert.match(client, /controller\?\.signal\.aborted/);
  for (const [name, dictionary] of Object.entries(locales)) {
    assert.equal(typeof dictionary["errors.frame_too_large"], "string", `${name} cannot explain frame_too_large`);
  }
});

test("the new stream copy is translated in all three locales", () => {
  const keys = [
    "agentStream.disconnected",
    "agentStream.dismiss",
    "agentStream.reconnecting",
    "agentStream.retry",
    "agentStream.sendFailed",
    "agentStream.streamLost",
    "agentStream.turnLost",
    "chatInput.attachmentsTooLarge",
    "chatInput.attachmentsTooLargeNamed",
    "chatInput.imagePreparing",
    "chatInput.imageReadFailed",
    "chatInput.imageUndecodable",
    "chatInput.messageTooLarge",
    "errors.frame_too_large",
    "errors.request_timed_out",
  ];
  for (const key of keys) {
    for (const [name, dictionary] of Object.entries(locales)) {
      assert.equal(typeof dictionary[key], "string", `${name} is missing ${key}`);
      assert.ok(dictionary[key].trim().length > 0, `${name}:${key} is empty`);
    }
    // Real translations, not English copied across.
    assert.notEqual(locales.ja[key], locales.en[key], `ja:${key} was not translated`);
    assert.notEqual(locales["zh-CN"][key], locales.en[key], `zh-CN:${key} was not translated`);
  }
});

test("long tool calls surface streamed progress and an elapsed clock", () => {
  // omp's gh run_watch (often invoked through `write xd://github`) blocks for
  // an entire CI run while streaming per-poll snapshots. Dropping those
  // frames made the watch indistinguishable from a hang — pin the wiring.
  assert.match(hook, /case "tool_execution_update":/, "the update frame must be handled, not ignored");
  assert.match(hook, /toolUpdateStatusText\(event\.partialResult, name\)/, "status text comes from the frame's partialResult");
  // The live tail (lib/live-tool-output.ts) rides beside the status line, never in the transcript.
  assert.match(hook, /liveToolOutput\.begin\(id, name, Date\.now\(\)\)/, "a started call gets a live entry");
  assert.match(hook, /liveToolOutput\.update\(id, name, event\.partialResult\)/, "update frames feed the live tail");
  assert.match(hook, /liveToolOutput\.end\(id\)/, "a finished call drops its live entry");
  assert.match(hook, /STATUS_TEXT_MIN_INTERVAL_MS/, "the crossfaded status line is rate limited");
  assert.match(hook, /startedAt: Date\.now\(\)/, "tool_execution_start must stamp a start time");
  assert.match(chatWindow, /phaseElapsed\(agentPhase, toolClockNow\)/, "the elapsed clock renders against the ticking clock");
  assert.match(chatWindow, /LONG_TOOL_THRESHOLD_MS/, "elapsed shows only past the long-call threshold");
  assert.match(chatWindow, /formatToolElapsed/, "elapsed is rendered, not just tracked");
  // The tick must NOT ride through the crossfade: a per-second text change
  // there re-animates the entire status line (user-visible flicker).
  assert.doesNotMatch(chatWindow, /phaseLabel\(agentPhase, toolClockNow\)/, "the crossfaded label must not contain the ticking clock");
});

test("todo_auto_update's ungated refresh still fences on the current session", () => {
  // refreshTodoState is deliberately UNGATED (unlike reconcileAgentState,
  // which only matters while a run is active, so a session switch mid-flight
  // is moot) so the keeper's trailing pass after agent_end still lands. That
  // makes it the one todoPhases/planOverlay path with no OTHER guard against
  // a late reply overwriting a session the user has since switched away
  // from — the session fence here is load-bearing, not optional.
  const refresh = hook.slice(
    hook.indexOf("const refreshTodoState = useCallback"),
    hook.indexOf("// A session with no name of its own"),
  );
  assert.match(refresh, /if \(sessionIdRef\.current !== sid\) return;/);
  const fenceIdx = refresh.indexOf("if (sessionIdRef.current !== sid) return;");
  assert.ok(fenceIdx > -1 && fenceIdx < refresh.indexOf("setTodoPhases("), "session fence runs before todoPhases is applied");
  assert.ok(fenceIdx > -1 && fenceIdx < refresh.indexOf("setPlanOverlay("), "session fence runs before planOverlay is applied");
  // The other two todo_auto_* frames stay on the run-gated path — only
  // todo_auto_update was moved off it.
  const cases = hook.slice(hook.indexOf('case "todo_reminder":'), hook.indexOf('case "plan_overlay_update"'));
  assert.match(cases, /case "todo_reminder":\s*\n\s*case "todo_auto_clear":\s*\n\s*if \(sessionIdRef\.current\) void reconcileAgentState\(sessionIdRef\.current\);/);
  assert.match(cases, /case "todo_auto_update":\s*\n\s*if \(sessionIdRef\.current\) refreshTodoState\(sessionIdRef\.current\);/);
});

test("engine/provider errors are cleaned and classified through lib/error-text before they reach a notice", () => {
  // message_end (assistant stopReason "error"), notice (level error/warning),
  // prompt_error and the retry banner all funnel through describeEngineError/
  // engineErrorNotice, per lib/error-text.ts's module doc — one choke point
  // for omp's own events AND every ACP engine's raw notice text
  // (lib/harness/acp-session.ts's "{name}: {error}" strings), not one path
  // per event type.
  assert.match(hook, /import \{ describeEngineError, errorDedupeKey, readCostGateAmounts, type ErrorKind \} from "@\/lib\/error-text";/);
  assert.match(hook, /addEngineErrorNotice\(raw, engineNameRef\.current\);/, "prompt_error");
  assert.match(hook, /addEngineErrorNotice\(message, engineNameRef\.current\);/, "the notice case");
  assert.match(hook, /addEngineErrorNotice\(detail, engineNameRef\.current\);/, "message_end's stopReason \"error\" branch");
  // engineErrorNotice returns null (no notice at all) for an "aborted" kind,
  // i.e. "Interrupted by user" / "Request was aborted" stay quiet.
  assert.match(hook, /if \(described\.kind === "aborted"\) return null;/);
});

test("omp's spend limit (18.13+) reads as plain sentences, and a refused prompt that never starts a run still settles", () => {
  // The refusal reaches the page twice (a `cost-gate` notice, then the prompt's
  // result with error.code "cost_cap"); both land on one notice because the
  // describer keys them alike. The warning is its own one-time heads-up.
  assert.match(hook, /case "cost_cap": \{[\s\S]*?translate\("agentSession\.errorCostCap", amounts\) : translate\("agentSession\.errorCostCapUnknown"\)/);
  assert.match(hook, /event\.source === "cost-gate"[\s\S]*?if \(level === "error"\) addEngineErrorNotice\(message, engineNameRef\.current\);[\s\S]*?else addNotice\(costWarningNotice\(message, sessionIdRef\.current\)\);/);
  assert.match(hook, /if \(event\.agentInvoked !== false && !\(isRecord\(promptResult\.error\) && promptResult\.error\.code === "cost_cap"\)\) break;/, "no agent_start/agent_end follows a refusal, so the optimistic run must be ended here");
  const tone = hook.slice(hook.indexOf("function noticeToneForErrorKind"), hook.indexOf("function engineErrorNotice"));
  assert.match(tone, /case "cost_cap":/, "a limit the owner set is a warning, not a failure");
  for (const key of ["agentSession.errorCostCap", "agentSession.errorCostCapUnknown", "agentSession.costWarning", "agentSession.costWarningUnknown"]) {
    for (const [name, dictionary] of Object.entries(locales)) {
      assert.equal(typeof dictionary[key], "string", `${name} is missing ${key}`);
      if (name !== "en") assert.notEqual(dictionary[key], locales.en[key], `${name}:${key} was not translated`);
    }
  }
  for (const key of ["agentSession.errorCostCap", "agentSession.costWarning"]) {
    for (const [name, dictionary] of Object.entries(locales)) {
      assert.match(dictionary[key], /\{spent\}/, `${name}:${key} keeps the spent figure`);
      assert.match(dictionary[key], /\{limit\}/, `${name}:${key} keeps the limit figure`);
    }
  }
});

test("a compaction nobody on this page asked for (omp 18.13.3+) shows its progress; this page's own settles from the command's answer", () => {
  assert.match(hook, /const compactRpcInFlightRef = useRef\(0\);/);
  const cases = hook.slice(hook.indexOf('case "manual_compaction_start":'), hook.indexOf('case "subagent_lifecycle":'));
  assert.ok(cases.length > 0, "both frames are handled");
  // The banner opens with the `/compact <mode>` name as its phase.
  assert.match(cases, /dispatchCompactionStatus\(\{ type: "running", sessionId: sid, source: "manual"[^\n]*phase: typeof event\.mode === "string"/);
  // This page's own request already answers through the command's response; the frame must not settle it a second time.
  assert.match(cases, /if \(compactRpcInFlightRef\.current > 0\) break;/);
  for (const outcome of ["noop", "cancelled", "failed", "completed"]) {
    assert.match(cases, new RegExp(`outcome: "${outcome}"`), `${outcome} is settled from the frame`);
  }
  // Both of this page's own compact paths (the button and the typed /compact) hold the counter for as long as their command is outstanding.
  assert.equal((hook.match(/compactRpcInFlightRef\.current \+= 1;/g) ?? []).length, 2);
  assert.equal((hook.match(/compactRpcInFlightRef\.current -= 1;/g) ?? []).length, 2);
  // omp answers a second compaction of an already-compacted chat with "Already compacted": nothing happened, which is not a failure.
  assert.match(hook, /already\\s\+compacted/);
});

test("the notice reducer deduplicates repeats and caps visible errors at two", () => {
  assert.match(hook, /const MAX_VISIBLE_ERROR_NOTICES = 2;/);
  // A repeat of the same (dedupeKey-matching) notice bumps `count` and clears
  // `exiting` in place instead of appending a second copy.
  const bump = hook.slice(hook.indexOf("function bumpDuplicate"), hook.indexOf("function fillPendingNotices"));
  assert.match(bump, /count: \(next\[index\]\.count \?\? 1\) \+ 1, exiting: false/);
  const reducer = hook.slice(hook.indexOf("export function noticeReducer"), hook.indexOf("export function useAgentSession"));
  assert.match(reducer, /bumpDuplicate\(state\.visible, action\.notice\)/);
  assert.match(reducer, /bumpDuplicate\(state\.pending, action\.notice\)/);
  // The error cap evicts the oldest ERROR notice specifically (not just the
  // oldest of any type), or a full info/success shelf would never actually
  // free an error slot.
  assert.match(reducer, /errorCapHit \? \(notice\) => notice\.type === "error" : undefined/);
});

// ---------------------------------------------------------------------------
// A page that slept. The wake signal itself (debounce, clock jump, bfcache) is
// tested with a fake clock in lib/page-wake.test.mjs; this is the chat's
// reaction to it.
// ---------------------------------------------------------------------------

test("a page wake re-reads the open chat and attaches its stream again", () => {
  assert.match(hook, /import \{ usePageWake \} from "@\/hooks\/usePageWake";/);
  const wake = hook.slice(hook.indexOf("const refreshChatAfterWake = async () => {"), hook.indexOf("usePageWake(() => {"));
  assert.ok(wake.length > 0, "the wake handler exists");
  // Nothing to refresh without a chat, after unmount, or with no network (the
  // `online` signal wakes the page again when it returns).
  assert.match(wake, /if \(!sid \|\| !hookAliveRef\.current\) return;/);
  assert.match(wake, /navigator\.onLine === false/);
  // A turn this page tracked is settled first; one the server has not
  // acknowledged, or a command this page waits on, owns its own state.
  assert.match(wake, /await reconcileAgentState\(sid\);/);
  assert.match(wake, /if \(!runConfirmedRef\.current\) return;/);
  assert.match(wake, /if \(bashRunningRef\.current\) return;/);
  // The transcript is read again, fenced against a send or a session switch
  // that overtakes the read, and the live engine is adopted exactly as on mount.
  assert.match(wake, /await loadSession\(sid, false, true, runId\);/);
  assert.match(wake, /promptRunIdRef\.current !== runId/);
  assert.match(wake, /sessionIdRef\.current !== sid/);
  assert.match(wake, /adoptLiveEngine\(sid, agentState, wasRunning\);/);
  // A fresh start for the reconnect budget — and the lost-stream banner, only.
  assert.match(wake, /reconnectAttemptRef\.current = 0;/);
  assert.match(wake, /reconnectFailingSinceRef\.current = null;/);
  assert.match(wake, /current\?\.kind === "stream_lost" \? null : current/);
});

test("mounting and waking adopt a live engine through the same function, which re-attaches the stream", () => {
  const adopt = hook.slice(hook.indexOf("const adoptLiveEngine = ("), hook.indexOf("// Load session on mount"));
  // A fresh attach connects the stream; a slow full state arriving on an already attached page reuses it.
  assert.match(adopt, /if \(!reuseStream\) \{\s*const attached = connectEvents\(sid\);/);
  assert.match(adopt, /void registerHostTools\(sid\);/);
  assert.match(adopt, /void registerHostUriSchemes\(sid\);/);
  assert.match(adopt, /void refreshSubagentRoster\(sid\);/);
  // A page already tracking the run needs no second settlement poller.
  assert.match(adopt, /!alreadyRunning && knownActive/);
  const mount = hook.slice(hook.indexOf("// Load session on mount"), hook.indexOf("// The page woke up"));
  // Mount attaches first from the fast server-side state, then the full state reuses that stream.
  assert.match(mount, /adoptLiveEngine\(sid, fast, false\);/);
  assert.match(mount, /adoptLiveEngine\(sid, agentState, reuse, reuse\);/);
  // The connect replaces whatever socket the browser still calls open.
  const connect = hook.slice(hook.indexOf("const connectEvents = useCallback"), hook.indexOf("return new Promise", hook.indexOf("const connectEvents = useCallback")));
  assert.match(connect, /eventSourceRef\.current\.close\(\);/);
});

test("the running-run reconcile keeps its interval; coming back to the tab is the wake signal's job", () => {
  const effect = hook.slice(
    hook.indexOf("// Recovery net for missed SSE events"),
    hook.indexOf("// Reconnect by hand after the automatic attempts were exhausted"),
  );
  assert.match(effect, /setInterval\(reconcile, AGENT_STATE_RECONCILE_MS\)/);
  assert.doesNotMatch(effect, /addEventListener/);
  assert.doesNotMatch(effect, /visibilitychange/);
  // …and the hook has no private listeners of that kind left anywhere.
  assert.doesNotMatch(hook, /addEventListener\("visibilitychange"/);
  assert.doesNotMatch(hook, /addEventListener\("online"/);
});

test("an unmount marks the hook dead and a (StrictMode) remount marks it alive again", () => {
  const effect = hook.slice(hook.indexOf("hookAliveRef.current = true;\n    return () => {"));
  assert.match(effect, /hookAliveRef\.current = false;/);
});

// ---------------------------------------------------------------------------
// The send outbox. Delivery states, the server ledger and resume are tested
// behaviourally in lib/outbox.test.mjs and lib/rpc-manager.test.mjs; what
// stays here is the one wiring invariant the dedupe depends on.
// ---------------------------------------------------------------------------

test("deliverOutboxEntry attaches streamingBehavior on the wire and classifies every retryable outcome per the contract", () => {
  const deliver = hook.slice(hook.indexOf("const deliverOutboxEntry = useCallback"), hook.indexOf("const handleSend = useCallback"));
  assert.match(deliver, /streamingBehavior: entry\.behavior,/);
  assert.match(deliver, /clientMessageId: entry\.id,/);
  assert.match(deliver, /classifyDeliveryOutcome\(/);
  // A scheduled retry re-attempts the SAME entry id — never a fresh one.
  assert.match(deliver, /setTimeout\(\(\) => \{ void deliverOutboxEntry\(sid, entryId\); \}, delay\)/);
});

