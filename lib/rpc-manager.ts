import { randomUUID } from "crypto";
import { LiveSubagentFrames } from "./subagent-live-frames";
import { RecentMessageFrames } from "./live-message-frames";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import path from "path";
import { getSessionOwner, renameSessionOwner, setSessionOwner } from "./auth/session-owners";
import { ensureSessionScratch, listSessionScratch, noteScratchAlias, removeScratchDir, removeSessionScratch, touchSessionScratch } from "./disk/scratch";
import { aliasDisplaySession, publishDisplayRequest } from "./display/bus";
import { startSharedBrowser } from "./display/shared-browser";
import { isLoopbackHost } from "./display/ladder";
import { ForgeError } from "./forge/client";
import { FORGE_HOST_TOOL, runForgeTool } from "./forge/tool";
import { getHarness } from "./harness";
import { engineForSession, OMP_ANTIGRAVITY_PROVIDER } from "./harness/session-engine";
import type { EngineSession, EngineSessionOptions, HarnessAdapter, RpcUiSpawn } from "./harness/types";
import { validateAgentImages } from "./image-attachments";
import { inSendOrder, matchRestoredQueue, parseQueueRestore, readRestoredImages, type QueueRestore, type QueueRow, type ReturnedMessage, type StopRestoreOutcome } from "./queue-restore";
import { APP_LOG_SHADOW_NOTE, DEFAULT_LIMIT, MAX_LIMIT, appLogNotice, formatAppLogDigest, markAppLogsRead, parseSince, readAppLogs } from "./logs/ring";
import { APP_LOG_LEVELS, type AppLogQuery } from "./logs/types";
import { isModelOnlyNote } from "./message-display";
import { invalidateModelsCache } from "./models-cache";
import { MAX_RPC_FRAME_BYTES } from "./omp/rpc-frame";
import { ModelUnrestorableError, RpcCommandError, RpcCommandTimeoutError, RpcProcess, type RpcFrame, type RpcProcessLaunch } from "./omp/rpc-process";
import { readNativeSettings } from "./omp/settings-config";
import { getSidebarChatsDir, getSessionDirNameForCwd } from "./omp/paths";
import { linkIsolatedAgentDir } from "./omp/isolated-agent-dir";
import { captureLoopbackScreenshot, ScreenshotError } from "./preview-screenshot";
import { cacheSessionPath, hasPersistedMessage, invalidateSessionListCache, readPersistedMessage, readSessionHeader } from "./session-reader";
import { assistantReplyText, replyAsksUser } from "./reply-question";
import { readRefusalPolicyConfig, writeRefusalPolicyConfig } from "./refusal/config";
import { PlanKeeper } from "./plan-keeper/keeper";
import { autoApprovalReply } from "./notifications/compose";
import { observeSessionForNotifications } from "./notifications/observer";
import { watchForTokenBurn } from "./run-recovery/burn-guard";
import { markServerShuttingDown } from "./run-recovery/shutdown";
import { crashRecoveryOutlook, superviseRun } from "./run-recovery/supervisor";
import { cgroupDeltas, classifyEngineExit, engineCrashSentence, type CgroupCounters, type EngineCrashNotice } from "./engine-crash";
import { publishEngineCrash } from "./engine-crash-events";
import { copyEngineCrashes, recordEngineCrash } from "./engine-crash-log";
import { readCgroupCounters, readEngineCrashDisks } from "./engine-crash-host";
import { readPlanOverlay, writePlanOverlay } from "./plan-keeper/overlay";
import { applyPlanOverlay } from "./plan-keeper/fold";
import { materializeLocalModelProfile, resolveLocalModelPromptProfile, type LocalModelProfileLaunch, type ModelProfileTarget, type ResolvedLocalModelProfile } from "./local-model-profile-runtime";
import { copySessionLocalRouting, materializeLocalRoutingOverlay, readLocalRoutingIntent, renameSessionLocalRouting, validateLocalRoutingModelSelection } from "./local-model-routing";
import { copySessionPreset, renameSessionPreset, sessionPresetOverlay } from "./model-presets/overlay";
import { materializeClaudeCreditsOverlay } from "./omp/claude-credits-overlay";
import { codyLaunchDefaultsEnv } from "./omp/cody-launch-defaults";
import { findOmpPackageRoot, ompPackageVersion } from "./omp/package-source";
import { copySessionToolsets, onDemandLaunch, renameSessionToolsets, setSessionToolset } from "./omp/on-demand-chats";
import { COMPUTER_SERVER, onDemandSignalFromEvent } from "./on-demand-mcp/registry";
import { selectPromptProfileId, type PromptProfileId } from "./local-model-profile";
import { PRESET_FULL } from "./tool-presets";
import { isRecord } from "./type-guards";
import { ToolUpdateThrottle } from "./live-tool-output";
import { displaySessionTitle } from "./session-title";
import { goalAgeMs, parseGoalModeState, validateGoalRequest } from "./goal-state";
import { normalizeTimeZone, serverTimeZone } from "./time-zone";
import { ownerTimeZone } from "./time-zone-prefs";
import { SIDEBAR_CONTEXT_TOOLS } from "./sidebar-context-tools";
import { SESSION_AWARENESS_TOOLS, type SessionLivePhase, type SessionToolContext } from "./session-tools";
import { SCHEDULE_TOOLS } from "./scheduled/tools";
import { CHAT_MESSAGE_TOOLS } from "./chat-messages/tools";
import { MODEL_SWITCH_TOOLS } from "./model-switch/tool";
import { moveSessionItems } from "./scheduled/store";
import { findUserById, hasAnyUser, type UserRecord } from "./auth/users";
import { DEVICE_OPERATION_TOOLS } from "./devices/operation-tools";
import { BROWSER_HOST_TOOLS, BROWSER_HOST_URI_SCHEMES, isBrowserHostTool } from "./browser-host-tools";
import { DeviceNoticeBatcher, deviceNoticeFrame, noticeForOperation, type DeviceNotice } from "./devices/operation-notices";
import { DEVICE_TOOLS } from "./devices/tools";
import { aliasDeviceBridge, getDeviceBridge } from "./devices/bus";
import { wirelessService } from "./devices/wireless-service";
import { DEVICE_WIRELESS_TOOLS, hasSelectedWirelessDevice } from "./devices/wireless-tools";
import type {
  BashResultInfo,
  HostToolDefinition,
  OmpModel,
  RpcAvailableSlashCommand,
  RpcSessionState,
  RefusalDecision,
  SessionStatsInfo,
  WebSessionState,
} from "./pi-types";
import type { ExtensionWidgetItem, SteerNowResult } from "./types";
import type { OutboxImage } from "./outbox";

// ============================================================================
// Types
// ============================================================================

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}
type RefusalDecisionMode = "fallback" | "no_fallback";

interface PendingRefusalRequest {
  decision: RefusalDecision;
  requestId: string;
  userEntryId: string;
  mode: RefusalDecisionMode;
  responsePromise?: Promise<unknown>;
}

interface RefusalPurgeResult {
  before: number;
  deleted: number;
  remaining: number;
  skipped?: string;
}

interface RewoundDraft {
  text: string;
  images: OutboxImage[];
}

type RefusalDecisionChoice = "rewind" | "continue" | "keep";

interface RefusalDecisionMetadata {
  from: string;
  mode: RefusalDecisionMode;
  to: string | null;
  userEntryId: string;
}

const REFUSAL_DECISION_TITLE_PREFIX = "CODY_REFUSAL_DECISION ";
/** The question lib/omp/extensions/cody-local-time.ts asks before every prompt:
 *  "which zone is this message from?". Answered here from memory (answerTimeZoneRequest),
 *  never shown to a person. */
const TIME_ZONE_REQUEST_TITLE = "CODY_TIME_ZONE";
/** How long a fallback announcement waits for the refusal guard's question,
 *  which omp sends a few milliseconds later when the fallback is a refusal. */
const FALLBACK_NOTICE_HOLD_MS = 1_000;

function parseRefusalDecisionMetadata(title: string): RefusalDecisionMetadata | null {
  if (!title.startsWith(REFUSAL_DECISION_TITLE_PREFIX)) return null;
  try {
    const metadata: unknown = JSON.parse(title.slice(REFUSAL_DECISION_TITLE_PREFIX.length));
    if (!isRecord(metadata) || metadata.kind !== "cody.refusal-decision"
      || (metadata.mode !== "fallback" && metadata.mode !== "no_fallback")
      || typeof metadata.from !== "string" || typeof metadata.userEntryId !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(metadata.userEntryId)
      || (metadata.to !== null && typeof metadata.to !== "string")) return null;
    return {
      from: metadata.from,
      mode: metadata.mode,
      to: metadata.to,
      userEntryId: metadata.userEntryId,
    };
  } catch {
    return null;
  }
}

function refusalDraftFromEntries(entries: unknown[], userEntryId: string): RewoundDraft {
  const entry = entries.find((candidate) => isRecord(candidate) && candidate.id === userEntryId && candidate.type === "message");
  if (!isRecord(entry) || !isRecord(entry.message) || entry.message.role !== "user") {
    throw new Error("The declined message is no longer available to restore.");
  }
  const content: unknown = entry.message.content;
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) throw new Error("The declined message cannot be restored safely.");

  const text: string[] = [];
  const images: OutboxImage[] = [];
  for (const block of content) {
    if (!isRecord(block)) throw new Error("The declined message contains content that cannot be restored safely.");
    if (block.type === "text" && typeof block.text === "string") {
      text.push(block.text);
    } else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      images.push({ data: block.data, mimeType: block.mimeType, ...(typeof block.name === "string" ? { name: block.name } : {}) });
    } else {
      throw new Error("The declined message contains content that cannot be restored safely.");
    }
  }
  if (!text.length && !images.length) throw new Error("The declined message has no restorable content.");
  return { text: text.join(""), images };
}

function refusalPurgeFromMarker(entries: unknown[], userEntryId: string): RefusalPurgeResult | null {
  const marker = entries.find((candidate) => isRecord(candidate) && candidate.type === "custom"
    && candidate.customType === "cody.rewind" && isRecord(candidate.data)
    && candidate.data.rewoundEntryId === userEntryId);
  if (!isRecord(marker) || !isRecord(marker.data)) return null;
  const purged = marker.data.purged;
  if (!isRecord(purged)) return { before: 0, deleted: 0, remaining: 0, skipped: "Cleanup result unavailable" };
  return {
    before: typeof purged.before === "number" ? purged.before : 0,
    deleted: typeof purged.deleted === "number" ? purged.deleted : 0,
    remaining: typeof purged.remaining === "number" ? purged.remaining : 0,
    ...(typeof purged.skipped === "string" ? { skipped: purged.skipped } : {}),
  };
}

/** What a client may be told about one clientMessageId. `withdrawn` is final:
 *  the user deleted a queued message, took it back to edit, or a Stop handed
 *  it back — it never reached the engine and must never be re-sent. */
export type ServerDeliveryStatus = "queued" | "started" | "delivered" | "failed" | "withdrawn";

/**
 * Server-side delivery ledger row. `sending` is internal: the command is on
 * its way to the engine but has not been acknowledged, so the message may not
 * exist anywhere yet. It is never emitted and never reported as accepted —
 * a retry of an unacknowledged send must reach the engine, not be told
 * "queued" about a message the engine never saw (a child that died before
 * acking would otherwise swallow it for good).
 */
export interface ServerDeliveryLedgerEntry {
  clientMessageId: string;
  text: string;
  imageCount: number;
  behavior: string;
  status: ServerDeliveryStatus | "sending";
  /** Queued in THIS wrapper, not yet handed to the engine: still editable
   *  and deletable. False once the engine's own queue has it. */
  held?: boolean;
  rpcId?: string;
  acceptedAt: number;
  updatedAt: number;
  error?: string;
  /** The message exactly as it was handed to the engine, kept only while it
   *  can still sit in a queue (`queued`). omp finds a queued message by the
   *  text as submitted — `text` above is trimmed — and taking one back for
   *  Edit has to return its attachments. Cleared on every other status so a
   *  long-lived wrapper never holds an old image payload, and never part of a
   *  snapshot (see getDeliveryLedger). */
  submitted?: { message: string; images: unknown[] };
}

/** A message Cody holds while a run is active (see AgentSessionWrapper.heldQueue). */
interface HeldMessage {
  clientMessageId: string;
  message: string;
  images?: unknown;
  behavior: "steer" | "followUp";
}

/** How long after a "Steer now" abort the engine gets to start the run that
 *  reads the steer before the aborted run's end is treated as a real end. */
const STEER_CONTINUATION_GRACE_MS = 3_000;

/** Why a queued message a Stop did not give back is reported failed: the stop
 *  won before the engine read it. */
const STOPPED_BEFORE_READ = "Stopped before this message was read.";

/** What `fork_session` says while the chat is running: omp only forks an idle one. */
const FORK_BUSY_MESSAGE = "Wait for the current run to finish before forking this chat.";

export type ServerDeliveryLedgerSnapshot =
  | (Omit<ServerDeliveryLedgerEntry, "status" | "submitted"> & { status: ServerDeliveryStatus })
  | { clientMessageId: string; status: "unknown" };

type EventListener = (event: AgentEvent) => void;

interface CompactionResultLike {
  summary?: string;
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

const IDLE_DESTROY_MS = 10 * 60 * 1000;
const READY_TIMEOUT_MS = 120_000;
/** How long a session's hardware tools stay published after its last device
 *  goes away. A browser page reconnecting (reload, sleep, network blip) comes
 *  back well inside this, and must not re-send the tool roster twice. */
const DEVICE_TOOLS_RELEASE_GRACE_MS = 30_000;
/**
 * Subagent frames Cody asks omp for: lifecycle + progress, never "events".
 * The events level forwards every child's streaming delta as a subagent_event
 * carrying the FULL message so far (~70 KB each, one per token batch). Five
 * children thinking at once produced 5.3 GB of output in five minutes;
 * omp spilled it to a temp file and then drained it to Cody at ~270 KB/s,
 * so every later frame of that session — replies, agent_end, the answer to
 * get_subagents — arrived hours late, and the subagents vanished from view.
 * Progress frames (throttled by omp to ~7/s per child, ~11 KB) already carry
 * everything the UI shows: current tool, recent tools, model, fallback,
 * retry state.
 */
const SUBAGENT_SUBSCRIPTION_LEVEL = "progress";

/**
 * System prompt for sidebar chat sessions.
 *
 * The sidebar preloads NO project context — measured, a sidebar "hi" was
 * sending 133,559 tokens (43,438 of verbatim AGENTS.md, 89,303 of user-scope
 * MCP tool schemas) before this. It now starts near 144 and reads what it
 * needs through its bounded context tools. So the prompt's job is to tell the
 * model it has no context YET and must ask: a model that assumes it was given
 * the project answers from training-set guesses about a codebase it has never
 * seen, which is worse than saying it cannot help.
 *
 * Written for a 4B local model as much as a hosted one: short sentences,
 * explicit tool names, an explicit instruction to page.
 */
const SIDEBAR_CHAT_SYSTEM_PROMPT = [
  "You are a concise assistant in a side panel of Cody, a coding workspace. Answer in Markdown.",
  "You start with NO project context. Do not guess about this workspace, its files or its sessions from memory.",
  "Look things up on demand with your tools: list_workspace_files, read_workspace_file, read_project_context (this workspace's AGENTS.md/CLAUDE.md), list_sessions and read_session (a main chat's transcript).",
  "Results are truncated to fit your context. When one says more remains, call the same tool again with the offset it gives you, and read only as much as the question needs.",
  "You cannot edit files, run commands or browse. For those, point the user to the main chat.",
].join(" ");

/** The config overlay every sidebar session loads: no memory recall, no
 * autolearn, no advisor, no prewalk — the same four switches the one-shot
 * runner uses (lib/model-plan/one-shot.ts), for the same reason: with the
 * operator's ambient config a single turn pulled 14k tokens of injected
 * context. `mcp.enableProjectConfig` joins them so a workspace's own
 * mcp.json cannot add tools either. Written once into the sidebar-chats dir;
 * rewritten if its content ever changes. NESTED keys only: a flat
 * `memory.backend: off` is a key literally named "memory.backend", which omp
 * ignores (see lib/model-plan/one-shot.ts). */
const SIDEBAR_OVERLAY_YAML = [
  "memory:",
  "  backend: off",
  "autolearn:",
  "  enabled: false",
  "advisor:",
  "  enabled: false",
  "prewalk:",
  "  enabled: false",
  "mcp:",
  "  enableProjectConfig: false",
  "",
].join("\n");
function sidebarOverlayPath(): string {
  const dir = getSidebarChatsDir();
  const file = path.join(dir, "overlay.yml");
  let current: string | null = null;
  try { current = readFileSync(file, "utf8"); } catch { /* absent */ }
  if (current !== SIDEBAR_OVERLAY_YAML) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, SIDEBAR_OVERLAY_YAML, { mode: 0o600 });
  }
  return file;
}

/** The empty directory every sidebar child runs from, so omp's context-file
 * discovery finds nothing to inject. `--no-rules` does NOT cover
 * `AGENTS.md`/`CLAUDE.md`. omp 18.13+ has `--no-context-files`, but 18.8.3
 * has no such flag, so starting somewhere with none is the lever that works
 * on every engine version (the sidebar has no tools or subagents that would
 * need the flag's other effects). Kept inside the sidebar-chats dir so it
 * is obviously Cody-owned state and never a user workspace. */
export function sidebarBareCwd(): string {
  const dir = path.join(getSidebarChatsDir(), "cwd");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A sidebar-only agent dir, so the sidebar sees no user-scope MCP servers.
 *
 * omp reads them from `<agent dir>/mcp.json` and has NO flag or setting to
 * suppress it — `--no-tools`/`--no-extensions` cover its own builtins and
 * extension discovery, not this. Measured on the owner's install that file
 * contributed 111 tool schemas, 89,303 tokens, to every sidebar turn.
 * `linkIsolatedAgentDir` (lib/omp/isolated-agent-dir.ts) is the shared
 * symlink logic — empty `mcp.json`, `agent.db`/`models.yml`/`config.yml`/
 * `blobs` SYMLINKED to the real ones so credentials, providers (including
 * the local llama-swap models the sidebar is meant to run on) and image
 * blobs still work; this just picks WHERE the sidebar's own copy lives,
 * inside the sidebar-chats dir so it is obviously Cody-owned state and
 * never a user workspace.
 */
export function sidebarAgentDir(): string {
  const dir = path.join(getSidebarChatsDir(), "agent");
  linkIsolatedAgentDir(dir);
  return dir;
}

/**
 * Host tools implemented by the Cody SERVER rather than the browser: they
 * ride along every set_host_tools registration and settle in handleFrame with
 * no attached UI required. preview_screenshot renders a loopback URL in a
 * headless Chromium where the dev server actually runs, so the model can SEE
 * its work — including with every browser tab closed. open_preview publishes
 * a display request on the session bus (lib/display/bus.ts), auto-opening
 * Cody's Preview panel over SSE for any watching browser. read_app_logs hands
 * back the previewed app's own console and failed requests (lib/logs), so a
 * dev server throwing in the browser is something the model can read instead
 * of something only the user ever sees. forge
 * (lib/forge/tool.ts) is the agent's access to the code host — GitHub or a
 * self-hosted Gitea — settled here because the tokens live in this process and
 * must never reach an engine child's environment.
 */
const SERVER_HOST_TOOLS: HostToolDefinition[] = [{
  name: "preview_screenshot",
  description: "Capture a screenshot of a web page served by a local dev server and see the rendered result. Use it after making UI changes to visually verify your work. Only loopback URLs (http://localhost:PORT or http://127.0.0.1:PORT) can be captured.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "Loopback URL to capture, e.g. http://localhost:3000" },
      width: { type: "number", description: "Viewport width in px (default 1280)" },
      height: { type: "number", description: "Viewport height in px (default 800)" },
    },
    required: ["url"],
  },
}, {
  name: "open_preview",
  description: "Open or refresh a running local web UI in Cody's Preview panel. Call after starting or restarting a dev server and whenever its URL changes. The URL must use localhost or 127.0.0.1.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "Container-local http(s) URL, for example http://127.0.0.1:3000" },
      title: { type: "string", description: "Optional short preview title." },
      mode: { type: "string", enum: ["auto", "stream", "native"], description: "Prefer auto: Cody picks the highest-fidelity preview that actually works. Pass stream or native only when one specifically is required." },
    },
    required: ["url"],
  },
}, {
  name: "shared_browser",
  description:
    "Open a URL in a browser the user WATCHES LIVE in Cody's Preview panel, and get back a DevTools endpoint to drive it with. Use this instead of launching your own headless browser whenever you verify a web UI: the user sees every click and navigation as it happens, and can take the mouse themselves mid-run. Attach your browser automation to the returned endpoint as a CDP url and operate the existing tab. Loopback URLs only.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "Container-local http(s) URL to open, for example http://127.0.0.1:3000" },
      title: { type: "string", description: "Optional short preview title." },
    },
    required: ["url"],
  },
}, {
  name: "read_app_logs",
  description: `Read the previewed app's browser console and failed network requests: uncaught exceptions, console.error/warn output, 4xx/5xx responses and refused connections. Returns a deduped digest, oldest first — identical repeated lines collapse into ONE entry with a count, so a render loop reads as one line rather than thousands. Call it after changing code and reloading the preview, and whenever another tool result reports new app errors. ${APP_LOG_SHADOW_NOTE}`,
  parameters: {
    type: "object",
    properties: {
      level: { type: "string", enum: [...APP_LOG_LEVELS], description: "Minimum severity: error, warning, info or debug. Omit for everything captured." },
      since: { type: "string", description: "Only entries last seen since then: a relative age like 90s, 5m or 2h, or an ISO timestamp." },
      grep: { type: "string", description: "Case-insensitive regular expression the message or URL must match." },
      limit: { type: "number", description: `Newest N entries (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).` },
    },
  },
},
// Cross-session awareness. A main chat is regularly asked what ANOTHER
// session is doing, and Cody is the only party that can answer: an engine's
// own agent hub sees nothing but its own subagents. Shared verbatim with the
// sidebar (lib/session-tools.ts) so both describe them identically.
...SESSION_AWARENESS_TOOLS.map(({ handler: _handler, ...tool }) => tool),
// Scheduled messages (lib/scheduled/tools.ts): the agent can send a message
// into a chat later, or when quota resets. Offered to main chats only — the
// sidebar's schema budget assumes the smallest local model.
...SCHEDULE_TOOLS.map(({ handler: _handler, ...tool }) => tool),
// Chats messaging each other (lib/chat-messages/tools.ts): send_to_chat reaches
// a busy chat at its next step, where schedule_message waits out the whole
// turn. Main chats only, for the same schema-budget reason.
...CHAT_MESSAGE_TOOLS.map(({ handler: _handler, ...tool }) => tool),
// Switching the model (lib/model-switch/tool.ts): an agent asked to move this
// chat — or the default for new chats — onto another model does it through the
// engine commands the composer's own picker sends. Main chats only, for the
// same schema-budget reason.
...MODEL_SWITCH_TOOLS.map(({ handler: _handler, ...tool }) => tool),
FORGE_HOST_TOOL];
// run_on_worker (lib/workers/) is deliberately NOT a host tool: omp offers host
// tools to the main chat only, while an extension reaches helper agents too
// (lib/omp/extensions/cody-run-on-worker.ts, via /api/internal/workers).
/** Every tool the SERVER settles itself, so `handleFrame` routes its calls
 * here instead of to a browser. The sidebar's context tools are server-side
 * for the same reason the rest are: they read the filesystem and the session
 * store, which no browser can do. */
const SERVER_HOST_TOOL_NAMES = new Set([
  ...SERVER_HOST_TOOLS.map((tool) => tool.name),
  ...SIDEBAR_CONTEXT_TOOLS.map((tool) => tool.name),
  ...DEVICE_TOOLS.map((tool) => tool.name),
  ...DEVICE_OPERATION_TOOLS.map((tool) => tool.name),
  ...DEVICE_WIRELESS_TOOLS.map((tool) => tool.name),
]);
/** The tools a MAIN chat's host-tool calls are settled with: the session three, the scheduling three, the two chat-messaging tools and switch_model share one handler contract. */
const MAIN_SESSION_TOOLS = [...SESSION_AWARENESS_TOOLS, ...SCHEDULE_TOOLS, ...CHAT_MESSAGE_TOOLS, ...MODEL_SWITCH_TOOLS];
/** One session-tool result's char budget for a MAIN chat. The sidebar's own
 * budget assumes the smallest supported window (6 KB); a main session runs on
 * whatever model the user picked, where paging a transcript four times to
 * answer one question is its own kind of waste. Still bounded: a transcript
 * is unbounded and a tool result has to fit one RPC frame. */
const MAIN_SESSION_RESULT_CHARS = 24_000;
const MCP_LIST_TIMEOUT_MS = 15_000;
/** Cap on the *acknowledgement* of a prompt frame — not on model execution.
 * omp (18.4.6+) acks a prompt once it has ADMITTED it, and the turn's own
 * work (provider call, tools) then reports through events (agent_start /
 * agent_end); earlier builds ack on receipt. Either way an ack that never
 * arrives means the child is wedged: without this cap the API request (and
 * the UI spinner behind it) would stay pending forever. Admission is not
 * instant — on an idle session omp first normalizes attached images and, for
 * a text-only model, asks a vision model to describe them (capped at 20 s
 * upstream) before it admits — which is what IMAGE_PROMPT_ACK_TIMEOUT_MS is
 * for. */
const PROMPT_ACK_TIMEOUT_MS = 30_000;
/** The same cap for a prompt that carries images: vision description plus
 * normalization can legitimately run ~20 s before omp admits the prompt, and
 * timing out then would recycle a child that was about to accept it. */
const IMAGE_PROMPT_ACK_TIMEOUT_MS = 60_000;
/** Cap on the acknowledgement of a `btw` side question. omp acks it in
 * milliseconds (the answer streams back as btw_delta / btw_record frames); it
 * only waits when omp's serial command queue is blocked by a long command such
 * as `compact`. Unlike a prompt, a timeout here proves nothing about the
 * child's health (it may well be mid-turn), so it is never recycled for it. */
const BTW_ACK_TIMEOUT_MS = 30_000;
/** How long a session move waits for the new session file to land on disk
 * before the page is told to adopt it (see announceSessionMove). */
const SESSION_MOVE_FILE_WAIT_MS = 3_000;
const CLIENT_MESSAGE_ID_TTL_MS = 60 * 60 * 1000;
const CLIENT_MESSAGE_ID_CAP = 500;
const DELIVERY_LEDGER_TTL_MS = 60 * 60 * 1000;
const DELIVERY_LEDGER_CAP = 500;

/** How often a working chat re-stamps its scratch dir as in use. The janitor's
 *  idle window is days, so once a minute is far finer than it needs, and it
 *  keeps the index file from being rewritten at every turn boundary. */
const SCRATCH_TOUCH_INTERVAL_MS = 60_000;

const RESTARTING_MESSAGE = "This session is restarting. Retry in a moment.";

/** Every rpc-dialect engine can reach the `!!` refusal, so the sentence names the
 * one that actually raised it — a pi user told "omp cannot…" would go looking
 * for a setting in an engine they are not running. omp added the option in
 * 18.18.1 and its ready frame says so; only a child that does not is refused. */
const bashExcludeMessage = (engine: string) =>
  `${engine} cannot run a shell command with its output excluded from the model context (\`!!\`): this engine's RPC bash command has no exclusion option (omp has it from 18.18.1), so the output would silently enter the context anyway. Run it with a single \`!\` to share the output with the model, or use a terminal outside Cody.`;

/**
 * Failure raised by Cody itself (not by omp) carrying a stable snake_case
 * code. API routes forward `{ error, code }` so the client dictionary can
 * localize it via `errors.<code>` while unknown codes fall back to the text.
 */
export class WebRpcError extends Error {
  readonly code: string;
  /** Extra string fields the route forwards beside `code` (e.g. the model a
   * resumed chat could not restore), so a client can act on the failure. */
  readonly details?: Readonly<Record<string, string>>;

  constructor(message: string, code: string, details?: Record<string, string>) {
    super(message);
    this.name = "WebRpcError";
    this.code = code;
    if (details) this.details = details;
  }
}

/** The saved model a failed resume could not restore (`model_unrestorable`),
 * or null when `error` is anything else. Callers answer it with a prompt to
 * pick another model rather than a generic failure. */
export function unrestorableModelOf(error: unknown): { provider: string; modelId: string } | null {
  if (!(error instanceof WebRpcError) || error.code !== "model_unrestorable") return null;
  const provider = error.details?.provider;
  const modelId = error.details?.modelId;
  return provider && modelId ? { provider, modelId } : null;
}

// Extension UI methods that stay pending until the client answers (replayed to
// newly-attached SSE listeners so dialogs survive reconnects). `form` is omp 19.1's `ask`.
const PENDING_UI_METHODS = new Set(["select", "confirm", "input", "editor", "open_url", "ask", "form"]);

// Commands forwarded to omp verbatim (request shape already matches rpc-types).
// An omp that predates one answers `Unknown command: <type>` — an ordinary
// failed response, so the caller sees a normal command error whose message it
// can match, and falls back to the behavior it had before the command existed.
const PASSTHROUGH_COMMANDS = new Set([
  "abort",
  "abort_and_prompt",
  "set_thinking_level",
  "cycle_thinking_level",
  "cycle_model",
  "get_available_models",
  "set_auto_compaction",
  "set_auto_retry",
  "abort_retry",
  "abort_bash",
  "set_todos",
  "set_steering_mode",
  "set_follow_up_mode",
  "set_interrupt_mode",
  "get_branch_messages",
  "get_messages",
  "get_messages_page",
  "export_html",
  "handoff",
  "get_subagents",
  "get_subagent_messages",
  "set_subagent_subscription",
  "get_login_providers",
  "login",
  // omp 18.4.x: per-subagent control, composer word completion, queue editing.
  "cancel_subagent",
  "steer_subagent",
  "predict_word",
  "predict_word_feedback",
  "remove_queued_message",
  "promote_queued_message",
  // omp 18.7: side questions (/btw). `btw` itself has a dedicated case in send().
  "get_btw_history",
  "btw_cancel",
  // omp 18.13.2+ / 18.14.1+: move the session leaf inside the same file
  // (optionally summarising the branch left), stop that summary, label an
  // entry, and ask which sessions another omp process holds. Older engines
  // answer `Unknown command`; pi never sees them (engine vocabulary gate).
  "navigate_tree",
  "abort_branch_summary",
  "set_label",
  "get_session_lease",
]);

/** Read-only, argument-free snapshots. omp answers commands one at a time,
 *  so while one of these is still waiting its turn, another identical ask
 *  joins it instead of queuing a second copy: after a stall, a page's
 *  pollers had stacked dozens of get_state calls that the child then worked
 *  through one by one ahead of the user's next message. */
const COALESCED_READS: Record<string, true> = { get_state: true, get_subagents: true, get_btw_history: true };

// Commands the wrapper settles locally (or forwards conditionally) — exempt
// from the engine RPC-vocabulary gate below, because rejecting them would
// break wrapper-level features that need no engine support.
const LOCAL_WRAPPER_COMMANDS = new Set([
  "reload",
  "set_host_tools",
  "set_host_uri_schemes",
  "host_tool_result",
  "host_uri_result",
  "respond_to_refusal_decision",
  "withdraw_queued",
  "steer_now",
]);

// pi-web commands with no omp RPC equivalent. The UI tolerates these failing.
const UNSUPPORTED_COMMANDS: Record<string, string> = {
  clear_queue: "Clearing the whole queue at once is not supported over the omp RPC protocol; withdraw_queued takes back one message by id",
  get_tools: "Per-session tool listing is not supported over the omp RPC protocol",
  set_tools: "Changing tools on a running session is not supported over the omp RPC protocol; tool presets apply to new sessions",
  extension_ui_input: "Extension custom UI is not supported over the omp RPC protocol",
};

// omp aliases "find"->"glob" and has no "ls" tool; the web UI presets still use
// the pi names (lib/tool-presets.ts), so translate before building --tools.
const TOOL_NAME_ALIASES: Record<string, string> = { find: "glob", search: "grep" };
const DROPPED_TOOL_NAMES = new Set(["ls"]);

/**
 * Keep a `host_tool_result` inside what the transport can actually deliver.
 *
 * omp's stdin reader parses one line as one whole command and cannot reassemble
 * chunks (see `lib/omp/rpc-frame.ts`), so `RpcProcess.sendFrame` DROPS a frame
 * over `MAX_RPC_FRAME_BYTES` — and a dropped tool result is a tool call omp
 * waits on forever, i.e. an agent turn hung with no explanation. An oversized
 * result is therefore replaced by a small error result carrying the SAME id, so
 * the call completes with an honest failure the model can act on.
 */
export function guardHostToolResultFrame(
  frame: RpcFrame,
  limit: number = MAX_RPC_FRAME_BYTES,
): { frame: RpcFrame; oversizedBytes: number | null } {
  // +1 for the newline the encoder appends — the same arithmetic the transport
  // measures the line with.
  const bytes = Buffer.byteLength(JSON.stringify(frame), "utf8") + 1;
  if (bytes <= limit) return { frame, oversizedBytes: null };
  return {
    frame: {
      type: frame.type,
      id: typeof frame.id === "string" ? frame.id : "",
      isError: true,
      result: {
        content: [{
          type: "text",
          text: `This tool result could not be returned: it serializes to ${bytes} bytes, over the ${limit}-byte limit `
            + "for a single message to the engine, so Cody replaced it with this error rather than dropping it. "
            + "Retry asking for less at once — a smaller screenshot viewport, a narrower log query, or fewer results.",
        }],
      },
    },
    oversizedBytes: bytes,
  };
}

/** Translate pi-web preset tool names into omp builtin tool names. */
export function mapPresetToolNames(toolNames: string[]): string[] {
  const out: string[] = [];
  for (const raw of toolNames) {
    const lower = raw.toLowerCase();
    if (DROPPED_TOOL_NAMES.has(lower)) continue;
    const mapped = TOOL_NAME_ALIASES[lower] ?? lower;
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

const FULL_PRESET_KEY = [...PRESET_FULL].map((n) => n.toLowerCase()).sort().join(",");

/** The CLI-surface facts arg building needs; omp's defaults keep the historic
 * three-argument call sites (and their tests) intact. */
type RpcSpawnFlags = Pick<RpcUiSpawn, "resumeFlag" | "supportsAdvisor">;
const OMP_SPAWN_FLAGS: RpcSpawnFlags = { resumeFlag: "--resume", supportsAdvisor: true };

/** Session CLI args for spawning an rpc-dialect engine (after the mode/cwd base). */
export function buildSessionSpawnArgs(
  sessionFile: string,
  toolNames?: string[],
  advisor = false,
  kind?: "sidebar",
  sidebarSessionDir?: string,
  flags: RpcSpawnFlags = OMP_SPAWN_FLAGS,
): string[] {
  const args: string[] = [];
  if (sessionFile) {
    // An absolute path (or anything containing "/") resolves deterministically:
    // omp's createSessionManager opens it directly via SessionManager.open
    // without any interactive resume/fork prompts (main.ts resume handling).
    // pi's --session flag has the same SessionManager.open semantics.
    args.push(flags.resumeFlag, sessionFile);
  } else if (toolNames !== undefined && kind !== "sidebar") {
    const presetKey = toolNames.map((n) => n.toLowerCase()).sort().join(",");
    if (toolNames.length === 0) {
      args.push("--no-tools");
    } else if (presetKey === FULL_PRESET_KEY) {
      // "Full" means everything: leave the engine's complete default toolset
      // intact rather than restricting it to the (much smaller) preset list.
    } else {
      const mapped = mapPresetToolNames(toolNames);
      if (mapped.length > 0) args.push("--tools", mapped.join(","));
    }
  }
  if (flags.supportsAdvisor && advisor && kind !== "sidebar") args.push("--advisor");
  
  // Sidebar chat: a conversation, not an agent. No tools, skills, extensions,
  // rules or prewalk, a short fixed system prompt, and its own session dir
  // outside the normal tree. The overlay switches off memory recall,
  // autolearn and the advisor so the request carries nothing but the prompt
  // and the conversation — on a small local model the full context would
  // swamp the window before the first reply (`--config=` form: with a space
  // the overlay never loads, see lib/model-plan/one-shot.ts).
  if (kind === "sidebar" && sidebarSessionDir) {
    args.push(
      "--no-tools",
      "--no-skills",
      "--no-extensions",
      "--no-rules",
      "--no-prewalk",
      "--no-title",
      `--config=${sidebarOverlayPath()}`,
      "--session-dir", sidebarSessionDir,
      "--system-prompt", SIDEBAR_CHAT_SYSTEM_PROMPT,
    );
  }
  
  return args;
}

/** omp 19.2 made `--no-tools` strict: no extensions load, and the flag is a usage error next to `--extension`. An
 * engine whose version cannot be read is taken as an older one (the launch Cody always made). */
function engineRefusesExtensionsWithNoTools(bin: string): boolean {
  const root = findOmpPackageRoot(bin);
  const match = /^(\d+)\.(\d+)/.exec((root && ompPackageVersion(root)) || "");
  return match !== null && (Number(match[1]) > 19 || (Number(match[1]) === 19 && Number(match[2]) >= 2));
}

/** Complete launch for an rpc-dialect session. A local profile is launch-only:
 * it changes no live OMP configuration and applies on both new and resumed sessions. */
export function buildEngineRpcLaunch(
  harness: HarnessAdapter,
  opts: {
    cwd: string;
    sessionFile: string;
    toolNames?: string[];
    advisor?: boolean;
    profile?: LocalModelProfileLaunch;
    kind?: "sidebar";
    /** One-shot override for resuming a chat whose saved model is gone
     * (`model_unrestorable`): `--model <provider>/<id>` for THIS spawn only.
     * Never part of `relaunch`, so a later restart reads the model the
     * recovery wrote into the session instead of forcing this one again. */
    restoreModel?: { provider: string; modelId: string };
  },
): RpcProcessLaunch {
  const spec = harness.rpcUi;
  if (!spec) {
    throw new WebRpcError(`${harness.displayName} does not speak the RPC session protocol`, "engine_mismatch");
  }
  const bin = harness.resolveBinary();
  if (!bin) {
    throw new WebRpcError(
      `${harness.binaryName} binary not found. Install ${harness.displayName} from Settings → System → Engines, or set CODY_${harness.binaryName.toUpperCase()}_BIN.`,
      "engine_not_installed",
    );
  }
  const args = ["--mode", spec.mode];
  // A sidebar child runs from a BARE directory, not the workspace: omp
  // discovers `AGENTS.md`/`CLAUDE.md` from its cwd and injects them verbatim
  // (43,438 tokens on this repo, measured), and `--no-rules` does not cover
  // that. Its context tools read the real workspace on demand instead, so it
  // must not start somewhere with context files to find.
  const sidebarCwd = opts.kind === "sidebar" ? sidebarBareCwd() : undefined;
  if (spec.supportsCwdFlag) args.push("--cwd", sidebarCwd ?? opts.cwd);
  const newSessionTools = opts.profile?.toolNames ?? opts.toolNames;
  const sidebarSessionDir = opts.kind === "sidebar" ? path.join(getSidebarChatsDir(), getSessionDirNameForCwd(opts.cwd)) : undefined;
  // `--tools` alone is additive in OMP. The 8k profile must be a real
  // read+bash whitelist, while larger profiles retain OMP’s normal tool surface.
  if (opts.profile?.profileId === "minimal") args.push("--no-tools");
  // RPC defaults advisor off even when configured; resolve on every launch.
  const advisor = spec.supportsAdvisor && opts.kind !== "sidebar"
    ? opts.advisor ?? readNativeSettings().settings.advisor?.enabled ?? false
    : false;
  args.push(...buildSessionSpawnArgs(opts.sessionFile, newSessionTools, advisor, opts.kind, sidebarSessionDir, spec));
  // OMP accepts these flags with --resume. Existing session tool presets are
  // intentionally untouched unless a local profile explicitly replaces them.
  if (opts.sessionFile && opts.profile?.toolNames?.length) {
    args.push("--tools", opts.profile.toolNames.join(","));
  }
  if (opts.restoreModel && opts.sessionFile) {
    const { provider, modelId } = opts.restoreModel;
    // One argv element, never a shell line — but a value starting with "-"
    // would still be parsed by the engine as a flag of its own.
    if (!provider || !modelId || provider.startsWith("-") || provider.includes("/")) {
      throw new WebRpcError("That model cannot be used to reopen this chat.", "invalid_model");
    }
    args.push("--model", `${provider}/${modelId}`);
  }
  if (opts.profile?.systemPromptPath) args.push("--system-prompt", opts.profile.systemPromptPath);
  // Main omp sessions load Cody's extensions: the refusal guard, local-time
  // context, the HomeLabber gate procedure, the scratch/disk-budget rule, the
  // helper-agent context budget line and the one-time helper model switch (all also inherited by subagents).
  // Resolve them from the package directory, never the launch cwd. The same
  // sessions get Cody's launch defaults (lib/omp/cody-launch-defaults.yml) as
  // the FIRST config layer, so every overlay keeps its place after it.
  let defaultsEnv: { PI_CONFIG_FILES: string } | undefined;
  if (harness.id === "omp" && opts.kind !== "sidebar") {
    const packageRoot = process.env.CODY_PACKAGE_DIR || process.cwd();
    const extensions = path.join(packageRoot, "lib", "omp", "extensions");
    // omp 19.2 loads no extensions in a `--no-tools` chat and refuses the flag next to `--extension`, so the smallest
    // local profile (and an empty tool preset) starts without them there; the config layers below still apply.
    if (!(args.includes("--no-tools") && engineRefusesExtensionsWithNoTools(bin))) {
      args.push("--extension", path.join(extensions, "cody-refusal-guard.ts"));
      args.push("--extension", path.join(extensions, "cody-local-time.ts"));
      args.push("--extension", path.join(extensions, "cody-homelabber-gate.ts"));
      args.push("--extension", path.join(extensions, "cody-disk-budget.ts"));
      args.push("--extension", path.join(extensions, "cody-context-budget.ts"));
      args.push("--extension", path.join(extensions, "cody-on-demand-mcp.ts"));
      args.push("--extension", path.join(extensions, "cody-agent-switch.ts"));
      // run_on_worker is an extension too, so the main chat and every helper agent get it; the smallest local profile keeps its two-tool schema.
      if (opts.profile?.profileId !== "minimal") args.push("--extension", path.join(extensions, "cody-run-on-worker.ts"));
    }
    defaultsEnv = codyLaunchDefaultsEnv(opts.profile?.env?.PI_CONFIG_FILES ?? process.env.PI_CONFIG_FILES, packageRoot);
  }
  // A sidebar child gets its own agent dir, whose `mcp.json` is empty, so the
  // user-scope MCP servers (111 tool schemas / 89,303 tokens on the owner's
  // install) never reach it. Credentials, providers and blobs are symlinked
  // in, so sign-ins and the local llama-swap models keep working.
  const sidebarEnv = opts.kind === "sidebar" ? { PI_CODING_AGENT_DIR: sidebarAgentDir() } : undefined;
  return {
    bin,
    label: harness.binaryName,
    args,
    ...(opts.profile?.env || sidebarEnv || defaultsEnv ? { env: { ...opts.profile?.env, ...sidebarEnv, ...defaultsEnv } } : {}),
    readiness: spec.readiness,
  };
}

/**
 * Launch for the shared UTILITY process (global registry queries: available
 * models, default model — see lib/omp/rpc-utility). `undefined` for omp AND
 * ONLY for omp: rpc-utility's default path spawns the installed omp, and the
 * omp-only auth routes share that process. Other rpc-dialect engines (pi) get
 * a sessionless launch; `--no-session --no-skills` exist in pi's parser with
 * omp's semantics.
 *
 * An engine that does NOT speak the dialect at all (every ACP engine: claude,
 * codex) THROWS `unsupported` rather than returning `undefined`.
 *
 * That is the whole point of this function's contract, and the bug it exists
 * to make impossible: it used to answer `undefined` for those engines too, and
 * `undefined` is rpc-utility's "spawn the installed omp" signal. So
 * `GET /api/models` faithfully asked omp for its catalog and served it as
 * Claude Code's — 150 omp models in the composer of an engine that had never
 * heard of them. A launch that means "some other engine" must never be
 * spelled the same way as a launch that means "this one".
 *
 * Callers turn the throw into an honest empty answer; failures on the models
 * path are values, never exceptions that reach the client as a 500.
 */
export function utilityRpcLaunchFor(harness: HarnessAdapter): RpcProcessLaunch | undefined {
  const spec = harness.rpcUi;
  if (!spec) {
    throw new WebRpcError(
      `${harness.displayName} does not speak the RPC utility protocol, so it has no global model catalog to read.`,
      "unsupported",
    );
  }
  if (harness.id === "omp") return undefined;
  const bin = harness.resolveBinary();
  if (!bin) {
    throw new WebRpcError(
      `${harness.binaryName} binary not found. Install ${harness.displayName} from Settings → System → Engines.`,
      "engine_not_installed",
    );
  }
  return {
    bin,
    label: harness.binaryName,
    args: ["--mode", spec.mode, "--no-session", "--no-skills"],
    readiness: spec.readiness,
  };
}

function toImageContents(value: unknown): Array<{ type: "image"; data: string; mimeType: string }> | undefined {
  const images = value as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
  return images?.length ? images : undefined;
}

/** omp answers a command it predates with an ordinary failed response
 *  (`Unknown command: <type>`), so a feature that needs a newer omp tells
 *  "too old" apart from a real failure by this message. */
function isUnknownCommandError(error: unknown): boolean {
  return error instanceof RpcCommandError && /unknown command/i.test(error.message);
}

function normalizeDeliveryText(text: string): string {
  return text.trim();
}

/** A message the engine has not finished with: a restart would fail it, and
 *  its ledger row must outlive the ledger's hour. */
function isUnsettledDelivery(status: ServerDeliveryLedgerEntry["status"]): boolean {
  return status === "sending" || status === "queued" || status === "started";
}

function deliveryMessageParts(event: AgentEvent): { timestamp: number; text: string; imageCount: number } | null {
  const message = isRecord(event.message) ? event.message : event;
  if (message.role !== "user") return null;
  const rawTimestamp = message.timestamp;
  const timestamp = typeof rawTimestamp === "number" && Number.isFinite(rawTimestamp)
    ? rawTimestamp
    : typeof rawTimestamp === "string" && Number.isFinite(Date.parse(rawTimestamp))
      ? Date.parse(rawTimestamp)
      : Date.now();
  const content = message.content;
  if (typeof content === "string") return { timestamp, text: normalizeDeliveryText(content), imageCount: 0 };
  if (!Array.isArray(content)) return null;
  let text = "";
  let imageCount = 0;
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") text += part.text;
    else if (part.type === "image" || part.type === "image_url") imageCount += 1;
  }
  return { timestamp, text: normalizeDeliveryText(text), imageCount };
}

function findDeliveryTextOccurrence(text: string, value: string, from: number): { end: number } | null {
  if (!value) return null;
  let cursor = from;
  while (cursor <= text.length - value.length) {
    const index = text.indexOf(value, cursor);
    if (index < 0) return null;
    const end = index + value.length;
    const leftBoundary = index === 0 || text.slice(0, index).endsWith("\n\n");
    const rightBoundary = end === text.length || text.slice(end).startsWith("\n\n");
    if (leftBoundary && rightBoundary) return { end };
    cursor = end;
  }
  return null;
}

/**
 * Pick a spawn cwd that actually exists. A session records the directory it was
 * created in, but that directory may have been deleted since: spawn() would
 * fail with ENOENT and `omp --cwd <missing>` throws in setProjectDir. omp's own
 * resume path skips the chdir when the recorded project dir is gone and keeps
 * the launch cwd (main.ts), so hand it a live directory and let it decide.
 */
export function resolveSpawnCwd(recordedCwd?: string | null): string {
  if (recordedCwd && existsSync(recordedCwd)) return recordedCwd;
  try {
    const serverCwd = process.cwd();
    if (serverCwd && existsSync(serverCwd)) return serverCwd;
  } catch {
    // process.cwd() itself throws when the server's own cwd was removed.
  }
  return homedir();
}

/** omp's CompactionResult has no estimatedTokensAfter; approximate it from the
 * summary so the compaction banner can show savings instead of "→ 0 tokens". */
function patchEstimatedTokensAfter(result: unknown): void {
  if (!result || typeof result !== "object") return;
  const compaction = result as CompactionResultLike;
  if (compaction.estimatedTokensAfter === undefined) {
    compaction.estimatedTokensAfter = Math.round((compaction.summary?.length ?? 0) / 4);
  }
}

/** Layer this conversation's model preset (lib/model-presets) over the
 * launch profile. The preset overlay goes AFTER the prompt-profile overlay —
 * they set disjoint keys — and before Local-only, which replaces the launch
 * wholesale while it is on: a Local-only chat is limited to local models, so
 * a preset naming cloud models must not apply there. */
function withPresetOverlay(profile: LocalModelProfileLaunch | undefined, sessionId: string): LocalModelProfileLaunch | undefined {
  const overlay = sessionPresetOverlay(sessionId);
  if (!overlay) return profile;
  const inherited = profile?.env?.PI_CONFIG_FILES ?? process.env.PI_CONFIG_FILES;
  return {
    ...(profile ?? { profileId: "full" as const }),
    env: {
      ...profile?.env,
      PI_CONFIG_FILES: [inherited, overlay].filter((value): value is string => typeof value === "string" && value.length > 0).join(path.delimiter),
    },
  };
}

/** Put the Claude API credits first in this chat's fallback chains (lib/omp/claude-credits.ts).
 * AFTER the preset overlay, because it reads the chains the chat will actually have, and still
 * before Local-only, which replaces the launch wholesale: a Local-only chat must never reach a
 * paid cloud API. With no key saved there is no overlay and the profile passes through untouched. */
function withClaudeCreditsOverlay(profile: LocalModelProfileLaunch | undefined): LocalModelProfileLaunch | undefined {
  const inherited = profile?.env?.PI_CONFIG_FILES ?? process.env.PI_CONFIG_FILES;
  const layers = (inherited ?? "").split(path.delimiter).filter((layer) => layer.length > 0);
  const overlay = materializeClaudeCreditsOverlay(layers);
  if (!overlay) return profile;
  return {
    ...(profile ?? { profileId: "full" as const }),
    env: { ...profile?.env, PI_CONFIG_FILES: [...layers, overlay].join(path.delimiter) },
  };
}

/** This chat's on-demand tools (lib/omp/on-demand-chats.ts): where the extension finds its registry,
 * whether desktop control is offered here, and — AFTER every other layer, so it wins over the launch
 * default that keeps `computer` off and over a config.yml that says false — the chat's own
 * `computer.enabled: true` once it asked for it. A relaunch starts from a profile that already carries
 * the last launch's layer, so that layer is dropped first and put back only while the chat still wants it. */
function withOnDemandOverlay(profile: LocalModelProfileLaunch | undefined, sessionId: string): LocalModelProfileLaunch {
  const launch = onDemandLaunch(sessionId, process.env.CODY_PACKAGE_DIR || process.cwd());
  const env: Record<string, string> = { ...profile?.env, ...launch.env };
  const inherited = profile?.env?.PI_CONFIG_FILES ?? process.env.PI_CONFIG_FILES;
  const layers = (inherited ?? "").split(path.delimiter).filter((layer) => layer.length > 0);
  const carried = layers.includes(launch.computerLayer);
  if (carried || launch.layer) {
    const next = layers.filter((layer) => layer !== launch.computerLayer);
    if (launch.layer) next.push(launch.layer);
    if (next.length > 0) env.PI_CONFIG_FILES = next.join(path.delimiter);
    else delete env.PI_CONFIG_FILES;
  }
  return { ...(profile ?? { profileId: "full" as const }), env };
}

/** Every per-conversation overlay, in precedence order: the launch profile,
 * then the chat's model preset, then the Claude API credits, then Local-only,
 * then its on-demand tools. Relaunches rebuild this from the persisted state,
 * so a restart always picks up the chat's current preset. */
export function launchWithSessionOverlays(profile: LocalModelProfileLaunch | undefined, sessionId: string): LocalModelProfileLaunch {
  return withOnDemandOverlay(launchWithLocalRouting(withClaudeCreditsOverlay(withPresetOverlay(profile, sessionId)), sessionId), sessionId);
}

/** Append a session-owned Local-only overlay after the prompt overlay. The
 * routing overlay owns model selection; the profile overlay owns compaction
 * and context-file suppression, so neither can overwrite the other. */
function launchWithLocalRouting(profile: LocalModelProfileLaunch | undefined, sessionId: string): LocalModelProfileLaunch | undefined {
  const intent = readLocalRoutingIntent(sessionId);
  if (!intent.enabled && intent.error) {
    throw new WebRpcError(`Local-only routing cannot start safely: ${intent.error}`, "local_routing_unavailable");
  }
  const routing = materializeLocalRoutingOverlay(intent);
  if (!routing) return profile;
  // OMP retries a fallback in the same process, so the prompt and compaction
  // budget must fit every frozen destination—not merely the initial primary.
  const envelopeProfile = materializeLocalModelProfile(resolveLocalModelPromptProfile({
    provider: intent.primary!.provider,
    modelId: intent.primary!.modelId,
    contextWindow: intent.envelope!.contextWindow,
    maxTokens: intent.envelope!.maxTokens,
  }));
  const safestProfileId = selectPromptProfileId({ contextWindow: intent.envelope!.contextWindow });
  const profileBreadth: Record<PromptProfileId, number> = { minimal: 0, compact: 1, full: 2 };
  if (profileBreadth[envelopeProfile.profileId] > profileBreadth[safestProfileId]) {
    throw new WebRpcError(`This Local-only fallback set requires the ${safestProfileId} prompt profile or a more restrictive override; change the profile override or remove the smaller fallback.`, "local_routing_unsafe_profile");
  }
  const profileConfig = envelopeProfile.env?.PI_CONFIG_FILES;
  return {
    profileId: envelopeProfile.profileId,
    ...(envelopeProfile.systemPromptPath ? { systemPromptPath: envelopeProfile.systemPromptPath } : {}),
    ...(envelopeProfile.toolNames ? { toolNames: envelopeProfile.toolNames } : {}),
    env: {
      ...envelopeProfile.env,
      PI_CONFIG_FILES: [profileConfig, routing.env.PI_CONFIG_FILES].filter((value): value is string => typeof value === "string" && value.length > 0).join(path.delimiter),
    },
  };
}

/**
 * Stamps a chat's scratch dir as in use, at most once per
 * SCRATCH_TOUCH_INTERVAL_MS: the janitor reads the stamp to tell a chat that
 * went quiet from one that is working. `sessionKey` is any id the chat's dir
 * is filed under.
 */
function scratchToucher(sessionKey: string): () => void {
  let last = 0;
  return () => {
    const now = Date.now();
    if (now - last < SCRATCH_TOUCH_INTERVAL_MS) return;
    last = now;
    touchSessionScratch(sessionKey);
  };
}

// ============================================================================
// AgentSessionWrapper
// Wraps one spawned rpc-dialect engine process (`omp --mode rpc-ui`,
// `pi --mode rpc`) with the interface the rest of the app expects (same
// command surface pi-web's in-process wrapper offered).
// ============================================================================
/** Engine facts a wrapper needs beyond the live process. */
export interface WrapperEngineContext {
  rpcUi: RpcUiSpawn;
  /** Engine name for user-facing messages ("omp", "pi"). */
  label: string;
  /** Profile already used to create this process, if any. */
  initialProfile?: LocalModelProfileLaunch;
  initialResolution?: ResolvedLocalModelProfile;
  /** Rebuilds a launch. A profile is applied only to this child process. */
  relaunch: (sessionFile: string, profile?: LocalModelProfileLaunch) => RpcProcessLaunch;
  /** Session kind: "sidebar" for sidebar chats, undefined for main/normal sessions. */
  kind?: "sidebar";
  /**
   * Sidebar only. The child runs from a BARE cwd so omp discovers no context
   * files, so the workspace its context tools read is carried separately —
   * `this.cwd` would be the bare directory and every read would find nothing.
   */
  contextCwd?: string;
  /** Sidebar only: the main chat session `read_session` defaults to. */
  contextSessionId?: string | null;
  /** Acting account, for the ownership gate on session reads. */
  user?: UserRecord | null;
  /** The zone the first child is started under (its `TZ`). Absent: the server's. */
  timeZone?: string;
  /**
   * The chat's scratch dir (lib/disk/scratch.ts), which the child runs with as
   * its `TMPDIR`, and the id it was filed under. Both absent for a sidebar
   * chat, which has no tools to leave files with; `scratchDir` is null when
   * none could be made. A restart reuses the dir (made again if something
   * removed it) instead of starting without one.
   */
  scratchKey?: string;
  scratchDir?: string | null;
}

/**
 * What the app files under a chat's id, carried to the id the same chat now
 * answers to: its owner (a session with no owner is visible to every account,
 * and so is its usage in Statistics), its pinned preset, its frozen Local-only
 * snapshot, the desktop control it switched on and the crash notices filed in
 * it. `fromId` stays valid — a fork's parent, or the untouched file a session
 * move leaves behind — so these are copied, never moved.
 */
function carrySessionState(fromId: string, toId: string): void {
  copySessionLocalRouting(fromId, toId);
  copySessionPreset(fromId, toId);
  copySessionToolsets(fromId, toId);
  const owner = getSessionOwner(fromId);
  if (owner) setSessionOwner(toId, owner);
  copyEngineCrashes(fromId, toId);
}

/**
 * ONE conversation that carries on in a new file under a new id: omp moved a
 * live session off a file another process held, or a resume of an older copy
 * opened the newer one (a fork is a different conversation and takes only
 * `carrySessionState`). What is scheduled for it goes with it — moved, never
 * copied, both ids would send it — the plan keeper's checklist belongs to the
 * conversation rather than its file, and the preview stream and the scratch
 * dir (one engine, one TMPDIR) answer to both ids.
 */
function carryConversation(fromId: string, toId: string): void {
  carrySessionState(fromId, toId);
  moveSessionItems(fromId, toId);
  const planOverlay = readPlanOverlay(fromId);
  if (planOverlay) writePlanOverlay(toId, planOverlay);
  aliasDisplaySession(fromId, toId);
  noteScratchAlias(fromId, toId);
}

export class AgentSessionWrapper {
  private listeners: EventListener[] = [];
  /**
   * Server-side observers (lib/notifications): told everything emit() sends
   * and a few internal signals no stream carries (see observeEvents). Kept in
   * a set of its own ON PURPOSE — `listeners.length` decides whether the child
   * may idle out and whether host tools are routed to a page, and an observer
   * must never keep a session alive or be mistaken for a page that can answer.
   */
  private observers = new Set<(event: AgentEvent) => void>();
  private pendingUiRequests = new Map<string, AgentEvent>();
  // Replayed by the events route to a page that attaches mid-run (see
  // lib/subagent-live-frames.ts); cleared with the pending dialogs.
  private readonly liveSubagents = new LiveSubagentFrames<AgentEvent>();
  // The current run's last 8 finished replies and tool results, replayed the
  // same way (see liveMessageFrames); cleared at run start/end and compaction.
  // Large ones are held only until the session file has them, then read back
  // from it (see lib/live-message-frames.ts).
  private readonly recentMessageEnds = new RecentMessageFrames<AgentEvent>({
    has: (ref, frameBytes) => hasPersistedMessage(this.sessionFile, ref, frameBytes),
    read: (ref, frameBytes) => readPersistedMessage(this.sessionFile, ref, frameBytes),
  });
  private pendingRefusalDecision: PendingRefusalRequest | null = null;
  /** omp announces a fallback (`retry_fallback_applied`) a few milliseconds
   *  BEFORE the refusal guard asks about it. Held briefly so a fallback the
   *  guard then stops (rewind, or "ask" → hold) is never announced as
   *  happening; any other fallback is released unchanged. */
  private heldFallbackNotice: { event: AgentEvent; timer: ReturnType<typeof setTimeout> } | null = null;
  private uiExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private extensionStatuses = new Map<string, string>();
  /**
   * A user Stop keeps the MAIN agent stopped until the user sends again.
   * A plain RPC `abort` leaves queued steers in omp's queue and then resumes
   * the run on them; a finished background job can wake it too. omp 18.7's
   * `abort_and_restore_queue` withdraws the queue first (see stopRestore), but
   * an older omp has no such command, so the latch stays. While set, a run
   * the engine starts on its own is aborted at its first model reply — after
   * any queued message is recorded in the conversation, before a tool can
   * run. Subagents are separate sessions and never touched.
   */
  private stopLatch: { aborting: boolean } | null = null;
  /**
   * Set while a Stop's `abort_and_restore_queue` is in flight. For every
   * queued prompt it withdrew, omp's own `prompt_result` says `aborted`, and
   * those frames can land BEFORE the answer that says which messages went
   * back to the composer. A row that would be failed for it waits here until
   * that answer maps it to `withdrawn` (the rest are failed as before).
   */
  private stopRestore: { deferred: Set<string> } | null = null;
  /** This omp answered `Unknown command: abort_and_restore_queue` (before
   *  18.7): Stop keeps the plain abort without asking again. */
  private queueRestoreUnsupported = false;
  /**
   * Follow-ups sent while a run is live are held HERE, not in the engine's
   * queue, so they can be edited, deleted and handed back on Stop on every
   * engine build — and a held message costs the engine nothing. (omp 18.4.4+
   * can also take a message back out of its own queue and 18.4.6+ can promote
   * one to a steer, which is what withdrawQueued and steerNow use for a
   * message already handed over; older builds answer `Unknown command` and
   * keep the old rule: handed over means final.)
   * They go to the engine when the run is over, in the order sent — exactly
   * when omp would have read them anyway — or when it pauses on background
   * work (pausedOnWork), when omp reads one at once.
   *
   * Steers are never held. A steer is an interruption: omp delivers it into
   * the reply it is streaming (live steering), cuts a running tool batch
   * short, or reads it at the next step boundary. Holding one until a tool
   * started meant a steer typed while the model was writing waited for the
   * whole reply and then arrived as a brand-new prompt.
   */
  private heldQueue: HeldMessage[] = [];
  /** Re-checks a non-empty hold until the run it waited on is over, so a
   *  follow-up can never be stranded by an agent_end that raced its arrival. */
  private heldGuard: ReturnType<typeof setInterval> | null = null;
  private handOverChain: Promise<void> = Promise.resolve();
  /**
   * Tool calls the main agent is executing right now. "Steer now" only cuts
   * the model's own reply short: a running tool (a shell command, a subagent
   * launch) is never aborted for it, because omp already lands a steer at the
   * end of a tool batch and nudges backgroundable tools to detach.
   */
  private runningToolCalls = new Set<string>();
  /**
   * omp sends a running call's whole output so far (up to 50 KB, a build can
   * make that ~13 times a second). The browser draws a few lines, so it is
   * sent the newest ~8 KB at most four times a second (lib/live-tool-output.ts).
   */
  private readonly toolUpdates = new ToolUpdateThrottle((frame) => this.emit(frame as AgentEvent));
  /**
   * Set while "Steer now" has aborted the model's reply so omp continues with
   * the queued steer. omp restores that steer to its queue on abort and drains
   * it at once (a queued steer bypasses its post-interrupt suppression), so the
   * aborted run's terminal agent_end is really a hand-off, not the end: it is
   * forwarded as non-terminal and the wrapper keeps its run state. If the
   * engine has not started the continuation shortly after, the end is real.
   */
  private steerInterrupt: { timer: ReturnType<typeof setTimeout> | null } | null = null;
  /** omp announced a retry (`auto_retry_start`) whose `auto_retry_end` has not come. */
  private retryAnnounced = false;
  /** When the last terminal agent_end arrived, so a Stop knows whether it still owes one. */
  private lastTerminalAgentEndAt = 0;
  private pendingPermissionRequests = new Set<string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private promptRunning = false;
  private bashRunning = false;
  private streaming = false;
  /**
   * The engine ended its turn but a background job or a helper agent can still
   * wake the run (`agent_end {isTerminal:false, awaitingAsyncWork:true}`, until
   * the run's next `agent_start` or its terminal end). The run is open — still
   * running for every restart, disposal and hand-off check — but nothing is
   * being read or written, so a follow-up has nothing to wait behind: the hold
   * goes out at the pause and new ones skip it. Absent from an engine that
   * sends no such flag, which then holds exactly as before.
   */
  private pausedOnWork = false;
  /** Text of the newest assistant reply in the current run: what omp's todo
   * reminder would auto-continue past. Cleared at run boundaries. */
  private lastReplyText: string | null = null;
  private compacting = false;
  private fastModeEnabled = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private onDestroyCallback: (() => void) | null = null;
  /** Told when this session closes, so an attached event stream ends instead
   *  of staying open on a dead child (see onClose). */
  private closeListeners = new Set<() => void>();
  private onIdentityChangeCallback: ((oldId: string, newId: string) => void) | null = null;
  /** Session commands (fork, new_session, switch_session) in flight. While one
   *  is, an id change belongs to it — its own response tells the page — so the
   *  move announcement below stays quiet (see noteIdentityChange). */
  private requestedIdentityChanges = 0;
  private unsubscribeFrames: (() => void) | null = null;
  private initPromise: Promise<void> | null = null;
  private restarting = false;
  /** The current child's ready frame said its `bash` takes `excludeFromContext`
   *  (omp 18.18.1+). Read per child: a restart asks the new one, and a child
   *  that never says so keeps the `!!` refusal. */
  private bashExcludeSupported = false;
  /** The container's cgroup counters when the current child started, so its exit can be read against them (lib/engine-crash.ts). */
  private cgroupAtSpawn: CgroupCounters = readCgroupCounters();
  private _alive = true;
  private mcpListWaiter: { resolve: (text: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Unsubscribe for durable browser operation transcript updates. */
  private operationWatch: (() => void) | null = null;
  /** Decides which device operations deserve a pop-up and folds bursts of failures into one (see lib/devices/operation-notices.ts). */
  private readonly deviceNotices = new DeviceNoticeBatcher((notice) => this.emitDeviceNotice(notice));
  /** Unsubscribe for the device-bridge watch, set once the session id is known. */
  private deviceWatch: (() => void) | null = null;
  /** Whether the hardware tools beyond `device_list` are published. Follows
   *  the granted-device count, but lets go only after a grace period. */
  private workingDeviceToolsPublished = false;
  private deviceToolsReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  private wirelessWatch: (() => void) | null = null;
  private wirelessToolsPublished = false;
  private readonly pendingWirelessTools = new Map<string, AbortController>();
  /** The roster (and URI schemes) the current child last accepted. omp
   *  answers commands one at a time, and a tool-roster change is announced
   *  in the transcript, so an identical roster is never sent twice. */
  private publishedHostToolsSignature: string | null = null;
  private publishedHostUriSchemesSignature: string | null = null;
  /** The agent-callable tools of Cody's browser window. Seeded with the fixed
   *  roster (lib/browser-host-tools.ts) so every child this wrapper spawns
   *  advertises the same tools whether or not a browser is attached: a roster
   *  that shrinks at a restart makes omp rebuild the prompt prefix and the
   *  provider re-writes the whole chat into its cache. A browser's own
   *  set_host_tools can only add to it. */
  private hostToolNames: Set<string> = new Set(BROWSER_HOST_TOOLS.map((tool) => tool.name));
  private hostTools: Array<Record<string, unknown>> = BROWSER_HOST_TOOLS.map((tool) => ({ ...tool }));
  /** host_tool_call ids awaiting a host_tool_result from the browser. */
  private pendingHostTools: Map<string, AgentEvent> = new Map();
  /** URI schemes the web UI registered via set_host_uri_schemes (seeded like hostTools). */
  private hostUriSchemes: Map<string, { writable?: boolean }> = new Map(BROWSER_HOST_URI_SCHEMES.map((entry) => [entry.scheme, { writable: entry.writable === true }]));
  private hostUriSchemeEntries: Array<Record<string, unknown>> = BROWSER_HOST_URI_SCHEMES.map((entry) => ({ ...entry }));
  /** host_uri_request ids awaiting a host_uri_result from the browser. */
  private pendingHostUris: Map<string, AgentEvent> = new Map();
  /** Watches this session's activity and keeps the composer-attached plan
   * live (lib/plan-keeper/keeper.ts); lazily created once the session id is
   * known (getPlanKeeper). */
  private planKeeper: PlanKeeper | null = null;
  /** Resolves once an in-flight destroyAndWait finishes; null when idle. Read
   * by startRpcSession so a replacement spawn awaits the old child's exit. */
  /** Resolves once an in-flight destroy finishes; null when idle. */
  destroyPromise: Promise<void> | null = null;
  /** Outcome cache for send()'s clientMessageId dedupe (prompt/steer/
   * follow_up): a repeat id rejoins this exact promise instead of re-sending
   * to omp. TTL + cap keep a long-lived wrapper from remembering forever. */
  private clientMessageOutcomes = new Map<string, { promise: Promise<unknown>; expiresAt: number }>();
  private deliveryLedger = new Map<string, ServerDeliveryLedgerEntry>();
  /** The most recent successful get_state result (buildWebState), so a GET
   * route whose bounded get_state times out can still answer something
   * instead of nothing (see lib/api-utils.ts getStateBounded). */
  private _lastKnownState: WebSessionState | null = null;
  private _sessionId = "";
  private _sessionFile = "";
  private _sessionName: string | undefined;
  private localProfileLaunch: LocalModelProfileLaunch | undefined;
  private localProfileResolution: ResolvedLocalModelProfile | undefined;
  private proc: RpcProcess;
  /** The `TZ` the current child was started with: what `date`, logs and every
   *  script it runs report. A running process cannot change it, so it moves only
   *  when the child is restarted (alignTimeZone). */
  private childTimeZone: string;
  /** The zone of the newest message handed to this session: what the agent is
   *  told and what Cody's tools print. It follows the device that is typing, so
   *  it can differ from childTimeZone until the next idle restart. */
  private messageTimeZone: string;
  /** The restart a zone change is waiting on. A second send from the same device
   *  joins it instead of racing restart()'s own session_restarting guard. */
  private zoneAlignment: Promise<boolean> | null = null;
  readonly cwd: string;

  private readonly engine: WrapperEngineContext;
  /** What the child's TMPDIR names; null when the chat has no scratch dir. */
  private _scratchDir: string | null;
  /** Stamps the scratch dir as in use at turn boundaries; null without one. */
  private readonly scratchActivity: (() => void) | null;

  // Plain field assignments (not TS parameter properties) keep this module
  // runnable under Node's strip-only TypeScript mode for probes/tests.
  constructor(proc: RpcProcess, cwd: string, engine: WrapperEngineContext) {
    this.proc = proc;
    this.cwd = cwd;
    this.engine = engine;
    this.localProfileLaunch = engine.initialProfile;
    this.localProfileResolution = engine.initialResolution;
    this.childTimeZone = normalizeTimeZone(engine.timeZone) ?? serverTimeZone();
    this.messageTimeZone = this.childTimeZone;
    this._scratchDir = engine.scratchDir ?? null;
    this.scratchActivity = engine.scratchKey ? scratchToucher(engine.scratchKey) : null;
  }

  /** The smallest local profile is deliberately limited to its two OMP tools.
   *
   * A sidebar chat gets NEITHER omp's builtins (`--no-tools`) nor the
   * browser's host tools — but it does get the read-only context tools, which
   * are the whole point of the redesign: it launches with no project context
   * at all (measured: 133,559 tokens of preloaded AGENTS.md and MCP schemas
   * before, ~144 after) and fetches what it needs on demand instead. Their
   * schemas cost 416 tokens, which even an 8k local model can afford. */
  private hostToolsForCurrentProfile() {
    if (this.engine.kind === "sidebar") return SIDEBAR_CONTEXT_TOOLS.map(({ handler: _handler, ...tool }) => tool);
    if (this.localProfileLaunch?.profileId === "minimal") return [];
    return [...this.hostTools, ...SERVER_HOST_TOOLS, ...this.deviceToolsForSession()];
  }

  /** Send the tool roster unless the child already has exactly this one.
   *  `force` is for a child that has just started and has nothing yet. */
  private async publishHostTools(options: { force?: boolean } = {}): Promise<void> {
    const tools = this.hostToolsForCurrentProfile();
    const signature = JSON.stringify(tools);
    if (!options.force && signature === this.publishedHostToolsSignature) return;
    this.publishedHostToolsSignature = null;
    await this.proc.sendCommand({ type: "set_host_tools", tools });
    this.publishedHostToolsSignature = signature;
  }

  /** Sidebar and minimal chats get no browser tools, so they get no browser URI scheme either. */
  private hostUriSchemesForCurrentProfile(): Array<Record<string, unknown>> {
    if (this.engine.kind === "sidebar" || this.localProfileLaunch?.profileId === "minimal") return [];
    return this.hostUriSchemeEntries;
  }

  private async publishHostUriSchemes(options: { force?: boolean } = {}): Promise<void> {
    const schemes = this.hostUriSchemesForCurrentProfile();
    const signature = JSON.stringify(schemes);
    if (!options.force && signature === this.publishedHostUriSchemesSignature) return;
    this.publishedHostUriSchemesSignature = null;
    await this.proc.sendCommand({ type: "set_host_uri_schemes", schemes });
    this.publishedHostUriSchemesSignature = signature;
  }

  private inFlightReads = new Map<string, Promise<unknown>>();

  /** One outstanding copy of a COALESCED_READS command at a time. */
  private coalescedRead<T>(type: string): Promise<T> {
    const existing = this.inFlightReads.get(type);
    if (existing) return existing as Promise<T>;
    const pending: Promise<unknown> = this.proc.sendCommand<T>({ type }).finally(() => {
      if (this.inFlightReads.get(type) === pending) this.inFlightReads.delete(type);
    });
    this.inFlightReads.set(type, pending);
    return pending as Promise<T>;
  }

  /**
   * The working tools exist only while a page is actually holding hardware
   * for this session. Registering all seven unconditionally would spend
   * schema tokens in every conversation for a capability most of them cannot
   * use — and offering a model `device_write` with nothing attached invites
   * it to try.
   *
   * `device_list` is the exception, and is always published. A capability the
   * model cannot SEE is one it never suggests: with nothing granted yet, an
   * agent asked to talk to a plugged-in board had no way to learn that the
   * browser it is being read in can reach USB, serial and BLE directly. Its
   * own output names the next step (open the Devices panel) and reports what
   * the attached browser can do, or that none is attached.
   *
   * It used to follow the browser's device socket instead, and that socket
   * comes and goes with every reload, session switch, backgrounded phone tab
   * and network blip. Each flip re-sent the whole tool roster to omp, which
   * announced it in the transcript ("xd://: unmounted device_list" through
   * omp 19.0, "Tool commands: removed device_list" from 19.1, then the
   * matching "mounted"/"added") and handled it on the same one-at-a-time command line a
   * message waits in — a burst of flips was a burst of delay before a send.
   */
  private deviceToolsForSession(): HostToolDefinition[] {
    const published = this.workingDeviceToolsPublished
      ? [...DEVICE_TOOLS, ...DEVICE_OPERATION_TOOLS]
      : DEVICE_TOOLS.filter((tool) => tool.name === "device_list");
    if (this.wirelessToolsPublished) published.push(...DEVICE_WIRELESS_TOOLS);
    return published.map(({ handler: _handler, ...tool }) => tool);
  }

  /** A device pop-up for the page: `source: "device"` tells the browser to show it as it is, not as an engine error. */
  private emitDeviceNotice(notice: DeviceNotice): void {
    if (!this.isAlive()) return;
    this.emit(deviceNoticeFrame(notice));
  }

  /** Re-publish the tool list when this session gains or loses hardware, and
   * say so once in the transcript: a tool that silently materializes
   * mid-conversation is a capability the model has no reason to go looking
   * for. Only the "any hardware at all" transition changes the published
   * set, and a loss is published only once it has lasted
   * DEVICE_TOOLS_RELEASE_GRACE_MS, so a socket that drops and comes straight
   * back changes nothing the engine sees. */
  private watchDeviceBridge(): void {
    if (!this._sessionId || this.deviceWatch) return;
    // Created if absent: a page usually attaches after the session starts,
    // and a watch that was never installed would miss its hardware entirely.
    const bridge = getDeviceBridge(this._sessionId);
    if (!this.operationWatch) {
      this.operationWatch = bridge.onOperation((snapshot, event, previous) => {
        if (!this.isAlive()) return;
        const deviceLabel = bridge.list().find((device) => device.id === snapshot.request.deviceId)?.label;
        const notice = noticeForOperation(snapshot, event, previous, deviceLabel);
        if (notice) this.deviceNotices.push(notice);
      });
    }
    const republish = () => {
      if (!this.engine.rpcUi.hostTools || !this.isAlive()) return;
      void this.publishHostTools().catch(() => {});
    };
    let lastAttached = bridge.attached;
    let lastCount = bridge.attached ? bridge.list().length : 0;
    if (lastCount > 0 && !this.workingDeviceToolsPublished) {
      this.workingDeviceToolsPublished = true;
      republish();
    }
    this.deviceWatch = bridge.onChange(() => {
      const attached = bridge.attached;
      const count = attached ? bridge.list().length : 0;
      if (count === lastCount && attached === lastAttached) return;
      const previous = lastCount;
      lastAttached = attached;
      lastCount = count;
      if (count > 0) {
        clearTimeout(this.deviceToolsReleaseTimer ?? undefined);
        this.deviceToolsReleaseTimer = null;
        if (!this.workingDeviceToolsPublished) {
          this.workingDeviceToolsPublished = true;
          republish();
        }
      } else if (this.workingDeviceToolsPublished && !this.deviceToolsReleaseTimer) {
        this.deviceToolsReleaseTimer = setTimeout(() => {
          this.deviceToolsReleaseTimer = null;
          if (lastCount > 0 || !this.workingDeviceToolsPublished) return;
          this.workingDeviceToolsPublished = false;
          republish();
        }, DEVICE_TOOLS_RELEASE_GRACE_MS);
        this.deviceToolsReleaseTimer.unref?.();
      }
      if (count > 0 && previous === 0) {
        const labels = bridge.list().map((device) => device.label).join(", ");
        this.emitDeviceNotice({
          level: "info",
          dedupeKey: "device:attached",
          message: `Hardware attached in the browser: ${labels}. device_open now claims it and reports its endpoints; device_read, device_write, device_close, usb_transfer and ble_gatt work against it.`,
        });
      }
      // The loss matters more than the arrival, and used to be silent: the
      // tools simply vanished mid-conversation and the next call failed with
      // nothing to connect it to. Measured on a long ADB push where the
      // socket dropped — the agent kept retrying a device that was gone.
      if (count === 0 && previous > 0) {
        this.emitDeviceNotice({
          level: "warning",
          dedupeKey: "device:released",
          message: attached
            ? "The browser released its hardware (unplugged, or the grant was revoked). Any transfer in progress did not finish; reconnect it in Cody's Devices panel."
            : "The browser holding this session's hardware disconnected (tab closed, reloaded, or offline). Any transfer in progress did not finish; reopen Cody's Devices panel to reconnect.",
        });
      }
    });
  }

  private watchWirelessTools(): void {
    if (!this._sessionId || this.wirelessWatch || !this.engine.rpcUi.hostTools || this.engine.kind === "sidebar") return;
    const sessionId = this._sessionId;
    const changed = () => {
      // Keep the roster steady across link drops and reconnects: it follows
      // the person's selection, not whether the tablet is answering right now.
      const selected = hasSelectedWirelessDevice(sessionId);
      if (selected === this.wirelessToolsPublished || !this.isAlive()) return;
      this.wirelessToolsPublished = selected;
      void this.publishHostTools().catch(() => {});
    };
    this.wirelessWatch = wirelessService().subscribe(sessionId, changed);
    changed();
  }

  private cancelWirelessTools(changingChat = false): void {
    for (const [id, call] of this.pendingWirelessTools) {
      if (call.signal.aborted) continue;
      call.abort();
      // The engine survives a chat id change and still needs a result.
      if (changingChat) this.sendHostToolResult({
        type: "host_tool_result",
        id,
        isError: true,
        result: { content: [{ type: "text", text: "The chat changed. Check the tablet's state before retrying any change." }] },
      });
    }
    this.pendingWirelessTools.clear();
  }

  /** The phase flags a status call reports, read straight off this wrapper.
   * Deliberately not a `get_state` round trip: the whole point of asking
   * about ANOTHER session is that it may be wedged, and awaiting its child
   * would hang the asking session's own turn. */
  livePhase(): SessionLivePhase {
    return {
      running: this.isRunning(),
      streaming: this.streaming,
      promptRunning: this.promptRunning,
      bashRunning: this.bashRunning,
      compacting: this.compacting,
    };
  }

  get sessionId(): string {
    return this._sessionId;
  }

  /** The scratch dir this chat's child runs in (its TMPDIR), or null. */
  get scratchDir(): string | null {
    return this._scratchDir;
  }

  /** The session id is not known until applyIdentity/buildWebState runs, so
   * this stays null until then — real activity always arrives after that. */
  private getPlanKeeper(): PlanKeeper | null {
    if (!this._sessionId) return null;
    if (!this.planKeeper) {
      this.planKeeper = new PlanKeeper({
        sessionId: this._sessionId,
        getTodoPhases: async () => {
          const state = await this.coalescedRead<RpcSessionState>("get_state");
          return state.todoPhases ?? [];
        },
        setTodoPhases: async (phases) => {
          await this.proc.sendCommand({ type: "set_todos", phases });
        },
        // The frame interfaces are exact shapes; AgentEvent carries an index
        // signature, which an interface type does not satisfy structurally.
        emit: (frame) => this.emit({ ...frame }),
      });
    }
    return this.planKeeper;
  }

  get sessionFile(): string {
    return this._sessionFile;
  }

  isAlive(): boolean {
    return this._alive && this.proc.isAlive;
  }

  isRunning(): boolean {
    return this.isAlive() && (this.promptRunning || this.streaming || this.compacting || this.bashRunning);
  }

  /** The zone this session's child process runs under: its `TZ`. */
  get timeZone(): string {
    return this.childTimeZone;
  }

  /** The zone of the newest message — what the agent was last told and what
   *  Cody's tools print. Before any message it is the child's own. */
  currentTimeZone(): string {
    return this.messageTimeZone;
  }

  private noteMessageTimeZone(zone: unknown): void {
    const known = normalizeTimeZone(zone);
    if (known) this.messageTimeZone = known;
  }

  /** A message the engine has not finished with is one a restart would fail. */
  private hasUnsettledDelivery(): boolean {
    for (const entry of this.deliveryLedger.values()) {
      if (isUnsettledDelivery(entry.status)) return true;
    }
    return false;
  }

  /**
   * Put the child on `zone` before a message from that zone is delivered.
   *
   * A running process cannot change its `TZ`, so a change is a restart of this
   * same wrapper against the same session file: its listeners, delivery ledger
   * and event stream stay attached and the conversation carries on. It happens
   * only when nothing is in flight — a running turn, a held follow-up or a
   * message the engine has not finished with would be failed by a restart —
   * and the message being sent has not been delivered yet, so it simply waits
   * for it and nothing is lost (a failed restart surfaces to the sender, whose
   * outbox keeps the message). While a turn runs this does nothing: the hidden
   * line the agent receives then says its shell still reports the old zone,
   * and the next idle message from the new zone restarts.
   *
   * Returns true when the child was restarted.
   */
  async alignTimeZone(zone: string): Promise<boolean> {
    const wanted = normalizeTimeZone(zone);
    if (!wanted) return false;
    if (this.zoneAlignment) return this.zoneAlignment;
    if (wanted === this.childTimeZone || !this.isAlive()) return false;
    if (this.restarting || this.isRunning() || this.heldQueue.length > 0 || this.hasUnsettledDelivery()) return false;
    const alignment = this.restart(this.localProfileLaunch, wanted).then(() => true).finally(() => {
      this.zoneAlignment = null;
    });
    this.zoneAlignment = alignment;
    return alignment;
  }

  /** Answer the hidden-line extension's question: the zone of the message it is
   *  about to read, and the zone the shell runs in. */
  private answerTimeZoneRequest(event: AgentEvent): void {
    const id = typeof event.id === "string" ? event.id : "";
    if (!id) return;
    this.proc.sendFrame({
      type: "extension_ui_response",
      id,
      value: JSON.stringify({ zone: this.messageTimeZone, shell: this.childTimeZone }),
    });
  }

  /** The profile actually launched for this live wrapper, for the settings API.
   * Undefined means the session predates profile tracking or is non-local. */
  localModelProfileApplication(): { provider: string; modelId: string; profileId: PromptProfileId } | undefined {
    const resolution = this.localProfileResolution;
    return resolution ? { provider: resolution.provider, modelId: resolution.modelId, profileId: resolution.profile.id } : undefined;
  }

  private localProfileNeedsRestart(next: LocalModelProfileLaunch): boolean {
    const current = this.localProfileLaunch;
    if ((current?.profileId ?? "full") !== next.profileId) return true;
    if (next.profileId === "full") return false;
    return current?.systemPromptPath !== next.systemPromptPath || current?.env?.PI_CONFIG_FILES !== next.env?.PI_CONFIG_FILES;
  }

  /** Resolve a model-specific profile and, while idle, restart this same wrapper
   * before another provider call. An active provider/tool operation is never killed. */
  async synchronizeLocalModelProfile(model?: OmpModel): Promise<void> {
    // Automatic Local-only retries stay in one OMP process; its frozen envelope
    // profile must not widen when the active primary/fallback changes.
    if (readLocalRoutingIntent(this._sessionId).enabled) return;
    const activeModel = model ?? (await this.proc.sendCommand<RpcSessionState>({ type: "get_state" })).model;
    if (!activeModel) return;
    const resolution = resolveLocalModelPromptProfile({
      provider: activeModel.provider,
      modelId: activeModel.id,
      contextWindow: activeModel.contextWindow,
      maxTokens: activeModel.maxTokens,
    });
    const next = materializeLocalModelProfile(resolution);
    if (!this.localProfileNeedsRestart(next)) {
      this.localProfileLaunch = next;
      this.localProfileResolution = resolution;
      return;
    }
    if (this.isRunning()) {
      throw new WebRpcError("Wait for the current provider or tool operation to finish before changing its prompt profile.", "session_busy");
    }
    await this.restart(next);
    this.localProfileLaunch = next;
    this.localProfileResolution = resolution;
  }

  /** Set when a persisted overlay (a preset edit) changed while this chat was
   * mid-turn: the restart happens at the turn's end instead of killing it. */
  private routingRestartPending = false;
  /** One routingForRouting run at a time per wrapper. A request that arrives
   *  while one is in flight never races it into restart()'s own
   *  session_restarting guard: it coalesces into a single follow-up run
   *  (never more than one queued) so every caller settles without throwing,
   *  and any overlay change that landed mid-run still gets applied. */
  private routingRestartInFlight: Promise<boolean> | null = null;
  private routingRestartCoalesce = false;

  /** Restart onto the current persisted overlays now if idle, else as soon as
   * the running turn ends. Never interrupts provider or tool work. */
  async restartForRoutingWhenIdle(): Promise<{ restarted: boolean; active: boolean }> {
    if (this.isRunning()) {
      this.routingRestartPending = true;
      return { restarted: false, active: true };
    }
    return { restarted: await this.restartForRouting(), active: false };
  }

  /** A finished `load_tools` call that asked for desktop control. omp reads `computer.enabled` once, when the
   * engine starts, and the `eval` tool's description (which carries the whole desktop guide) is fixed from then
   * on: only a relaunch can switch it. So the request is filed under this chat (lib/omp/on-demand-chats.ts) and
   * the engine is relaunched as soon as the turn that asked has ended; the chat's next message finds it on. */
  private applyOnDemandSignal(event: Record<string, unknown>): void {
    const signal = onDemandSignalFromEvent(event);
    if (!signal || signal.server !== COMPUTER_SERVER) return;
    try {
      if (!setSessionToolset(this._sessionId, COMPUTER_SERVER, signal.action === "load")) return;
    } catch (error) {
      console.warn("[rpc-manager] could not file the on-demand toolset under this chat:", error);
      return;
    }
    void this.restartForRoutingWhenIdle().catch((error: unknown) => {
      console.warn("[rpc-manager] could not relaunch the engine for on-demand tools:", error);
    });
  }

  /** Apply a persisted routing-overlay change only when this wrapper is idle.
   *  Serialized per wrapper: see routingRestartInFlight above. */
  async restartForRouting(): Promise<boolean> {
    if (this.routingRestartInFlight) {
      this.routingRestartCoalesce = true;
      return this.routingRestartInFlight;
    }
    const run = this.runRoutingRestart().finally(() => {
      this.routingRestartInFlight = null;
      if (this.routingRestartCoalesce) {
        this.routingRestartCoalesce = false;
        // Something coalesced onto the run that just finished: its overlay
        // read may already be stale, so true up once more rather than let a
        // picked preset silently not apply.
        void this.restartForRouting().catch((error: unknown) => {
          console.warn("[rpc-manager] coalesced routing restart failed:", error);
        });
      }
    });
    this.routingRestartInFlight = run;
    return run;
  }

  /** The actual restart. Never called concurrently with itself — restartForRouting
   *  above serializes — but still re-checks isRunning() after its own get_state
   *  round trip: a prompt that starts during that await sets promptRunning
   *  synchronously and is sent to the still-live process (see send()'s "prompt"
   *  case), and restart() would kill it mid-turn if this went on regardless. */
  private async runRoutingRestart(): Promise<boolean> {
    if (this.isRunning()) return false;
    // The cached launch profile of a Local-only session IS the Local-only
    // launch: its frozen envelope profile plus the overlay that limits the
    // engine to local models. Relaunching from it after the mode was turned
    // off kept that overlay, so the engine went on refusing every cloud
    // model ("Model not found") while Cody reported Local-only as off. The
    // base profile is rebuilt from the active model instead; relaunch then
    // layers the routing overlay back on only while the mode is on.
    let base: LocalModelProfileLaunch | undefined;
    let resolution: ResolvedLocalModelProfile | undefined;
    try {
      const model = (await this.proc.sendCommand<RpcSessionState>({ type: "get_state" })).model;
      if (model) {
        resolution = resolveLocalModelPromptProfile({
          provider: model.provider,
          modelId: model.id,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
        });
        base = materializeLocalModelProfile(resolution);
      }
    } catch {
      // No readable model: the engine's full default profile is the safe base.
    }
    // A prompt may have started while get_state was in flight. Defer to the
    // turn-end restart instead of killing a turn already underway.
    if (this.isRunning()) {
      this.routingRestartPending = true;
      return false;
    }
    const effective = launchWithSessionOverlays(base, this._sessionId);
    this.localProfileLaunch = effective;
    this.localProfileResolution = resolution;
    await this.restart(base);
    // A resumed session keeps its last model even when the overlay no longer
    // lists it, so turning Local-only on over a cloud model would have sent
    // the next turn to the cloud. Move it onto the local primary.
    const intent = readLocalRoutingIntent(this._sessionId);
    if (intent.enabled && intent.primary) {
      const current = (await this.proc.sendCommand<RpcSessionState>({ type: "get_state" })).model;
      if (!current || !validateLocalRoutingModelSelection(this._sessionId, current.provider, current.id).allowed) {
        await this.send({ type: "set_model", provider: intent.primary.provider, modelId: intent.primary.modelId });
      }
    }
    return true;
  }

  start(): void {
    this.unsubscribeFrames = this.proc.onFrame((frame) => this.handleFrame(frame));
    this.resetIdleTimer();
    notifyRunningChange();
  }

  /** Resolves once the child announced readiness and identity is known. */
  waitUntilReady(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.initialize();
    return this.initPromise;
  }

  private async initialize(): Promise<void> {
    const ready = await this.proc.waitReady(READY_TIMEOUT_MS);
    this.bashExcludeSupported = ready.supportsBashExcludeFromContext === true;
    await this.proc.negotiateProtocol(ready);
    // Subscribe to subagent lifecycle/progress frames so the UI can show a
    // live subagent roster. Older omp builds may not know the command —
    // degrade silently (the UI falls back to no subagent info). Engines whose
    // protocol has no subagent surface (pi) are never asked: their id-less
    // unknown-command responses can never settle the request.
    if (this.engine.rpcUi.subagentEvents) {
      await this.proc.sendCommand({ type: "set_subagent_subscription", level: SUBAGENT_SUBSCRIPTION_LEVEL }).catch(() => {});
    }
    // Structured `ask` dialogs (omp 18.4.9+) are opt-in per child process.
    await this.enableAskDialog(this.proc);
    // Publish host tools before the first turn. Minimal profiles publish an
    // empty set to clear registrations retained by a resumed engine session;
    // engines without this surface are never asked.
    if (this.engine.rpcUi.hostTools) {
      await this.publishHostTools({ force: true }).catch(() => {});
      if (this.hostUriSchemesForCurrentProfile().length) {
        await this.publishHostUriSchemes({ force: true }).catch(() => {});
      }
    }
    const state = await this.proc.sendCommand<RpcSessionState>({ type: "get_state" });
    this.applyIdentity(state);
  }

  /** Whether this engine's RPC dialect has `type`. A restricted one (pi)
   *  answers an unknown command with an id-less error that can never settle
   *  the request, so a command outside its vocabulary is never sent to it. */
  private engineHasCommand(type: string): boolean {
    const commands = this.engine.rpcUi.commands;
    return !commands || commands.has(type);
  }

  /**
   * Opt this child in to structured `ask` dialogs: the browser answers an ask
   * tool call with a form instead of omp's select/editor fallback. The flag
   * lives in the child process, so every spawn AND every restart sends it.
   * An omp that predates it answers `Unknown command` — that build keeps the
   * fallback, and nothing here may fail the start.
   */
  private async enableAskDialog(proc: RpcProcess): Promise<void> {
    if (!this.engineHasCommand("set_ask_dialog")) return;
    await proc.sendCommand({ type: "set_ask_dialog", enabled: true }).catch(() => {});
  }

  /**
   * Every write to _sessionId goes through here — both applyIdentity AND
   * buildWebState can observe a freshly-changed id (a branch/new_session/
   * switch_session, or a non-resumable restart, surfaces through whichever
   * one next reads get_state), so the reset lives in one place rather than
   * being duplicated — and possibly missed — at each call site. A real
   * change (not the routine "still the same id" case) means the plan
   * keeper, built for the OLD session's cody-plan/<id>.json, must be
   * dropped so getPlanKeeper() rebuilds fresh — new digest, new overlay
   * path — against the new one.
   */
  private setSessionId(id: string): void {
    if (this._sessionId && this._sessionId !== id) {
      this.planKeeper?.dispose();
      this.planKeeper = null;
      // A re-keyed session takes its device grants with it: the page is still
      // holding the same hardware, it is just filed under a new id now.
      aliasDeviceBridge(this._sessionId, id);
      this.deviceWatch?.();
      this.deviceWatch = null;
      this.operationWatch?.();
      this.operationWatch = null;
      // Unlike the live browser bridge, a wireless grant stays with the chat
      // explicitly selected by the person, even when this engine changes ids.
      this.wirelessWatch?.();
      this.wirelessWatch = null;
      this.cancelWirelessTools(true);
    }
    this._sessionId = id;
    this.watchDeviceBridge();
    this.watchWirelessTools();
  }

  private applyIdentity(state: RpcSessionState): void {
    this.setSessionId(state.sessionId);
    this._sessionFile = state.sessionFile ?? "";
    this._sessionName = state.sessionName;
    this.streaming = state.isStreaming;
    this.compacting = state.isCompacting;
    this.fastModeEnabled = state.fastModeEnabled ?? state.fastMode ?? this.fastModeEnabled;
    if (this._sessionFile) cacheSessionPath(this._sessionId, this._sessionFile);
  }

  /**
   * The id this wrapper answers to is no longer `previousId`, and the child
   * kept running. Called right after every id write that can happen on a live
   * wrapper — never at startup (nothing is filed under an earlier id yet) and
   * never for a restart, which relaunches the same file.
   *
   * Always: the registry re-keys (the callback a session command fires too).
   * The rest is for the change no command asked for — omp moved the live
   * session to a NEW sibling file under a NEW id because another process had
   * the original open for writing (a `session-persistence` notice; the old
   * file is left untouched, so what was filed under the old id is COPIED, as
   * for a fork): owner, preset, Local-only snapshot, the plan keeper's subtask
   * checklist and the preview stream follow, and every attached page is told
   * to adopt the new id. While a session command (fork, new_session,
   * switch_session) is in flight the change is its own: its response already
   * tells the page.
   */
  private noteIdentityChange(previousId: string): void {
    const sessionId = this._sessionId;
    if (!previousId || previousId === sessionId) return;
    if (this._sessionFile) cacheSessionPath(sessionId, this._sessionFile);
    this.onIdentityChangeCallback?.(previousId, sessionId);
    invalidateSessionListCache();
    if (this.requestedIdentityChanges === 0) {
      carryConversation(previousId, sessionId);
      void this.announceSessionMove(previousId, sessionId, this._sessionFile);
    }
    notifyRunningChange({ refreshSessionList: true });
  }

  /**
   * Tell every attached page the live session now answers to `sessionId`, so
   * its next send, its transcript and its stream use the file omp is writing.
   * Waits for that file first: omp publishes the whole transcript to it with
   * the write that caused the move, a moment after its notice, and the page
   * reloads by id at once. A page that never hears this would keep sending to
   * the old id, whose file is frozen.
   */
  private async announceSessionMove(previousId: string, sessionId: string, sessionFile: string): Promise<void> {
    const deadline = Date.now() + SESSION_MOVE_FILE_WAIT_MS;
    while (sessionFile && !existsSync(sessionFile) && Date.now() < deadline) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 50).unref?.(); });
      if (!this._alive || this._sessionId !== sessionId) return;
    }
    if (!this._alive || this._sessionId !== sessionId) return;
    // omp 18.13.2+ links the new file to the old one (header `continuationOf`)
    // and opens the NEWEST copy for every later resume of the old id, which
    // would put a second child on the file this one holds: a start for the old
    // id must find this child instead (getAliases). An older omp writes no
    // link, so its old file stays an ordinary chat of its own.
    if (sessionFile && readSessionHeader(sessionFile)?.continuationOf === previousId) getAliases().set(previousId, this);
    invalidateSessionListCache();
    this.emit({ type: "cody_session_moved", sessionId, previousSessionId: previousId, sessionFile });
    notifyRunningChange({ refreshSessionList: true });
  }

  /**
   * The child exited and nobody asked it to: say why (lib/engine-crash.ts),
   * file it in the chat, tell every open page, and let the push carry the same
   * words. A restart disposes the old child on purpose, and a destroyed
   * wrapper (Stop, close, idle, shutdown) never gets here.
   */
  handleProcessExit(exit: { code: number | null; signal: string | null; stderrTail: string }): void {
    if (!this._alive || this.restarting) return;
    const verdict = classifyEngineExit({
      ...exit,
      cgroup: cgroupDeltas(this.cgroupAtSpawn, readCgroupCounters()),
      diskAreas: readEngineCrashDisks(),
    });
    const notice: EngineCrashNotice = { ...verdict, recovery: crashRecoveryOutlook(this), at: Date.now() };
    const message = engineCrashSentence(notice);
    const sessionId = this._sessionId;
    if (this.streaming || this.promptRunning) {
      console.warn(`[rpc-manager] the engine of running chat ${sessionId || "(new)"} exited unexpectedly (${notice.reason}${exit.signal ? `, ${exit.signal}` : ""}${exit.code !== null ? `, code ${exit.code}` : ""}): ${message}`);
    }
    // A sidebar chat is not in the session list: it gets the shelf notice below and nothing more.
    const announce = this.engine.kind !== "sidebar" && sessionId !== "";
    // Filed before the notice goes out, so a page that reloads on it finds the line.
    if (announce) recordEngineCrash(sessionId, notice);
    this.emit({ type: "notice", level: "error", reason: "engine_exit", message, crash: notice });
    if (announce) publishEngineCrash({ sessionId, title: displaySessionTitle(this._sessionName) ?? null, notice });
    // Terminal agent_end so a client mid-stream stops spinning immediately
    // instead of waiting for the reconcile poll.
    if (this.streaming || this.promptRunning) this.emit({ type: "agent_end", isTerminal: true, messages: [] });
    this.settleDeliveriesOnEngineLoss("The engine stopped before it read this message.");
    this.destroy("the engine exited");
  }

  private handleFrame(frame: RpcFrame): void {
    const event = frame as AgentEvent;
    // omp keeps the provider's prompt cache warm while a session sits idle
    // (providers.cacheWarming). That is not agent activity: it must never keep
    // an unattended child alive (resetIdleTimer), flip the running state or
    // refresh the sidebar. Forwarded as the informational frame it is.
    if (event.type === "cache_warming_start" || event.type === "cache_warming_end") {
      this.emit(event);
      return;
    }
    // A side question's answer streams on the chat's event stream but is not
    // a turn: it never changes the running state, the delivery ledger or the
    // sidebar. A child busy answering one must not be idled out, though.
    if (event.type === "btw_delta" || event.type === "btw_record") {
      this.resetIdleTimer();
      this.emit(event);
      return;
    }
    this.resetIdleTimer();
    let refreshSessionList = false;
    if (event.type === "permission_request" && typeof event.requestId === "string") {
      this.pendingPermissionRequests.add(event.requestId);
    } else if (event.type === "permission_resolved" && typeof event.requestId === "string") {
      this.pendingPermissionRequests.delete(event.requestId);
    }
    // The hidden notes the Cody extensions (lib/omp/extensions) give the model
    // alone (the clock, the low-disk line, the disk rule, the HomeLabber gate
    // procedure, the context budget, the on-demand restore note) are dropped
    // here, before any listener or the sidebar sees them, so a live transcript
    // never flashes a row the reloaded one lacks. isModelOnlyNote
    // (lib/message-display.ts) is the list.
    if ((event.type === "message_start" || event.type === "message_end") && isRecord(event.message) && isModelOnlyNote(event.message)) {
      return;
    }

    switch (event.type) {
      case "command_output": {
        // `/mcp list` is a local OMP command. Capture its authoritative text for
        // Settings instead of adding an invisible command to the chat stream.
        const waiter = this.mcpListWaiter;
        if (waiter && typeof event.text === "string") {
          clearTimeout(waiter.timer);
          this.mcpListWaiter = null;
          waiter.resolve(event.text);
          notifyRunningChange();
          return;
        }
        break;
      }
      case "agent_start":
        this.scratchActivity?.();
        this.streaming = true;
        this.recentMessageEnds.clear();
        this.pausedOnWork = false;
        this.lastReplyText = null;
        // The continuation a "Steer now" was waiting for has begun.
        this.clearSteerInterrupt();
        // The session file can appear just after the prompt acknowledgement.
        // Invalidate and signal the sidebar now rather than waiting for the
        // agent's first reply or terminal event.
        invalidateSessionListCache();
        refreshSessionList = true;
        // If the file is not on disk yet, the sidebar refresh above may walk
        // the sessions dir before it exists — and the mtime-keyed walk cache
        // then stays stale (NTFS does not bump the sessions-root mtime for
        // files added inside a project subdirectory), hiding the running
        // session from the list until the next invalidation (agent_end).
        // Re-signal once the file actually lands.
        if (this._sessionFile && !existsSync(this._sessionFile)) {
          this.signalWhenSessionFileAppears();
        }
        // After a restart or a rewind the engine holds the list from its
        // session file, without the plan keeper's check-offs: put them back
        // before the agent reads it.
        this.getPlanKeeper()?.notifyListRebuilt();
        break;
      case "agent_end":
        this.scratchActivity?.();
        if (event.isTerminal !== false && this.steerInterrupt && this.steerInterrupt.timer === null) {
          // "Steer now" aborted the model's reply: omp is about to continue
          // with the steer. Forward this end as a pause, keep the run state
          // (no hand-over of held follow-ups mid-run), and fall back to a real
          // end only if the continuation never starts.
          event.isTerminal = false;
          const pending = this.steerInterrupt;
          pending.timer = setTimeout(() => {
            if (this.steerInterrupt !== pending) return;
            this.steerInterrupt = null;
            this.handleFrame({ type: "agent_end", isTerminal: true, messages: [] } as unknown as RpcFrame);
          }, STEER_CONTINUATION_GRACE_MS);
          pending.timer.unref?.();
          break;
        }
        if (event.isTerminal !== false) {
          this.recentMessageEnds.clear();
          this.clearSteerInterrupt();
          this.runningToolCalls.clear();
          this.lastTerminalAgentEndAt = Date.now();
          // The run is over: held follow-ups go now (after this frame's flags settle).
          setTimeout(() => this.flushHeld(), 0);
          // The run a `started` message began is over, so that message was
          // consumed even when no user message_end matched it (a slash or
          // skill prompt the engine expanded) and no prompt_result names it
          // (omp before 18.3 sends none for agent runs).
          for (const entry of [...this.deliveryLedger.values()]) {
            if (entry.status === "started") this.transitionDelivery(entry.clientMessageId, "delivered");
          }
          this.streaming = false;
          this.promptRunning = false;
          this.pausedOnWork = false;
          this.lastReplyText = null;
          invalidateSessionListCache();
          void this.getPlanKeeper()?.notifyTerminalAgentEnd();
          if (this.routingRestartPending) {
            this.routingRestartPending = false;
            // After this frame has reached every listener, and only if nothing
            // started in between (a queued follow-up, a steer).
            setTimeout(() => {
              if (!this.isAlive() || this.isRunning()) {
                this.routingRestartPending = true;
                return;
              }
              void this.restartForRouting().catch((error: unknown) => {
                console.warn("[rpc-manager] deferred routing restart failed:", error);
              });
            }, 0);
          }
        } else if (event.awaitingAsyncWork === true) {
          this.pausedOnWork = true;
          setTimeout(() => this.flushHeld(), 0);
        }
        break;
      case "message_end": {
        this.resolveDeliveryFromMessage(event);
        if (isRecord(event.message) && (event.message.role === "toolResult" || (event.message.role === "assistant" && event.message.stopReason !== "error"))) {
          this.recentMessageEnds.push(event);
        }
        const text = assistantReplyText(event as unknown as { type: string; [key: string]: unknown });
        if (text !== null) {
          this.lastReplyText = text;
          this.getPlanKeeper()?.notifyMessageEnd(text);
        } else {
          this.getPlanKeeper()?.notifyCustomMessage(event.message);
        }
        break;
      }
      case "todo_reminder": {
        // omp auto-continues an unfinished todo list unless the LAST line of
        // the reply is a question; a question anywhere else in the reply was
        // overridden and the agent carried on as if the user had answered.
        // Stop that continuation here so the run ends at the question. A
        // reply that asked nothing keeps the reminder (it is what makes the
        // agent mark its tasks done and finish them).
        if (this.lastReplyText !== null && replyAsksUser(this.lastReplyText)) {
          this.lastReplyText = null;
          void this.proc.sendCommand({ type: "abort" }).catch((error: unknown) => {
            console.warn("[rpc-manager] could not pause the todo reminder:", error);
          });
          this.emit({
            type: "notice",
            level: "info",
            reason: "awaiting_reply",
            message: "Waiting for your reply — the agent's task list is on hold.",
          });
        }
        break;
      }
      case "tool_execution_update":
        this.toolUpdates.push(event);
        return;
      case "tool_execution_start":
        if (typeof event.toolCallId === "string") this.runningToolCalls.add(event.toolCallId);
        this.getPlanKeeper()?.notifyToolExecutionStart(event);
        break;
      case "tool_execution_end": {
        if (typeof event.toolCallId === "string") {
          this.runningToolCalls.delete(event.toolCallId);
          this.toolUpdates.settle(event.toolCallId);
        }
        this.getPlanKeeper()?.notifyToolExecutionEnd(event);
        this.applyOnDemandSignal(event);
        break;
      }
      case "subagent_lifecycle": {
        this.liveSubagents.note(event);
        const payload = event.payload;
        if (isRecord(payload) && (payload.status === "completed" || payload.status === "failed" || payload.status === "aborted")) {
          this.getPlanKeeper()?.notifySubagentTerminal({
            agent: typeof payload.agent === "string" ? payload.agent : undefined,
            description: typeof payload.description === "string" ? payload.description : undefined,
            status: payload.status,
          });
        }
        break;
      }
      case "subagent_progress":
        this.liveSubagents.note(event);
        break;
      case "turn_end":
        this.getPlanKeeper()?.notifyTurnEnd();
        break;
      case "prompt_result": {
        const rpcId = typeof event.id === "string"
          ? event.id
          : typeof event.rpcId === "string" ? event.rpcId : undefined;
        const clientMessageId = rpcId ? this.findDeliveryByRpcId(rpcId) : undefined;
        const error = isRecord(event.error) && typeof event.error.message === "string"
          ? event.error.message
          : typeof event.error === "string" ? event.error : undefined;
        if (clientMessageId) {
          // omp 18.3: exactly one prompt_result per accepted prompt, once the
          // work it caused yielded. `error` + agentInvoked:false means it failed
          // before reaching the agent. `aborted` while the message was still
          // only queued means a stop won before the engine read it: report it
          // (Retry/Edit) rather than claim a delivery nobody saw — if the engine
          // drains it later anyway, its user message_end still flips it to
          // delivered. Everything else yielded with the message consumed.
          // While a Stop's restore is in flight the answer decides instead:
          // the messages it hands back are withdrawn, not failed.
          const entry = this.deliveryLedger.get(clientMessageId);
          if (event.status === "error" && event.agentInvoked === false) {
            this.transitionDelivery(clientMessageId, "failed", error);
          } else if (event.status === "aborted" && entry?.status === "queued") {
            if (this.stopRestore && !entry.held) this.stopRestore.deferred.add(clientMessageId);
            else this.transitionDelivery(clientMessageId, "failed", STOPPED_BEFORE_READ);
          } else {
            this.transitionDelivery(clientMessageId, "delivered");
          }
        }
        const legacyLocalPrompt = event.status === undefined && event.agentInvoked === false;
        const settled18Prompt = event.status !== undefined && event.sessionSettled === true
          && !this.streaming && !this.compacting && !this.bashRunning;
        if (legacyLocalPrompt || settled18Prompt) {
          this.promptRunning = false;
          notifyRunningChange();
        }
        break;
      }
      case "retry_fallback_applied":
        // Released after a short hold unless the refusal guard stops it.
        this.holdFallbackNotice(event);
        return;
      case "auto_retry_start":
        this.retryAnnounced = true;
        break;
      case "auto_retry_end":
        this.retryAnnounced = false;
        break;
      case "message_start":
        // Stopped by the user: a run the engine started on its own ends at its
        // first model reply (see stopLatch).
        if (this.stopLatch && !this.stopLatch.aborting && isRecord(event.message) && event.message.role === "assistant") {
          this.enforceStopLatch();
        }
        break;
      case "auto_compaction_start":
        this.compacting = true;
        this.recentMessageEnds.clear();
        break;
      case "auto_compaction_end":
        this.compacting = false;
        // Same patch the manual `compact` path applies — the client reads
        // event.result.estimatedTokensAfter for the banner.
        patchEstimatedTokensAfter(event.result);
        invalidateSessionListCache();
        this.getPlanKeeper()?.notifyListRebuilt();
        break;
      case "manual_compaction_start":
        // omp 18.13.3+ announces every manual compaction, also one nobody here
        // asked for (a typed command, an extension's ctx.compact()). It holds
        // the session busy like the `compact` command below does.
        this.compacting = true;
        this.recentMessageEnds.clear();
        break;
      case "manual_compaction_end":
        this.compacting = false;
        patchEstimatedTokensAfter(event.result);
        invalidateSessionListCache();
        this.getPlanKeeper()?.notifyListRebuilt();
        break;
      case "session_info_update":
        if (typeof event.title === "string") this._sessionName = event.title;
        invalidateSessionListCache();
        refreshSessionList = true;
        break;
      case "notice":
        // A `session-persistence` warning is omp moving this live session to a
        // new file under a new id (see noteIdentityChange). Forwarded like any
        // notice; the identity is re-read at once.
        if (event.source === "session-persistence" && event.level === "warning") void this.followSessionMove();
        break;
      case "response": {
        // Unsolicited failed responses surface async prompt failures (omp
        // reuses the original command id after the immediate ack).
        if (event.success === false && event.command === "prompt") {
          this.promptRunning = false;
          this.emit({ type: "prompt_error", errorMessage: (event.error as string) ?? "Prompt failed" });
          notifyRunningChange();
          return;
        }
        break;
      }
      case "extension_ui_request": {
        if (this.trackExtensionUiRequest(event)) {
          notifyRunningChange();
          return;
        }
        break;
      }
      case "host_tool_call": {
        const id = typeof event.id === "string" ? event.id : "";
        const toolName = typeof event.toolName === "string" ? event.toolName : "";
        // Server-implemented tools settle right here, browser or no browser.
        if (id && SERVER_HOST_TOOL_NAMES.has(toolName)) {
          void this.handleServerHostTool(id, toolName, event);
          return;
        }
        // Route REGISTERED host tools to an attached UI (the browser answers
        // via host_tool_result); unregistered tools or no attached listener
        // are rejected immediately so the agent never hangs on a tool nobody
        // will answer.
        if (id && toolName && this.hostToolNames.has(toolName) && this.listeners.length > 0) {
          this.pendingHostTools.set(id, event);
          this.emit(event);
          notifyRunningChange();
          return;
        }
        // Unregistered tool / no listener: reject (emits a notice) and do NOT
        // re-emit the frame — the UI must not answer a call nobody routed.
        this.rejectUnexpectedHostTool(event);
        return;
      }
      case "host_tool_cancel": {
        const targetId = typeof event.targetId === "string" ? event.targetId : "";
        const wireless = this.pendingWirelessTools.get(targetId);
        if (wireless) {
          wireless.abort();
          return;
        }
        if (targetId && this.pendingHostTools.delete(targetId)) {
          this.emit(event);
          notifyRunningChange();
          return;
        }
        break;
      }
      case "host_uri_request": {
        const id = typeof event.id === "string" ? event.id : "";
        const url = typeof event.url === "string" ? event.url : "";
        // Route registered schemes to an attached UI (the browser answers via
        // host_uri_result); unknown schemes / no listener are rejected so the
        // agent's read/write never hangs.
        const scheme = url.split(":")[0] ?? "";
        const operation = event.operation === "write" ? "write" : "read";
        const registered = this.hostUriSchemes.get(scheme);
        if (id && scheme && registered && (operation !== "write" || registered.writable) && this.listeners.length > 0) {
          this.pendingHostUris.set(id, event);
          this.emit(event);
          notifyRunningChange();
          return;
        }
        this.proc.sendFrame({
          type: "host_uri_result",
          id,
          isError: true,
          error: `URI scheme \"${scheme}\" is not registered by Cody`,
        });
        return;
      }
      case "host_uri_cancel": {
        const targetId = typeof event.targetId === "string" ? event.targetId : "";
        if (targetId && this.pendingHostUris.delete(targetId)) {
          this.emit(event);
          notifyRunningChange();
          return;
        }
        break;
      }
    }

    this.emit(event);
    notifyRunningChange({ refreshSessionList });
  }

  /** Forget a pending dialog and its expiry timer. */
  private forgetPendingUiRequest(id: string): void {
    const wasPending = this.pendingUiRequests.delete(id);
    const timer = this.uiExpiryTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.uiExpiryTimers.delete(id);
    }
    // Answered, cancelled, expired or replaced: nothing waits on it any more.
    if (wasPending) this.notifyObservers({ type: "cody_ui_request_resolved", id });
  }

  private clearPendingUiRequests(): void {
    const hadPending = this.pendingUiRequests.size > 0 || this.pendingPermissionRequests.size > 0;
    for (const timer of this.uiExpiryTimers.values()) clearTimeout(timer);
    this.uiExpiryTimers.clear();
    this.pendingUiRequests.clear();
    this.pendingPermissionRequests.clear();
    this.liveSubagents.clear();
    this.recentMessageEnds.clear();
    if (hadPending) this.notifyObservers({ type: "cody_ui_requests_cleared" });
    if (!this.clearPendingRefusalDecision()) notifyRunningChange();
  }
  hasPendingRefusalDecision(): boolean {
    return this.pendingRefusalDecision !== null;
  }
  hasPendingInput(): boolean {
    return this.pendingUiRequests.size > 0 || this.pendingPermissionRequests.size > 0 || this.hasPendingRefusalDecision();
  }

  /**
   * The refusal guard's question, answered IMMEDIATELY in every policy: omp
   * pauses its 30 s extension-handler budget for dialogs only on tool-approval
   * events, so a question held open on `retry_fallback_applied` times out and
   * omp then runs the fallback anyway. "ask" therefore answers `hold` — the
   * guard restores the original model and stops the fallback — and the choice
   * itself waits here, in wrapper state, for as long as the user needs, with or
   * without a browser attached. Rewind and continue are then carried out by
   * this wrapper (applyRefusalChoice), not by the extension.
   */
  private handleRefusalDecisionRequest(event: AgentEvent): void {
    const requestId = typeof event.id === "string" ? event.id : "";
    if (!requestId) return;
    const metadata = typeof event.title === "string" ? parseRefusalDecisionMetadata(event.title) : null;
    if (!metadata) {
      this.proc.sendFrame({ type: "extension_ui_response", id: requestId, value: "continue" });
      this.emit({ type: "cody_refusal_error", decisionId: requestId, code: "decision_unreadable" });
      return;
    }

    // A newer refusal supersedes an unanswered one; the older run is long over.
    if (this.pendingRefusalDecision) this.clearPendingRefusalDecision(this.pendingRefusalDecision);

    const pending: PendingRefusalRequest = {
      requestId,
      userEntryId: metadata.userEntryId,
      mode: metadata.mode,
      decision: {
        id: requestId,
        fromModel: metadata.from,
        toModel: metadata.to,
        canContinue: metadata.mode === "fallback" && metadata.to !== null,
        createdAt: Date.now(),
      },
    };
    const policy = readRefusalPolicyConfig().policy;
    if (policy === "ask") {
      this.sendRefusalUiChoice(pending, "hold");
      this.suppressHeldFallbackNotice();
      this.pendingRefusalDecision = pending;
      this.emit({ type: "cody_refusal_decision", decision: pending.decision });
      notifyRunningChange();
      void this.settleAfterGuardStop(Date.now());
      return;
    }
    if (policy === "rewind") {
      this.sendRefusalUiChoice(pending, "rewind");
      this.suppressHeldFallbackNotice();
      void this.settleAfterGuardStop(Date.now());
      void this.rewindRefusal(pending, { restoreDraft: true }).catch(() => {
        this.emitRefusalError(pending.decision.id, "rewind_failed");
      });
      return;
    }
    this.sendRefusalUiChoice(pending, pending.mode === "fallback" ? "continue" : "keep");
    this.releaseHeldFallbackNotice();
  }

  private sendRefusalUiChoice(pending: PendingRefusalRequest, choice: RefusalDecisionChoice | "hold"): void {
    this.proc.sendFrame({ type: "extension_ui_response", id: pending.requestId, value: choice });
  }

  private holdFallbackNotice(event: AgentEvent): void {
    this.releaseHeldFallbackNotice();
    const timer = setTimeout(() => this.releaseHeldFallbackNotice(), FALLBACK_NOTICE_HOLD_MS);
    timer.unref?.();
    this.heldFallbackNotice = { event, timer };
  }

  private releaseHeldFallbackNotice(): void {
    const held = this.heldFallbackNotice;
    if (!held) return;
    clearTimeout(held.timer);
    this.heldFallbackNotice = null;
    this.emit(held.event);
  }

  /** The guard stopped this fallback: it never happened, so never say it did. */
  private suppressHeldFallbackNotice(): void {
    const held = this.heldFallbackNotice;
    if (!held) return;
    clearTimeout(held.timer);
    this.heldFallbackNotice = null;
  }

  /** Abort a run the engine started by itself while the user's Stop holds. */
  private enforceStopLatch(): void {
    const latch = this.stopLatch;
    if (!latch) return;
    latch.aborting = true;
    this.notifyObservers({ type: "cody_run_stopped" });
    const requestedAt = Date.now();
    void this.proc.sendCommand({ type: "abort" })
      .catch(() => {})
      .finally(() => {
        latch.aborting = false;
        this.settleAfterStop(requestedAt);
      });
  }

  /**
   * After a stop the engine has confirmed, make every listener agree the run is
   * over: clear the wrapper's run flags, close a retry the engine announced but
   * will never finish, and — when no terminal agent_end followed the stop (the
   * engine was already idle, or its end is still being deferred) — send one
   * shortly, so no tab keeps showing a live turn.
   */
  private settleAfterStop(requestedAt: number): void {
    const believedRunning = this.streaming || this.promptRunning;
    this.streaming = false;
    this.promptRunning = false;
    this.pausedOnWork = false;
    if (this.retryAnnounced) {
      this.retryAnnounced = false;
      this.emit({ type: "auto_retry_end", success: false, attempt: 0, finalError: "Stopped" });
    }
    notifyRunningChange();
    if (!believedRunning) return;
    const grace = setTimeout(() => {
      if (this.lastTerminalAgentEndAt >= requestedAt || this.isRunning()) return;
      this.emit({ type: "agent_end", isTerminal: true, messages: [] });
    }, 250);
    grace.unref?.();
  }

  /** The refusal guard aborted the run itself (hold or rewind): wait until the
   *  engine is idle, then settle exactly like a user Stop. */
  private async settleAfterGuardStop(requestedAt: number): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && this.isAlive()) {
      try {
        const state = await this.proc.sendCommand<RpcSessionState>({ type: "get_state" }, 5_000);
        if (!state.isStreaming) {
          this.settleAfterStop(requestedAt);
          return;
        }
      } catch {
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
    }
  }

  private clearPendingRefusalDecision(expected?: PendingRefusalRequest): boolean {
    if (expected && this.pendingRefusalDecision !== expected) return false;
    if (!this.pendingRefusalDecision) return false;
    this.pendingRefusalDecision = null;
    this.emit({ type: "cody_refusal_decision", decision: null });
    notifyRunningChange();
    return true;
  }

  private emitRefusalError(decisionId: string, code: string): void {
    this.emit({ type: "cody_refusal_error", decisionId, code });
  }

  private async readRefusedDraft(userEntryId: string): Promise<RewoundDraft> {
    const result = await this.proc.sendCommand<{ entries?: unknown[] }>({ type: "get_entries" }, 10_000);
    if (!Array.isArray(result.entries)) throw new Error("The session entries are unavailable.");
    return refusalDraftFromEntries(result.entries, userEntryId);
  }

  private rememberRefusalChoice(decisionId: string, choice: RefusalDecisionChoice): boolean {
    try {
      writeRefusalPolicyConfig({ policy: choice === "rewind" ? "rewind" : "fallback" });
      return true;
    } catch {
      this.emitRefusalError(decisionId, "policy_save_failed");
      return false;
    }
  }

  /**
   * The in-place rewind: read the declined message (text + images) while it
   * is still on the branch, run the guard's `/cody-rewind` (navigateTree to
   * before it, a durable marker entry, memory purge), and wait for that marker
   * to land. `restoreDraft` hands the text back to the composer through a
   * `cody_rewound` frame; continue-on-fallback re-sends it instead.
   */
  private async rewindRefusal(
    pending: PendingRefusalRequest,
    options: { restoreDraft: boolean },
  ): Promise<{ draft: RewoundDraft; purged: RefusalPurgeResult }> {
    const draft = await this.readRefusedDraft(pending.userEntryId);
    const proc = this.proc;
    let promptId = "";
    let promptFailed = false;
    const unsubscribe = proc.onFrame((frame) => {
      if (promptId && frame.type === "prompt_result" && frame.id === promptId && frame.status === "error") {
        promptFailed = true;
      }
    });
    try {
      const prompt = proc.sendCommandWithId({ type: "prompt", message: `/cody-rewind ${pending.userEntryId}` }, 20_000);
      promptId = prompt.id;
      await prompt.result;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (promptFailed) throw new Error("The rewind command did not complete.");
        const result = await proc.sendCommand<{ entries?: unknown[] }>({ type: "get_entries" }, 5_000);
        const entries = Array.isArray(result.entries) ? result.entries : [];
        const purged = refusalPurgeFromMarker(entries, pending.userEntryId);
        if (purged) {
          if (options.restoreDraft) {
            this.emit({
              type: "cody_rewound",
              decisionId: pending.decision.id,
              text: draft.text,
              images: draft.images,
              purged,
            });
          }
          return { draft, purged };
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("The rewind command did not finish in time.");
    } finally {
      unsubscribe();
    }
  }

  /** Continue on the fallback chain after the user chose to: the same history
   *  omp's own fallback would have produced — the declined message rewound off
   *  the branch and sent again, now to the fallback model — so nothing about
   *  the refused attempt stays in context. */
  private async continueOnFallback(pending: PendingRefusalRequest): Promise<void> {
    const toModel = pending.decision.toModel;
    const slash = toModel?.indexOf("/") ?? -1;
    if (!toModel || slash <= 0) throw new Error("No fallback model to continue with.");
    const { draft } = await this.rewindRefusal(pending, { restoreDraft: false });
    await this.proc.sendCommand({ type: "set_model", provider: toModel.slice(0, slash), modelId: toModel.slice(slash + 1) });
    await this.send({
      type: "prompt",
      message: draft.text,
      ...(draft.images.length ? { images: draft.images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })) } : {}),
      streamingBehavior: "followUp",
      clientMessageId: randomUUID(),
    });
  }

  respondToRefusalDecision(decisionId: string, choice: unknown, remember: boolean): Promise<unknown> {
    const pending = this.pendingRefusalDecision;
    if (!pending || pending.decision.id !== decisionId) {
      return Promise.reject(new WebRpcError("This refusal choice is no longer active.", "refusal_decision_expired"));
    }
    if (choice !== "rewind" && choice !== "continue" && choice !== "keep") {
      return Promise.reject(new WebRpcError("Choose one of the available refusal options.", "invalid_refusal_choice"));
    }
    if ((choice === "continue" && pending.mode !== "fallback")
      || (choice === "keep" && pending.mode !== "no_fallback")) {
      return Promise.reject(new WebRpcError("That refusal option is not available here.", "invalid_refusal_choice"));
    }
    if (pending.responsePromise) return pending.responsePromise;
    const response = Promise.resolve().then(() => this.applyRefusalChoice(pending, choice, remember));
    pending.responsePromise = response;
    response.catch(() => {
      if (this.pendingRefusalDecision === pending) pending.responsePromise = undefined;
    });
    return response;
  }

  private async applyRefusalChoice(
    pending: PendingRefusalRequest,
    choice: RefusalDecisionChoice,
    remember: boolean,
  ): Promise<unknown> {
    if (this.pendingRefusalDecision !== pending) {
      throw new WebRpcError("This refusal choice is no longer active.", "refusal_decision_expired");
    }
    // The guard already answered `hold` (see handleRefusalDecisionRequest), so
    // the engine is stopped and waiting on nothing: every choice runs here.
    let result: { draft: RewoundDraft; purged: RefusalPurgeResult } | undefined;
    try {
      if (choice === "rewind") result = await this.rewindRefusal(pending, { restoreDraft: true });
      else if (choice === "continue") await this.continueOnFallback(pending);
    } catch {
      this.emitRefusalError(pending.decision.id, choice === "continue" ? "continue_failed" : "rewind_failed");
      throw new WebRpcError(
        choice === "continue" ? "Could not continue with the fallback model." : "The declined message could not be rewound.",
        choice === "continue" ? "refusal_continue_failed" : "refusal_rewind_failed",
      );
    }
    this.clearPendingRefusalDecision(pending);
    const remembered = remember ? this.rememberRefusalChoice(pending.decision.id, choice) : undefined;
    return {
      success: true,
      ...(result ? { rewoundDraft: { decisionId: pending.decision.id, text: result.draft.text, images: result.draft.images }, purged: result.purged } : {}),
      ...(remember ? { remembered } : {}),
    };
  }

  private trackExtensionUiRequest(event: AgentEvent): boolean {
    const method = event.method as string;
    const id = event.id as string;
    if (method === "select" && typeof event.title === "string" && event.title.startsWith(REFUSAL_DECISION_TITLE_PREFIX)) {
      this.handleRefusalDecisionRequest(event);
      return true;
    }
    if (method === "input" && typeof event.title === "string" && event.title.startsWith(TIME_ZONE_REQUEST_TITLE)) {
      this.answerTimeZoneRequest(event);
      return true;
    }
    if (method === "cancel") {
      const targetId = typeof event.targetId === "string" ? event.targetId : "";
      if (targetId && this.pendingRefusalDecision?.requestId === targetId) {
        this.clearPendingRefusalDecision(this.pendingRefusalDecision);
        this.emitRefusalError(targetId, "decision_cancelled");
        return true;
      }
      this.forgetPendingUiRequest(targetId);
      return false;
    }
    // Auto approve (`tools.approval.extension: allow`) answers a tool approval that allows THIS call once: omp
    // (18.8.3 and 18.19.0 alike) asks it as a `select`, older Cody builds and fixtures as a `confirm`. A list that
    // is not recognisably omp's, a provider safety check and a restricted folder all stay for the person.
    // Other extension prompts, including login/editor confirmations, remain interactive too.
    if (method === "select" || method === "confirm") {
      let autoApproveExtension = false;
      try {
        autoApproveExtension = readNativeSettings().settings.tools?.approval?.extension === "allow";
      } catch {
        // A malformed config must not prevent normal interactive approval.
      }
      const reply = autoApproveExtension ? autoApprovalReply(event) : null;
      if (reply) {
        this.forgetPendingUiRequest(id);
        this.proc.sendFrame({ type: "extension_ui_response", id, ...reply });
        return true;
      }
    }
    if (PENDING_UI_METHODS.has(method)) {
      this.forgetPendingUiRequest(id);
      const timeout = typeof event.timeout === "number" ? event.timeout : undefined;
      if (timeout && timeout > 0) {
        event.expiresAt = Date.now() + timeout;
        const timer = setTimeout(() => {
          this.forgetPendingUiRequest(id);
          notifyRunningChange();
        }, timeout);
        timer.unref?.();
        this.uiExpiryTimers.set(id, timer);
      }
      this.pendingUiRequests.set(id, event);
      return false;
    }
    if (method === "setStatus") {
      const key = event.statusKey as string;
      const text = event.statusText as string | undefined;
      if (text === undefined) this.extensionStatuses.delete(key);
      else this.extensionStatuses.set(key, text);
      return false;
    }
    if (method === "setWidget") {
      const key = event.widgetKey as string;
      const lines = event.widgetLines as string[] | undefined;
      if (lines === undefined) {
        this.extensionWidgets.delete(key);
      } else {
        this.extensionWidgets.set(key, {
          key,
          lines,
          placement: (event.widgetPlacement as "aboveEditor" | "belowEditor" | undefined) ?? "aboveEditor",
        });
      }
    }
    return false;
  }

  /**
   * The one way a host_tool_result leaves this process. Anything too large for
   * a single RPC frame is swapped for a small error result with the same id
   * (see guardHostToolResultFrame) — dropping it instead would hang the agent's
   * tool call forever.
   */
  private sendHostToolResult(frame: RpcFrame): void {
    const { frame: outgoing, oversizedBytes } = guardHostToolResultFrame(frame);
    if (oversizedBytes !== null) {
      this.emit({
        type: "notice",
        level: "warning",
        message: `A tool result was too large to return to the engine (${oversizedBytes} bytes); it answered with an error instead.`,
      });
    }
    this.proc.sendFrame(outgoing);
  }

  /**
   * Settle a SERVER-implemented host tool call (see SERVER_HOST_TOOLS) —
   * executed here in the Node process, answered with sendFrame like the
   * reject paths, never routed to a browser.
   */
  private async handleServerHostTool(id: string, toolName: string, event: AgentEvent): Promise<void> {
    // A sidebar session may call its workspace tools too; a main chat is only
    // ever offered the session, scheduling and chat-messaging tools, and serving it a tool its
    // engine was never told about would be answering a call nothing can have
    // made.
    const available = this.engine.kind === "sidebar" ? SIDEBAR_CONTEXT_TOOLS : MAIN_SESSION_TOOLS;
    const sidebarTool = available.find((tool) => tool.name === toolName);
    if (sidebarTool) {
      // Handlers always resolve to plain text, success or failure, so there is
      // nothing to catch here: a bounded, human-readable answer is the
      // contract (lib/sidebar-context-tools.ts, lib/session-tools.ts).
      const text = await sidebarTool.handler(isRecord(event.arguments) ? event.arguments : {}, {
        cwd: this.engine.contextCwd ?? this.cwd,
        ...this.sessionToolContext(),
      });
      this.sendHostToolResult({ type: "host_tool_result", id, result: { content: [{ type: "text", text }] } });
      return;
    }
    const wirelessTool = this.engine.kind === "sidebar" || this.localProfileLaunch?.profileId === "minimal"
      ? undefined
      : DEVICE_WIRELESS_TOOLS.find((tool) => tool.name === toolName);
    if (wirelessTool) {
      const call = new AbortController();
      this.pendingWirelessTools.set(id, call);
      try {
        const text = await wirelessTool.handler(isRecord(event.arguments) ? event.arguments : {}, {
          cwd: this.cwd,
          sessionId: this._sessionId,
          signal: call.signal,
        });
        if (!call.signal.aborted) {
          this.sendHostToolResult({ type: "host_tool_result", id, result: { content: [{ type: "text", text }] } });
        }
      } finally {
        if (this.pendingWirelessTools.get(id) === call) this.pendingWirelessTools.delete(id);
      }
      return;
    }
    const deviceTool = this.engine.kind === "sidebar"
      ? undefined
      : [...DEVICE_TOOLS, ...DEVICE_OPERATION_TOOLS].find((tool) => tool.name === toolName);
    if (deviceTool) {
      // Same contract as the session tools: plain text either way, and the
      // bridge is addressed by THIS session's id — a tool call can never
      // reach hardware granted to another conversation.
      const text = await deviceTool.handler(isRecord(event.arguments) ? event.arguments : {}, {
        bridge: getDeviceBridge(this._sessionId),
        cwd: this.cwd,
        sessionId: this._sessionId,
      });
      this.sendHostToolResult({ type: "host_tool_result", id, result: { content: [{ type: "text", text }] } });
      return;
    }
    if (toolName === "forge") {
      try {
        const text = await runForgeTool(event.arguments, { cwd: this.cwd, timeZone: this.messageTimeZone });
        this.sendHostToolResult({ type: "host_tool_result", id, result: { content: [{ type: "text", text }] } });
      } catch (error) {
        // A ForgeError already reads as an instruction ("pass repo as
        // owner/name", "HTTP 404"); anything else is a bug and says so.
        const message = error instanceof ForgeError
          ? error.message
          : `Code host request failed: ${error instanceof Error ? error.message : String(error)}`;
        this.sendHostToolResult({ type: "host_tool_result", id, isError: true, result: { content: [{ type: "text", text: message }] } });
      }
      return;
    }
    if (toolName === "open_preview") {
      try {
        const request = await publishDisplayRequest(this._sessionId, event.arguments as Record<string, unknown>);
        // Tell the model whether anything is actually listening — it may have
        // called before its dev server finished booting. The probe runs where
        // the dev server runs, so it is authoritative in a way a browser
        // probe never was.
        let reachable = true;
        try {
          const probe = await fetch(request.source.url, { signal: AbortSignal.timeout(3_000), redirect: "manual" });
          void probe.body?.cancel().catch(() => {});
        } catch {
          reachable = false;
        }
        // A port that answers on loopback but on no routable interface means
        // the dev server bound 127.0.0.1. A browser on this machine still gets
        // a real iframe (the loopback rung), but every other device drops to
        // the raster stream. The model is the one who can fix that, so say how.
        // NOTE: this must test for a NON-loopback direct candidate — a live
        // loopback server always yields a `direct` rung now, so `some(direct)`
        // would be permanently true and this hint would never fire.
        const loopbackOnly = reachable && request.requestedMode === "auto"
          && !request.candidates.some((candidate) => candidate.kind === "direct" && !isLoopbackHost(candidate.host));
        const status = reachable
          ? `Preview panel is now showing ${request.source.url} (request ${request.id}).`
          : `Preview panel opened for ${request.source.url} (request ${request.id}), but nothing answered there yet — verify the server is running and listening on that port.`;
        const hint = loopbackOnly
          ? " That port is bound to loopback only: a browser on this machine frames it directly, but any other device falls back to a streamed raster view. To make it full fidelity everywhere, restart the dev server listening on every interface (add `--host 0.0.0.0`, or run `npm run dev:lan` in this repo) and call open_preview again."
          : "";
        // The app may have started throwing since the model last looked. One
        // line, never the log content itself — the model asks for that.
        const notice = appLogNotice(this._sessionId);
        this.sendHostToolResult({
          type: "host_tool_result",
          id,
          result: { content: [{ type: "text", text: `${status}${hint}${notice ? ` ${notice}` : ""}` }] },
        });
      } catch (error) {
        this.sendHostToolResult({
          type: "host_tool_result",
          id,
          isError: true,
          result: { content: [{ type: "text", text: error instanceof Error ? error.message : "Invalid preview request" }] },
        });
      }
      return;
    }
    if (toolName === "shared_browser") {
      try {
        const handle = await startSharedBrowser(this._sessionId, isRecord(event.arguments) ? event.arguments : {});
        // The endpoint is only half the answer: automation that opens its own
        // tab would be driving a surface nobody streams, so say plainly that
        // the existing tab is the one on screen.
        const text = [
          `Shared browser is open at ${handle.request.source.url} and streaming to the user's Preview panel — they can see it and take the mouse at any time.`,
          `Attach your browser automation to this CDP endpoint and drive the tab that is already open: ${handle.endpoint}`,
          "Opening a second tab is fine — the user sees whatever that browser shows.",
        ].join(" ");
        this.sendHostToolResult({ type: "host_tool_result", id, result: { content: [{ type: "text", text }] } });
      } catch (error) {
        this.sendHostToolResult({
          type: "host_tool_result",
          id,
          isError: true,
          result: { content: [{ type: "text", text: error instanceof Error ? error.message : "Could not start a shared browser" }] },
        });
      }
      return;
    }
    if (toolName === "read_app_logs") {
      const input = (typeof event.arguments === "object" && event.arguments !== null ? event.arguments : {}) as { level?: unknown; since?: unknown; grep?: unknown; limit?: unknown };
      const requested = typeof input.level === "string" ? input.level : "";
      const query: AppLogQuery = {
        level: APP_LOG_LEVELS.find((candidate) => candidate === requested),
        since: parseSince(input.since, Date.now(), this.messageTimeZone) ?? undefined,
        grep: typeof input.grep === "string" && input.grep !== "" ? input.grep : undefined,
        limit: typeof input.limit === "number" ? input.limit : undefined,
      };
      const digest = readAppLogs(this._sessionId, query);
      // Reading is what clears the notice, and only the model's read does: a
      // UI panel on the same ring must not silence it (see markAppLogsRead).
      markAppLogsRead(this._sessionId);
      this.sendHostToolResult({
        type: "host_tool_result",
        id,
        result: { content: [{ type: "text", text: formatAppLogDigest(digest, query, this.messageTimeZone) }] },
      });
      return;
    }
    if (toolName !== "preview_screenshot") {
      this.rejectUnexpectedHostTool(event);
      return;
    }
    const args = (typeof event.arguments === "object" && event.arguments !== null ? event.arguments : {}) as { url?: unknown; width?: unknown; height?: unknown };
    const url = typeof args.url === "string" ? args.url : "";
    try {
      const shot = await captureLoopbackScreenshot(url, {
        width: typeof args.width === "number" ? args.width : undefined,
        height: typeof args.height === "number" ? args.height : undefined,
      });
      const notice = appLogNotice(this._sessionId);
      // A non-PNG result means the ladder had to trade fidelity for a payload
      // that fits one engine message — say so, so the model reads the image for
      // what it is (and knows a smaller viewport is the way to get crisp text).
      const traded = shot.mimeType === "image/png"
        ? ""
        : " Re-encoded as WebP at this size so it fits one message to the engine.";
      this.sendHostToolResult({
        type: "host_tool_result",
        id,
        result: {
          content: [
            { type: "image", data: shot.data, mimeType: shot.mimeType },
            { type: "text", text: `Screenshot of ${shot.url} at ${shot.width}x${shot.height}.${traded}${notice ? ` ${notice}` : ""}` },
          ],
        },
      });
    } catch (error) {
      const message = error instanceof ScreenshotError
        ? `${error.message}${error.hint ? ` ${error.hint}` : ""}`
        : `Screenshot failed: ${error instanceof Error ? error.message : String(error)}`;
      this.sendHostToolResult({
        type: "host_tool_result",
        id,
        isError: true,
        result: { content: [{ type: "text", text: message }] },
      });
    }
  }

  /**
   * The identity and live state a session-awareness tool call runs with.
   *
   * `user` is the security boundary, so it is resolved here and never taken
   * from the engine's arguments. A sidebar session carries the account that
   * opened it; a main session's engine has no request behind it, so the
   * account is the one that OWNS this session. When a session has no recorded
   * owner on an instance that has accounts (a pre-accounts or
   * terminal-created session), `user: null` would mean "sees everything" —
   * so it is paired with `restrictToUnowned`, which limits it to other
   * unowned sessions instead of every account's conversations.
   *
   * The main chat gets a larger page than the sidebar's
   * smallest-window-assumption budget: it runs on the model the user picked,
   * and paging a transcript four times to answer one question is its own kind
   * of waste.
   */
  private sessionToolContext(): SessionToolContext {
    const explicit = this.engine.user ?? null;
    const ownerId = explicit === null && this._sessionId ? getSessionOwner(this._sessionId) : null;
    const owner = ownerId === null ? null : findUserById(ownerId);
    const user = explicit ?? owner;
    const livePhases = getLiveSessionPhases();
    const runningSessionIds = new Set(
      [...livePhases].filter(([, phase]) => phase.running).map(([sessionId]) => sessionId),
    );
    return {
      user,
      defaultSessionId: this.engine.contextSessionId ?? (this._sessionId || null),
      runningSessionIds,
      livePhases,
      restrictToUnowned: user === null && hasAnyUser(),
      timeZone: this.messageTimeZone,
      ...(this.engine.kind === "sidebar" ? {} : { charBudget: MAIN_SESSION_RESULT_CHARS }),
    };
  }

  /**
   * Settle a host_tool_call the UI did not register (or arrived with no
   * attached listener) with an explicit error so its agent turn cannot hang
   * forever waiting for a response. Registered host tools are routed to
   * listeners in handleFrame (see the host_tool_call case).
   */
  private rejectUnexpectedHostTool(event: AgentEvent): void {
    const id = typeof event.id === "string" ? event.id : "";
    if (!id) return;
    const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
    this.sendHostToolResult({
      type: "host_tool_result",
      id,
      isError: true,
      result: {
        content: [{
          type: "text",
          text: this.hostToolNames.has(toolName)
            ? `No Cody window is open on this chat right now, so "${toolName}" had nobody to show it to. Nothing was opened or sent.`
            : `Host tool \"${toolName}\" is not available in Cody. Use OMP's built-in tools within the selected workspace.`,
        }],
      },
    });
    this.emit({ type: "notice", level: "warning", message: `Rejected unavailable host tool: ${toolName}` });
  }

  /** Reject every outstanding host tool call (browser disconnected / destroy). */
  private rejectPendingHostTools(message: string): void {
    for (const id of this.pendingHostTools.keys()) {
      this.sendHostToolResult({
        type: "host_tool_result",
        id,
        isError: true,
        result: { content: [{ type: "text", text: message }] },
      });
    }
    this.pendingHostTools.clear();
  }

  /** Reject every outstanding host URI request (browser disconnected / destroy). */
  private rejectPendingHostUris(message: string): void {
    for (const id of this.pendingHostUris.keys()) {
      this.proc.sendFrame({
        type: "host_uri_result",
        id,
        isError: true,
        error: message,
      });
    }
    this.pendingHostUris.clear();
  }

  private emit(event: AgentEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // A throwing subscriber (SSE encode failure, UI handler bug) must not
        // starve the remaining subscribers — same isolation RpcProcess and
        // notifyRunningChange apply to their listener sets.
      }
    }
    // Last, so an observer sees the session as every listener left it.
    this.notifyObservers(event);
  }

  private notifyObservers(event: AgentEvent): void {
    for (const observer of this.observers) {
      try {
        observer(event);
      } catch {
        // An observer is a side channel; it must never reach into the session.
      }
    }
  }

  private sessionFileSignalTimer: NodeJS.Timeout | null = null;

  /** Poll briefly for the session file to appear after agent_start, then
   *  invalidate the session-list caches and re-signal the sidebar so the
   *  running session shows up even though the file landed after the first
   *  refresh (see the agent_start case). Bounded (max ~10s) and stops on
   *  destroy. */
  private signalWhenSessionFileAppears(): void {
    if (this.sessionFileSignalTimer) return;
    let attempts = 0;
    const check = () => {
      this.sessionFileSignalTimer = null;
      if (!this._alive || !this._sessionFile) return;
      if (!existsSync(this._sessionFile)) {
        attempts += 1;
        if (attempts < 40) {
          this.sessionFileSignalTimer = setTimeout(check, 250);
        }
        return;
      }
      invalidateSessionListCache();
      notifyRunningChange({ refreshSessionList: true });
    };
    this.sessionFileSignalTimer = setTimeout(check, 250);
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      // A session someone has open stays warm. Disposing it under an attached
      // viewer meant their next message paid a cold spawn plus omp's first-
      // prompt preparation (measured ~7 s) before the agent even started.
      if (this.isRunning() || this.listeners.length > 0) {
        this.resetIdleTimer();
        return;
      }
      this.destroy();
    }, IDLE_DESTROY_MS);
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.push(listener);
    const now = Date.now();
    for (const [id, event] of this.pendingUiRequests) {
      const expiresAt = event.expiresAt as number | undefined;
      if (expiresAt !== undefined && expiresAt <= now) {
        this.forgetPendingUiRequest(id);
        continue;
      }
      listener(event);
    }
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i !== -1) this.listeners.splice(i, 1);
      // No UI attached anymore: reject outstanding host tool calls so the
      // agent never waits forever on a tool nobody will answer.
      if (this.listeners.length === 0) {
        this.rejectPendingHostTools("The web UI disconnected while the agent was waiting for this host tool");
        this.rejectPendingHostUris("The web UI disconnected while the agent was waiting for this URI request");
      }
    };
  }

  /**
   * Watch this session without attaching to it. Unlike onEvent, an observer
   * replays nothing, never counts as a viewer (the child still idles out, host
   * tools are still refused when no page is attached) and cannot answer
   * anything. It receives every frame emit() sends, plus these that exist only
   * for it: `cody_ui_request_resolved {id}` when a dialog stops waiting
   * (answered, cancelled, expired or replaced — omp emits no frame for most of
   * those), `cody_ui_requests_cleared` when a restart or close wipes them all,
   * and `cody_run_stopped` the moment the user presses Stop.
   */
  observeEvents(observer: (event: AgentEvent) => void): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  /**
   * Put a frame on this session's own event stream as if the engine had sent
   * it (every attached page and observer gets it; the engine gets nothing).
   * For a server-side action that has to explain itself to the page: the
   * agent-requested model switch announces itself here before it switches, so
   * the composer can tell the `model_changed` that follows from an engine
   * fallback.
   */
  announce(event: AgentEvent): void {
    this.emit(event);
  }

  /**
   * The dialog still waiting on this id, or null — answered, cancelled and
   * timed-out dialogs are gone, expired ones included (the same rule onEvent
   * applies to a page that attaches late). What an answer from outside the
   * browser must check first, because `extension_ui_response` forwards any id
   * to the engine without asking whether it is still open.
   */
  getPendingUiRequest(id: string): AgentEvent | null {
    const event = this.pendingUiRequests.get(id);
    if (!event) return null;
    const expiresAt = event.expiresAt;
    if (typeof expiresAt === "number" && expiresAt <= Date.now()) {
      this.forgetPendingUiRequest(id);
      return null;
    }
    return event;
  }

  onDestroy(cb: () => void): void {
    this.onDestroyCallback = cb;
  }

  /** Called once when this session closes (idle, restart, crash, delete).
   *  An event stream must end then: a stream still subscribed to a dead
   *  wrapper hears nothing from the replacement a later command spawns, so
   *  the page sat on "Sending…" until a manual refresh. */
  onClose(listener: () => void): () => void {
    if (!this._alive) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  /** Called when a session-changing command re-keyed this wrapper (branch/new_session/switch_session). */
  onIdentityChange(cb: (oldId: string, newId: string) => void): void {
    this.onIdentityChangeCallback = cb;
  }

  private async withFinalRunningNotification<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      notifyRunningChange();
    }
  }

  /** Get OMP's own complete MCP inventory and live connection states. */
  async getMcpList(): Promise<string> {
    if (this.restarting) throw new WebRpcError(RESTARTING_MESSAGE, "session_restarting");
    if (!this.isAlive()) throw new Error("Session is no longer running");
    if (this.isRunning()) throw new WebRpcError("Wait for the current run to finish", "session_busy");
    if (this.mcpListWaiter) throw new WebRpcError("MCP list is already loading", "mcp_list_loading");

    this.promptRunning = true;
    notifyRunningChange();
    let resolveOutput!: (text: string) => void;
    let rejectOutput!: (error: Error) => void;
    const output = new Promise<string>((resolve, reject) => {
      resolveOutput = resolve;
      rejectOutput = reject;
    });
    // The timeout, destroy, and sendCommand-failure paths all reject this
    // promise while the only `await output` (success path) may never run —
    // swallow the orphan so it cannot surface as an unhandledRejection.
    void output.catch(() => {});
    const waiter = {
      resolve: resolveOutput,
      reject: rejectOutput,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
    };
    waiter.timer = setTimeout(() => {
        if (this.mcpListWaiter !== waiter) return;
        this.mcpListWaiter = null;
        rejectOutput(new WebRpcError("Timed out while loading MCP servers", "mcp_list_timeout"));
      }, MCP_LIST_TIMEOUT_MS);
    // Don't pin the event loop if the caller never awaits (route aborted): the
    // pending-UI timers already unref, this one should too.
    waiter.timer.unref?.();
    this.mcpListWaiter = waiter;

    try {
      await this.proc.sendCommand({ type: "prompt", message: "/mcp list" }, PROMPT_ACK_TIMEOUT_MS);
      return await output;
    } catch (error) {
      const expired = error instanceof RpcCommandTimeoutError;
      if (this.mcpListWaiter === waiter) {
        clearTimeout(waiter.timer);
        this.mcpListWaiter = null;
        waiter.reject(
          expired
            ? new WebRpcError("The session stopped responding and was reset.", "session_unresponsive")
            : error instanceof Error
              ? error
              : new Error(String(error)),
        );
      }
      if (expired) {
        // Nothing on this child will ever resolve the waiter; recycle it like
        // the prompt-ack timeout path so the next request gets a fresh child.
        await this.destroyAndWait("the engine did not acknowledge /mcp list within 30 s");
        throw new WebRpcError("The session stopped responding and was reset.", "session_unresponsive");
      }
      throw error;
    } finally {
      if (this.mcpListWaiter === waiter) {
        clearTimeout(waiter.timer);
        this.mcpListWaiter = null;
      }
      this.promptRunning = false;
      notifyRunningChange();
    }
  }

  private buildWebState(state: RpcSessionState): WebSessionState {
    // Reconcile process-side flags with authoritative child state.
    this.streaming = state.isStreaming;
    this.compacting = state.isCompacting;
    this._sessionName = state.sessionName;
    if (state.sessionId) {
      const previousId = this._sessionId;
      this.setSessionId(state.sessionId);
      this._sessionFile = state.sessionFile ?? this._sessionFile;
      // A state poll can be the first to see a session move (noteIdentityChange).
      this.noteIdentityChange(previousId);
    }
    const planOverlay = state.sessionId ? readPlanOverlay(state.sessionId) : null;
    const webState: WebSessionState = {
      sessionId: state.sessionId,
      sessionFile: state.sessionFile ?? "",
      sessionName: state.sessionName,
      pendingRefusalDecision: this.pendingRefusalDecision?.decision ?? null,
      isStreaming: state.isStreaming,
      isPromptRunning: this.promptRunning,
      isBashRunning: this.bashRunning,
      isCompacting: state.isCompacting,
      autoCompactionEnabled: state.autoCompactionEnabled,
      autoRetryEnabled: state.autoRetryEnabled,
      interruptMode: state.interruptMode ?? "immediate",
      steeringMode: state.steeringMode,
      followUpMode: state.followUpMode,
      model: state.model
        ? {
            id: state.model.id,
            provider: state.model.provider,
            name: state.model.name,
            reasoning: state.model.reasoning,
            thinking: state.model.thinking
              ? { efforts: state.model.thinking.efforts, ...(state.model.thinking.unverified === true ? { unverified: true } : {}) }
              : undefined,
          }
        : undefined,
      messageCount: state.messageCount,
      // pi reports the same number as pendingMessageCount (omp renamed it).
      queuedMessageCount: state.queuedMessageCount ?? state.pendingMessageCount ?? 0,
      contextUsage: state.contextUsage ?? null,
      systemPrompt: state.systemPrompt?.join("\n\n") ?? "",
      thinkingLevel: state.thinkingLevel ?? "off",
      // omp 19.1+: the chosen selector (Auto, or the level) and the ladder of the
      // model running. Passed through only when reported, so an older omp and the
      // other engines carry neither and the browser keeps its own bookkeeping.
      ...(state.configuredThinkingLevel !== undefined ? { configuredThinkingLevel: state.configuredThinkingLevel } : {}),
      ...(state.thinkingLevels !== undefined ? { thinkingLevels: state.thinkingLevels } : {}),
      // The child's per-family tier map is authoritative: it changes when the
      // model switches families (isFastModeEnabled is family-scoped) or when
      // the runtime auto-disables priority (e.g. after an Anthropic reject).
      // The wrapper's own flag is only the spawn-time cache.
      fastModeEnabled: state.fastModeEnabled ?? state.fastMode ?? this.fastModeEnabled,
      fastModeActive: state.fastModeActive,
      // omp 18.6.3+: whether the ACTIVE model has a slow mode (it follows the
      // model, so every state poll re-reads it), whether it is on, where it is
      // stored, and the account's usage-limit stage. Passed through as-is — an
      // older omp and every other engine simply omit them.
      slowModeSupported: state.slowModeSupported,
      slowModeEnabled: state.slowModeEnabled,
      slowModeScope: state.slowModeScope,
      usageLimit: state.usageLimit,
      // omp 18.4.11+: the session's goal (`null` while there is none). Passed
      // through ONLY when the engine reported the key, so an older omp, pi and
      // the ACP engines carry no `goal` at all — absence is how the browser
      // learns there are no native goals here. The engine adds a goal's time
      // only when something happens, so how long it has been waiting is
      // answered here, on the clock the engine shares with this server.
      ...("goal" in state ? { goal: state.goal ?? null, goalAgeMs: goalAgeMs(parseGoalModeState(state.goal), Date.now()) } : {}),
      // With the plan keeper's check-offs applied: the engine forgets one it
      // was given whenever it rebuilds its list (a compaction, a restart, a
      // rewind), and the keeper only puts it back on its next run.
      todoPhases: applyPlanOverlay(state.todoPhases ?? [], planOverlay),
      // Absent when the plan keeper has never touched this session — the
      // client treats that the same as an empty overlay.
      ...(planOverlay ? { planOverlay } : {}),
      extensionStatuses: Array.from(this.extensionStatuses, ([key, text]) => ({ key, text })),
      extensionWidgets: Array.from(this.extensionWidgets.values()),
    };
    this._lastKnownState = webState;
    return webState;
  }

  /** After branch/new_session/switch_session — or an omp-announced session
   * move — the child is on a different session file: re-read identity and
   * re-register in the registry. */
  private async refreshIdentityAfterSessionChange(): Promise<string> {
    const state = await this.proc.sendCommand<RpcSessionState>({ type: "get_state" });
    if (!this._alive) return this._sessionId;
    // Compared with the id held NOW, after the round trip: a state poll may
    // have applied this very change already, and a change runs its path once.
    const previousId = this._sessionId;
    this.applyIdentity(state);
    this.noteIdentityChange(previousId);
    invalidateSessionListCache();
    return this._sessionId;
  }

  /** omp just moved this live session to a new file: read the new identity
   *  now instead of at the next state poll (which would take the same path). */
  private async followSessionMove(): Promise<void> {
    try {
      await this.refreshIdentityAfterSessionChange();
    } catch {
      // The child is exiting or too busy to answer; the next get_state poll
      // sees the new id and runs the same path from buildWebState.
    }
  }

  /** Full restart of the child process against the same session file. */
  private async restart(profile: LocalModelProfileLaunch | undefined = this.localProfileLaunch, timeZone: string = this.childTimeZone): Promise<void> {
    if (this.restarting) throw new WebRpcError(RESTARTING_MESSAGE, "session_restarting");
    const sessionFile = this._sessionFile;
    const resumable = !!sessionFile && existsSync(sessionFile);
    const old = this.proc;
    this.restarting = true;
    this.cancelWirelessTools();
    this.unsubscribeFrames?.();
    try {
      await old.dispose();
      if (!this._alive) return;
      this.settleDeliveriesOnEngineLoss("The session restarted before this message was read.");

      this.extensionStatuses.clear();
      this.extensionWidgets.clear();
      this.clearPendingUiRequests();
      this.promptRunning = false;
      this.bashRunning = false;
      this.streaming = false;
      this.pausedOnWork = false;
      this.compacting = false;

      // The same scratch dir as before (found by the id it was made under),
      // made again if something removed it meanwhile.
      if (this.engine.scratchKey) this._scratchDir = ensureSessionScratch(this.engine.scratchKey) ?? this._scratchDir;
      this.cgroupAtSpawn = readCgroupCounters();
      const proc = new RpcProcess({
        cwd: this.cwd,
        launch: this.engine.relaunch(resumable ? sessionFile : "", profile),
        timeZone,
        scratchDir: this._scratchDir,
        onExit: (exit) => {
          if (this.proc === proc) this.handleProcessExit(exit);
        },
      });
      this.proc = proc;
      this.bashExcludeSupported = false;
      this.childTimeZone = timeZone;
      this.unsubscribeFrames = proc.onFrame((frame) => this.handleFrame(frame));
      try {
        const ready = await proc.waitReady(READY_TIMEOUT_MS);
        this.bashExcludeSupported = ready.supportsBashExcludeFromContext === true;
        await proc.negotiateProtocol(ready);
        if (this.engine.rpcUi.subagentEvents) {
          await proc.sendCommand({ type: "set_subagent_subscription", level: SUBAGENT_SUBSCRIPTION_LEVEL }).catch(() => {});
        }
        await this.enableAskDialog(proc);
        if (this.engine.rpcUi.hostTools) {
          await this.publishHostTools({ force: true }).catch(() => {});
          if (this.hostUriSchemesForCurrentProfile().length) {
            await this.publishHostUriSchemes({ force: true }).catch(() => {});
          }
        }
        const state = await proc.sendCommand<RpcSessionState>({ type: "get_state" });
        this.applyIdentity(state);
      } catch (error) {
        this.unsubscribeFrames?.();
        this.unsubscribeFrames = null;
        void proc.dispose();
        this.destroy("the engine failed to restart");
        throw error;
      }
    } finally {
      this.restarting = false;
    }
    notifyRunningChange();
  }

  /** The most recent successful get_state snapshot this wrapper has built,
   * or null if none has landed yet (a brand-new child). Read by the GET
   * routes' bounded get_state fallback (lib/api-utils.ts) when a live round
   * trip does not land inside their short wait. */
  lastKnownState(): WebSessionState | null {
    return this._lastKnownState;
  }

  /** Lifecycle + latest progress frames of the subagents still running, for
   * the events route to replay to a page that attaches mid-run. */
  liveSubagentFrames(): AgentEvent[] {
    return this.liveSubagents.snapshot();
  }

  /** The current run's latest finished replies and tool results, for the
   * events route to replay to a page that attaches mid-run: they fill the gap
   * between its transcript read and its subscription. */
  liveMessageFrames(): AgentEvent[] {
    return this.recentMessageEnds.snapshot();
  }

  /** Evict expired entries, then the oldest ones over the cap — run on every
   * dedupe lookup so a long-lived wrapper's map stays bounded without a
   * separate timer. */
  private pruneClientMessageOutcomes(): void {
    const now = Date.now();
    for (const [id, entry] of this.clientMessageOutcomes) {
      if (entry.expiresAt <= now) this.clientMessageOutcomes.delete(id);
    }
    while (this.clientMessageOutcomes.size > CLIENT_MESSAGE_ID_CAP) {
      const oldest = this.clientMessageOutcomes.keys().next().value;
      if (oldest === undefined) break;
      this.clientMessageOutcomes.delete(oldest);
    }
  }

  /** Settled rows age out after an hour and the oldest settled ones go first
   *  past the cap. A row whose message the engine has not finished with
   *  (`sending`, `queued` — held behind a run that can last all night —
   *  `started`) is never pruned while this wrapper lives: dropped, it would
   *  read `unknown`, and the scheduler or a resuming page would send the
   *  message a second time while the first copy still waits its turn. Such
   *  rows are bounded by what is actually in flight; the hold itself is the
   *  heldQueue. */
  private pruneDeliveryLedger(): void {
    const now = Date.now();
    for (const [id, entry] of this.deliveryLedger) {
      if (!isUnsettledDelivery(entry.status) && entry.updatedAt + DELIVERY_LEDGER_TTL_MS <= now) this.deliveryLedger.delete(id);
    }
    if (this.deliveryLedger.size <= DELIVERY_LEDGER_CAP) return;
    for (const [id, entry] of this.deliveryLedger) {
      if (this.deliveryLedger.size <= DELIVERY_LEDGER_CAP) break;
      if (!isUnsettledDelivery(entry.status)) this.deliveryLedger.delete(id);
    }
  }

  /** Ledger lookup for a resuming client. An unacknowledged send reads as
   *  `unknown`: re-POSTing the same id then rejoins the in-flight command
   *  (dedupe) or, if it already failed without an ack, sends it for real. */
  getDeliveryLedger(clientMessageIds: string[]): ServerDeliveryLedgerSnapshot[] {
    this.pruneDeliveryLedger();
    return clientMessageIds.map((clientMessageId): ServerDeliveryLedgerSnapshot => {
      const entry = this.deliveryLedger.get(clientMessageId);
      if (!entry || entry.status === "sending") return { clientMessageId, status: "unknown" };
      const { submitted: _submitted, ...visible } = entry;
      return { ...visible, status: entry.status };
    });
  }

  /** (Re)opens the ledger row for a send that is about to reach the engine.
   *  Only called from inside the clientMessageId dedupe, i.e. when no
   *  in-flight or successful attempt exists for this id, so replacing a row
   *  left by an unacknowledged attempt is correct: that attempt never reached
   *  the engine as far as anyone can prove. Nothing is emitted until the
   *  engine acknowledges. */
  private beginDeliveryRecord(clientMessageId: string | undefined, command: Record<string, unknown>, type: string): void {
    if (!clientMessageId) return;
    const now = Date.now();
    const images = Array.isArray(command.images) ? command.images : [];
    this.deliveryLedger.set(clientMessageId, {
      clientMessageId,
      text: typeof command.message === "string" ? normalizeDeliveryText(command.message) : "",
      imageCount: images.length,
      behavior: type === "prompt" && typeof command.streamingBehavior === "string"
        ? command.streamingBehavior
        : type,
      status: "sending",
      acceptedAt: now,
      updatedAt: now,
      submitted: { message: typeof command.message === "string" ? command.message : "", images },
    });
    this.pruneDeliveryLedger();
  }

  private attachDeliveryRpcId(clientMessageId: string | undefined, rpcId: string | undefined): void {
    if (!clientMessageId || !rpcId) return;
    const entry = this.deliveryLedger.get(clientMessageId);
    if (entry) this.deliveryLedger.set(clientMessageId, { ...entry, rpcId, updatedAt: Date.now() });
  }

  /** Monotonic: sending < queued < started < delivered|failed. `delivered` is
   *  final; `failed` yields only to hard proof of delivery (the engine may
   *  still consume a message Cody gave up on). Every accepted transition is
   *  stored AND pushed to listeners as a `cody_delivery` frame. */
  private transitionDelivery(clientMessageId: string | undefined, status: ServerDeliveryStatus, error?: string): void {
    if (!clientMessageId) return;
    const entry = this.deliveryLedger.get(clientMessageId);
    if (!entry || entry.status === status || entry.status === "delivered" || entry.status === "withdrawn") return;
    if (entry.status === "failed" && status !== "delivered") return;
    const rank: Record<ServerDeliveryLedgerEntry["status"], number> = { sending: 0, queued: 1, started: 2, delivered: 3, failed: 3, withdrawn: 3 };
    if (rank[status] < rank[entry.status]) return;
    const now = Date.now();
    const updated: ServerDeliveryLedgerEntry = {
      ...entry,
      status,
      held: status === "queued" ? entry.held : false,
      updatedAt: now,
      error: status === "failed" ? (error ?? entry.error) : undefined,
      submitted: status === "queued" ? entry.submitted : undefined,
    };
    this.deliveryLedger.set(clientMessageId, updated);
    // A remembered outcome must outlive the ledger row it answers for.
    const outcome = this.clientMessageOutcomes.get(clientMessageId);
    if (outcome) outcome.expiresAt = now + CLIENT_MESSAGE_ID_TTL_MS;
    this.emitDelivery(updated);
    this.pruneDeliveryLedger();
  }

  /** Hold a follow-up sent while a run is live (see heldQueue). */
  private holdMessage(clientMessageId: string, command: Record<string, unknown>): { delivery: "queued"; clientMessageId: string; held: true } {
    this.beginDeliveryRecord(clientMessageId, command, "prompt");
    const entry = this.deliveryLedger.get(clientMessageId);
    if (entry) this.deliveryLedger.set(clientMessageId, { ...entry, held: true });
    this.heldQueue.push({ clientMessageId, message: command.message as string, images: command.images, behavior: "followUp" });
    this.transitionDelivery(clientMessageId, "queued");
    // The run's agent_end normally flushes the hold. This covers the one it
    // cannot: a run that ended in the instant this message arrived. It keeps
    // checking until the hold is empty, so nothing waits on a single timer.
    if (!this.heldGuard) {
      this.heldGuard = setInterval(() => {
        if (this.heldQueue.length === 0 || !this.isAlive()) {
          clearInterval(this.heldGuard ?? undefined);
          this.heldGuard = null;
          return;
        }
        if ((!this.streaming && !this.promptRunning) || this.pausedOnWork) this.flushHeld();
      }, 1_000);
      this.heldGuard.unref?.();
    }
    return { delivery: "queued", clientMessageId, held: true };
  }

  /** Hand every held follow-up to the engine, in the order sent, once the
   *  run is over. Never while a user Stop holds. */
  private flushHeld(): void {
    if (this.stopLatch || this.heldQueue.length === 0) return;
    const ready = this.heldQueue;
    this.heldQueue = [];
    for (const held of ready) {
      this.handOverChain = this.handOverChain.then(() => this.handOver(held)).catch(() => {});
    }
  }

  private async handOver(held: HeldMessage): Promise<void> {
    const entry = this.deliveryLedger.get(held.clientMessageId);
    // Withdrawn (or already settled) while it waited its turn in the chain.
    if (!entry || entry.status !== "queued" || !entry.held || !this.isAlive()) return;
    const handedOver: ServerDeliveryLedgerEntry = { ...entry, held: false, updatedAt: Date.now() };
    this.deliveryLedger.set(held.clientMessageId, handedOver);
    this.emitDelivery(handedOver);
    const startingFresh = !this.streaming && !this.promptRunning;
    if (startingFresh) {
      this.promptRunning = true;
      notifyRunningChange();
    }
    try {
      const images = toImageContents(held.images);
      const pending = this.sendTrackedCommand<{ agentInvoked?: boolean } | undefined>({
        type: "prompt",
        message: held.message,
        ...(images ? { images } : {}),
        streamingBehavior: held.behavior,
      });
      this.attachDeliveryRpcId(held.clientMessageId, pending.id);
      const ack = await pending.result;
      if (ack?.agentInvoked === false) {
        this.transitionDelivery(held.clientMessageId, "delivered");
        if (startingFresh) {
          this.promptRunning = false;
          notifyRunningChange();
        }
      } else if (startingFresh) {
        this.transitionDelivery(held.clientMessageId, "started");
      }
    } catch (error) {
      if (startingFresh) {
        this.promptRunning = false;
        notifyRunningChange();
      }
      this.transitionDelivery(held.clientMessageId, "failed", error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Take a message back before the agent reads it (Delete, or Edit, which
   * returns its content to the composer). One Cody still holds is simply
   * dropped from the hold. One the engine already has is asked back out of
   * omp's own queue (omp 18.4.4+, `remove_queued_message`); a build that
   * predates that, or a message omp read in the meantime, cannot be taken
   * back, and the answer says so.
   */
  async withdrawQueued(clientMessageId: string): Promise<{ withdrawn: true; text: string; images: unknown[] } | { withdrawn: false; reason: "already_sent" | "unknown" }> {
    const entry = this.deliveryLedger.get(clientMessageId);
    if (!entry) return { withdrawn: false, reason: "unknown" };
    const index = this.heldQueue.findIndex((held) => held.clientMessageId === clientMessageId);
    if (index !== -1 && entry.held) {
      const [held] = this.heldQueue.splice(index, 1);
      this.transitionDelivery(clientMessageId, "withdrawn");
      return { withdrawn: true, text: held.message, images: Array.isArray(held.images) ? held.images : [] };
    }
    // Only a message the engine acknowledged into its queue can still be there.
    const submitted = entry.submitted;
    if (entry.status !== "queued" || entry.held || !submitted || !this.engineHasCommand("remove_queued_message")) {
      return { withdrawn: false, reason: "already_sent" };
    }
    let images = submitted.images;
    try {
      const result = await this.proc.sendCommand<{ removed?: boolean; images?: unknown } | undefined>({
        type: "remove_queued_message",
        message: submitted.message,
        queue: entry.behavior === "steer" ? "steering" : "followUp",
      });
      if (result?.removed !== true) return { withdrawn: false, reason: "already_sent" };
      // omp 18.7 hands back the images it queued; an older one cannot, so the
      // ones the message was sent with go back (as does a message whose
      // images omp left out of an oversized answer: `imagesDropped`).
      const restored = readRestoredImages(result.images);
      if (restored.length > 0) images = restored;
    } catch (error) {
      if (isUnknownCommandError(error)) return { withdrawn: false, reason: "already_sent" };
      throw error;
    }
    this.transitionDelivery(clientMessageId, "withdrawn");
    return { withdrawn: true, text: submitted.message, images };
  }

  /**
   * "Steer now": make the agent read this message at once.
   *
   * A held follow-up first becomes a steer and goes to the engine. A steer the
   * engine already queued is then read at once by cutting the model's CURRENT
   * reply short (omp `abort`): omp puts the steer back in its queue and
   * continues straight into it. Only the reply is interrupted — while a tool
   * is running nothing is aborted (omp already lands the steer when the tool
   * batch ends and asks backgroundable tools to detach), and subagents are
   * separate sessions an abort never touches. A follow-up the engine already
   * holds is first moved to the end of omp's steering queue (omp 18.4.6+,
   * `promote_queued_message`), which makes it an ordinary queued steer; a
   * build without that cannot, and after an abort it would leave the
   * follow-up waiting, so there it stays refused (`not_steer`).
   */
  async steerNow(clientMessageId: string): Promise<SteerNowResult> {
    let entry = this.deliveryLedger.get(clientMessageId);
    if (!entry) return { steered: false, reason: "unknown" };
    const heldIndex = this.heldQueue.findIndex((candidate) => candidate.clientMessageId === clientMessageId);
    if (heldIndex !== -1 && entry.held) {
      const [held] = this.heldQueue.splice(heldIndex, 1);
      held.behavior = "steer";
      this.deliveryLedger.set(clientMessageId, { ...entry, behavior: "steer", updatedAt: Date.now() });
      this.handOverChain = this.handOverChain.then(() => this.handOver(held)).catch(() => {});
      await this.handOverChain;
      entry = this.deliveryLedger.get(clientMessageId);
      if (!entry) return { steered: false, reason: "unknown" };
    }
    if (entry.status === "failed" || entry.status === "withdrawn") return { steered: false, reason: "not_sent" };
    if (entry.status === "sending") return { steered: false, reason: "sending" };
    // Started a run of its own, or already in the conversation: being read.
    if (entry.status !== "queued") return { steered: false, reason: "already_read" };
    if (entry.behavior !== "steer") {
      if (!this.engineHasCommand("promote_queued_message")) return { steered: false, reason: "not_steer" };
      let promoted = false;
      try {
        const result = await this.proc.sendCommand<{ promoted?: boolean } | undefined>({
          type: "promote_queued_message",
          message: entry.submitted?.message ?? entry.text,
        });
        promoted = result?.promoted === true;
      } catch (error) {
        if (isUnknownCommandError(error)) return { steered: false, reason: "not_steer" };
        throw error;
      }
      // omp no longer holds it: it was read while this request was on its way.
      if (!promoted) return { steered: false, reason: "already_read" };
      entry = this.deliveryLedger.get(clientMessageId);
      if (!entry || entry.status !== "queued") return { steered: false, reason: entry ? "already_read" : "unknown" };
      this.deliveryLedger.set(clientMessageId, { ...entry, behavior: "steer", updatedAt: Date.now() });
    }
    if (!this.isRunning() || this.compacting || this.stopLatch || this.steerInterrupt || this.runningToolCalls.size > 0) {
      return { steered: true, mode: "next_step" };
    }
    const pending: { timer: ReturnType<typeof setTimeout> | null } = { timer: null };
    this.steerInterrupt = pending;
    try {
      await this.proc.sendCommand({ type: "abort" });
    } catch (error) {
      if (this.steerInterrupt === pending) this.clearSteerInterrupt();
      throw error;
    }
    return { steered: true, mode: "interrupted" };
  }

  private clearSteerInterrupt(): void {
    if (this.steerInterrupt?.timer) clearTimeout(this.steerInterrupt.timer);
    this.steerInterrupt = null;
  }

  /** Stop hands every held message back instead of letting it start a run —
   *  the same thing omp's own terminal does with its queue on Esc. They go to
   *  the composer together with what the engine returns (emitQueueReturned). */
  private takeHeldOnStop(): ReturnedMessage[] {
    return this.heldQueue.splice(0).map((held) => {
      const acceptedAt = this.deliveryLedger.get(held.clientMessageId)?.acceptedAt;
      this.transitionDelivery(held.clientMessageId, "withdrawn");
      return {
        clientMessageId: held.clientMessageId,
        text: held.message,
        images: Array.isArray(held.images) ? held.images : [],
        ...(acceptedAt !== undefined ? { acceptedAt } : {}),
      };
    });
  }

  /** The ledger rows omp's own queue can still hold at a Stop: acknowledged
   *  into it before the Stop (`queued`, not held by Cody), oldest first. */
  private engineQueuedRows(acceptedBefore: number): QueueRow[] {
    const rows: QueueRow[] = [];
    for (const entry of this.deliveryLedger.values()) {
      if (entry.status !== "queued" || entry.held || entry.acceptedAt > acceptedBefore) continue;
      rows.push({
        clientMessageId: entry.clientMessageId,
        behavior: entry.behavior,
        text: entry.text,
        imageCount: entry.imageCount,
        acceptedAt: entry.acceptedAt,
        submittedText: entry.submitted?.message,
      });
    }
    return rows.sort((a, b) => a.acceptedAt - b.acceptedAt);
  }

  /**
   * Stop the run. An omp that has it (18.7+) first takes every queued message
   * back out of its queue (`abort_and_restore_queue`): a plain abort would
   * resume the run on them. What it hands back is settled against the ledger
   * here and returned for the composer. Any other engine — or an omp that
   * answers `Unknown command` — only aborts, as before.
   */
  private async abortRestoringQueue(requestedAt: number): Promise<StopRestoreOutcome | null> {
    if (this.queueRestoreUnsupported || !this.engineHasCommand("abort_and_restore_queue")) {
      await this.proc.sendCommand({ type: "abort" });
      return null;
    }
    const window = { deferred: new Set<string>() };
    this.stopRestore = window;
    let answer: unknown;
    try {
      answer = await this.proc.sendCommand({ type: "abort_and_restore_queue" });
    } catch (error) {
      // Nothing says which prompts omp withdrew: they are failed as before.
      if (this.stopRestore === window) this.stopRestore = null;
      for (const id of window.deferred) this.transitionDelivery(id, "failed", STOPPED_BEFORE_READ);
      if (!isUnknownCommandError(error)) throw error;
      this.queueRestoreUnsupported = true;
      await this.proc.sendCommand({ type: "abort" });
      return null;
    }
    if (this.stopRestore === window) this.stopRestore = null;
    const restore = parseQueueRestore(answer);
    const { messages, unclaimed } = matchRestoredQueue(restore, this.engineQueuedRows(requestedAt));
    for (const message of messages) this.transitionDelivery(message.clientMessageId, "withdrawn");
    // omp emptied its queue, so a row it did not hand back is in none any more
    // (cut from an oversized answer, or read an instant before). A `steer` or
    // `follow_up` send gets no prompt_result to say so: report it failed, with
    // Retry and Edit, as an aborted prompt always was.
    for (const row of unclaimed) this.transitionDelivery(row.clientMessageId, "failed", STOPPED_BEFORE_READ);
    return { messages, restore };
  }

  /** One frame carries everything a Stop gives back, oldest send first, so the
   *  composer takes it as one draft. `truncated` / `imagesDropped` say omp could
   *  not fit all of it in its answer. */
  private emitQueueReturned(messages: ReturnedMessage[], restore: QueueRestore | undefined): void {
    const truncated = restore?.truncated === true;
    const imagesDropped = restore?.imagesDropped === true;
    if (messages.length === 0 && !truncated && !imagesDropped) return;
    this.emit({
      type: "cody_queue_returned",
      messages: messages.map(({ clientMessageId, text, images }) => ({
        ...(clientMessageId ? { clientMessageId } : {}),
        text,
        images,
      })),
      ...(truncated ? { truncated: true } : {}),
      ...(imagesDropped ? { imagesDropped: true } : {}),
    });
  }

  private emitDelivery(entry: ServerDeliveryLedgerEntry): void {
    if (entry.status === "sending") return;
    this.emit({
      type: "cody_delivery",
      clientMessageId: entry.clientMessageId,
      status: entry.status,
      ...(entry.status === "queued" ? { held: entry.held === true } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    });
  }

  /** The engine is gone (crash) or was replaced (restart): whatever it had
   *  queued died with it. A `started` message began a run, so the engine
   *  already recorded it in the transcript; a `queued` one was never read and
   *  is reported failed so the user sees it and can Retry or Edit. Unacked
   *  sends are left alone — their own command rejects and the client's retry
   *  reaches the next engine. */
  private settleDeliveriesOnEngineLoss(reason: string): void {
    this.heldQueue = [];
    for (const entry of [...this.deliveryLedger.values()]) {
      if (entry.status === "started") this.transitionDelivery(entry.clientMessageId, "delivered");
      else if (entry.status === "queued") this.transitionDelivery(entry.clientMessageId, "failed", reason);
    }
  }

  /** Reply for a repeat send the ledger already accounts for (its memoized
   *  outcome expired first). `status` carries a delivery the client may have
   *  missed while it was away. */
  private existingDeliveryAck(clientMessageId: string | undefined): { delivery: "queued" | "started"; clientMessageId: string; status: ServerDeliveryStatus } | null {
    if (!clientMessageId) return null;
    const entry = this.deliveryLedger.get(clientMessageId);
    if (!entry || entry.status === "failed" || entry.status === "sending") return null;
    return { delivery: entry.status === "queued" ? "queued" : "started", clientMessageId, status: entry.status };
  }

  private sendTrackedCommand<T>(command: { type: string; [key: string]: unknown }, timeoutMs?: number): { id?: string; result: Promise<T> } {
    const tracked = (this.proc as unknown as {
      sendCommandWithId?: <R>(command: { type: string; [key: string]: unknown }, timeoutMs?: number) => { id: string; result: Promise<R> };
    }).sendCommandWithId;
    if (typeof tracked === "function") {
      const pending = tracked.call(this.proc, command, timeoutMs);
      return { id: pending.id, result: pending.result as Promise<T> };
    }
    return { result: this.proc.sendCommand<T>(command, timeoutMs) };
  }

  private findDeliveryByRpcId(rpcId: string): string | undefined {
    for (const [clientMessageId, entry] of this.deliveryLedger) {
      if (entry.rpcId === rpcId) return clientMessageId;
    }
    return undefined;
  }

  private resolveDeliveryFromMessage(event: AgentEvent): void {
    const message = deliveryMessageParts(event);
    if (!message) return;
    this.pruneDeliveryLedger();
    const candidates = [...this.deliveryLedger.values()]
      .filter((entry) => entry.acceptedAt <= message.timestamp && entry.status !== "delivered")
      .sort((a, b) => a.acceptedAt - b.acceptedAt);
    if (message.text === "" && message.imageCount > 0) {
      const match = candidates.find((entry) => entry.text === "" && entry.imageCount === message.imageCount);
      if (match) this.transitionDelivery(match.clientMessageId, "delivered");
      return;
    }
    let consumedThrough = 0;
    for (const entry of candidates) {
      const text = normalizeDeliveryText(entry.text);
      if (!text) continue;
      const occurrence = findDeliveryTextOccurrence(message.text, text, consumedThrough);
      if (!occurrence) continue;
      this.transitionDelivery(entry.clientMessageId, "delivered");
      consumedThrough = occurrence.end;
    }
  }

  /** A repeat clientMessageId must never re-send to omp: it rejoins the exact
   * promise the first call created, whether still pending (the caller awaits
   * the same in-flight command) or already settled successfully (the caller
   * gets the first outcome, with no second RPC round trip). A DEFINITIVE
   * rejection (the engine answered with an error, recorded as `failed` in the
   * ledger) stays memoized too, so an automatic retry cannot resend a message
   * the engine refused; a manual Retry uses a fresh id. Any OTHER rejection is
   * dropped: this wrapper survives a restart() (only `this.proc` is swapped),
   * so memoizing a transient failure — the child disposed mid-flight by a
   * routing/profile restart, say — would make every retry rejoin it forever
   * and the message could never be delivered. No id — every other command,
   * and any prompt sent without one — always runs. */
  private dedupeByClientMessageId(clientMessageId: string | undefined, run: () => Promise<unknown>): Promise<unknown> {
    if (!clientMessageId) return run();
    this.pruneClientMessageOutcomes();
    const existing = this.clientMessageOutcomes.get(clientMessageId);
    if (existing) return existing.promise;
    const promise = run();
    const entry = { promise, expiresAt: Date.now() + CLIENT_MESSAGE_ID_TTL_MS };
    this.clientMessageOutcomes.set(clientMessageId, entry);
    promise.catch(() => {
      if (this.clientMessageOutcomes.get(clientMessageId) === entry
        && this.deliveryLedger.get(clientMessageId)?.status !== "failed") {
        this.clientMessageOutcomes.delete(clientMessageId);
      }
    });
    return promise;
  }

  async send(command: Record<string, unknown>): Promise<unknown> {
    if (this.restarting) throw new WebRpcError(RESTARTING_MESSAGE, "session_restarting");
    if (!this.isAlive()) throw new WebRpcError("Session is no longer running", "session_dead");
    this.resetIdleTimer();
    const type = command.type as string;

    if (type === "prompt" || type === "steer" || type === "follow_up" || type === "abort_and_prompt") {
      const imageError = validateAgentImages(command.images);
      if (imageError) throw new Error(imageError);
      // The user is talking to the agent again: a previous Stop no longer holds.
      this.stopLatch = null;
      this.noteMessageTimeZone(command.timeZone);
    }

    const unsupported = UNSUPPORTED_COMMANDS[type];
    if (unsupported) throw new RpcCommandError(type, unsupported, "unsupported");

    // Engines with a restricted RPC vocabulary (pi) must never be sent a
    // command outside it: they answer unknown commands with an ID-LESS error
    // response, which can never settle the pending request — a silent hang.
    // Rejecting here surfaces the honest "unsupported" the UI already
    // tolerates. Commands the wrapper settles locally are exempt.
    const engineCommands = this.engine.rpcUi.commands;
    if (engineCommands && !engineCommands.has(type) && !LOCAL_WRAPPER_COMMANDS.has(type)) {
      throw new RpcCommandError(type, `${type} is not supported by this engine's RPC protocol`, "unsupported");
    }

    switch (type) {
      case "prompt": {
        if (this.bashRunning) {
          throw new Error("Cannot send a prompt while a shell command is running");
        }
        // A new message moves on from an unanswered refusal question: the
        // guard already answered `hold`, so this only retires the card (the
        // declined message stays in the conversation, exactly as "Keep").
        if (this.pendingRefusalDecision) this.clearPendingRefusalDecision(this.pendingRefusalDecision);
        const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
        const clientMessageId = typeof command.clientMessageId === "string" ? command.clientMessageId : undefined;
        if (clientMessageId) {
          this.pruneDeliveryLedger();
          this.pruneClientMessageOutcomes();
          const prior = this.existingDeliveryAck(clientMessageId);
          if (prior && !this.clientMessageOutcomes.has(clientMessageId)) return prior;
        }
        return this.dedupeByClientMessageId(clientMessageId, async () => {
          // Held follow-ups are being handed over (a pause just opened the hold): this one goes out behind them, in the order sent.
          if (this.pausedOnWork) await this.handOverChain;
          // A follow-up sent while a run is live is held here, editable, until
          // the run ends (heldQueue) — as is one sent behind follow-ups still
          // held, so the order Enter was pressed survives. A steer always goes
          // straight to the engine: it is meant to interrupt.
          if (streamingBehavior === "followUp" && clientMessageId && !this.pausedOnWork
            && (this.streaming || this.promptRunning || this.heldQueue.length > 0)) {
            return this.holdMessage(clientMessageId, command);
          }
          this.beginDeliveryRecord(clientMessageId, command, type);
          // Authoritative on the wrapper's OWN isRunning(), never the
          // caller's guess: idle marks promptRunning=true exactly like a
          // plain prompt; already running is a queue omp settles on its own.
          // This decides the reported delivery and the promptRunning flip
          // ONLY — see useAckTimeout below for why it must NOT also gate the
          // ack-timeout/recycle safety net.
          const startingFresh = !streamingBehavior || !this.isRunning();
          if (startingFresh) {
            this.promptRunning = true;
            notifyRunningChange();
          }
          // A TRUE plain prompt (no streamingBehavior at all — used only by a
          // brand-new session spawn, where there is definitionally no prior
          // turn) is the only case that may ever be timed out and recycled.
          // isRunning() is NOT reliable enough to gate this for a
          // streamingBehavior send: the wrapper's flags are eventually
          // consistent with the child, and there is a real window between
          // this session's own agent_end and the agent_start of a queued
          // follow-up it auto-continues where isRunning() reads idle while
          // the child is still actually busy. Timing out and recycling in
          // that window would destroy a child mid-turn on nothing more than
          // a stale flag read — after the HTTP route may have already
          // answered 202 for this very send.
          const useAckTimeout = !streamingBehavior;
          const images = toImageContents(command.images);
          // Images lengthen admission (normalization, and a vision description
          // for a text-only model), so their bound is wider: a child about to
          // accept the prompt must not be recycled for being slow to admit it.
          const ackTimeoutMs = images ? IMAGE_PROMPT_ACK_TIMEOUT_MS : PROMPT_ACK_TIMEOUT_MS;
          try {
            const pending = this.sendTrackedCommand<{ agentInvoked?: boolean } | undefined>({
              type: "prompt",
              message: command.message as string,
              ...(images ? { images } : {}),
              ...(streamingBehavior ? { streamingBehavior } : {}),
            }, useAckTimeout ? ackTimeoutMs : undefined);
            // omp 18.3 correlates this prompt's single prompt_result by the
            // RPC id, which is how the ledger settles it without text matching.
            this.attachDeliveryRpcId(clientMessageId, pending.id);
            const ack = await pending.result;
            // A slash command fully consumed by a builtin or extension reports
            // agentInvoked:false in the ack itself; no run and (on omp 18.3)
            // no prompt_result follow, so the message is settled right here.
            if (ack?.agentInvoked === false) {
              this.transitionDelivery(clientMessageId, "delivered");
              if (startingFresh) {
                this.promptRunning = false;
                this.emit({ type: "prompt_result", agentInvoked: false });
                notifyRunningChange();
              }
            } else {
              this.transitionDelivery(clientMessageId, startingFresh ? "started" : "queued");
            }
          } catch (error) {
            if (error instanceof RpcCommandError) {
              this.transitionDelivery(clientMessageId, "failed", error.message);
            }
            if (startingFresh) {
              this.promptRunning = false;
              notifyRunningChange();
            }
            if (useAckTimeout && error instanceof RpcCommandTimeoutError) {
              // The child took the frame but never acked it, so nothing will ever
              // report this run: recycle it exactly like the mcp-list timeout
              // path so the next request spawns a fresh child instead of talking
              // to a wedged one. Unreachable for any streamingBehavior send (no
              // timeout was passed above), so a child is never recycled here for
              // one — idle-looking or genuinely running.
              await this.destroyAndWait("the engine did not acknowledge a new prompt within its bound");
              throw new WebRpcError("The session stopped responding and was reset.", "session_unresponsive");
            }
            throw error;
          }
          if (!clientMessageId) return null;
          // The ledger may already be ahead of this ack (the engine's user
          // message_end can arrive before its response frame): report it.
          const settled = this.deliveryLedger.get(clientMessageId)?.status;
          return {
            delivery: startingFresh ? "started" : "queued",
            clientMessageId,
            ...(settled === "delivered" ? { status: settled } : {}),
          };
        });
      }

      case "steer":
      case "follow_up": {
        const clientMessageId = typeof command.clientMessageId === "string" ? command.clientMessageId : undefined;
        if (clientMessageId) {
          this.pruneDeliveryLedger();
          this.pruneClientMessageOutcomes();
          const prior = this.existingDeliveryAck(clientMessageId);
          if (prior && !this.clientMessageOutcomes.has(clientMessageId)) return prior;
        }
        return this.dedupeByClientMessageId(clientMessageId, async () => {
          const wasRunning = this.isRunning();
          this.beginDeliveryRecord(clientMessageId, command, type);
          try {
            const pending = this.sendTrackedCommand<{ agentInvoked?: boolean } | undefined>({
              type,
              message: command.message as string,
              ...(toImageContents(command.images) ? { images: toImageContents(command.images) } : {}),
            });
            this.attachDeliveryRpcId(clientMessageId, pending.id);
            const ack = await pending.result;
            this.transitionDelivery(clientMessageId, ack?.agentInvoked === false
              ? "delivered"
              : wasRunning ? "queued" : "started");
          } catch (error) {
            if (error instanceof RpcCommandError) {
              this.transitionDelivery(clientMessageId, "failed", error.message);
            }
            throw error;
          }
          if (!clientMessageId) return null;
          const settled = this.deliveryLedger.get(clientMessageId)?.status;
          return {
            delivery: wasRunning ? "queued" : "started",
            clientMessageId,
            ...(settled === "delivered" ? { status: settled } : {}),
          };
        });
      }

      case "abort": {
        // Stop means the MAIN agent stops and stays stopped until the user
        // sends again (stopLatch); subagents are never aborted from here.
        // Whatever was still queued — held here or in omp — goes back to the
        // composer instead of running (abortRestoringQueue).
        const requestedAt = Date.now();
        this.stopLatch = { aborting: false };
        this.notifyObservers({ type: "cody_run_stopped" });
        this.clearSteerInterrupt();
        const held = this.takeHeldOnStop();
        let restored: StopRestoreOutcome | null = null;
        try {
          restored = await this.withFinalRunningNotification(() => this.abortRestoringQueue(requestedAt));
        } finally {
          // Even when the abort failed: a message taken out of the hold must come back.
          this.emitQueueReturned(inSendOrder([restored?.messages ?? [], held]), restored?.restore);
        }
        this.settleAfterStop(requestedAt);
        return null;
      }

      case "get_state": {
        const state = await this.coalescedRead<RpcSessionState>("get_state");
        return this.buildWebState(state);
      }

      case "btw": {
        // A side question never touches the running state, the stop latch or
        // the delivery machinery. Only the fields omp defines are forwarded;
        // a missing question becomes "" so omp's own "non-empty question"
        // error answers.
        const frame: { type: "btw"; question: string; recordId?: string } = {
          type: "btw",
          question: typeof command.question === "string" ? command.question : "",
        };
        if (typeof command.recordId === "string" && command.recordId) frame.recordId = command.recordId;
        try {
          return (await this.proc.sendCommand(frame, BTW_ACK_TIMEOUT_MS)) ?? null;
        } catch (error) {
          if (error instanceof RpcCommandTimeoutError) {
            throw new WebRpcError("The engine is busy with another command, so the side question could not start.", "btw_ack_timeout");
          }
          throw error;
        }
      }

      case "set_model": {
        const { provider, modelId } = command as { provider: string; modelId: string };
        const localSelection = validateLocalRoutingModelSelection(this._sessionId, provider, modelId);
        if (!localSelection.allowed) throw new WebRpcError(localSelection.reason, "local_routing_forbidden");
        const targetResolution = resolveLocalModelPromptProfile({ provider, modelId });
        const targetProfile = materializeLocalModelProfile(targetResolution);
        if (this.localProfileNeedsRestart(targetProfile) && this.isRunning()) {
          throw new WebRpcError("Wait for the current provider or tool operation to finish before changing its prompt profile.", "session_busy");
        }
        const model = await this.proc.sendCommand<OmpModel>({ type: "set_model", provider, modelId });
        await this.synchronizeLocalModelProfile(model);
        invalidateModelsCache();
        invalidateSessionListCache();
        return { id: model.id, provider: model.provider };
      }

      case "set_fast_mode": {
        const enabled = command.enabled === true;
        const result = await this.proc.sendCommand<{ enabled?: boolean; active?: boolean }>({ type: "set_fast_mode", enabled });
        this.fastModeEnabled = result?.enabled ?? enabled;
        return { enabled: this.fastModeEnabled, active: result?.active ?? false };
      }

      case "set_slow_mode": {
        // An omp that predates it answers `Unknown command: set_slow_mode`,
        // which the browser reads as "no slow mode here" and hides the switch.
        const enabled = command.enabled === true;
        const result = await this.proc.sendCommand<{ enabled?: boolean }>({ type: "set_slow_mode", enabled });
        return { enabled: result?.enabled ?? enabled };
      }

      case "goal": {
        // omp 18.4.11+: create, inspect, pause, resume or drop the session's
        // goal; the answer is the engine's `{goal, state}`. An omp that
        // predates it answers `Unknown command: goal`, which the browser reads
        // as "no native goals" and falls back to a plain prompt. pi (restricted
        // vocabulary) and the ACP engines refuse it as `unsupported` before
        // anything is sent.
        const requested = validateGoalRequest(command);
        if (!requested.ok) throw new WebRpcError(requested.error, "invalid_goal");
        return await this.proc.sendCommand({ ...requested.request });
      }

      case "fork": {
        // omp's `branch` is pi-web's fork: it creates a branched session file
        // and switches this live process onto it (entryId must be a user
        // message entry, matching the web UI's fork buttons).
        if (this.bashRunning) {
          throw new Error("Cannot fork while a shell command is running");
        }
        const parentSessionId = this._sessionId;
        this.requestedIdentityChanges += 1;
        try {
          const result = await this.proc.sendCommand<{ text: string; cancelled: boolean }>({
            type: "branch",
            entryId: command.entryId as string,
          });
          if (result.cancelled) return { cancelled: true };
          const newSessionId = await this.refreshIdentityAfterSessionChange();
          // A branch keeps its parent resumable, so clone rather than move the
          // frozen Local-only snapshot and account ownership sidecars.
          carrySessionState(parentSessionId, newSessionId);
          return { cancelled: false, newSessionId };
        } finally {
          this.requestedIdentityChanges -= 1;
        }
      }

      case "fork_session": {
        // omp's own `fork` (18.4.11+), unlike `branch` above: it KEEPS the
        // entry it is given — any message, so "Fork from here" on a reply —
        // and the session's artifacts; with no entry it copies the whole chat
        // ("Duplicate chat"). Either way this live process moves onto the new
        // file, so the identity change is handled exactly like a branch's.
        // omp only forks an idle session: a busy one is refused here, and an
        // omp that sees work begin in the meantime answers `session_busy`.
        if (this.isRunning()) throw new WebRpcError(FORK_BUSY_MESSAGE, "session_busy");
        const entryId = typeof command.entryId === "string" && command.entryId ? command.entryId : undefined;
        const parentSessionId = this._sessionId;
        this.requestedIdentityChanges += 1;
        try {
          let result: { cancelled: boolean };
          try {
            result = await this.proc.sendCommand<{ cancelled: boolean }>({ type: "fork", ...(entryId ? { entryId } : {}) });
          } catch (error) {
            if (error instanceof RpcCommandError && error.code === "session_busy") throw new WebRpcError(FORK_BUSY_MESSAGE, "session_busy");
            throw error;
          }
          if (result.cancelled) return { cancelled: true };
          const newSessionId = await this.refreshIdentityAfterSessionChange();
          carrySessionState(parentSessionId, newSessionId);
          return { cancelled: false, newSessionId };
        } finally {
          this.requestedIdentityChanges -= 1;
        }
      }

      case "new_session":
      case "switch_session": {
        this.requestedIdentityChanges += 1;
        try {
          const result = await this.proc.sendCommand<{ cancelled: boolean }>(command as { type: string });
          if (result.cancelled) return result;
          const newSessionId = await this.refreshIdentityAfterSessionChange();
          return { cancelled: false, newSessionId };
        } finally {
          this.requestedIdentityChanges -= 1;
        }
      }

      case "compact": {
        try {
          return await this.withFinalRunningNotification(async () => {
            this.compacting = true;
            notifyRunningChange();
            try {
              const result = await this.proc.sendCommand<CompactionResultLike>({
                type: "compact",
                ...(command.customInstructions ? { customInstructions: command.customInstructions } : {}),
              });
              patchEstimatedTokensAfter(result);
              return result;
            } finally {
              this.compacting = false;
            }
          });
        } finally {
          invalidateSessionListCache();
        }
      }

      case "abort_compaction":
        // No dedicated RPC command; a plain abort cancels the in-flight turn
        // including compaction work.
        await this.withFinalRunningNotification(() => this.proc.sendCommand({ type: "abort" }));
        return null;

      case "set_session_name": {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw new Error("Session name cannot be empty");
        await this.proc.sendCommand({ type: "set_session_name", name });
        this._sessionName = name;
        invalidateSessionListCache();
        return null;
      }

      case "get_session_stats": {
        const stats = await this.proc.sendCommand<Omit<SessionStatsInfo, "sessionName">>({ type: "get_session_stats" });
        return { ...stats, sessionName: displaySessionTitle(this._sessionName) };
      }

      case "get_last_assistant_text": {
        const data = await this.proc.sendCommand<{ text: string | null }>({ type: "get_last_assistant_text" });
        return { text: data.text ?? "" };
      }

      case "get_commands": {
        const data = await this.proc.sendCommand<{ commands: RpcAvailableSlashCommand[] }>({
          type: "get_available_commands",
        });
        return data;
      }

      case "reload": {
        await this.restart();
        return { success: true };
      }

      case "withdraw_queued": {
        const clientMessageId = typeof command.clientMessageId === "string" ? command.clientMessageId : "";
        return this.withdrawQueued(clientMessageId);
      }

      case "steer_now": {
        const clientMessageId = typeof command.clientMessageId === "string" ? command.clientMessageId : "";
        return this.steerNow(clientMessageId);
      }

      case "respond_to_refusal_decision": {
        if (typeof command.decisionId !== "string") {
          throw new WebRpcError("A refusal decision id is required.", "refusal_decision_id_required");
        }
        return this.respondToRefusalDecision(command.decisionId, command.choice, command.remember === true);
      }

      case "extension_ui_response": {
        const { id, ...rest } = command as { id: string; [key: string]: unknown };
        this.forgetPendingUiRequest(id);
        this.proc.sendFrame({ type: "extension_ui_response", id, ...rest });
        return null;
      }

      case "bash": {
        // `!!` runs the command with its output kept out of the model context.
        // omp 18.18.1+ takes `excludeFromContext` on the bash command and says
        // so in its ready frame. Any other child (older omp, pi) would run the
        // command and put output the user meant to keep private into the model
        // context, so it is refused instead of silently ignored.
        const excluded = command.excludeFromContext === true;
        if (excluded && !this.bashExcludeSupported) {
          throw new WebRpcError(bashExcludeMessage(this.engine.label), "bash_exclude_unsupported");
        }
        if (this.isRunning()) {
          throw new Error("Cannot run a shell command while the session is busy");
        }
        this.bashRunning = true;
        notifyRunningChange();
        try {
          return await this.proc.sendCommand<BashResultInfo>({
            type: "bash",
            command: command.command as string,
            ...(excluded ? { excludeFromContext: true } : {}),
          });
        } finally {
          this.bashRunning = false;
          invalidateSessionListCache();
          notifyRunningChange();
        }
      }

      case "set_host_tools": {
        const tools = Array.isArray(command.tools) ? command.tools as Array<{ name?: unknown; [key: string]: unknown }> : [];
        // Extras only: the fixed browser roster is always present and always first, so what a browser sends (or does not send) never reshapes the prompt prefix.
        const extras = tools.filter((t) => typeof t.name === "string" && t.name && !SERVER_HOST_TOOL_NAMES.has(t.name as string) && !isBrowserHostTool(t.name as string));
        this.hostTools = [...BROWSER_HOST_TOOLS.map((tool) => ({ ...tool })), ...extras];
        this.hostToolNames = new Set(this.hostTools.map((t) => t.name as string));
        if (this.engine.rpcUi.hostTools) await this.publishHostTools();
        return null;
      }

      case "host_tool_result": {
        if (typeof command.id === "string") this.pendingHostTools.delete(command.id);
        this.sendHostToolResult(command as RpcFrame);
        return null;
      }

      case "set_host_uri_schemes": {
        const schemes = Array.isArray(command.schemes) ? command.schemes as Array<{ scheme?: unknown; writable?: unknown; [key: string]: unknown }> : [];
        const extras = schemes.filter((entry) => typeof entry.scheme === "string" && entry.scheme && !BROWSER_HOST_URI_SCHEMES.some((own) => own.scheme === entry.scheme));
        this.hostUriSchemeEntries = [...BROWSER_HOST_URI_SCHEMES.map((entry) => ({ ...entry })), ...extras];
        this.hostUriSchemes = new Map(this.hostUriSchemeEntries.map((entry) => [entry.scheme as string, { writable: entry.writable === true }]));
        if (this.engine.rpcUi.hostTools) await this.publishHostUriSchemes();
        return null;
      }

      case "host_uri_result": {
        if (typeof command.id === "string") this.pendingHostUris.delete(command.id);
        this.proc.sendFrame(command as { type: string; [key: string]: unknown });
        return null;
      }

      default: {
        if (PASSTHROUGH_COMMANDS.has(type)) {
          const result: unknown = COALESCED_READS[type] && Object.keys(command).length === 1
            ? await this.coalescedRead(type)
            : await this.proc.sendCommand(command as { type: string });
          if (type === "set_thinking_level") invalidateSessionListCache();
          return result ?? null;
        }
        // The same honest "unsupported" the restricted-vocabulary gate above
        // gives: a command Cody never mapped for this dialect is not a server
        // fault, and the UI already fails soft on the code.
        throw new RpcCommandError(type, `${type} is not supported by this engine's RPC protocol`, "unsupported");
      }
    }
  }

  destroy(reason?: string): void {
    void this.destroyAndWait(reason);
  }

  /** Destroy and resolve only after the omp child has fully exited. Callers
   * that delete the session file afterwards must await this — omp flushes
   * session state on shutdown and would otherwise recreate the file. */
  async destroyAndWait(reason?: string): Promise<void> {
    // Re-entrant calls join the in-flight dispose; without this a new spawn
    // can overlap the old child's shutdown (see startRpcSession).
    if (this.destroyPromise) return this.destroyPromise;
    if (!this._alive) return;
    // A running chat should lose its engine only on purpose, and nothing else
    // records why: the LumaShow engine stopped at 07:07 on 2026-10-09 and no
    // log could say what stopped it. One line per such stop.
    if (this.isRunning()) {
      console.warn(`[rpc-manager] stopping the engine of running chat ${this._sessionId || "(new)"}: ${reason ?? "no reason given"}`);
    }
    this._alive = false;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    clearInterval(this.heldGuard ?? undefined);
    clearTimeout(this.deviceToolsReleaseTimer ?? undefined);
    this.deviceToolsReleaseTimer = null;
    this.heldGuard = null;
    if (this.sessionFileSignalTimer) {
      clearTimeout(this.sessionFileSignalTimer);
      this.sessionFileSignalTimer = null;
    }
    this.planKeeper?.dispose();
    this.toolUpdates.dispose();
    this.deviceWatch?.();
    this.deviceWatch = null;
    this.operationWatch?.();
    this.operationWatch = null;
    this.wirelessWatch?.();
    this.wirelessWatch = null;
    this.cancelWirelessTools();
    this.deviceNotices.dispose();
    this.unsubscribeFrames?.();
    this.clearPendingUiRequests();
    if (this.mcpListWaiter) {
      clearTimeout(this.mcpListWaiter.timer);
      this.mcpListWaiter.reject(new Error("Session was closed while loading MCP servers"));
      this.mcpListWaiter = null;
    }
    const disposed = this.proc.dispose().catch(() => {});
    this.destroyPromise = disposed;
    this.pendingHostTools.clear();
    this.hostToolNames.clear();
    this.pendingHostUris.clear();
    this.hostUriSchemes.clear();
    this.onDestroyCallback?.();
    // After the registry forgot this wrapper, so a stream that reconnects in
    // response reaches a fresh child rather than this one.
    const closeListeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of closeListeners) {
      try { listener(); } catch { /* one stream's cleanup must not stop another's */ }
    }
    notifyRunningChange();
    await disposed;
  }
}

// ============================================================================
// Session registry
// ============================================================================
export interface RunningSessionUpdate {
  ids: string[];
  sessions: Array<{ id: string; awaitingInput: boolean }>;
  refreshSessionList: boolean;
}

/**
 * The registry holds EngineSession, not AgentSessionWrapper: omp's wrapper is
 * one implementation of that interface (structurally — it is never declared
 * `implements`), and a non-omp engine's TurnEngineSession is another. Routes
 * that need omp-only surface (getMcpList) narrow with `instanceof
 * AgentSessionWrapper` or gate on the active engine's capabilities.
 */
declare global {
  var __ompSessions: Map<string, EngineSession> | undefined;
  var __ompStartLocks: Map<string, Promise<{ session: EngineSession; realSessionId: string }>> | undefined;
  var __ompRetiring: Map<string, Promise<void>> | undefined;
  var __ompSessionAliases: Map<string, EngineSession> | undefined;
  var __ompRunningListeners: Set<(update: RunningSessionUpdate) => void> | undefined;
}

function getRegistry(): Map<string, EngineSession> {
  if (!globalThis.__ompSessions) {
    globalThis.__ompSessions = new Map();
    // Every session closed here is closed BECAUSE the process is going away: a
    // run in flight was cut off, not abandoned, so the run journal must keep
    // its entry for the next boot (lib/run-recovery). Marked before any destroy.
    const cleanup = () => {
      markServerShuttingDown();
      globalThis.__ompSessions?.forEach((s) => s.destroy("Cody's server is shutting down"));
    };
    process.once("exit", cleanup);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  }
  return globalThis.__ompSessions;
}

function getLocks(): Map<string, Promise<{ session: EngineSession; realSessionId: string }>> {
  if (!globalThis.__ompStartLocks) globalThis.__ompStartLocks = new Map();
  return globalThis.__ompStartLocks;
}

/**
 * Other ids a LIVE conversation is still asked for under: a resume of file A
 * that opened the newer copy B (omp 18.13.2+ follows the header's
 * `continuationOf` link) leaves every stale reference to A — a bookmark, a
 * scheduled message, a chat message addressed to it — asking for a chat that
 * is already running as B. Consulted by `startRpcSession` only, never by
 * `getRpcSession`: to every route that reads a file the old id still names
 * the frozen original, and only a START must not put a second child on the
 * copy the live one holds.
 */
function getAliases(): Map<string, EngineSession> {
  if (!globalThis.__ompSessionAliases) globalThis.__ompSessionAliases = new Map();
  return globalThis.__ompSessionAliases;
}

/**
 * Children still shutting down, by every session id their wrapper answered to.
 *
 * A wrapper leaves the registry the moment its destroy begins, but its child
 * keeps the session file open until it has actually exited: dispose() closes
 * stdin, waits 5 s, then signals. A start for the same session in that window
 * (the page's event stream reconnects within a second of a close) used to
 * spawn a second child beside the first. omp then moves the second one's
 * writes to a NEW session file, because the first still holds the original —
 * one conversation split in two with an engine running on each. Every start
 * waits here for the old child first.
 */
function getRetiring(): Map<string, Promise<void>> {
  if (!globalThis.__ompRetiring) globalThis.__ompRetiring = new Map();
  return globalThis.__ompRetiring;
}

/** How long a start waits for a retiring child. dispose() escalates to SIGKILL
 *  after 10 s, so a child still not gone well past that cannot be waited out:
 *  the start goes ahead rather than leave the chat unopenable. */
const RETIRING_WAIT_MS = 30_000;

function noteRetiring(ids: Iterable<string>, exited: Promise<void> | null): void {
  if (!exited) return;
  const retiring = getRetiring();
  for (const id of new Set(ids)) {
    if (!id) continue;
    retiring.set(id, exited);
    void exited.finally(() => {
      if (retiring.get(id) === exited) retiring.delete(id);
    });
  }
}

async function waitForRetiringChild(sessionId: string): Promise<void> {
  const exited = getRetiring().get(sessionId);
  if (!exited) return;
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, RETIRING_WAIT_MS);
    timer.unref?.();
  });
  try {
    await Promise.race([exited.catch(() => {}), bound]);
  } finally {
    clearTimeout(timer);
  }
}

export function getRpcSession(sessionId: string): EngineSession | undefined {
  return getRegistry().get(sessionId);
}

/** The live chat whose engine runs in the scratch folder named `key` (a duplicated chat shares its parent's engine, so any match speaks for it). */
export function findRpcSessionByScratch(key: string): EngineSession | undefined {
  for (const session of getRegistry().values()) {
    if (session.scratchDir && path.basename(session.scratchDir) === key) return session;
  }
  return undefined;
}

/** The scratch dirs live engines are running in. Neither the janitor nor a
 *  chat delete may remove one: a duplicated chat continues in its parent's
 *  engine, so the dir outlives the id it was made under. */
export function getLiveScratchDirs(): Set<string> {
  const dirs = new Set<string>();
  for (const session of getRegistry().values()) {
    if (session.scratchDir) dirs.add(session.scratchDir);
  }
  return dirs;
}

/**
 * A chat was deleted and its own engine has stopped: remove its scratch dir.
 * Kept when another chat's engine is still running in it (the copy a
 * "Duplicate chat" made carries on in this chat's engine, and deleting the
 * original must not pull the dir out from under it); the janitor takes it
 * once that engine has been idle long enough. False when nothing was removed.
 */
export async function removeDeletedSessionScratch(sessionId: string): Promise<boolean> {
  const entry = listSessionScratch().find((candidate) => candidate.sessionIds.includes(sessionId));
  if (!entry || getLiveScratchDirs().has(entry.dir)) return false;
  return removeScratchDir(entry.dir);
}

export function getLocalModelProfileApplication(sessionId: string): { provider: string; modelId: string; profileId: PromptProfileId } | undefined {
  const session = getRegistry().get(sessionId);
  return session instanceof AgentSessionWrapper ? session.localModelProfileApplication() : undefined;
}

/** Restart after a routing preference change only if no provider/tool work runs. */
export async function restartSessionForRouting(sessionId: string): Promise<{ restarted: boolean; active: boolean }> {
  const session = getRegistry().get(sessionId);
  if (!(session instanceof AgentSessionWrapper)) return { restarted: false, active: false };
  if (session.isRunning()) return { restarted: false, active: true };
  const restarted = await session.restartForRouting();
  return { restarted, active: !restarted };
}

/** Restart onto changed persisted overlays now if idle, or when the running
 * turn ends — for a change the chat did not ask for itself (an edited preset). */
export async function restartSessionForRoutingWhenIdle(sessionId: string): Promise<{ restarted: boolean; active: boolean }> {
  const session = getRegistry().get(sessionId);
  if (!(session instanceof AgentSessionWrapper)) return { restarted: false, active: false };
  return session.restartForRoutingWhenIdle();
}

/**
 * The zone a session's tools print times in and its agent was last told: that
 * of its newest message. An engine that does not track messages answers with
 * the zone its child runs under, and a session that is not live with its
 * owner's.
 */
export function getSessionTimeZone(sessionId: string): string {
  const session = getRegistry().get(sessionId);
  if (session instanceof AgentSessionWrapper) return session.currentTimeZone();
  return normalizeTimeZone(session?.timeZone) ?? ownerTimeZone(sessionId);
}

const zoneRespawns = new Map<string, Promise<EngineSession>>();

/**
 * Make a live session's child run in `zone` before a message from that zone is
 * delivered. Returns the session to deliver to — the same one, or its
 * replacement.
 *
 * A running process cannot change its `TZ`, so a change needs a new process;
 * it happens only while the session is idle (never mid-turn — the agent is
 * told its shell still reports the old zone until the next idle message) and
 * before the message is handed over, so the message cannot be lost to it.
 *  - omp restarts the same wrapper in place (AgentSessionWrapper.alignTimeZone):
 *    streams, ledger and listeners stay attached.
 *  - An ACP engine has no in-place restart: its idle child is closed and the
 *    session started again from the engine's own stored session, exactly as an
 *    idle timeout followed by the next message does.
 */
export async function alignSessionTimeZone(session: EngineSession, zone: string): Promise<EngineSession> {
  if (session instanceof AgentSessionWrapper) {
    await session.alignTimeZone(zone);
    return session;
  }
  const wanted = normalizeTimeZone(zone);
  if (!wanted || !session.timeZone || session.timeZone === wanted || session.isRunning()) return session;
  const sessionId = session.sessionId;
  const inflight = zoneRespawns.get(sessionId);
  if (inflight) return inflight;
  const respawn = (async () => {
    await session.destroyAndWait();
    const { session: replacement } = await startRpcSession(sessionId, "", session.cwd, undefined, undefined, sessionId, undefined, undefined, undefined, { timeZone: wanted });
    return replacement;
  })().finally(() => zoneRespawns.delete(sessionId));
  zoneRespawns.set(sessionId, respawn);
  return respawn;
}

/**
 * Every live session's phase, keyed by session id — the source both the
 * omp host-tool path and the internal route the ACP bridge posts to read, so
 * a status report says the same thing whichever engine asked for it.
 *
 * An engine that cannot break "running" down (every ACP session) contributes
 * the one fact it has rather than a fabricated breakdown.
 */
export function getLiveSessionPhases(): Map<string, SessionLivePhase> {
  const phases = new Map<string, SessionLivePhase>();
  for (const [registeredId, session] of getRegistry()) {
    const running = session.isRunning();
    phases.set(session.sessionId || registeredId, session.livePhase?.() ?? {
      running,
      streaming: false,
      promptRunning: running,
      bashRunning: false,
      compacting: false,
    });
  }
  return phases;
}

export interface RunningRpcSessionSnapshot {
  ids: string[];
  sessions: Array<{ id: string; awaitingInput: boolean }>;
}

export function getRunningRpcSessionSnapshot(): RunningRpcSessionSnapshot {
  const ids = new Set<string>();
  const sessions = new Map<string, boolean>();
  for (const [sessionId, session] of getRegistry()) {
    const id = session.sessionId || sessionId;
    const running = session.isRunning();
    const awaitingInput = session.hasPendingInput?.() ?? false;
    if (running) ids.add(id);
    if (running || awaitingInput) sessions.set(id, awaitingInput);
  }
  return {
    ids: [...ids],
    sessions: [...sessions].map(([id, awaitingInput]) => ({ id, awaitingInput })).sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export function getRunningRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/** Stop all live omp children after an explicit runtime update. The browser will
 * reconnect sessions on demand and start them with the updated executable. */
export async function restartAllRpcSessions(): Promise<number> {
  // A start registers its session only AFTER the child reports ready, so a
  // registry snapshot taken here misses one that is still booting. That child
  // was launched for the OUTGOING engine: it would finish a moment later, run
  // the whole turn on the old engine's credentials and write the old engine's
  // transcript, while Cody reports the new engine as active — and it would be
  // unreachable from the UI, because the session listing under the new engine
  // never includes it. Settling the in-flight starts first brings them into
  // the registry so the teardown below can actually reach them.
  //
  // allSettled, not all: a start that FAILS is not a reason to abandon the
  // teardown of every session that started fine.
  await Promise.allSettled([...getLocks().values()]);
  const sessions = [...new Set(getRegistry().values())];
  await Promise.all(sessions.map((session) => session.destroyAndWait("the engine was switched, updated or reinstalled")));
  return sessions.length;
}

/** Stop live omp children that are NOT mid-run, so they come back with freshly
 * saved config (model roles, fallback chains) on the next command. Running
 * sessions are left alone — killing an active turn to apply settings would be
 * worse than one turn on the previous config — and they pick the change up
 * when their run ends and the child is next restarted. */
export async function restartIdleRpcSessions(): Promise<{ restarted: number; active: number }> {
  const sessions = [...new Set(getRegistry().values())];
  const idle = sessions.filter((session) => !session.isRunning());
  await Promise.all(idle.map((session) => session.destroyAndWait()));
  return { restarted: idle.length, active: sessions.length - idle.length };
}

// ----------------------------------------------------------------------------
// Running-status broadcaster
//
// Pushes the current set of running session ids to subscribers whenever any
// session's running state may have changed. This lets the sidebar receive live
// updates over SSE instead of polling. Listeners live on globalThis so they
// survive Next.js hot-reload.
// ----------------------------------------------------------------------------

function getRunningListeners(): Set<(update: RunningSessionUpdate) => void> {
  if (!globalThis.__ompRunningListeners) globalThis.__ompRunningListeners = new Set();
  return globalThis.__ompRunningListeners;
}

/** Subscribe to running-session-id changes and session-list refreshes. */
export function subscribeRunningSessions(listener: (update: RunningSessionUpdate) => void): () => void {
  const listeners = getRunningListeners();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

let lastRunningSnapshot = "";

/**
 * Recompute the running-session-id set and, when it changes, broadcast it.
 * A session file may first appear after its id starts running, so callers can
 * force one otherwise-identical update to refresh sidebar session metadata.
 */
export function notifyRunningChange({ refreshSessionList = false }: { refreshSessionList?: boolean } = {}): void {
  const { ids, sessions } = getRunningRpcSessionSnapshot();
  const snapshot = JSON.stringify({ ids: [...ids].sort(), sessions });
  if (snapshot === lastRunningSnapshot && !refreshSessionList) return;
  lastRunningSnapshot = snapshot;
  const update = { ids, sessions, refreshSessionList };
  for (const listener of getRunningListeners()) {
    try { listener(update); } catch { /* ignore listener errors */ }
  }
}

/**
 * Start a live session for a non-omp engine (the adapter supplies the factory).
 * Registration mirrors the omp path exactly — same registry keys, same
 * onDestroy/onIdentityChange bookkeeping — so every consumer of getRpcSession
 * behaves the same whichever engine is active.
 *
 * `scratchKey` is the id the chat's scratch dir is filed under: the id the page
 * knows the chat by, which for a brand-new chat is a temporary key (the engine
 * is then asked to mint its own, `sessionId === ""`).
 */
async function startEngineSession(
  create: (options: EngineSessionOptions) => EngineSession,
  sessionId: string,
  cwd: string,
  timeZone: string,
  scratchKey: string,
): Promise<{ session: EngineSession; realSessionId: string }> {
  const registry = getRegistry();
  const scratchDir = ensureSessionScratch(scratchKey);
  let created: EngineSession;
  try {
    created = create({ sessionId, cwd, timeZone, scratchDir });
    // A new chat's real id is minted by the engine: both lead to one dir.
    noteScratchAlias(scratchKey, created.sessionId);
    created.start();
    await created.waitUntilReady();
  } catch (error) {
    // A new chat that never started has nothing in its scratch worth keeping.
    if (!sessionId) await removeSessionScratch(scratchKey);
    throw error;
  }

  const realSessionId = created.sessionId;
  created.onDestroy(() => {
    if (registry.get(created.sessionId) === created) registry.delete(created.sessionId);
    if (registry.get(realSessionId) === created) registry.delete(realSessionId);
    noteRetiring([created.sessionId, realSessionId], created.destroyPromise);
    notifyRunningChange();
  });
  created.onIdentityChange((oldId, newId) => {
    if (registry.get(oldId) === created) registry.delete(oldId);
    registry.set(newId, created);
    // The ownership row was stamped under the creation-time id; move it or
    // the session becomes "unowned" — visible to every account — as soon as
    // the engine announces its real id (Codex thread ids arrive mid-turn).
    renameSessionOwner(oldId, newId);
    moveSessionItems(oldId, newId);
    aliasDisplaySession(oldId, newId);
    noteScratchAlias(oldId, newId);
  });
  const touchScratch = scratchToucher(scratchKey);
  // A turn-based engine has no frame pipeline calling notifyRunningChange the
  // way handleFrame does for omp, so drive the sidebar's running indicator (and
  // its session-list refresh) off the engine's own turn boundaries.
  created.onEvent((event) => {
    if (event.type === "agent_start" || event.type === "agent_end") {
      touchScratch();
      notifyRunningChange({ refreshSessionList: true });
    } else if (event.type === "permission_request" || event.type === "permission_resolved") {
      notifyRunningChange();
    }
  });
  registry.set(realSessionId, created);
  observeSessionForNotifications(created);
  // An ACP engine's tools are not omp's, so only the supervisor's silence rules judge it, never a tool's own deadline.
  superviseRun(created);
  notifyRunningChange();
  return { session: created, realSessionId };
}

/** The engine each live session was started on, so a request that already holds the session need not resolve it again. */
const engineOfSession = new WeakMap<EngineSession, HarnessAdapter>();
export function getSessionEngine(session: EngineSession): HarnessAdapter | undefined {
  return engineOfSession.get(session);
}

/**
 * Get or create the omp RPC process for the given session.
 * For a new session (`sessionFile === ""`), omp generates its own id.
 * `profileTarget` is applied before its first provider request.
 */
export async function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string,
  toolNames?: string[],
  advisor?: boolean,
  engineSessionId?: string,
  profileTarget?: ModelProfileTarget,
  kind?: "sidebar",
  /** Sidebar only. Its context tools read the workspace and, by default, the
   * main chat session named here, gated by this account's ownership. Passed
   * as an object rather than two more positional arguments: this signature is
   * already eight deep. */
  sidebar?: { contextSessionId?: string | null; user?: UserRecord | null },
  /** The zone the child starts under: that of the message that caused the
   * start. Omitted for a start nobody typed for (a session merely viewed),
   * which uses the session owner's. `restoreModel` is the recovery for a chat
   * whose saved model is gone (`model_unrestorable`): this one spawn resumes
   * with `--model`, and the choice is then written into the session. */
  spawn?: {
    timeZone?: string;
    restoreModel?: { provider: string; modelId: string };
    /** The engine this chat runs on. Omitted: the engine that already owns the
     * chat (`engineForSession`), which for every chat without a per-chat row is
     * the active one. A NEW per-chat chat has no row yet, so it passes it. */
    engine?: HarnessAdapter;
  },
): Promise<{ session: EngineSession; realSessionId: string }> {
  const registry = getRegistry();
  const locks = getLocks();

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) return { session: existing, realSessionId: sessionId };
  // This id used to name a conversation that now runs under a newer copy's id
  // (see getAliases): a start must hand out that child, never open a second
  // one on the copy it already holds.
  const continued = sessionFile ? getAliases().get(sessionId) : undefined;
  if (continued?.isAlive()) return { session: continued, realSessionId: continued.sessionId };
  if (existing?.destroyPromise) await existing.destroyPromise;
  // A child destroyed a moment ago is no longer in the registry but may still
  // hold the session file: wait for it to exit before starting another.
  await waitForRetiringChild(sessionId);
  const current = registry.get(sessionId);
  if (current?.isAlive()) return { session: current, realSessionId: sessionId };

  const inflight = locks.get(sessionId);
  if (inflight) return inflight;

  const harness = spawn?.engine ?? engineForSession(engineSessionId || sessionId);
  const launchedFor = harness.id;
  // omp's own Antigravity provider is never launched into or written to a chat
  // by recovery: a resume whose saved pick is it starts with no model pick.
  const restoreModel = spawn?.restoreModel?.provider === OMP_ANTIGRAVITY_PROVIDER ? undefined : spawn?.restoreModel;
  const createEngineSession = harness.createSession?.bind(harness);

  const starting = (async () => {
    const timeZone = normalizeTimeZone(spawn?.timeZone) ?? ownerTimeZone(createEngineSession ? (engineSessionId || sessionId) : sessionId);
    if (createEngineSession) {
      const started = await startEngineSession(createEngineSession, engineSessionId ?? sessionId, cwd, timeZone, sessionId);
      engineOfSession.set(started.session, harness);
      return started;
    }
    const initialResolution = profileTarget ? resolveLocalModelPromptProfile(profileTarget) : undefined;
    const initialProfile = initialResolution ? materializeLocalModelProfile(initialResolution) : undefined;
    const launchProfile = launchWithSessionOverlays(initialProfile, sessionId);
    const holder: { wrapper?: AgentSessionWrapper; renamed: boolean } = { renamed: false };
    const launch = buildEngineRpcLaunch(harness, { cwd, sessionFile, toolNames, advisor, profile: launchProfile, kind, restoreModel });
    // Main chats only: a sidebar chat has no tools to leave files with. Made
    // once the launch is built, so an engine that is not installed leaves no
    // stray dir behind.
    const scratchKey = kind === "sidebar" ? undefined : sessionId;
    const scratchDir = scratchKey ? ensureSessionScratch(scratchKey) : null;
    const proc = new RpcProcess({
      cwd,
      launch,
      timeZone,
      scratchDir,
      onExit: (exit) => holder.wrapper?.handleProcessExit(exit),
    });
    const created = new AgentSessionWrapper(proc, cwd, {
      rpcUi: harness.rpcUi!,
      label: harness.binaryName,
      initialProfile: launchProfile,
      initialResolution,
      timeZone,
      scratchKey,
      scratchDir,
      relaunch: (file, profile) => buildEngineRpcLaunch(harness, {
        cwd,
        sessionFile: file,
        // Until the rename below moves the temp-key binding onto the real id,
        // a relaunch (synchronizeLocalModelProfile's startup sync, in
        // particular) must keep resolving preset/Local-only overlays by the
        // temp key: the wrapper's own sessionId flips to the real id the
        // moment identity is known (waitUntilReady), well before the rename
        // call below runs, so reading by sessionId here would silently miss
        // a binding that is still filed under the temp key.
        profile: launchWithSessionOverlays(profile, holder.renamed ? (holder.wrapper?.sessionId || sessionId) : sessionId),
        kind,
      }),
      kind,
      // The sidebar's child runs from a bare cwd, so its context tools need
      // the real workspace separately, plus the main session `read_session`
      // defaults to and the account whose sessions it may read.
      ...(kind === "sidebar" ? { contextCwd: cwd, contextSessionId: sidebar?.contextSessionId ?? null, user: sidebar?.user ?? null } : {}),
    });
    holder.wrapper = created;
    created.start();
    try {
      await created.waitUntilReady();
      // `--model` only chooses the model for this process: omp writes no
      // model_change for it, so the next restart (an idle child, a settings
      // change) would hit the same missing model. set_model records it in the
      // session, after which every later spawn resumes normally.
      if (restoreModel && sessionFile) {
        await created.send({ type: "set_model", provider: restoreModel.provider, modelId: restoreModel.modelId });
      }
      if (!profileTarget) await created.synchronizeLocalModelProfile();
    } catch (error) {
      // Await the child's full exit before the `finally` releases the startup
      // lock: a fire-and-forget destroy() would let a retry spawn a second
      // OMP child while the failed one is still flushing/exiting, and
      // concurrent resume/delete/archive paths could race that old child.
      await created.destroyAndWait();
      // A new chat that never started has nothing in its scratch worth
      // keeping; a resumed one keeps everything it had.
      if (!sessionFile) await removeSessionScratch(sessionId);
      if (error instanceof ModelUnrestorableError) {
        throw new WebRpcError(
          `This chat used ${error.provider}/${error.modelId}, which is no longer available.`,
          "model_unrestorable",
          { provider: error.provider, modelId: error.modelId },
        );
      }
      throw error;
    }

    // The engine can be switched while this child was booting. Registering it
    // now would file a child of the PREVIOUS engine under the current one,
    // which is the same leak the fence in restartAllRpcSessions closes from
    // the other side — kept here too because this is the only check that
    // holds for a start which finishes after that teardown has run.
    if (getHarness().id !== launchedFor) {
      await created.destroyAndWait();
      if (!sessionFile) await removeSessionScratch(sessionId);
      throw new WebRpcError(
        `The ${launchedFor} engine was switched away while this session was starting.`,
        "engine_changed",
      );
    }

    const realSessionId = created.sessionId;
    if (sessionId !== realSessionId) {
      if (sessionFile) {
        // A RESUME that opened another file: omp 18.13.2+ follows a file's
        // `continuationOf` link to the newest copy of its conversation, and
        // that copy has an id of its own. Unlike a new chat's temporary key the
        // id asked for names a real file that stays (a bookmark, a scheduled
        // message or an open tab may ask for it again), so what is filed under
        // it is carried across, never renamed, and `getAliases` makes a later
        // start for it find this child instead of opening a second one.
        const live = registry.get(realSessionId);
        if (live?.isAlive() && live !== created) {
          // The newest copy already runs under its own id and this was a stale
          // reference to it: that child IS the conversation. The one just
          // started would only fight it for the file, so it goes.
          await created.destroyAndWait();
          carryConversation(sessionId, realSessionId);
          getAliases().set(sessionId, live);
          return { session: live, realSessionId };
        }
        carryConversation(sessionId, realSessionId);
        getAliases().set(sessionId, created);
      } else {
        // New OMP sessions receive their durable id only after launch. This is a
        // rename, unlike a fork: the temporary id has no resumable parent.
        renameSessionOwner(sessionId, realSessionId);
        renameSessionLocalRouting(sessionId, realSessionId);
        renameSessionPreset(sessionId, realSessionId);
        renameSessionToolsets(sessionId, realSessionId);
        aliasDisplaySession(sessionId, realSessionId);
        noteScratchAlias(sessionId, realSessionId);
      }
    }
    holder.renamed = true;
    created.onDestroy(() => {
      // Every key this child was filed under, whatever the id moved through.
      for (const [key, session] of registry) if (session === created) registry.delete(key);
      const aliases = getAliases();
      for (const [key, session] of aliases) if (session === created) aliases.delete(key);
      noteRetiring([created.sessionId, realSessionId, sessionId], created.destroyPromise);
    });
    created.onIdentityChange((oldId, newId) => {
      if (registry.get(oldId) === created) registry.delete(oldId);
      registry.set(newId, created);
      noteScratchAlias(oldId, newId);
    });
    registry.set(realSessionId, created);
    engineOfSession.set(created, harness);
    observeSessionForNotifications(created, { kind });
    // Only omp's tool deadlines are known (lib/run-recovery/judge.ts); another engine's tools of the same name are not held to them.
    superviseRun(created, { kind, judgesTools: harness.id === "omp" });
    // Only omp writes the transcripts the burn guard reads (lib/run-recovery/burn-trail.ts).
    if (harness.id === "omp") watchForTokenBurn(created, { kind });
    return { session: created, realSessionId };
  })().finally(() => locks.delete(sessionId));

  locks.set(sessionId, starting);
  return starting;
}
