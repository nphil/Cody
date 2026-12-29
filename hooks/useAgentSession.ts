"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useReducer, type SetStateAction } from "react";
import type {
  AgentMessage,
  CustomMessage,
  ExtensionStatusItem,
  ExtensionUiRequest,
  ExtensionWidgetItem,
  SessionInfo,
  SessionTreeNode,
  SteerNowResult,
} from "@/lib/types";
import { normalizeToolCalls } from "@/lib/normalize";
import { BROWSER_HOST_TOOLS, BROWSER_HOST_URI_SCHEMES } from "@/lib/browser-host-tools";
import { foldSystemReminder } from "@/lib/system-reminder";
import { appendBackgroundMessage, isInternalBackgroundMessage, isToolMountNotice } from "@/lib/message-display";
import {
  readPermissionRequest,
  readPermissionRequests,
  type AgentPermissionRequest,
} from "@/lib/permission-request";
import type { RefusalDecision } from "@/lib/pending-input";
import type { ExtensionDialogRequest, ExtensionDialogResponse, PendingInput, PendingInputResponse, RewoundDraft } from "@/lib/pending-input";
import { askCallPending, createAskWalkTracker, dialogBelongsToAsk, isAskToolCall } from "@/lib/ask-walk";
import { extractLoopbackUrls, normalizePreviewUrl } from "@/lib/preview-url";
import { derivePersistedContextUsage, readLiveContextUsage, unknownContextUsage, type ContextUsageValue } from "@/lib/context-usage";
import { createTrailingRunner } from "@/lib/trailing-run";
import { watchSessionRun } from "@/lib/session-run-watch";
import { ReadOrder } from "@/lib/read-order";
import type { ThinkingModelMeta } from "@/lib/thinking-levels";
import { AgentCommandError, answerApproval, getPromptDeliveryLedger, recoverSessionModel, sendAgentCommand, sendPromptDelivery, type PromptDeliveryResponse } from "@/lib/agent-client";
import { deviceTimeZoneField } from "@/lib/device-time-zone";
import { getSubmitDuringRunBehavior } from "@/lib/composer-prefs";
import {
  applyOutcome,
  applyServerDelivery,
  beginAttempt,
  blockWaiting,
  holdUnproven,
  classifyDeliveryOutcome,
  type DeliveryOutcome,
  createClientMessageId,
  createOutboxEntry,
  idsNeedingResumeCheck,
  mutatePersistedOutbox,
  persistOutbox,
  readPersistedOutbox,
  reconcileTranscriptDeliveries,
  restoreForEdit,
  retryEntry,
  releaseBlocked,
  reviveForResume,
  type OutboxEntry,
  type OutboxImage,
  type ServerDeliveryStatus,
} from "@/lib/outbox";
import { clearDraft, getDraft, setDraft } from "@/lib/draft-store";
import { engineSupports } from "@/lib/engine-capabilities";
import { currentLocale, translate } from "@/lib/i18n";
import { formatResetTime } from "@/lib/format";
import { deriveSlowModeState, describeUsageLimit, readUsageLimit, sameUsageLimit, usageLimitStageToAnnounce, type SlowModeState } from "@/lib/slow-mode-state";
import { describeEngineError, errorDedupeKey, readCostGateAmounts, type ErrorKind } from "@/lib/error-text";
import { shelfItemFor } from "@/lib/devices/operation-notices";
import { engineCrashRow, readEngineCrashNotice } from "@/lib/engine-crash";
import { useDeviceTrustRequests } from "@/hooks/useDeviceTrustRequests";
import { addApproval, liveApprovals, readApprovalCard, removeApproval, type ApprovalCard } from "@/lib/approvals/card";
import { useSideQuestions, type SideQuestions } from "@/hooks/useSideQuestions";
import { thinkingLevelLabel } from "@/lib/thinking-level-labels";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { usePageWake } from "@/hooks/usePageWake";
import { createMessageUpdateCoalescer, type MessageUpdateCoalescer } from "@/lib/message-update-coalescer";
import { holdsMessage, messageReplayKey, withDeliveredTail } from "@/lib/attach-replay";
import {
  evaluateStreamHealth,
  reconnectDelayMs,
  shouldClearLostTurn,
  shouldGiveUpReconnecting,
  turnWasLost,
} from "@/lib/stream-recovery";
import { viewerResult, viewerResultsOfLastTurn, type ViewerResult } from "@/lib/app-panel-autoopen";
import { getToolNamesForPreset, type ToolPreset } from "@/lib/tool-presets";
import { getPreferredToolPreset, subscribeToPreferredToolPreset } from "@/lib/tool-preset-preference";
import {
  advanceSmartModelForAutomaticChange,
  clearSmartModelAfterManualSelection,
  clearSmartModelAfterThinkingLevelChange,
  parseSmartModelProvenance,
  resolveSmartModel,
  smartModelForSession,
  type SmartModelProvenance,
  type ThinkingLevelChangeSource,
} from "@/hooks/session-model-provenance";
import {
  agentSwitchNotice,
  agentSwitchSettledByLevel,
  agentSwitchSettledByModel,
  readAgentModelSwitch,
  type AgentModelSwitch,
} from "@/hooks/agent-model-switch";
import { newSessionSpawnPlan } from "@/hooks/session-preset-state";
import { engineFlagFor, getSessionEngineFacts, isInteractiveOnlyChat, noteNewChatEngine, noteSessionEngine, useSessionEngine } from "@/hooks/useSessionEngine";
import { consumeSwitch, getPendingSwitch, settleSwitch } from "@/hooks/useThreadSwitch";
import { engineIdOfProvider } from "@/lib/engine-capabilities";
import {
  classifyFallbackReason,
  fallbackAttributionForRole,
  fallbackAttributionForSubagent,
  isFastModeUnavailableError,
  modelAfterUsageRecovery,
  pendingModelSwitchApplied,
  queueModelSwitch,
  releaseModelSwitchAtBoundary,
  sameSessionControlScope,
  sessionControlScope,
  resolveThinkingSelector,
  usagePreflightReason,
  type FallbackReasonKind,
  type ModelFallbackAttribution,
  type ModelFallbackJob,
  type PendingModelSwitch,
  type ScopedModel,
} from "@/hooks/session-control-scope";
import { NO_HELD_PROMPT_CAPABILITIES, SESSION_PROMPT_IMAGE, SESSION_PROMPT_STEERING, adoptPromptCapabilityBits, promptCapabilityBitsFor, sessionPromptCapabilityBits, type HeldPromptCapabilities } from "@/hooks/session-prompt-capabilities";
import { PLAN_LIMIT_NOTICE_HOLD_MS, PLAN_LIMIT_RETRY_BANNER_HOLD_MS, creditsNoticeKind, modelSelector, shouldHoldPlanLimitNotice, shouldHoldRetryBanner } from "@/hooks/claude-credits-notices";
import {
  ACTIONABLE_NOTICE_VISIBLE_MS,
  credentialProviderName,
  missingApiKeyProvider,
  missingCredentialProvider,
  noticeCtaForDedupeKey,
  savedResetDedupeKey,
  savedResetEligibleProvider,
  signedOutDedupeKey,
} from "@/hooks/credential-notices";
import { isClaudeCreditsSelector } from "@/lib/claude-credits";
import { toast } from "@/components/ui/toast";
import { forkChatWithFeedback } from "@/hooks/useForkChat";
import { compactionRewroteContext, compactionStatusReducer, type CompactionStatus } from "@/lib/compaction-status";
import { expandWebSlashCommand } from "@/lib/web-slash-commands";
import { createActiveGoal, parseActiveGoal, type ActiveGoal, type ActivePlan } from "@/lib/web-mode-state";
import { adoptGoal, goalErrorKey, parseGoalCommand, parseGoalModeState, readGoalUpdate, type GoalModeState, type GoalView } from "@/lib/goal-state";
import type { HostToolDefinition, HostUriSchemeDefinition, PlanOverlay, RpcAvailableSlashCommand, SessionStatsInfo, TodoPhase, UsageLimitState } from "@/lib/pi-types";
import { asCount, asNumber, asString, isRecord } from "@/lib/type-guards";
import { LiveToolOutputStore, partialResultText, tailLines } from "@/lib/live-tool-output";
import { addUsageTotals, aggregateMessageUsage, countEditRejections, emptyUsageTotals, usageTokenTotal, type UsageTotals } from "@/lib/session-usage";
import { SESSION_STORAGE_PREFIXES } from "@/lib/storage-keys";
import { getCachedSessionData, setCachedSessionData, type CachedSessionData } from "@/lib/session-transcript-cache";
import {
  appendPage,
  emptyWindow,
  enforceWindow,
  isDetached,
  mergeTail,
  liveOnlyUnderPressure,
  prependPage,
  windowFromContext,
  type HistoryWindow,
  type WindowContext,
} from "@/lib/chat-history-window";
import { captureTranscriptAnchor, restoreTranscriptAnchor, type TranscriptAnchor } from "@/lib/transcript-anchor";
import { readLateJobs, type LateJobView } from "@/lib/workers/late-jobs";
import {
  activityFromProgressChange,
  isUnsupportedCommandError,
  parseSubagentLifecycle,
  parseSubagentProgress,
  parseSubagentSnapshot,
  withModelHandoff,
  type SubagentActivityEvent,
  type SubagentInfo,
  type SubagentSnapshotLike,
} from "@/lib/subagent-types";

// SubagentInfo lives in lib/subagent-types (shared with the server-side
// history module); keep the export path stable for components.
export type { SubagentInfo } from "@/lib/subagent-types";

/** One server transcript answer: the tail window (or, on a legacy full response, every message). One type with the cache so a cached and a fresh page cannot drift. */
export type SessionData = CachedSessionData;

/** Pacing of the live-only backlog's tail re-read (thresholds: `liveOnlyUnderPressure`). */
const LIVE_ONLY_REHYDRATE_MIN_GAP_MS = 2_000;
const LIVE_ONLY_REHYDRATE_BACKOFF_MS = 15_000;
/** The context fill is a cached answer on the server; a read longer than this is a dead socket. */
const CONTEXT_READ_TIMEOUT_MS = 20_000;

const NO_MESSAGES: AgentMessage[] = [];
const NO_ENTRY_IDS: string[] = [];

/**
 * The session record the hook keeps beside the window (model, file, stats,
 * tree) WITHOUT the response's messages: the window is the one bounded copy of
 * the transcript, so a page the window later trims or replaces is not kept
 * alive here.
 */
function withoutTranscript(data: SessionData): SessionData {
  return { ...data, context: { ...data.context, messages: NO_MESSAGES, entryIds: NO_ENTRY_IDS } };
}

/** What the reader is doing: following the live end, or reading the message at `index` (null: not yet known). */
interface ReaderProbe {
  following: boolean;
  index: number | null;
}

export type HistoryLoadStatus = "idle" | "loading" | "error";

/**
 * Keep the window within its caps. A reader whose position is not known yet
 * (not following, no anchor captured) is never trimmed under: only the
 * detached-window invariant applies. `shiftReader` is how far the window's
 * head just moved under the reader (a page prepended before their anchor was
 * re-captured).
 */
function settleHistoryWindow(window: HistoryWindow, reader: ReaderProbe, shiftReader = 0): HistoryWindow {
  if (reader.following) return enforceWindow(window, null);
  if (reader.index === null) return enforceWindow(window, null, { maxMessages: Infinity, maxBytes: Infinity });
  return enforceWindow(window, reader.index + shiftReader);
}

interface StreamingState {
  isStreaming: boolean;
  streamingMessage: Partial<AgentMessage> | null;
}

type StreamAction =
  | { type: "start" }
  | { type: "update"; message: Partial<AgentMessage> }
  | { type: "end" }
  | { type: "reset" };

function streamReducer(state: StreamingState, action: StreamAction): StreamingState {
  switch (action.type) {
    case "start":
      return { isStreaming: true, streamingMessage: null };
    case "update":
      return { isStreaming: true, streamingMessage: action.message };
    case "end":
    case "reset":
      return { isStreaming: false, streamingMessage: null };
    default:
      return state;
  }
}

interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

const SUBAGENT_ACTIVITY_BUFFER_MAX = 50;

/** The roster after a main run ends: only children still working. Returns
 *  the same array when nothing changes, so React skips the rerender. */
function keepRunningSubagents(roster: SubagentInfo[]): SubagentInfo[] {
  const running = roster.filter((subagent) => subagent.status === "started");
  return running.length === roster.length ? roster : running;
}

// Distinct subagent ids retained in the activity/version maps. Each per-id
// array is already capped, but a long turn can spawn unbounded ids (repeated
// or recursive task calls) — the OUTER maps must be bounded too.
const SUBAGENT_ACTIVITY_MAX_IDS = 64;

/** Keep only the most recently inserted entries of an id-keyed map. */
function pruneSubagentIdMap<T>(map: Record<string, T>): Record<string, T> {
  const keys = Object.keys(map);
  if (keys.length <= SUBAGENT_ACTIVITY_MAX_IDS) return map;
  const next = { ...map };
  let over = keys.length - SUBAGENT_ACTIVITY_MAX_IDS;
  // JS orders integer-like keys (e.g. a digits-only subagent id "12345")
  // numerically before string keys, so insertion order only holds for the
  // non-integer keys. Evict those oldest-first; integer-like keys — whose
  // relative age is unknowable from a plain object — are evicted last so an
  // actively-updated digits-only id is never wrongly pruned.
  const ordered = keys.filter((key) => !/^(?:0|[1-9]\d*)$/.test(key));
  for (const key of ordered) {
    if (over <= 0) break;
    delete next[key];
    over -= 1;
  }
  if (over > 0) {
    for (const key of keys) {
      if (over <= 0) break;
      if (next[key] === undefined) continue;
      delete next[key];
      over -= 1;
    }
  }
  return next;
}


interface LastAssistantTextResponse {
  text?: string;
}

// Shape of lib/rpc-manager's WebSessionState as seen over HTTP.
type AgentStateResponse = {
  // Raw get_state passthrough: the resolved model omp is actually running.
  model?: { provider: string; id: string; name?: string; reasoning?: boolean; thinking?: { efforts?: string[]; unverified?: boolean } };
  contextUsage?: ContextUsageValue | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  // omp 19.1+: the chosen selector (Auto, or the level) and the model's ladder.
  configuredThinkingLevel?: string;
  thinkingLevels?: string[];
  // ACP: a level picked during a turn that the agent takes when the turn ends.
  pendingThinkingLevel?: string;
  fastModeEnabled?: boolean;
  fastModeActive?: boolean;
  slowModeSupported?: boolean;
  slowModeEnabled?: boolean;
  slowModeScope?: "session" | "global";
  usageLimit?: UsageLimitState;
  autoRetryEnabled?: boolean;
  interruptMode?: "immediate" | "wait";
  autoCompactionEnabled?: boolean;
  steeringMode?: "all" | "one-at-a-time";
  followUpMode?: "all" | "one-at-a-time";
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  extensionStatuses?: ExtensionStatusItem[];
  pendingRefusalDecision?: RefusalDecision | null;
  extensionWidgets?: ExtensionWidgetItem[];
  // Approvals the engine is blocked on right now. Carried in state, not only
  // in the event stream, so a reloaded tab finds the request whose event it
  // was not connected for — without this, a blocked turn looks hung forever.
  // Only ACP engines report it; every other engine leaves it undefined, and
  // undefined must never be read as "nothing is pending".
  pendingPermissions?: unknown;
  // Questions the engine is blocked on (ACP `elicitation/create`, drawn as form cards). Same rules as pendingPermissions.
  pendingUiRequests?: unknown;
  // omp only reports a count; the queued texts are tracked client-side.
  queuedMessageCount?: number;
  todoPhases?: TodoPhase[];
  // Plan-keeper overlay (subtasks + which top-level contents the keeper
  // auto-completed) for the session's in-progress task. Cody's own
  // buildWebState addition, not an omp-reported field; absent/null means no
  // keeper data exists yet for this session.
  planOverlay?: PlanOverlay | null;
  // The engine's own goal (omp 18.4.11+): the KEY is the capability, so a state
  // without it (older omp, pi, ACP) says nothing about goals. `goalAgeMs` is how
  // long the engine had been waiting to count the goal's time.
  goal?: unknown;
  goalAgeMs?: number;
  // The engine's OWN model catalog, for engines that carry model selection as
  // per-SESSION state instead of a sessionless registry (every ACP engine:
  // the list an agent publishes depends on the account the session opened
  // with). /api/models answers `catalogSource: "session"` for those and hands
  // back an empty list rather than the neighbouring engine's catalog; these
  // two fields are where the real list lives. `modelSelectable` is decided per
  // SESSION, never per engine — an agent that published no selector reports
  // false and the picker stays hidden.
  availableModels?: { provider?: unknown; id?: unknown; name?: unknown }[];
  modelSelectable?: boolean;
  // The session modes an ACP agent published at session/new — its own
  // permission posture (Claude: Manual / Accept edits / Plan / Auto).
  // Never sent by an rpc-dialect engine,
  // and absent means "no picker" — there is no global fallback to consult.
  availableModes?: { id?: unknown; name?: unknown; description?: unknown }[];
  currentModeId?: string | null;
  // ACP's _session/steering extension reports false when a feature is absent.
  imageSupported?: boolean;
  steeringSupported?: boolean;
};

/** What the server answers about a session's engine: whether one is alive and, when it could be read, its snapshot. */
type LiveAgentState = { running: boolean; state?: AgentStateResponse; stale?: boolean };

type RestoredRefusalDraft = {
  decisionId: string;
  text: string;
  images: { data: string; mimeType: string; name?: string }[];
};

function readRefusalDecision(value: unknown): RefusalDecision | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.fromModel !== "string"
    || (value.toModel !== null && typeof value.toModel !== "string")
    || typeof value.canContinue !== "boolean" || typeof value.createdAt !== "number") return null;
  return {
    id: value.id,
    fromModel: value.fromModel,
    toModel: value.toModel,
    canContinue: value.canContinue,
    createdAt: value.createdAt,
  };
}

function readRestoredRefusalDraft(value: unknown): RestoredRefusalDraft | null {
  if (!isRecord(value) || typeof value.decisionId !== "string" || typeof value.text !== "string"
    || !Array.isArray(value.images)) return null;
  const images: RestoredRefusalDraft["images"] = [];
  for (const image of value.images) {
    if (!isRecord(image) || typeof image.data !== "string" || typeof image.mimeType !== "string") return null;
    images.push({ data: image.data, mimeType: image.mimeType, ...(typeof image.name === "string" ? { name: image.name } : {}) });
  }
  return { decisionId: value.decisionId, text: value.text, images };
}

/** Images of a message the server handed back (withdrawn or returned by Stop),
 *  in the wire shape it was sent with; anything malformed is dropped. */
function readReturnedImages(value: unknown): OutboxImage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((image): OutboxImage[] => (
    isRecord(image) && typeof image.data === "string" && typeof image.mimeType === "string"
      ? [{ data: image.data, mimeType: image.mimeType, ...(typeof image.name === "string" ? { name: image.name } : {}) }]
      : []
  ));
}

/** Read a session-scoped catalog off get_state, dropping anything malformed
 * rather than rendering a row that cannot be selected. */
function readSessionModels(state: AgentStateResponse | null | undefined): ModelEntry[] {
  if (!state || !Array.isArray(state.availableModels)) return [];
  return state.availableModels.flatMap((entry) => {
    const provider = typeof entry?.provider === "string" ? entry.provider : "";
    const id = typeof entry?.id === "string" ? entry.id : "";
    if (!provider || !id) return [];
    const name = typeof entry?.name === "string" && entry.name ? entry.name : id;
    return [{ provider, id, name }];
  });
}

export type SessionModeOption = { id: string; name: string; description?: string };
const NO_MODES: SessionModeOption[] = [];

/** Read the session's mode list off get_state, dropping anything malformed
 * rather than rendering a row that cannot be selected. */
function readSessionModes(state: AgentStateResponse | null | undefined): SessionModeOption[] {
  if (!state || !Array.isArray(state.availableModes)) return NO_MODES;
  return state.availableModes.flatMap((entry) => {
    const id = typeof entry?.id === "string" ? entry.id : "";
    if (!id) return [];
    const name = typeof entry?.name === "string" && entry.name ? entry.name : id;
    const description = typeof entry?.description === "string" && entry.description ? entry.description : undefined;
    return [description ? { id, name, description } : { id, name }];
  });
}

function readPlanOverlaySubtask(value: unknown): { content: string; status: "pending" | "completed" } | null {
  if (!isRecord(value)) return null;
  const content = asString(value.content);
  const status = value.status;
  if (!content || (status !== "pending" && status !== "completed")) return null;
  return { content, status };
}

/** Defensively copy a plan-keeper overlay off get_state or a
 * `plan_overlay_update` frame, dropping anything malformed rather than
 * rendering a subtask list or auto-mark that cannot be trusted. A record
 * that fails to parse at all returns null (caller keeps the previous
 * overlay); a well-formed-but-empty one still returns a real value, so a
 * keeper clearing its last subtasks actually clears the UI. */
function readPlanOverlay(value: unknown): PlanOverlay | null {
  if (!isRecord(value)) return null;
  const subtasks: PlanOverlay["subtasks"] = {};
  if (isRecord(value.subtasks)) {
    for (const [parent, list] of Object.entries(value.subtasks)) {
      if (!Array.isArray(list)) continue;
      const items = list.flatMap((item) => readPlanOverlaySubtask(item) ?? []);
      if (items.length > 0) subtasks[parent] = items;
    }
  }
  const autoCompleted = Array.isArray(value.autoCompleted)
    ? value.autoCompleted.filter((entry): entry is string => typeof entry === "string")
    : [];
  const labels: PlanOverlay["labels"] = {};
  if (isRecord(value.labels)) {
    for (const [content, label] of Object.entries(value.labels)) {
      if (typeof label === "string" && label.trim()) labels[content] = label;
    }
  }
  const folds: PlanOverlay["folds"] = {};
  if (isRecord(value.folds)) {
    for (const [key, fold] of Object.entries(value.folds)) {
      const count = isRecord(fold) ? asNumber(fold.count) : undefined;
      if (isRecord(fold) && typeof fold.summary === "string" && fold.summary.trim() && count !== undefined) folds[key] = { summary: fold.summary, count };
    }
  }
  return { subtasks, autoCompleted, labels, folds, updatedAt: asNumber(value.updatedAt) ?? 0 };
}

export type SessionPromptCapabilities = { imageSupported: boolean };




const SMART_MODEL_STORAGE_PREFIX = SESSION_STORAGE_PREFIXES.smartModel;

function readPersistedSmartModel(sessionId: string): SmartModelProvenance | null {
  try {
    const raw = sessionStorage.getItem(SMART_MODEL_STORAGE_PREFIX + sessionId);
    return raw ? parseSmartModelProvenance(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

function persistSmartModel(provenance: SmartModelProvenance): void {
  try {
    sessionStorage.setItem(SMART_MODEL_STORAGE_PREFIX + provenance.forSession, JSON.stringify(provenance));
  } catch {
    // Best-effort only (quota exceeded, private mode, SSR).
  }
}

function clearPersistedSmartModel(sessionId: string | null): void {
  if (!sessionId) return;
  try {
    sessionStorage.removeItem(SMART_MODEL_STORAGE_PREFIX + sessionId);
  } catch {
    // ignore storage errors
  }
}

/**
 * A session the engine moved to a new file is the same conversation under a new
 * id, so what this tab keeps per session id moves with it: sends not yet
 * confirmed (a row left under the frozen original would be resumed against a
 * session that no longer runs), the Smart pick, the active goal and the unsent
 * composer draft. Moved rather than copied for the same reason.
 */
function carrySessionClientState(fromId: string, toId: string): void {
  const unsent = readPersistedOutbox(fromId);
  if (unsent.length > 0) {
    mutatePersistedOutbox(toId, (current) => [...unsent.map((entry) => ({ ...entry, sessionId: toId })), ...current]);
    persistOutbox(fromId, []);
  }
  const smart = readPersistedSmartModel(fromId);
  if (smart) {
    persistSmartModel({ ...smart, forSession: toId });
    clearPersistedSmartModel(fromId);
  }
  const draft = getDraft(fromId);
  if (draft) {
    setDraft(toId, draft);
    clearDraft(fromId);
  }
  try {
    const goal = sessionStorage.getItem(`${SESSION_STORAGE_PREFIXES.goal}${fromId}`);
    if (goal !== null) {
      sessionStorage.setItem(`${SESSION_STORAGE_PREFIXES.goal}${toId}`, goal);
      sessionStorage.removeItem(`${SESSION_STORAGE_PREFIXES.goal}${fromId}`);
    }
  } catch {
    // Best-effort only (quota exceeded, private mode, SSR).
  }
}

/** Narrow the live state's model (OmpModel: id-based) to the composer's shape; `engineLevels` is omp 19.1+'s `get_state.thinkingLevels` for that model. */
function toThinkingModelMeta(model: { provider?: string; id?: string; name?: string; reasoning?: boolean; thinking?: ThinkingModelMeta["thinking"] } | null | undefined, engineLevels?: string[]): ThinkingModelMeta | null {
  if (!model?.provider || !model.id) return null;
  return { provider: model.provider, modelId: model.id, name: model.name, reasoning: model.reasoning, thinking: model.thinking, ...(engineLevels ? { engineLevels } : {}) };
}

type ExtensionUiDialogRequest = ExtensionDialogRequest;
type ExtensionUiCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;
// omp's rpc-ui frames add open_url (OAuth) and cancel on top of lib/types' union.
// omp 18.4 adds `ask` (after set_ask_dialog), omp 19.1 `form` (its ask as one HTML form) — carried inside ExtensionDialogRequest.
type IncomingExtensionUiRequest =
  | ExtensionUiRequest
  | Extract<ExtensionDialogRequest, { method: "ask" | "form" }>
  | { type: "extension_ui_request"; id: string; method: "open_url"; url: string; launchUrl?: string; instructions?: string }
  | { type: "extension_ui_request"; id: string; method: "cancel"; targetId: string };
/** How long a ticked `ask` step waits for omp's next question before the dialog is dropped as finished. */
const ASK_WALK_SETTLE_MS = 5000;
export type NoticeType = "info" | "success" | "warning" | "error";

export type NoticeItem = {
  id: string;
  message: string;
  type: NoticeType;
  exiting?: boolean;
  /** Set when this notice was produced by {@link engineErrorNotice}/
   * {@link noticeFromCaughtError}: a normalized key so a repeat of the same
   * underlying error bumps this notice's `count` instead of piling up a new
   * one, and its errorKind so a refusal can render its own icon/tone. */
  dedupeKey?: string;
  errorKind?: ErrorKind;
  /** How many times this same (deduped) notice has fired since it last
   * appeared. Starts undefined/1; NoticeShelf shows "×2" once it climbs. */
  count?: number;
};

export type NoticeState = {
  visible: NoticeItem[];
  pending: NoticeItem[];
};

export type NoticeAction =
  | { type: "add"; notice: NoticeItem }
  | { type: "mark_oldest_exiting" }
  | { type: "remove"; id: string };

/** The status line of a running tool moves at most this often (it crossfades on each change). */
const STATUS_TEXT_MIN_INTERVAL_MS = 2_000;

/** A tool call the engine is executing right now. `startedAt` feeds the
 * elapsed indicator once a tool runs long; `statusText` is the newest line the
 * tool streamed about itself (tool_execution_update) — for a long watch like
 * `write xd://github` (omp's gh run_watch polling a GitHub Actions run) it is
 * the only signal separating "watching CI" from "hung". */
export interface RunningToolInfo {
  id: string;
  name: string;
  startedAt: number;
  statusText?: string;
  /** When `statusText` last changed (it moves at most every `STATUS_TEXT_MIN_INTERVAL_MS`). */
  statusAt?: number;
  /** The model's own `ask` question: omp 18.20 runs it as `write xd://ask`, so the name alone is just `write`. */
  ask?: boolean;
}

/** An engine-initiated model switch (retry fallback, usage-aware routing,
 * engine-side /model), kept until the model moves again so the composer can
 * wear a persistent marker — the 10s toast alone is easy to miss and the
 * downgraded model outlives it. `role`/`reason` are known only for switches
 * omp attributed via its retry_fallback_applied event. */
export type AutoModelSwitchJob = ModelFallbackJob;

export interface AutoModelSwitchInfo {
  from: string;
  to: string;
  role?: string;
  reason?: string;
  /** Classified `reason`: a refusal needs a manual re-pick, a usage limit
   * resolves itself at the reset. Null when the text is unrecognized.
   * "credits": the Claude plan hit its limit and the Claude API credits
   * took over — omp returns to the plan by itself. "signed_out": the model's
   * provider has no login, so omp hopped to a keyed fallback before the turn
   * and returns once the login is back. */
  reasonKind?: FallbackReasonKind | "credits" | "signed_out" | null;
  job: AutoModelSwitchJob;
}

/** Public composer state for a user model pick waiting for a safe boundary. */
export interface ModelSwitchPending {
  provider: string;
  modelId: string;
  name: string;
  phase: "waiting" | "applying";
}

type PendingModelSwitchRequest = PendingModelSwitch & {
  selection: "manual" | "smart";
  pick: { provider: string; modelId: string; at: number };
};

function fallbackJobKey(job: ModelFallbackJob): string {
  return job.kind === "subagent" ? "subagent:" + job.subagentId : "main";
}

function fallbackJobLabel(attribution: ModelFallbackAttribution): string {
  const { job, role } = attribution;
  return translate(job.roleLabelKey, { name: job.agent ?? job.subagentId ?? "", role });
}

function fallbackAppliedMessage(attribution: ModelFallbackAttribution, from: string, to: string, reason: string | undefined): string {
  const job = fallbackJobLabel(attribution);
  // A refusal and a quota limit call for different actions, so they are said
  // differently; anything unrecognized still shows the provider's own words.
  switch (classifyFallbackReason(reason)) {
    case "refusal":
      return translate("agentSession.fallbackAppliedRefusal", { job, from, to });
    case "usage":
      return translate("agentSession.fallbackAppliedUsage", { job, from, to });
    default:
      return reason
        ? translate("agentSession.fallbackApplied", { job, from, to, reason })
        : translate("agentSession.fallbackAppliedUnknownReason", { job, from, to });
  }
}

/** The Claude plan hit its limit and the API credits took over: one plain
 * sentence. A subagent's switch names the job first (and never toasts). */
function claudeCreditsSwitchMessage(attribution: ModelFallbackAttribution): string {
  return attribution.job.kind === "main"
    ? translate("agentSession.fallbackToClaudeCredits")
    : translate("agentSession.fallbackToClaudeCreditsJob", { job: fallbackJobLabel(attribution) });
}

function fallbackSucceededMessage(attribution: ModelFallbackAttribution, model: string): string {
  return translate("agentSession.fallbackSucceeded", { job: fallbackJobLabel(attribution), model });
}

/** Notices get a warning (amber) tone when the situation isn't really an
 * error to fix so much as something to understand: the model made a choice
 * (refusal), or an account condition that resolves on its own (usage/credits)
 * or without user action once the provider recovers (overloaded). Everything
 * else — auth, outdated engines, transport failures, unrecognized text — is a
 * real error tone. */
function noticeToneForErrorKind(kind: ErrorKind): NoticeType {
  switch (kind) {
    case "refusal":
    case "usage":
    case "credits":
    case "cost_cap":
    case "overloaded":
      return "warning";
    default:
      return "error";
  }
}

/** The single place raw engine/provider error text turns into what a person
 * reads: `hooks/useAgentSession.ts`'s message_end/auto_retry/notice/prompt_error
 * handling and its generic catch blocks all funnel through this (directly or
 * via {@link noticeFromCaughtError}), so an ACP engine's raw `notice` text
 * (`lib/harness/acp-session.ts`, e.g. "Claude Code: Error: 429 {...}") gets the
 * exact same cleanup and refusal/usage/etc. distinction as omp's own events —
 * one choke point, not one per engine. Returns null for a user-initiated
 * abort: that is not a failure to report, just the turn stopping. */
function engineErrorNotice(
  rawMessage: string,
  fallbackProvider?: string,
): { type: NoticeType; message: string; dedupeKey: string; kind: ErrorKind } | null {
  // omp refuses a prompt for a provider with no login, and no keyed fallback
  // to hop to, with "No API key found for <provider>…": say it as a sign-out
  // and let the shelf offer the sign-in button (keyed by provider).
  const signedOutProvider = missingApiKeyProvider(rawMessage);
  if (signedOutProvider) {
    return {
      type: "warning",
      message: translate("agentSession.signedOutPrompt", { provider: credentialProviderName(signedOutProvider) }),
      dedupeKey: signedOutDedupeKey(signedOutProvider),
      kind: "auth",
    };
  }
  const described = describeEngineError(rawMessage);
  if (described.kind === "aborted") return null;
  const provider = described.provider ?? fallbackProvider ?? translate("agentSession.genericProvider");
  let message: string;
  switch (described.kind) {
    case "refusal":
      message = translate("agentSession.errorRefusal", { provider, detail: described.detail });
      break;
    case "outdated":
      message = translate("agentSession.errorOutdated", { provider });
      break;
    case "credits":
      message = translate("agentSession.errorCredits", { provider, detail: described.detail });
      break;
    case "cost_cap": {
      // omp's own sentence names `--max-cost` and `session.maxCost`; say what
      // happened and where the limit is changed instead.
      const amounts = readCostGateAmounts(rawMessage);
      message = amounts ? translate("agentSession.errorCostCap", amounts) : translate("agentSession.errorCostCapUnknown");
      break;
    }
    case "auth":
      // Same hint the credentials branch below used to give inline: point at
      // the one panel that actually fixes it.
      message = `${described.detail.replace(/[.\s]+$/, "")}. ${translate("agentSession.providerKeysHint")}`;
      break;
    case "overloaded":
      message = translate("agentSession.errorOverloaded", { provider, detail: described.detail });
      break;
    case "usage":
      message = translate("agentSession.errorUsage", { detail: described.detail });
      break;
    case "transport":
      message = translate("agentSession.errorTransport", { detail: described.detail });
      break;
    default:
      message = described.detail;
  }
  return { type: noticeToneForErrorKind(described.kind), message, dedupeKey: errorDedupeKey(rawMessage), kind: described.kind };
}

/** Same as {@link engineErrorNotice}, starting from a caught JS `unknown`
 * rather than a raw string — the shape every `catch (e)` block already has. */
function noticeFromCaughtError(
  error: unknown,
  fallbackProvider?: string,
): { type: NoticeType; message: string; dedupeKey: string; kind: ErrorKind } | null {
  const raw = error instanceof Error ? error.message : String(error);
  return engineErrorNotice(raw, fallbackProvider);
}

/** The one-time heads-up omp 18.13+ sends when a chat first passes its
 * `session.warnCost` (a `notice` with `source: "cost-gate"` at warning level).
 * Its own sentence names `--warn-cost` and `session.warnCost`; this says the
 * same in plain words. Keyed by chat, so another chat's warning still shows. */
function costWarningNotice(rawMessage: string, sessionId: string | null): { type: NoticeType; message: string; dedupeKey: string } {
  const amounts = readCostGateAmounts(rawMessage);
  return {
    type: "warning",
    message: amounts ? translate("agentSession.costWarning", amounts) : translate("agentSession.costWarningUnknown"),
    dedupeKey: `cost-warning:${sessionId ?? ""}`,
  };
}

export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: RunningToolInfo[] }
  | null;

/** First informative line of a streamed partial tool result, compacted for the
 * one-line status surfaces (markdown heading markers stripped, clamped). */
export function toolUpdateStatusText(partialResult: unknown, toolName?: string): string | undefined {
  // A shell command prints raw output, so its newest line is the news; every
  // other tool leads with its own status line.
  if (toolName === "bash") {
    const newest = tailLines(partialResultText(partialResult), 1)[0];
    return newest && newest.trim().length > 0 ? clampStatusLine(newest.trim()) : undefined;
  }
  if (!isRecord(partialResult) || !Array.isArray(partialResult.content)) return undefined;
  for (const block of partialResult.content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    const line = block.text.split("\n").map((entry) => entry.replace(/^#+\s*/, "").trim()).find((entry) => entry.length > 0);
    if (!line) continue;
    return clampStatusLine(line);
  }
  return undefined;
}

function clampStatusLine(line: string): string {
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/**
 * A stream problem the user must be told about, rather than left to infer from
 * a spinner that never stops.
 *
 * `turn_lost`: the server reported an idle engine on (re)connect while this
 * client was waiting for a turn — the engine restarted and the pending turn
 * died with it. The prompt is deliberately NOT re-sent: silently repeating a
 * mutating instruction is worse than losing one.
 *
 * `stream_lost`: manual reconnects failed for the whole budget. The retry is
 * the user's to make now.
 *
 * `send_failed`: the prompt never reached the engine at all — the POST was
 * refused (an attachment over the transport's frame limit, say), timed out, or
 * the network dropped it. The optimistic bubble and the running state are rolled
 * back, and this banner is what stops that from reading as a turn still in
 * flight. Not auto-resent, for the same reason `turn_lost` is not.
 */
export type StreamAlert =
  | { kind: "turn_lost" }
  | { kind: "stream_lost" }
  | { kind: "send_failed"; detail?: string }
  | null;

/**
 * A chat omp refuses to reopen because the model it saved is gone or has no
 * credentials (omp 18.6.3+, `model_unrestorable`). The chat shows "continue with
 * another model"; `busy` is the reopen in flight, `error` its failure.
 */
export interface ModelRecovery {
  sessionId: string;
  /** The model the chat used. */
  provider: string;
  modelId: string;
  busy: boolean;
  error?: string;
}

/** A finished compaction, for the composer's banner. */
export interface CompactResultInfo {
  reason: "manual" | "auto";
  /** The context figure before it and the engine's first answer after it; null where that is not known. */
  tokensBefore: number | null;
  tokensAfter: number | null;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill" | "engineBuiltin";
  sourceInfo?: {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
  };
}

export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; action?: "openSessionStats"; retainInput?: boolean };

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  newSessionCwd: string | null;
  /** False when the active engine has no subagents: skip the roster call
   * entirely rather than provoking an "unsupported" rejection per send. */
  subagentsCapable?: boolean;
  /** True when this chat can have side questions (`/btw`): omp, a chat that
   * already exists. Absent/false (the sidebar chat, every other engine) keeps
   * the whole surface inert — no history read, no frames applied. */
  sideQuestionsCapable?: boolean;
  /** What to call the engine in notices and toasts. These fire on any slow
   * first connect and on any fallback event, so hardcoding "omp" told users
   * of other engines that omp was starting up. */
  engineName?: string;
  /** The Interface & Behavior preference. When thinking is shown by default,
   *  session loads must NOT defer thinking text: a deferred block renders
   *  expanded-but-empty, the load's pin-to-bottom lands, and then hundreds of
   *  per-block fetches grow the transcript above the viewport — the
   *  stream-end "bounce". Deferral is purely a payload optimization for
   *  blocks that would start collapsed. */
  thinkingDefaultExpanded?: boolean;
  onAgentEnd?: () => void;
  /** A nameless session just got a name from the server: reload the session
   *  list so the sidebar stops showing the first-message fallback. */
  onSessionNamed?: () => void;
  onSessionCreated?: (session: SessionInfo) => void;
  /** Which launch a fresh spawn asks `/api/agent/new` for. "sidebar" is the
   * tool-less side-panel chat under cody-sidebar-chats/; absent = main. */
  sessionKind?: "sidebar";
  /** Sidebar only: the main chat session its `read_session` tool defaults to.
   * Sent at spawn, so the child knows what "this session" means. */
  contextSessionId?: string | null;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsPanelOpen?: () => void;
  /** Opens a file in the web UI's file viewer (used by the open_file host tool). */
  onOpenFile?: (filePath: string, name: string, sessionId?: string) => void;
  /** Shows a loopback URL in the workspace Preview panel (open_url calls that
   *  target localhost; the open_preview host tool settles server-side and
   *  reaches the panel through the display-request SSE instead). */
  onOpenPreview?: (url: string, sessionId?: string) => void;
  /** Loopback URLs the assistant mentioned in a live reply — candidates for
   *  auto-opening the Preview panel once something answers there. */
  onPreviewUrlsSeen?: (urls: string[], sessionId?: string) => void;
  /** A tool result that names an app's page: one that has just finished, or
   *  (`live: false`) one of the newest turn that this page may have missed. */
  onToolResult?: (result: ViewerResult, sessionId: string | null) => void;
  /** What a brand-new (unspawned) chat should send `/api/agent/new` as
   *  `presetId` — the composer's preset picker's current pick, computed
   *  by `hooks/useSessionPreset.ts`. `undefined` omits the field entirely
   *  (presets unsupported, or not yet loaded); `null` is an explicit Base
   *  settings pick. Read via `opts.newSessionPresetId` inside
   *  ensureNewSession rather than destructured above: nothing else needs it. */
  newSessionPresetId?: string | null;
  /** Extra fields a brand-new chat's `/api/agent/new` carries (the embedded chat names its panel and thing). */
  newSessionSpawnExtra?: Record<string, unknown>;
}

export type ThinkingLevelOption = string;

const PROGRAMMATIC_SCROLL_IGNORE_MS = 700;
// After a touch ends, scroll events that keep arriving within this gap of one
// another are momentum; a longer silence means the flick is over.
const TOUCH_MOMENTUM_IDLE_MS = 150;
const TOUCH_MOMENTUM_MAX_MS = 3000;
const USER_SCROLL_INTENT_MS = 1200;
const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
const AGENT_STATE_RECONCILE_MS = 15_000;
/** Naming attempts per session per mount: one for the normal case, one spare
 * for a turn that ended before the engine had flushed the session file. */
const AUTO_NAME_MAX_ATTEMPTS = 2;
/** Model-switch toasts explain a mid-run change of engine behavior — worth a
 * slow read, so they stay up far longer than the 4s default. */
const MODEL_SWITCH_TOAST_MS = 10_000;
/** How long routing events are collected before they are delivered as one
 * message. Long enough to catch a retry and the fallback it caused (and
 * several subagents failing together), short enough that the notice still
 * arrives while the user is looking at the turn that caused it. */
const ROUTING_BURST_MS = 1_500;
const BASH_STATE_RECONCILE_MS = 1_000;
// A cold `omp --mode rpc-ui` spawn (extension + skill + LSP discovery) can take
// far longer than a few seconds, and the SSE route may only answer once the
// child is ready. Give up only after the child would have timed out anyway
// (rpc-process waitReady is 120s server-side) rather than dropping the prompt.
const EVENT_STREAM_CONNECT_TIMEOUT_MS = 60_000;
// Tell the user something is happening if the stream is still connecting.
const EVENT_STREAM_SLOW_CONNECT_MS = 4_000;
// The prompt POST is an acknowledgement — the engine answers it in milliseconds
// and the turn itself streams over SSE. The stream is already connected by the
// time it is sent (ensureEventsConnected waits for `connected`), so a POST still
// unanswered after this is not a slow start: it is a request that will never
// come back, and waiting on it forever is exactly the wedge this cap removes.
const PROMPT_SEND_TIMEOUT_MS = 30_000;
// How often an accepted-but-unsettled send re-reads its status from the
// server, in case the frame that would have settled it was missed.
const OUTBOX_LEDGER_POLL_MS = 3_000;
// How often the stream watchdog re-checks a believed-running turn. Cheap: it
// reads two refs and sets a boolean React bails out of when unchanged.
const STREAM_HEALTH_POLL_MS = 2_000;
const MAX_NOTICES = 5;
// However many other notices are queued, a burst of failures (a retry storm,
// several subagents erroring together) must not fill the whole shelf with
// red: at most two error-toned notices are ever visible at once, so an
// unrelated info/success notice always has room.
const MAX_VISIBLE_ERROR_NOTICES = 2;
const NOTICE_VISIBLE_MS = 5000;
const NOTICE_EXIT_ANIMATION_MS = 180;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Space", "Spacebar"]);

type EventStreamConnectionStatus = "connected" | "timeout" | "closed";

type EventStreamConnectionResult = {
  status: EventStreamConnectionStatus;
  source: EventSource;
};

class EventStreamConnectionError extends Error {
  constructor(public readonly status: Exclude<EventStreamConnectionStatus, "connected">) {
    super(status === "timeout"
      ? translate("agentSession.eventStreamTimeout")
      : translate("agentSession.eventStreamFailed"));
    this.name = "EventStreamConnectionError";
  }
}

function createNoticeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Shared guard for URLs opened from agent/extension open_url requests. Allows
 * only http, https and mailto; rejects javascript:, data:, vbscript:, file:,
 * protocol-relative (//...) and any other scheme so a hostile or malformed URL
 * cannot escape the browser. Preserves existing behavior for safe URLs.
 */
function isSafeOpenUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const url = raw.trim();
  if (!url) return false;
  // Protocol-relative (//host/...) — ambiguous scheme, reject.
  if (url.startsWith("//")) return false;
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (!match) return false;
  const scheme = match[1].toLowerCase();
  return scheme === "http" || scheme === "https" || scheme === "mailto";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markOldestNoticeExiting(notices: NoticeItem[], matches: (notice: NoticeItem) => boolean = () => true): NoticeItem[] {
  const index = notices.findIndex((notice) => !notice.exiting && matches(notice));
  if (index === -1) return notices;
  return notices.map((notice, i) => (
    i === index ? { ...notice, exiting: true } : notice
  ));
}

function visibleErrorCount(notices: NoticeItem[]): number {
  return notices.filter((notice) => notice.type === "error" && !notice.exiting).length;
}

/** True once a notice with the same `dedupeKey` already occupies `list`: the
 * caller bumps that one's `count` instead of adding a second copy. */
function bumpDuplicate(list: NoticeItem[], incoming: NoticeItem): NoticeItem[] | null {
  if (!incoming.dedupeKey) return null;
  const index = list.findIndex((notice) => notice.dedupeKey === incoming.dedupeKey);
  if (index === -1) return null;
  const next = [...list];
  // Un-exiting a bumped notice restarts its on-screen clock: the effect that
  // schedules eviction keys off `noticeState.visible`'s identity, which this
  // new array reference already invalidates.
  next[index] = { ...next[index], count: (next[index].count ?? 1) + 1, exiting: false };
  return next;
}

function fillPendingNotices(visible: NoticeItem[], pending: NoticeItem[]): NoticeState {
  let nextVisible = visible;
  const stillPending: NoticeItem[] = [];
  for (const item of pending) {
    const blockedByErrorCap = item.type === "error" && visibleErrorCount(nextVisible) >= MAX_VISIBLE_ERROR_NOTICES;
    if (nextVisible.length >= MAX_NOTICES || blockedByErrorCap) {
      stillPending.push(item);
      continue;
    }
    nextVisible = [...nextVisible, item];
  }
  if (stillPending.length > 0 && !nextVisible.some((notice) => notice.exiting)) {
    // An error notice waiting on the error cap needs an ERROR slot freed, not
    // just any slot — evicting the oldest info/success notice would not lift
    // the cap that is actually blocking it.
    const headIsError = stillPending[0]?.type === "error";
    nextVisible = markOldestNoticeExiting(nextVisible, headIsError ? (notice) => notice.type === "error" : undefined);
  }
  return { visible: nextVisible, pending: stillPending };
}

export function noticeReducer(state: NoticeState, action: NoticeAction): NoticeState {
  switch (action.type) {
    case "add": {
      const visibleBump = bumpDuplicate(state.visible, action.notice);
      if (visibleBump) return { ...state, visible: visibleBump };
      const pendingBump = bumpDuplicate(state.pending, action.notice);
      if (pendingBump) return { ...state, pending: pendingBump };

      const errorCapHit = action.notice.type === "error" && visibleErrorCount(state.visible) >= MAX_VISIBLE_ERROR_NOTICES;
      if (state.visible.some((notice) => notice.exiting) || state.visible.length >= MAX_NOTICES || errorCapHit) {
        return {
          visible: state.visible.some((notice) => notice.exiting)
            ? state.visible
            : markOldestNoticeExiting(state.visible, errorCapHit ? (notice) => notice.type === "error" : undefined),
          pending: [...state.pending, action.notice],
        };
      }
      return { ...state, visible: [...state.visible, action.notice] };
    }
    case "mark_oldest_exiting":
      return { ...state, visible: markOldestNoticeExiting(state.visible) };
    case "remove": {
      const visible = state.visible.filter((notice) => notice.id !== action.id);
      return fillPendingNotices(visible, state.pending);
    }
    default:
      return state;
  }
}

function extractMessageText(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object"
        && (block as { type?: string }).type === "text"
        && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "")
    .filter(Boolean)
    .join("\n");
}

function imageSignature(block: unknown): string {
  if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "image") return "";
  const source = (block as { source?: unknown }).source;
  if (source && typeof source === "object") {
    const src = source as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown };
    return [
      src.type === "url" ? "url" : "base64",
      typeof src.media_type === "string" ? src.media_type : "",
      typeof src.data === "string" ? src.data : "",
      typeof src.url === "string" ? src.url : "",
    ].join(":");
  }
  const flat = block as { data?: unknown; mimeType?: unknown };
  return [
    "base64",
    typeof flat.mimeType === "string" ? flat.mimeType : "",
    typeof flat.data === "string" ? flat.data : "",
    "",
  ].join(":");
}

function userMessageKey(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return JSON.stringify({ text: content, images: [] });
  if (!Array.isArray(content)) return JSON.stringify({ text: "", images: [] });
  return JSON.stringify({
    text: extractMessageText(message),
    images: content.map(imageSignature).filter(Boolean),
  });
}

function readCompactOutcome(result: unknown): "completed" | "noop" {
  if (!result || typeof result !== "object" || !("summary" in result) || typeof result.summary !== "string") return "completed";
  return /nothing\s+to\s+compact/i.test(result.summary) ? "noop" : "completed";
}
function compactionErrorOutcome(error: unknown): "failed" | "cancelled" | "unsupported" | "noop" {
  if (error instanceof AgentCommandError) {
    if (error.code === "unsupported") return "unsupported";
    if (error.code === "cancelled") return "cancelled";
    if (error.code === "nothing_to_compact") return "noop";
  }
  // OMP 0.18.1 reports its documented no-op only as this RpcCommandError text;
  // a session whose newest entry is already a compaction says "Already compacted".
  if (error instanceof Error && /^(nothing\s+to\s+compact|already\s+compacted)\b/i.test(error.message)) return "noop";
  return "failed";
}

/**
 * One line for every message the user sends, in the order Enter was pressed.
 * Module-level on purpose: the chat view is rebuilt when a new chat gets its
 * id, and the line must outlive that. A slot waits for the one before it to
 * be handed over (acknowledged or failed), never for a whole run.
 */
let sendLineTail: Promise<void> = Promise.resolve();
function takeSendSlot(): { wait: Promise<void>; release: () => void } {
  const wait = sendLineTail;
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  sendLineTail = wait.then(() => done);
  return { wait, release };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (content: string) => void;
  prependText: (text: string) => void;
  /** Hand a message back to the composer without clobbering a draft. */
  prependDraft: (draft: RewoundDraft) => void;
  addFiles: (files: File[]) => void;
}

export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
  /** Original file name, when there was one — carried into the outbox so a
   *  failed send's Edit restores it, and a budget error can still name it. */
  name?: string;
}

type SelectedModel = { provider: string; modelId: string };
type ModelEntry = { id: string; name: string; provider: string; supportsFastMode?: boolean; contextWindow?: number; thinkingUnverified?: true };
type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  thinkingLevels?: Record<string, string[]>;
  modelError?: string;
  modelErrorCode?: "no_credentials";
  /** "global" — the sessionless registry this response carries. "session" —
   * the engine publishes its models on the session instead, so `modelList` is
   * legitimately empty here and the composer reads get_state. Deliberately
   * NOT an error: nothing is broken. */
  catalogSource?: "global" | "session";
};

type SlashCommandsResponse = {
  commands?: RpcAvailableSlashCommand[];
};

// Map omp's slash-command sources onto the palette's grouping. Builtins are
// skipped: the client intercepts its own builtin set, and other omp builtins
// still work when typed (omp executes them via the prompt command). An ACP
// agent's own commands ("engine") are the agent's `/plan`, `/compact`, skills:
// they group under the engine's name and are sent as typed.
function toSlashCommandInfo(command: RpcAvailableSlashCommand): SlashCommandInfo | null {
  if (command.source === "builtin") return null;
  if (command.source === "engine") return { name: command.name, description: command.description, source: "engineBuiltin" };
  const source: SlashCommandInfo["source"] = command.source === "extension"
    ? "extension"
    : command.source === "skill"
      ? "skill"
      : "prompt";
  return { name: command.name, description: command.description, source };
}

export function useAgentSession(opts: UseAgentSessionOptions) {
  const {
    session, newSessionCwd, thinkingDefaultExpanded, onAgentEnd, onSessionNamed, onSessionCreated, onSessionForked, sessionKind, contextSessionId,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSessionStatsPanelOpen,
    onOpenFile, onOpenPreview, onPreviewUrlsSeen, onToolResult,
  } = opts;

  const reducedMotion = usePrefersReducedMotion();
  const isNew = session === null && newSessionCwd !== null;
  // Hydrate from the per-session transcript cache on FIRST RENDER: AppShell
  // remounts this hook on every session switch (key={sessionKey}), so without
  // this a revisit to an already-viewed session shows "Loading session…" until
  // the network round-trip completes, even though the exact same transcript
  // was on screen a moment ago. The cache is stale-while-revalidate: the
  // mount effect always re-fetches and overwrites these values, so a hit only
  // removes the blank/loading flash for however long revalidation takes.
  // getCachedSessionData is a pure lookup (no eviction, no recency bump), so
  // calling it in the render body is safe.
  const initialCachedData = session ? getCachedSessionData(session.id) : undefined;
  const [data, setData] = useState<SessionData | null>(() => initialCachedData ? withoutTranscript(initialCachedData) : null);
  const [loading, setLoading] = useState(!isNew && initialCachedData === undefined);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(initialCachedData?.leafId ?? null);
  // The active chat's bounded working set: ONE state holding the messages, the
  // entry ids parallel to them and the cursors naming the window's edges, so a
  // live append and a landing history page are functional updates of the same
  // value and cannot overwrite each other (lib/chat-history-window.ts).
  const [historyWindow, setHistoryWindow] = useState<HistoryWindow>(
    () => (initialCachedData ? windowFromContext(initialCachedData.context, 0) : emptyWindow()),
  );
  const messages = historyWindow.messages;
  const entryIds = historyWindow.entryIds;
  const historyMeta = historyWindow.meta;
  const historyWindowRef = useRef(historyWindow);
  historyWindowRef.current = historyWindow;
  // What the reader is doing, read inside window updates: following the live
  // end (null index) or reading the message at `index`. Wired to the scroll
  // refs below, which are declared after this state.
  const readerProbeRef = useRef<() => ReaderProbe>(() => ({ following: true, index: null }));
  const windowEpochRef = useRef(0);
  /** Same signature as a state setter, for the many live-append sites: every change passes through {@link settleHistoryWindow}. */
  const setMessages = useCallback((update: SetStateAction<AgentMessage[]>) => {
    setHistoryWindow((current) => {
      const next = typeof update === "function" ? update(current.messages) : update;
      if (next === current.messages) return current;
      // A selected historical leaf is immutable. Live appends belong to the
      // engine's own leaf; mixing them into this one both mislabels them and
      // leaves them with no cursor by which they could be evicted and reloaded.
      if (branchLeafRef.current?.epoch === current.meta.epoch && next.length > current.meta.persisted) return current;
      const persisted = Math.min(current.meta.persisted, next.length);
      const changed: HistoryWindow = {
        messages: next,
        entryIds: current.meta.engineStart === null && current.entryIds.length > persisted ? current.entryIds.slice(0, persisted) : current.entryIds,
        meta: persisted === current.meta.persisted ? current.meta : { ...current.meta, persisted },
      };
      return settleHistoryWindow(changed, readerProbeRef.current());
    });
  }, []);
  // Latest committed transcript identity, readable from event callbacks that
  // must not re-create per message (the run-end handlers capture it so the
  // follow logic can tell the terminal reload's commit apart from the state
  // churn that precedes it).
  const messagesRef = useRef<AgentMessage[]>(messages);
  messagesRef.current = messages;
  // What the stream delivered between a switch's fast attach and its
  // transcript landing (keys, lib/attach-replay.ts): that landing keeps it.
  const fastTailRef = useRef<{ sid: string; delivered: Set<string> } | null>(null);
  // The open chat's first read is still out: it attaches to whatever is running by itself.
  const mountPendingRef = useRef(false);
  const [olderStatus, setOlderStatus] = useState<HistoryLoadStatus>("idle");
  const [newerStatus, setNewerStatus] = useState<HistoryLoadStatus>("idle");
  const olderInFlightRef = useRef(false);
  const newerInFlightRef = useRef(false);
  // The branch the window shows when it is not the session's own leaf, keyed by
  // the window's epoch: a window that was replaced or reloaded has a new
  // epoch, so a stale entry can never name the wrong branch (no reset to race).
  const branchLeafRef = useRef<{ epoch: number; leafId: string } | null>(null);
  // Counts tail windows adopted by loadSession, so "Jump to latest" can tell it landed.
  const tailAdoptedCountRef = useRef(0);
  const [streamState, dispatch] = useReducer(streamReducer, { isStreaming: false, streamingMessage: null });
  const [agentRunning, setAgentRunning] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ command: string; excludeFromContext: boolean } | null>(null);
  // False once this hook instance unmounts: background loops (prompt/bash
  // settlement polling) must not keep firing on a dead instance.
  const hookAliveRef = useRef(true);
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  // Set when the engine's "no models" is really "nothing is signed in": the
  // composer then shows Cody's own pointer at Settings › Providers instead of
  // the engine CLI's `/login` advice, which a web user cannot act on.
  const [modelErrorCode, setModelErrorCode] = useState<"no_credentials" | null>(null);
  // Where this engine's models live. "global" is the sessionless registry
  // /api/models reads (omp, pi); "session" means the engine publishes them on
  // the session itself and the route hands back an honest empty list. The
  // composer must read the right one — showing the empty global list under an
  // ACP engine is the "No models" bug wearing a different hat.
  const [modelCatalogSource, setModelCatalogSource] = useState<"global" | "session">("global");
  // A chat on a per-chat engine (Antigravity) keeps its models on the session whichever engine the page runs: /api/models answers for the page's engine, never for this chat.
  const chatOnPerChatEngine = useSessionEngine(session?.id ?? null, session?.engine).isSecondary;
  const [sessionModels, setSessionModels] = useState<{ list: ModelEntry[]; selectable: boolean }>(
    () => ({ list: [], selectable: false }),
  );
  // Id-scoped like autoModelSwitch: a mode list adopted for one session is
  // never offered on the next (a fresh chat, or a session under an engine
  // that has no modes at all).
  const [sessionModes, setSessionModes] = useState<{ forSession: string | null; options: SessionModeOption[]; current: string | null }>(
    () => ({ forSession: null, options: NO_MODES, current: null }),
  );
  const [liveModelMeta, setLiveModelMeta] = useState<ThinkingModelMeta | null>(null);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  // `models` is the exact set a Local-only session may select
  // ("provider/modelId"); anything else must leave the mode first.
  const [localOnly, setLocalOnly] = useState<{ active: boolean; pending: boolean; supported: boolean; error?: string; models?: string[] }>({ active: false, pending: false, supported: false });
  const localOnlyRef = useRef(localOnly);
  localOnlyRef.current = localOnly;
  const [toolPreset, setToolPreset] = useState<ToolPreset>(() => getPreferredToolPreset());
  useEffect(() => subscribeToPreferredToolPreset(setToolPreset), []);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption>("auto");
  const [thinkingLevelPending, setThinkingLevelPending] = useState(false);
  const [thinkingLevelTarget, setThinkingLevelTarget] = useState<string | null>(null);
  const [thinkingLevelDeferred, setThinkingLevelDeferred] = useState<string | null>(null);
  // The configured selector must be remembered between engine reports; the
  // rule and its reasons live in resolveThinkingSelector.
  const thinkingConfiguredAutoRef = useRef(false);
  const adoptThinkingLevel = useCallback((effective: string | undefined, configured?: string, deferred?: string) => {
    const next = resolveThinkingSelector(effective, configured, thinkingConfiguredAutoRef.current);
    thinkingConfiguredAutoRef.current = next.rememberedAuto;
    setThinkingLevel(next.display);
    setThinkingLevelDeferred(deferred ?? null);
  }, []);
  const [fastModeEnabled, setFastModeEnabled] = useState(false);
  const [fastModeActive, setFastModeActive] = useState<boolean | undefined>(undefined);
  const [fastModePending, setFastModePending] = useState(false);
  const [fastModeUnavailable, setFastModeUnavailable] = useState(false);
  // omp 18.6.3+ `/slow`. `null` = this engine/model has no slow mode, which
  // hides the switch; it is re-derived from every get_state because support
  // follows the active model.
  const [slowMode, setSlowMode] = useState<SlowModeState | null>(null);
  const [slowModePending, setSlowModePending] = useState(false);
  const [usageLimit, setUsageLimit] = useState<UsageLimitState | null>(null);
  // What the engine accepts mid-run and which attachments it takes, held WITH
  // the session it was read for: a blind reset on every session change used to
  // wipe what a brand-new chat learned when it was created, so its composer
  // refused a mid-run send until the next 15 s state read.
  const [heldPromptCapabilities, setHeldPromptCapabilities] = useState<HeldPromptCapabilities>(NO_HELD_PROMPT_CAPABILITIES);
  const promptCapabilityBits = promptCapabilityBitsFor(heldPromptCapabilities, session?.id ?? null);
  const promptCapabilities = useMemo<SessionPromptCapabilities>(() => ({ imageSupported: (promptCapabilityBits & SESSION_PROMPT_IMAGE) !== 0 }), [promptCapabilityBits]);
  const steeringSupported = (promptCapabilityBits & SESSION_PROMPT_STEERING) !== 0;
  // Runtime session modes returned by get_state and changed via RPC
  // (set_interrupt_mode / set_auto_compaction).
  const [interruptMode, setInterruptMode] = useState<"immediate" | "wait">("immediate");
  const [autoCompactionEnabled, setAutoCompactionEnabled] = useState(true);
  const [autoRetryEnabled, setAutoRetryEnabled] = useState(false);
  // Queue delivery modes (set_steering_mode / set_follow_up_mode).
  const [steeringMode, setSteeringMode] = useState<"all" | "one-at-a-time">("all");
  const [followUpMode, setFollowUpMode] = useState<"all" | "one-at-a-time">("all");
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  // Retry errors are scoped to the requesting job so a child fallback never
  // inherits a provider error from the main conversation or another child.
  const retryErrorByJobRef = useRef(new Map<string, string>());
  /** Naming attempts already spent, per session id — the auto-name call must
   * not repeat once a session has a name (or has proved unnameable). */
  const autoNameAttemptsRef = useRef(new Map<string, number>());
  const [liveContextUsage, setLiveContextUsage] = useState<ContextUsageValue | null>(null);
  // Usage recorded outside the parent transcript, kept apart so the headline
  // adds each source exactly once. `subagentUsage` is summed from the
  // children's own transcripts (server-side, see the subagents route);
  // `engineUsage` accumulates the additive usage_event frames that Claude Code
  // and codex report instead of recording usage on the messages they emit.
  const [subagentUsage, setSubagentUsage] = useState<UsageTotals | null>(null);
  const [pendingRefusalDecision, setPendingRefusalDecision] = useState<RefusalDecision | null>(null);
  const [rewoundDraft, setRewoundDraft] = useState<RestoredRefusalDraft | null>(null);
  const restoredRefusalDecisionIdsRef = useRef(new Set<string>());
  const [engineUsage, setEngineUsage] = useState<UsageTotals | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [modelSwitchPending, setModelSwitchPending] = useState<PendingModelSwitchRequest | null>(null);
  // The model Smart resolved — a live-session Smart pick, or the engine's own
  // resolution of a Smart new session. Smart-ness must survive the pin: while
  // the running model still IS this model, the composer keeps saying
  // "Smart · <name>" instead of silently reading like a manual pick. Scoped
  // to the session it was made for (loads and reconciles reuse loadSession,
  // so a reset there would wipe the pin mid-conversation); an engine switch
  // simply stops matching, which hands the label to the marker below.
  const [smartPinnedModel, setSmartPinnedModel] = useState<SmartModelProvenance | null>(null);
  // The engine's last unprompted model switch (retry fallback, usage-aware
  // routing, an engine-side /model). The 10s toast announces it once; this
  // keeps a composer marker naming the switch until the model moves again —
  // a downgrade that outlives its toast must stay explicable.
  const [autoModelSwitch, setAutoModelSwitch] = useState<(AutoModelSwitchInfo & { forSession: string }) | null>(null);
  // Session id of a spawning Smart new session: its first authoritative model
  // is Smart's own resolution and becomes smartPinnedModel. Id-keyed so a
  // sync for a different session (switched away mid-spawn) can never claim it.
  const smartPinnedModelRef = useRef<SmartModelProvenance | null>(null);
    const pendingSmartSpawnRef = useRef<string | null>(null);
  // Recent explicit picks suppress bare model_changed markers for every
  // command still in flight, not just the most recently chosen model.
  const recentUserModelPicksRef = useRef<Array<{ provider: string; modelId: string; at: number }>>([]);
  // The switch the agent's `switch_model` tool announced (cody_agent_model_switch)
  // and the engine has not yet reported. It lets the model_changed that follows
  // read as "switched by the agent, at your request" — not as an engine fallback —
  // and leave Smart the way a manual pick does. Expires after AGENT_SWITCH_WINDOW_MS.
  const agentModelSwitchRef = useRef<AgentModelSwitch | null>(null);
  // Previous authoritative model, for naming the "from" side of a bare
  // model_changed that arrives without any fallback attribution.
  const lastAuthoritativeModelRef = useRef<{ provider: string; modelId: string } | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  const [compactError, setCompactError] = useState<string | null>(null);
  // How the last compaction came about, once it completed, and what it did to the context figure.
  const [compactReason, setCompactReason] = useState<CompactResultInfo["reason"] | null>(null);
  const [contextRewrite, setContextRewrite] = useState<{ before: number | null; after: number | null } | null>(null);
  const compactResult = useMemo<CompactResultInfo | null>(
    () => compactReason && { reason: compactReason, tokensBefore: contextRewrite?.before ?? null, tokensAfter: contextRewrite?.after ?? null },
    [compactReason, contextRewrite],
  );
  const clearCompactResult = useCallback(() => {
    setCompactReason(null);
    setContextRewrite(null);
  }, []);
  const initialCompactionStatus: CompactionStatus = { status: "idle", sessionId: session?.id ?? null };
  const [compactionStatus, dispatchCompactionStatus] = useReducer(compactionStatusReducer, initialCompactionStatus);
  useEffect(() => {
    if (compactionStatus.status === "idle" || compactionStatus.status === "pending" || compactionStatus.status === "running") return;
    const timer = window.setTimeout(() => dispatchCompactionStatus({ type: "dismiss", sessionId: compactionStatus.sessionId }), compactionStatus.status === "noop" ? 5_000 : 8_000);
    return () => window.clearTimeout(timer);
  }, [compactionStatus]);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);
  // The tail of every running call of this chat. The hook is remounted per
  // session (AppShell keys it), so the store is per chat by construction; a
  // card subscribes to its own call only (hooks/useLiveToolOutput.ts).
  const [liveToolOutput] = useState(() => new LiveToolOutputStore());
  // The turn is over (no tool is running any more): foreground tails go, a
  // background job's tail stays while the job streams on.
  useEffect(() => {
    if (agentPhase === null) liveToolOutput.endRun();
  }, [agentPhase, liveToolOutput]);
  // Event-stream health, surfaced so a believed-running turn is never rendered
  // as a healthy "Waiting for model…" against a stream that is not delivering.
  const [streamDegraded, setStreamDegraded] = useState(false);
  const [streamAlert, setStreamAlert] = useState<StreamAlert>(null);
  // The chat's saved model is gone (omp 18.6.3+ will not reopen it): the model it
  // used, and where an attempt to continue on another stands.
  const [modelRecovery, setModelRecovery] = useState<ModelRecovery | null>(null);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [noticeState, dispatchNotice] = useReducer(noticeReducer, { visible: [], pending: [] });
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  const [extensionDialog, setExtensionDialog] = useState<ExtensionUiDialogRequest | null>(null);
  // The model's `ask` tool reaches us as a walk of plain dialogs (omp 18.18.3+). The tracker recognises
  // a checkbox step and remembers its ticks, so the dialog can show them (lib/ask-walk.ts).
  const [askWalk] = useState(createAskWalkTracker);
  const [extensionCustomUi, setExtensionCustomUi] = useState<ExtensionUiCustomRequest | null>(null);
  const [todoPhases, setTodoPhases] = useState<TodoPhase[]>(initialCachedData?.context.todoPhases ?? []);
  // Approvals the agent is blocked on. Plural and ordered: the protocol allows
  // more than one outstanding at a time, and each is answered on its own.
  const [permissionRequests, setPermissionRequests] = useState<AgentPermissionRequest[]>([]);
  // One-tap approvals an agent's guard asked for (lib/approvals). They arrive as stream frames and are replayed on every attach.
  const [approvalRequests, setApprovalRequests] = useState<readonly ApprovalCard[]>([]);
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  // Per-session send outbox (lib/outbox.ts): every composer send from the
  // moment it clears the composer until the engine has confirmed delivery.
  // Only the CURRENT session's entries live in React state; a background
  // session's in-flight retry keeps running against sessionStorage directly
  // (see mutateOutboxStorage) and resumes into state on switch-back.
  const [outbox, setOutbox] = useState<OutboxEntry[]>(() => (
    session ? readPersistedOutbox(session.id) : []
  ));
  const [resumeLedger, setResumeLedger] = useState<{ sessionId: string; unknownIds: string[] } | null>(null);
  const [subagents, setSubagents] = useState<SubagentInfo[]>([]);
  /** Worker jobs of this chat that run far longer than usual; the server sends the whole list whenever it changes. */
  const [lateJobs, setLateJobs] = useState<LateJobView[]>([]);
  const subagentsRef = useRef<SubagentInfo[]>(subagents);
  subagentsRef.current = subagents;
  const [subagentEvents, setSubagentEvents] = useState<Record<string, SubagentActivityEvent[]>>({});
  const [subagentTranscriptVersions, setSubagentTranscriptVersions] = useState<Record<string, number>>({});
  const [planOverlay, setPlanOverlay] = useState<PlanOverlay | null>(null);
  const [activeGoal, setActiveGoal] = useState<ActiveGoal | null>(null);
  // The engine's own goal (omp 18.4.11+; lib/goal-state.ts). `activeGoal` above
  // is the web-hosted fallback for an engine that has none.
  const [goal, setGoal] = useState<GoalView | null>(null);
  const goalRef = useRef<GoalView | null>(goal);
  goalRef.current = goal;
  const [goalBusy, setGoalBusy] = useState<"pause" | "resume" | "drop" | null>(null);
  const [activePlan, setActivePlan] = useState<ActivePlan | null>(null);
  const activeSubagentCount = subagents.filter((subagent) => subagent.source !== "history" && subagent.status === "started").length;

  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Stream-health bookkeeping (see lib/stream-recovery). framesSeen counts
  // frames of the CURRENT connection and resets on every connect; the failure
  // streak drives the reconnect backoff and its give-up budget.
  const streamFramesRef = useRef(0);
  const streamUnhealthySinceRef = useRef<number | null>(null);
  // False until this session has opened a stream at all. A brand-new session
  // can sit in agentRunning for a long time while ensure_session spawns the
  // engine, and "no stream yet" is not a broken stream.
  const streamAttachedRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectFailingSinceRef = useRef<number | null>(null);
  // Assigned after finishPromptWithoutStream exists: connectEvents is declared
  // long before it, and the connected-frame reconciliation needs it.
  const lostTurnRecoveryRef = useRef<((sid: string, ended: boolean) => void) | null>(null);
  // True once the SERVER acknowledged the current run (agent_start, or a
  // get_state that reported it streaming). handleSend flips agentRunning
  // optimistically BEFORE opening the stream and posting the prompt, so that
  // connection's `connected` frame legitimately says idle — reconciling on it
  // would cancel every send. Only an acknowledged run can be "lost".
  const runConfirmedRef = useRef(false);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  // Commands can outlive a session/model switch. Their replies must never
  // repaint controls that now belong to another selection.
  const fastModeScopeRef = useRef(sessionControlScope(session?.id ?? null, null));
  const modelSwitchScopeRef = useRef(sessionControlScope(session?.id ?? null, null));
  const thinkingLevelScopeRef = useRef(sessionControlScope(session?.id ?? null, null));
  const fastModePendingRequestRef = useRef(0);
  const fastModePendingLatchRef = useRef(false);
  const thinkingLevelPendingRequestRef = useRef(0);
  const fastModeActiveRef = useRef<boolean | undefined>(undefined);
  const fastModeInactiveNoticeScopeRef = useRef<string | null>(null);
  const slowModePendingLatchRef = useRef(false);
  /** The usage-limit stage this chat last saw, so a notice fires on a change only. */
  const usageLimitSeenRef = useRef<{ sessionId: string; limit: UsageLimitState | null } | null>(null);
  const addNoticeRef = useRef<(notice: { id?: string; message: string; type?: NoticeType; dedupeKey?: string; errorKind?: ErrorKind }) => void>(() => {});
  const modelSwitchDispatchingSessionRef = useRef<string | null>(null);
  const dispatchPendingModelSwitchRef = useRef<(() => void) | null>(null);
  const modelSwitchPendingRef = useRef<PendingModelSwitchRequest | null>(null);
  const modelSwitchAwaitingIdleRef = useRef<string | null>(null);
  const writeModelSwitchPending = useCallback((next: PendingModelSwitchRequest | null) => {
    modelSwitchPendingRef.current = next;
    setModelSwitchPending(next);
  }, []);
  const settlePendingModelSwitch = useCallback((sessionId: string | null, model: ScopedModel): boolean => {
    const pending = modelSwitchPendingRef.current;
    if (!pending || !pendingModelSwitchApplied(pending, sessionId, model)) return false;
    writeModelSwitchPending(null);
    addNoticeRef.current({
      type: "info",
      message: translate("agentSession.modelSwitchApplied", { name: pending.name }),
    });
    return true;
  }, [writeModelSwitchPending]);
    const setSmartModelProvenance = useCallback((provenance: SmartModelProvenance | null) => {
      smartPinnedModelRef.current = provenance;
      setSmartPinnedModel(provenance);
      if (provenance) persistSmartModel(provenance);
    }, []);
    const clearSmartModelProvenance = useCallback((sessionId: string, accepted: boolean) => {
      const next = clearSmartModelAfterManualSelection(smartPinnedModelRef.current, sessionId, accepted);
      if (next === smartPinnedModelRef.current) return;
      smartPinnedModelRef.current = next;
      setSmartPinnedModel(next);
      if (next) persistSmartModel(next);
      else clearPersistedSmartModel(sessionId);
    }, []);
    // A manual reasoning-level pick leaves Smart exactly like a manual
    // model pick; a preset's own default level (applied right after a
    // preset switch) must not — see handleThinkingLevelChange's `source`.
    const clearSmartModelForThinkingLevel = useCallback((sessionId: string, source: ThinkingLevelChangeSource, accepted: boolean) => {
      const next = clearSmartModelAfterThinkingLevelChange(smartPinnedModelRef.current, sessionId, source, accepted);
      if (next === smartPinnedModelRef.current) return;
      smartPinnedModelRef.current = next;
      setSmartPinnedModel(next);
      if (next) persistSmartModel(next);
      else clearPersistedSmartModel(sessionId);
    }, []);
  // The engine has carried out a switch the agent's `switch_model` tool made at
  // the user's request. Like a manual pick it leaves Smart; unlike an engine
  // fallback it raises no marker — it says once, in the chat, what happened.
  const settleAgentModelSwitch = useCallback((sessionId: string, switched: AgentModelSwitch) => {
    agentModelSwitchRef.current = null;
    pendingSmartSpawnRef.current = null;
    clearSmartModelProvenance(sessionId, true);
    setAutoModelSwitch(null);
    const notice = agentSwitchNotice(switched, switched.thinkingLevel ? thinkingLevelLabel(switched.thinkingLevel, translate) : "");
    addNoticeRef.current({ type: "info", message: translate(notice.key, notice.values) });
  }, [clearSmartModelProvenance]);
  // Guards stale branch/leaf context responses: two rapid navigate clicks must
  // not let the older response overwrite the newer branch's messages.
  const contextRequestSeqRef = useRef(0);
  // Mirror of the isCompacting state that survives render batching, so two
  // clicks in the same tick cannot double-send a compact command.
  const isCompactingRef = useRef(false);
  // Monotonic fence for reconnect snapshots: a GET started before a newer
  // compaction request must not overwrite the newer request when it resolves.
  const compactionGenerationRef = useRef(0);
  // Counts this page's own `compact` commands awaiting their response. The
  // response settles that request, so a manual_compaction_end frame must not.
  const compactRpcInFlightRef = useRef(0);
  // Set while an interrupt-and-reply (abort_and_prompt) is in flight: the
  // aborted turn's terminal agent_end must not tear down the new run that is
  // starting. Cleared on the new run's agent_start (or the intercept itself).
  const interruptReplyPendingRef = useRef(false);
  const agentRunningRef = useRef(false);
  // True from a provider call's start until a known safe step boundary. A
  // model command must never interrupt this stream on engines where close()
  // terminates the live response.
  const assistantProviderCallRef = useRef(false);
  const bashRunningRef = useRef(false);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  // Assigned after useSideQuestions below: connectEvents (declared earlier)
  // hands side-question frames to it without taking it as a dependency.
  const sideQuestionsRef = useRef<SideQuestions | null>(null);
  const initialScrollDoneRef = useRef(false);
  const pendingScrollToUserRef = useRef(false);
  // "Following": the viewport is pinned to the live tail. False once the user
  // scrolls up; every programmatic scroll is gated on it, and while it is
  // false the reader pin below holds the viewport on the same content instead.
  const completionScrollAllowedRef = useRef(true);
  // Non-null while a terminal run-end reload is replacing `messages` AND the
  // user was following at the bottom: holds the pre-reload array identity.
  // While set, follow scrolls stay instant; the layout effect below consumes
  // it before that commit paints.
  const completionRepinFromRef = useRef<AgentMessage[] | null>(null);
  // The reader pin. Captured on every user scroll while not following and
  // re-asserted after every commit and every content resize: the content
  // under the container's top edge stays exactly where the reader put it,
  // whatever the transcript does underneath — a token batch, a thinking box
  // opening or closing, the streaming bubble becoming a committed row, the
  // run's end folding the turn, the reload re-keying it. Named by transcript
  // identity (lib/transcript-anchor), not by DOM node, so a remount cannot
  // lose it the way browser scroll anchoring does.
  const readerAnchorRef = useRef<TranscriptAnchor | null>(null);
  readerProbeRef.current = () => ({ following: completionScrollAllowedRef.current, index: readerAnchorRef.current?.turnIndex ?? null });
  // The reader's anchor names a message by its index in the window. A page
  // prepended above them, or the head trimmed away, moves every index by the
  // same amount; apply that to the anchor BEFORE the pin layout effect below
  // re-asserts it. A replaced window (new epoch) voids the anchor.
  const anchorShiftSeenRef = useRef({ epoch: historyMeta.epoch, shift: historyMeta.shift });
  useLayoutEffect(() => {
    const seen = anchorShiftSeenRef.current;
    if (seen.epoch !== historyMeta.epoch) {
      readerAnchorRef.current = null;
    } else if (seen.shift !== historyMeta.shift && readerAnchorRef.current) {
      readerAnchorRef.current = { ...readerAnchorRef.current, turnIndex: readerAnchorRef.current.turnIndex + historyMeta.shift - seen.shift };
    }
    anchorShiftSeenRef.current = { epoch: historyMeta.epoch, shift: historyMeta.shift };
  }, [historyMeta.epoch, historyMeta.shift]);
  // The scrollTop our own last instant write landed on. A scroll event at
  // that value is our echo; any other value with no programmatic window open
  // is the user (or the browser's own anchoring) and recomputes `following`.
  const expectedScrollTopRef = useRef<number | null>(null);
  // Touch scrolling in flight (finger down, or momentum still delivering
  // scroll events). Pin corrections wait it out: a scrollTop write during
  // momentum on iOS can end the gesture.
  const touchActiveRef = useRef(false);
  const touchEndedAtRef = useRef(0);
  const lastScrollEventAtRef = useRef(0);
  // True once a run ended while the user was reading: the finished turn stays
  // in its live, unfolded layout until they return to the bottom, so the
  // content they are reading cannot fold away into a collapsed group.
  const [readerHoldsTail, setReaderHoldsTail] = useState(false);
  const readerHoldsTailRef = useRef(false);
  /** A run just ended under a reader: keep the finished turn in its live layout until they return to the bottom. */
  const holdTailForReader = useCallback(() => {
    if (completionScrollAllowedRef.current || readerHoldsTailRef.current) return;
    readerHoldsTailRef.current = true;
    setReaderHoldsTail(true);
  }, []);
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  const userScrollIntentUntilRef = useRef(0);
  const ignoreProgrammaticScrollUntilRef = useRef(0);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const newSessionLocalOnlyRef = useRef(false);
  // A manual reasoning-level pick made before this new chat has spawned —
  // leaves Smart exactly like an explicit model pick does (`newSessionModel
  // !== null`), so `ensureNewSession` and `isAutoModelSelection` both read
  // it through `newSessionSpawnPlan`. Reset when the user explicitly picks
  // Smart again (`selectSmartModel`).
  const manualPreSpawnLevelRef = useRef(false);
  const newSessionPromotedRef = useRef(false);
  const newSessionFirstSendRef = useRef(false);
  // Raw child-session events stream at token rate; coalesce the per-subagent
  // revision bumps to one per animation frame so an open dialog only re-pages
  // once per frame instead of per event.
  const subagentVersionFlushRef = useRef<Set<string> | null>(null);
  const subagentVersionFlushFrameRef = useRef<number | null>(null);
  // Delayed live-roster hydration after mount/reconnect; cancelled on unmount
  // so a stale get_subagents cannot target a session that was switched away.
  const rosterRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const promptRunIdRef = useRef(0);
  // Bumped on every roster clear (run end): in-flight get_subagents/history
  // responses from the finished run must not merge into the cleared (or next
  // run's) roster. The prompt runId alone is not enough — it is not
  // invalidated on terminal.
  const subagentRosterGenerationRef = useRef(0);
  const optimisticUserMessageKeyRef = useRef<string | null>(null);
  // Timers for scheduled outbox retries, keyed by clientMessageId, so a
  // manual Retry or a session switch can cancel a stale one.
  const outboxTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // The run id a wasIdle send believed it started, keyed by the outbox entry
  // it came from — the only thing a later delivery failure needs to decide
  // whether THIS entry's optimistic bubble/run state is still the current
  // one to roll back (a stale entry must never undo a newer run).
  const outboxOptimisticRunIdRef = useRef<Map<string, number>>(new Map());
  const loadedTranscriptSessionIdRef = useRef<string | null>(initialCachedData?.sessionId ?? null);
  const outboxInFlightRef = useRef<Set<string>>(new Set());
  // Ids of messages THIS page sent. While one is still `sending` its own delivery
  // owns it, so the reload recovery (transcript match / re-send) must leave it
  // alone: the optimistic bubble on screen is not proof the engine received it.
  const outboxLiveIdsRef = useRef<Set<string>>(new Set());
  // When the person last picked a model for a chat whose saved one was gone. A
  // send that was already out when they picked comes back refused afterwards, and
  // that refusal is stale: it goes out again instead of waiting for a pick.
  const modelRecoveredAtRef = useRef(0);
  const handledPromptResultErrorsRef = useRef<Set<string>>(new Set());
  const refreshOutboxLedgerRef = useRef<((sid: string, attempt?: number) => void) | null>(null);
  const eventCoalescerRef = useRef<MessageUpdateCoalescer | null>(null);
  if (eventCoalescerRef.current === null) {
    eventCoalescerRef.current = createMessageUpdateCoalescer((event) => {
      handleAgentEventRef.current?.(event as AgentEvent);
    });
  }
  const eventCoalescer = eventCoalescerRef.current;



  const currentModel = currentModelOverride ?? data?.context.model ?? pendingModel ?? null;
  // For existing sessions, the live state's resolved model wins over the
  // session file's entry: omp may have fallen back to the default model when
  // the recorded one is gone (disabled provider, renamed id), and the file
  // entry then describes a model that is not actually running. pendingModel
  // stays at the bottom (below the file entry) — it only fills the gap while
  // a brand-new session has no file data yet, and a failed new-session
  // set_model must not mask omp's actual resolved model.
  const displayModel = isNew
    ? (newSessionModel ?? newSessionDefaultModel)
    : (currentModelOverride ?? (liveModelMeta
        ? { provider: liveModelMeta.provider, modelId: liveModelMeta.modelId }
        : data?.context.model ?? pendingModel));
  const displayModelProvider = displayModel?.provider;
  const displayModelId = displayModel?.modelId;
  const persistedContextUsage = useMemo(
    () => derivePersistedContextUsage(
      // A window away from the live end holds no newest turn: read the
      // server's account of it instead of an older page's last assistant.
      historyMeta.newerCursor === null ? messages : NO_MESSAGES,
      displayModelProvider === undefined || displayModelId === undefined
        ? null
        : { provider: displayModelProvider, modelId: displayModelId },
      modelList,
      data?.historyStats?.latestAssistant,
    ),
    [messages, historyMeta.newerCursor, displayModelProvider, displayModelId, modelList, data?.historyStats?.latestAssistant],
  );
  const contextUsage = liveContextUsage ?? persistedContextUsage;
  const contextUsageRef = useRef(contextUsage);
  contextUsageRef.current = contextUsage;

  const sessionStats = useMemo(() => {
    // Usage that is real but absent from `messages`: every subagent's own
    // transcript (omp writes those beside the parent file, where the session
    // walk never looks) plus engines that report usage as stream frames. Both
    // are counted once, at the event that reported them — the subagent roster's
    // per-child tokens/cost are DISPLAY values for those very events, so adding
    // them here would count every child twice.
    const external = addUsageTotals(subagentUsage ?? emptyUsageTotals(), engineUsage ?? emptyUsageTotals());
    if (sessionStatsOverride) {
      // The engine's own account of the session, left exactly as it reported
      // it. omp's getSessionStats already folds subagent usage in from each
      // `task` toolResult's `details.usage` rollup (session/session-stats.ts),
      // so adding `external` here would count the children a second time —
      // once from the rollup and once from their transcripts. Where that rollup
      // is absent (async/detached spawns never write it) omp under-reports, but
      // silently doubling a number this UI did not compute is the worse of the
      // two errors: it cannot be told apart from real spend.
      return { ...sessionStatsOverride, contextUsage: contextUsage ?? undefined };
    }
    // A windowed transcript holds only part of the chat, so whole-chat totals
    // come from the server's `historyStats` (taken over the full branch when
    // the window was fetched) plus whatever completed live since: the messages
    // past `persisted`, which the server's snapshot cannot have counted.
    const stats = data?.historyStats;
    const counted = stats ? messages.slice(historyMeta.persisted) : messages;
    let userMessages = stats?.userMessages ?? 0;
    let assistantMessages = stats?.assistantMessages ?? 0;
    let toolResults = stats?.toolResults ?? 0;
    let toolCalls = stats?.toolCalls ?? 0;
    for (const msg of counted) {
      if (msg.role === "user") userMessages += 1;
      if (msg.role === "toolResult") toolResults += 1;
      if (msg.role !== "assistant") continue;
      assistantMessages += 1;
      toolCalls += msg.content.filter((c) => c.type === "toolCall").length;
    }
    const usage = addUsageTotals(stats?.usage ?? emptyUsageTotals(), aggregateMessageUsage(counted), external, data?.modelUsage ?? emptyUsageTotals());
    const tokens = {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      total: usageTokenTotal(usage),
    };
    const totalMessages = (stats?.totalMessages ?? 0) + counted.length;
    if (tokens.total === 0 && totalMessages === 0) return null;
    const editRejections: Record<string, number> = { ...(stats?.editRejections ?? {}) };
    for (const [reason, count] of Object.entries(countEditRejections(counted))) {
      editRejections[reason] = (editRejections[reason] ?? 0) + count;
    }
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
      totalMessages,
      tokens,
      cost: usage.cost,
      // Absent rather than empty when nothing failed (or the engine predates
      // the reason): the panel then shows no row at all.
      ...(Object.keys(editRejections).length > 0 ? { editRejections } : {}),
      // Absent rather than empty when nothing was flagged: the UI reads absence
      // as "no per-model signal", never as "everything was priced".
      ...(usage.unpricedModels.length > 0 ? { unpricedModels: usage.unpricedModels } : {}),
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, historyMeta.persisted, sessionStatsOverride, subagentUsage, engineUsage, contextUsage, data?.filePath, data?.modelUsage, data?.historyStats, session?.id, session?.name]);

  // The web-hosted goal below is the FALLBACK for an engine with no native goal
  // mode (older omp, pi, ACP). Keep it scoped to its session so switching
  // conversations never leaks objectives; the native goal is re-read from the
  // engine's state for the session being opened.
  useEffect(() => {
    const sid = session?.id;
    const smart = sid ? readPersistedSmartModel(sid) : null;
    smartPinnedModelRef.current = smart;
    setSmartPinnedModel(smart);
    setActivePlan(null);
    setGoal(null);
    setGoalBusy(null);
    if (!sid) {
      setActiveGoal(null);
      return;
    }
    setActiveGoal(parseActiveGoal(sessionStorage.getItem(`${SESSION_STORAGE_PREFIXES.goal}${sid}`)));
  }, [session?.id]);

  // Runtime usage belongs to one session identity. Never carry it into a
  // different existing session or a newly composed workspace.
  useEffect(() => {
    setLiveContextUsage(null);
    setEngineUsage(null);
    setSubagentUsage(null);
    setPlanOverlay(null);
  }, [session?.id, newSessionCwd]);

  // A plan request is in progress only for its current agent turn.
  useEffect(() => {
    if (!agentRunning) setActivePlan(null);
  }, [agentRunning]);

  // First phase that still has unfinished work; null once everything is done
  // (or no todo list exists), which hides the status-line suffix.
  const currentTodoPhase = useMemo(() => {
    for (let index = 0; index < todoPhases.length; index++) {
      const phase = todoPhases[index];
      const tasks = Array.isArray(phase?.tasks) ? phase.tasks : [];
      const done = tasks.filter((task) => task.status === "completed").length;
      if (tasks.some((task) => task.status === "pending" || task.status === "in_progress")) {
        return { name: phase.name, index: index + 1, phaseCount: todoPhases.length, done, total: tasks.length };
      }
    }
    return null;
  }, [todoPhases]);

  // Merge a batch of roster entries, keeping live frames over history.
  // Merge a batch of roster entries, keeping live frames over history.
  // `skipNewerThan` lets callers refuse to overwrite entries updated by live
  // frames after a point-in-time snapshot was requested (a snapshot taken
  // while a child ran must not regress its later terminal lifecycle status).
  const mergeSubagents = useCallback((incoming: SubagentInfo[], options?: { skipNewerThan?: number }) => {
    if (!incoming.length) return;
    const skipNewerThan = options?.skipNewerThan;
    setSubagents((prev) => {
      const byId = new Map(prev.map((subagent) => [subagent.id, subagent]));
      for (const entry of incoming) {
        const existing = byId.get(entry.id);
        if (existing && skipNewerThan !== undefined && (existing.lastUpdate ?? 0) >= skipNewerThan) continue;
        if (!existing) {
          // A terminal frame for an id this roster never saw, landing outside
          // a run (late detached completion, out-of-order frame), is
          // archaeology: adding it would resurrect a chip the run-end prune
          // just removed. A *running* subagent is always adopted.
          if (entry.status !== "started" && !agentRunningRef.current) continue;
          byId.set(entry.id, entry);
          continue;
        }
        byId.set(entry.id, withModelHandoff(existing, entry));
      }
      // Preserve insertion order (chronological): live frames arrive as they
      // happen and existing entries keep their position on update. Sorting by
      // `index` would interleave task calls, since omp restarts the index for
      // every call.
      return [...byId.values()];
    });
  }, []);

  // Subagent usage summed server-side from the children's own transcripts.
  // A fresh snapshot, not a delta: the route re-sums every child transcript
  // on each call, so this REPLACES the running total — it sharpens while
  // children work and settles at run end. The roster itself is deliberately
  // NOT recovered from disk: the composer panel is a live view of the
  // CURRENT run, and seeding it with every subagent the session ever ran is
  // what bloated long conversations to 20+ stale chips. Past runs stay
  // reachable through each task call's in-message summary (TaskResultPanel).
  const refreshSubagentUsage = useCallback(async (sid: string, fresh = false) => {
    // Engines with no subagent vocabulary have nothing to sum, and this
    // fired on EVERY loadSession — a request that could only answer empty.
    if (opts.subagentsCapable === false) return;
    const generation = subagentRosterGenerationRef.current;
    try {
      // `fresh` makes the server wait for the rescan instead of answering with the
      // chat's previous total, so the one follow-up below always lands the new one.
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/subagents${fresh ? "?fresh=1" : ""}`);
      if (!res.ok) return;
      const data = await res.json() as { subagentUsage?: UsageTotals | null; stale?: boolean };
      // Fence AFTER the awaited json: the session or roster generation may
      // have changed while the response was in flight.
      if (sessionIdRef.current !== sid || subagentRosterGenerationRef.current !== generation) return;
      setSubagentUsage(data.subagentUsage ?? null);
      // The server answered with the previous total while it rescans: read once
      // more, waiting for the scan, so a finished chat's corrected total shows.
      if (data.stale && !fresh) void refreshSubagentUsage(sid, true);
    } catch {
      // Best effort; the headline just misses child usage until the next call.
    }
  }, [opts.subagentsCapable]);

  // Hydrate the LIVE roster from get_subagents. The registry only holds
  // currently-running subagents, so this fills gaps after an SSE reconnect or
  // a missed lifecycle frame; it never reports finished runs.
  const refreshSubagentRoster = useCallback(async (sid: string) => {
    // Engines without subagents answer get_subagents with an "unsupported"
    // 400 — tolerated by design, but asking anyway means a console error on
    // every send for Claude, Codex and any ACP engine. The capability is
    // already known; respect it.
    if (opts.subagentsCapable === false) return;
    const requestedAt = Date.now();
    const runId = promptRunIdRef.current;
    const generation = subagentRosterGenerationRef.current;
    try {
      const result = await sendAgentCommand<{ subagents?: SubagentSnapshotLike[] }>(sid, { type: "get_subagents" });
      // Fence: the request may resolve after the user switched sessions, the
      // run ended and a new prompt started, or the roster was cleared — its
      // snapshot belongs to a different roster generation and must not merge
      // or prune the new one.
      if (sessionIdRef.current !== sid || promptRunIdRef.current !== runId || subagentRosterGenerationRef.current !== generation) return;
      const snapshots = (result.subagents ?? [])
        .map(parseSubagentSnapshot)
        .filter((subagent): subagent is SubagentInfo => subagent !== undefined);
      // The snapshot is a point-in-time view: never overwrite entries that
      // live frames updated after the request was made (their state is newer).
      mergeSubagents(snapshots, { skipNewerThan: requestedAt });
      // The registry deletes a subagent before get_subagents returns once its
      // lifecycle is terminal, so a live entry missing from the snapshot means
      // a terminal frame was missed over SSE. Drop it; history recovery and
      // fresh lifecycle frames remain authoritative for other entries. Entries
      // updated AFTER the snapshot was requested are newer than the registry
      // state we got and must survive the prune.
      const liveIds = new Set(snapshots.map((s) => s.id));
      setSubagents((prev) => {
        const next = prev.filter((s) => s.source !== "live" || liveIds.has(s.id) || (s.lastUpdate ?? 0) >= requestedAt);
        return next.length === prev.length ? prev : next;
      });
      // Child transcripts grew while this ran — refresh the usage headline.
      void refreshSubagentUsage(sid);
    } catch {
      // Best effort: subagent_lifecycle/progress frames are the primary source.
    }
  }, [mergeSubagents, refreshSubagentUsage, opts.subagentsCapable]);

  // Clear per-run activity state at run end. MUST also cancel the pending
  // version-flush rAF: a queued subagent_event flush would otherwise repopulate
  // the version map for dead subagent ids right after the clear.
  const resetSubagentActivityState = useCallback(() => {
    if (subagentVersionFlushFrameRef.current !== null) {
      cancelAnimationFrame(subagentVersionFlushFrameRef.current);
      subagentVersionFlushFrameRef.current = null;
    }
    subagentVersionFlushRef.current = null;
    setSubagentEvents({});
    setSubagentTranscriptVersions({});
  }, []);

  // Monotonic sequence for authoritative model syncs. Every async sync
  // (state fetch, model_changed GET) captures a token at START and only
  // applies its snapshot if it is still the newest — a slow stale response
  // can never clobber a newer one (e.g. an old model_changed GET landing
  // after the user picked another model).
  const authoritativeModelSeqRef = useRef(0);
  const beginAuthoritativeModelSync = useCallback((): number => {
    authoritativeModelSeqRef.current += 1;
    return authoritativeModelSeqRef.current;
  }, []);
  /** Invalidate controls whose reply belongs to a different session or model. */
  const updateSessionControlScope = useCallback((sid: string | null, model: ScopedModel, preserveFastModePending = false) => {
    const next = sessionControlScope(sid, model);
    const previous = modelSwitchScopeRef.current;
    modelSwitchScopeRef.current = next;
    if (previous.sessionId !== next.sessionId) {
      recentUserModelPicksRef.current = [];
      retryErrorByJobRef.current.clear();
      // Another session's configured selector is unknown until its own
      // thinking_level_changed says so: fall back to the effective level.
      thinkingConfiguredAutoRef.current = false;
      // Another session's usage-limit stage is unknown until its own read.
      setUsageLimit(null);
    }
    const pendingModelSwitch = modelSwitchPendingRef.current;
    if (pendingModelSwitch && pendingModelSwitch.scope.sessionId !== next.sessionId) {
      writeModelSwitchPending(null);
    }
    if (!sameSessionControlScope(fastModeScopeRef.current, next)) {
      fastModeScopeRef.current = next;
      fastModeActiveRef.current = undefined;
      fastModeInactiveNoticeScopeRef.current = null;
      setFastModeActive(undefined);
      setFastModeUnavailable(false);
      // Slow-mode support follows the model: unknown until the new one's read.
      setSlowMode(null);
      if (!preserveFastModePending) {
        fastModePendingRequestRef.current += 1;
        fastModePendingLatchRef.current = false;
        setFastModePending(false);
      }
    }
    if (!sameSessionControlScope(thinkingLevelScopeRef.current, next)) {
      thinkingLevelScopeRef.current = next;
      thinkingLevelPendingRequestRef.current += 1;
      setThinkingLevelPending(false);
      setThinkingLevelTarget(null);
      setThinkingLevelDeferred(null);
    }
    return next;
  }, [writeModelSwitchPending]);


  // Authoritative resolved-model sync (model_changed / config_update events,
  // post-command refreshes). A runtime model switch (retry-fallback, prewalk
  // hand-off, /model) supersedes the user's last explicit pick — the composer
  // must reflect the model actually running. `token` guards stale async
  // snapshots; synchronous event payloads apply unconditionally. Returns
  // whether the snapshot was applied — callers must drop ALL state derived
  // from a stale response (including its thinking level), not just the model.
  const applyAuthoritativeModel = useCallback((model: ThinkingModelMeta | null, token?: number): boolean => {
      if (token !== undefined && token !== authoritativeModelSeqRef.current) return false;
      authoritativeModelSeqRef.current += 1;
      const sessionId = sessionIdRef.current;
      updateSessionControlScope(sessionId, model ? { provider: model.provider, modelId: model.modelId } : null);
      setLiveModelMeta(model);
      if (!model) return true;
      lastAuthoritativeModelRef.current = { provider: model.provider, modelId: model.modelId };
      const resolvedModel = { provider: model.provider, modelId: model.modelId };
      settlePendingModelSwitch(sessionId, resolvedModel);
      // A switch the agent made at the user's request has now landed: it leaves
      // Smart (below finds none left to advance) instead of looking engine-made.
      const agentSwitch = agentSwitchSettledByModel(agentModelSwitchRef.current, sessionId, resolvedModel, Date.now());
      if (sessionId && agentSwitch) settleAgentModelSwitch(sessionId, agentSwitch);
      if (!assistantProviderCallRef.current) dispatchPendingModelSwitchRef.current?.();
      // A Smart new session's first resolved model is explicit Smart provenance,
      // even when ensure_session sent the configured default as a concrete model.
      if (sessionId && pendingSmartSpawnRef.current === sessionId) {
        pendingSmartSpawnRef.current = null;
        setSmartModelProvenance(resolveSmartModel({ forSession: sessionId }, sessionId, resolvedModel));
      } else if (sessionId) {
        const smart = smartModelForSession(smartPinnedModelRef.current, sessionId);
        if (smart) setSmartModelProvenance(advanceSmartModelForAutomaticChange(smart, sessionId, resolvedModel));
      }
      setCurrentModelOverride((prev) =>
        prev && (prev.provider !== model.provider || prev.modelId !== model.modelId) ? null : prev
      );
      return true;
    }, [setSmartModelProvenance, settleAgentModelSwitch, settlePendingModelSwitch, updateSessionControlScope]);

  // Lightweight live-state sync after composer commands. A command against an
  // idle-disposed session restarts omp, which re-resolves the model from the
  // session file — the freshly resolved model (and clamped thinking level)
  // must reach the composer so the ladder/active level match reality.
  /** Adopt a session-scoped catalog off get_state. Engines with a global
   * registry never send these fields, and an absent field must not be read as
   * "the agent withdrew its selector" — only an explicit report replaces
   * what is held. */
  const adoptSessionModels = useCallback((state: AgentStateResponse | null | undefined) => {
    if (!state || state.modelSelectable === undefined) return;
    const list = readSessionModels(state);
    const selectable = state.modelSelectable === true && list.length > 0;
    setSessionModels((current) => {
      if (current.selectable === selectable
        && current.list.length === list.length
        && current.list.every((entry, index) => entry.provider === list[index].provider && entry.id === list[index].id && entry.name === list[index].name)) {
        return current;
      }
      return { list, selectable };
    });
  }, []);

  /** Adopt the session's mode list off get_state. Unlike models there is no
   * global registry to fall back on, so an absent field IS the answer: this
   * session offers no modes, and whatever an earlier one published must go. */
  // Bumped by every set_mode. A state fetch captures it BEFORE the request
  // goes out and adopts nothing if it moved while the response was in
  // flight: that snapshot predates the switch and would put the picker back
  // to the old mode until the next fetch.
  const modeSyncSeqRef = useRef(0);
  const adoptSessionModes = useCallback((state: AgentStateResponse | null | undefined, sid: string, seq: number) => {
      if (seq !== modeSyncSeqRef.current) return;
      const options = readSessionModes(state);
      const reported = typeof state?.currentModeId === "string" ? state.currentModeId : null;
      const current = reported && options.some((option) => option.id === reported) ? reported : (options[0]?.id ?? null);
      setSessionModes((held) => {
        if (held.forSession === sid && held.current === current
          && held.options.length === options.length
          && held.options.every((option, index) => option.id === options[index].id && option.name === options[index].name && option.description === options[index].description)) {
          return held;
        }
        return { forSession: sid, options, current };
      });
    }, []);
  const adoptSessionPromptCapabilities = useCallback((state: AgentStateResponse | null | undefined, sid: string) => {
    const bits = sessionPromptCapabilityBits(state);
    setHeldPromptCapabilities((held) => adoptPromptCapabilityBits(held, sid, bits));
  }, []);
  /** Fold the goal a state read reported into the panel. A state without the
   *  `goal` key (older omp, pi, ACP) says nothing about goals and changes
   *  nothing; `null` means the engine has none. Reports can arrive out of order
   *  (a poll answered from cache racing a frame), which `adoptGoal` resolves by
   *  the engine's own change stamps. */
  const adoptGoalState = useCallback((state: AgentStateResponse | null | undefined, sid: string) => {
    if (!state || !("goal" in state) || sessionIdRef.current !== sid) return;
    const ageMs = typeof state.goalAgeMs === "number" ? state.goalAgeMs : 0;
    const reported = parseGoalModeState(state.goal);
    setGoal((prev) => adoptGoal(prev, { state: reported, now: Date.now(), ageMs }));
  }, []);
  /** Adopt Fast only after the owning model snapshot won its race. */
  const adoptFastModeState = useCallback((state: AgentStateResponse | null | undefined, sid: string): boolean => {
    if (sessionIdRef.current !== sid || !sameSessionControlScope(fastModeScopeRef.current, sessionControlScope(sid, state?.model ? {
      provider: state.model.provider,
      modelId: state.model.id,
    } : null))) return false;

    const enabled = state?.fastModeEnabled;
    const active = state?.fastModeActive;
    const wasActive = fastModeActiveRef.current;
    if (typeof enabled === "boolean") setFastModeEnabled(enabled);
    fastModeActiveRef.current = active;
    setFastModeActive(active);

    const scopeKey = [fastModeScopeRef.current.sessionId, fastModeScopeRef.current.provider, fastModeScopeRef.current.modelId].join("\u0000");
    if (active === true) {
      setFastModeUnavailable(false);
      fastModeInactiveNoticeScopeRef.current = null;
    } else if (enabled === true && wasActive === true && fastModeInactiveNoticeScopeRef.current !== scopeKey) {
      fastModeInactiveNoticeScopeRef.current = scopeKey;
      addNoticeRef.current({ type: "info", message: translate("agentSession.fastModeInactive") });
    }

    // `/slow` and the usage-limit stage ride the same get_state snapshot and
    // the same model scope: whether a model has a slow mode, and the account
    // the stage belongs to, both change with the model.
    const slow = deriveSlowModeState(state);
    setSlowMode((current) => (current && slow && current.enabled === slow.enabled && current.scope === slow.scope ? current : slow));
    const limit = readUsageLimit(state?.usageLimit);
    setUsageLimit((current) => (sameUsageLimit(current, limit) ? current : limit));
    const seen = usageLimitSeenRef.current;
    const previousLimit = seen && seen.sessionId === sid ? seen.limit : undefined;
    usageLimitSeenRef.current = { sessionId: sid, limit };
    const announce = usageLimitStageToAnnounce(previousLimit, limit);
    if (limit && announce) {
      const text = describeUsageLimit(limit, translate, (iso) => formatResetTime(iso, currentLocale(), Date.now()));
      addNoticeRef.current({ type: "warning", message: text.notice, dedupeKey: `usage-limit:${sid}:${announce}` });
    }
    return true;
  }, []);


  // The context figure's live value is the engine's newest answer, whichever
  // read brought it: every read takes a ticket first, so an older answer that
  // arrives late changes nothing.
  const [contextUsageOrder] = useState(() => new ReadOrder());
  const adoptContextUsage = useCallback((
    answer: { running?: boolean; state?: { contextUsage?: unknown } | null } | null | undefined,
    ticket: number,
  ) => {
    if (!answer) return;
    const value = answer.state?.contextUsage;
    // No engine for this session: its file is the account again.
    if (value === undefined && answer.running !== false) return;
    if (!contextUsageOrder.accept(ticket)) return;
    const usage = value === undefined ? null : readLiveContextUsage(value);
    setLiveContextUsage(usage);
    const after = usage?.tokens ?? null;
    if (after !== null) setContextRewrite((rewrite) => (rewrite && rewrite.after === null ? { ...rewrite, after } : rewrite));
  }, [contextUsageOrder]);
  // Read it again when something moved it and no other read is coming: at most
  // one request out and one waiting, however many events asked.
  const [refreshContextUsage] = useState(() => createTrailingRunner(async (sid) => {
    const ticket = contextUsageOrder.ask();
    try {
      // A read that never answers (the device slept with it out) must not hold the next one up.
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/state`, { signal: AbortSignal.timeout(CONTEXT_READ_TIMEOUT_MS) });
      if (!res.ok) return;
      const answer = await res.json() as LiveAgentState;
      if (sessionIdRef.current === sid) adoptContextUsage(answer, ticket);
    } catch {
      // The next event or page wake reads it again.
    }
  }));
  // A compaction rewrote the engine's context: the figure held, and every read
  // already out, describe one that no longer exists.
  const contextRewritten = useCallback((sid: string) => {
    setContextRewrite({ before: contextUsageRef.current?.tokens ?? null, after: null });
    contextUsageOrder.supersede();
    setLiveContextUsage((live) => live && unknownContextUsage(live.contextWindow));
    void refreshContextUsage(sid);
  }, [contextUsageOrder, refreshContextUsage]);

  const refreshLiveModelState = useCallback(async (sid: string): Promise<boolean> => {
    const token = beginAuthoritativeModelSync();
    const modeSeq = modeSyncSeqRef.current;
    const contextTicket = contextUsageOrder.ask();
    try {
      const res = await fetch("/api/sessions/" + encodeURIComponent(sid) + "/state");
      if (!res.ok) return false;
      const agentState = await res.json() as { running: boolean; state?: AgentStateResponse };
      if (sessionIdRef.current !== sid) return false;
      adoptContextUsage(agentState, contextTicket);
      adoptSessionModels(agentState.state);
      adoptSessionModes(agentState.state, sid, modeSeq);
      adoptSessionPromptCapabilities(agentState.state, sid);
      const applied = applyAuthoritativeModel(toThinkingModelMeta(agentState.state?.model, agentState.state?.thinkingLevels), token);
      if (!applied) return false; // stale snapshot — drop its derived state too
      if (agentState.state) setPendingRefusalDecision(readRefusalDecision(agentState.state.pendingRefusalDecision));
      if (agentState.state?.thinkingLevel !== undefined) {
        adoptThinkingLevel(agentState.state.thinkingLevel, agentState.state.configuredThinkingLevel, agentState.state.pendingThinkingLevel);
      }
      adoptFastModeState(agentState.state, sid);
      if (agentState.state?.autoRetryEnabled !== undefined) setAutoRetryEnabled(agentState.state.autoRetryEnabled);
      if (agentState.state?.interruptMode !== undefined) setInterruptMode(agentState.state.interruptMode);
      if (agentState.state?.autoCompactionEnabled !== undefined) setAutoCompactionEnabled(agentState.state.autoCompactionEnabled);
      if (agentState.state?.steeringMode !== undefined) setSteeringMode(agentState.state.steeringMode);
      if (agentState.state?.followUpMode !== undefined) setFollowUpMode(agentState.state.followUpMode);
      return agentState.state?.thinkingLevel !== undefined;
    } catch {
      // Best effort; the next loadSession/reconcile re-syncs.
      return false;
    }
  }, [adoptContextUsage, contextUsageOrder, adoptFastModeState, adoptThinkingLevel, applyAuthoritativeModel, beginAuthoritativeModelSync, adoptSessionModels, adoptSessionModes, adoptSessionPromptCapabilities]);

  /**
   * Adopt a `get_state.pendingPermissions` snapshot.
   *
   * This is what makes a reload survivable: the permission_request event fired
   * before this page existed, so state is the only place the open request can
   * still be found. It runs on every reconcile poll too, so the array identity
   * is kept when the same requests are still open — a fresh array every 15s
   * would re-render the card (and reset nothing, but churn everything below
   * it) for no reason.
   */
  const adoptPermissionRequests = useCallback((raw: unknown) => {
    const next = readPermissionRequests(raw);
    setPermissionRequests((prev) => (
      prev.length === next.length && prev.every((request, index) => request.requestId === next[index].requestId)
        ? prev
        : next
    ));
  }, []);

  /**
   * Adopt a `get_state.pendingUiRequests` snapshot: the question cards an ACP engine is blocked on. The stream
   * replays them too, but a page that reads state first (a new chat, a reload) must not depend on that race. The
   * open card of the same id is kept as it is (its walk and settling flags); a form card the engine no longer
   * lists was answered or withdrawn elsewhere, so it goes. Undefined (an engine that reports none) changes nothing.
   */
  const adoptPendingUiRequests = useCallback((raw: unknown) => {
    if (!Array.isArray(raw)) return;
    const first = raw.find((item) => isRecord(item) && item.method === "form" && typeof item.id === "string" && typeof item.html === "string");
    const next: ExtensionUiDialogRequest | null = first ? { type: "extension_ui_request", id: first.id, method: "form", html: first.html } : null;
    setExtensionDialog((current) => (next ? (current?.id === next.id ? current : next) : current?.method === "form" ? null : current));
  }, []);

  // Ref, not a dependency: loadSession must stay identity-stable across a
  // preference toggle (a new identity would re-run the mount effect and
  // reload the open session mid-run).
  const thinkingDefaultExpandedRef = useRef(thinkingDefaultExpanded === true);
  thinkingDefaultExpandedRef.current = thinkingDefaultExpanded === true;

  // Same reasoning: the engine's display name is read from deep inside the
  // event handler and the connect path, neither of which may change identity
  // when /api/info finally answers. "Cody" is the placeholder until it does,
  // so a notice never renders with an empty hole where a name belongs.
  const engineNameRef = useRef(opts.engineName ?? "Cody");
  engineNameRef.current = opts.engineName ?? "Cody";
  const onToolResultRef = useRef(onToolResult);
  onToolResultRef.current = onToolResult;

  /**
   * Load a session's transcript tail (and optionally its live state). A reader
   * who scrolled into history keeps the pages they loaded (`mergeTail`), and one
   * who navigated away from the live end is not pulled back; `showLoading`
   * (a first open or an explicit retry) and `forceWindow` (Jump to latest, a
   * structural change such as a fork or compaction) take the fresh tail.
   * `onTranscript` gets the messages as they land, null when the chat has no file.
   */
  const loadSession = useCallback(async (sid: string, showLoading = false, includeState = false, fenceRunId?: number, signal?: AbortSignal, forceWindow = false, onTranscript?: (messages: AgentMessage[] | null) => void) => {
    if (showLoading) setLoading(true);
    const params = new URLSearchParams({ deferMedia: "1" });
    // Window the transcript: the server answers with the newest page and the
    // cursors to walk the rest (a side chat is small and shown whole).
    if (sessionKind !== "sidebar") params.set("page", "1");
    // Thinking text is deferred only when blocks start collapsed. With the
    // show-thinking preference on, a deferred block mounts expanded but
    // EMPTY: the load's pin-to-bottom lands first and per-block fetches
    // then regrow the transcript above the viewport — the visible bounce
    // when a run ends (the terminal reload takes this exact path), plus one
    // HTTP request per thinking block. Ship the text inline instead.
    if (!thinkingDefaultExpandedRef.current) params.set("deferThinking", "1");
    // Transcript and state are independent — fire both now. Sequentially
    // awaiting the transcript before even starting the state fetch cost a
    // full extra round trip on every session switch for no reason, and a
    // slow (or, before the server bounded it, unbounded) get_state must
    // never delay the transcript's own paint — see the loading release below.
    const transcriptFetch = fetch(`/api/sessions/${encodeURIComponent(sid)}?${params}`, signal ? { signal } : undefined);
    const contextTicket = includeState ? contextUsageOrder.ask() : 0;
    const stateFetch = includeState
      ? fetch(`/api/sessions/${encodeURIComponent(sid)}/state`, signal ? { signal } : undefined)
      : null;
    // Created eagerly above (to fire alongside the transcript fetch) but only
    // awaited below if the transcript stage actually reaches that point — an
    // early return (404, error, or an abort) must not leave this rejecting
    // into the void as an unhandled promise rejection. Attaching a no-op
    // catch here does not consume the rejection: the real await below still
    // observes and handles it independently.
    stateFetch?.catch(() => {});
    // What the session FILE says about the goal; it only decides when no engine
    // is running for this session (the state read below answers for a live one).
    let persistedGoal: GoalModeState | null = null;

    try {
      const res = await transcriptFetch;
      if (res.status === 404) {
        if (sessionIdRef.current === sid) loadedTranscriptSessionIdRef.current = sid;
        // A 404 on a session this instance has already painted (a cache hit
        // on mount, or an earlier load this same mount) is a transient
        // hiccup, not proof the conversation is gone — keep showing it
        // rather than blanking to "no messages". A session that has
        // genuinely never painted (brand new, file not flushed yet) still
        // gets the original empty state.
        if (messagesRef.current.length > 0) {
          addNoticeRef.current({ type: "error", message: translate("agentSession.reloadFailed"), dedupeKey: `reload-failed:${sid}` });
        } else if (showLoading) {
          setData(null);
          setActiveLeafId(null);
          setHistoryWindow(emptyWindow(++windowEpochRef.current));
          setError(null);
        }
        onTranscript?.(null);
        return null;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as SessionData;
      if (sessionIdRef.current !== sid) return null;
      noteSessionEngine(sid, (d as { engine?: unknown }).engine);
      // A terminal reload for a finished run must not overwrite the messages
      // of a run that started while this fetch was in flight (it would delete
      // the new run's optimistic user bubble).
      if (fenceRunId !== undefined && promptRunIdRef.current !== fenceRunId) return null;
      loadedTranscriptSessionIdRef.current = sid;
      onTranscript?.(d.context.messages);
      for (const result of viewerResultsOfLastTurn(d.context.messages)) onToolResultRef.current?.(result, sid);
      setData(withoutTranscript(d));
      setActiveLeafId(d.leafId);
      tailAdoptedCountRef.current += 1;
      // Messages a switch's fast attach already received that this
      // transcript, read before they were written, lacks stay.
      const fastTail = fastTailRef.current;
      const delivered = fastTail?.sid === sid ? fastTail.delivered : null;
      if (delivered) fastTailRef.current = null;
      const holdReader = !showLoading && !forceWindow;
      const tail = windowFromContext(d.context, ++windowEpochRef.current);
      const reading = !readerProbeRef.current().following;
      setHistoryWindow((current) => {
        // A window showing another branch is not comparable with the session's
        // own tail: that reload takes the tail wholesale, as it always has.
        const keepReader = holdReader && current.messages.length > 0 && branchLeafRef.current?.epoch !== current.meta.epoch;
        if (keepReader && isDetached(current)) {
          // The reader is somewhere in history: leave them there and say live moved on.
          return { ...current, meta: { ...current.meta, liveAhead: true, totalMessages: tail.meta.totalMessages ?? current.meta.totalMessages } };
        }
        let next = keepReader ? mergeTail(current, tail, reading).window : tail;
        if (delivered) next = { ...next, messages: withDeliveredTail(next.messages, current.messages, delivered) };
        return settleHistoryWindow(next, readerProbeRef.current());
      });
      setTodoPhases(d.context.todoPhases ?? []);
      if (d.planOverlay !== undefined) setPlanOverlay(readPlanOverlay(d.planOverlay) ?? null);
      persistedGoal = parseGoalModeState(d.context.goal);
      // Child-transcript usage for the headline. The roster is NOT seeded
      // from history — it is a live view of the current run only.
      void refreshSubagentUsage(sid);
      setCurrentModelOverride(null);
      setError(null);
      if (d.context.thinkingLevel && d.context.thinkingLevel !== "off") {
        setThinkingLevel(d.context.thinkingLevel as ThinkingLevelOption);
      }
      setCachedSessionData(sid, d);
    } catch (e) {
      if (signal?.aborted) return null;
      // Never blank a transcript the user is already looking at (a cache hit
      // on mount, or an earlier load this mount) — keep it and say the
      // refresh failed, instead of replacing real messages with a bare
      // error screen.
      if (messagesRef.current.length > 0) {
        addNoticeRef.current({ type: "error", message: translate("agentSession.reloadFailed"), dedupeKey: `reload-failed:${sid}` });
      } else {
        setError(String(e));
      }
      return null;
    } finally {
      // Release the transcript gate HERE, at the transcript's own settle —
      // never at the end of the state sync below. A slow get_state must not
      // hold the whole transcript hostage behind "Loading session…" when the
      // messages are already in hand.
      if (showLoading) setLoading(false);
    }
    if (!stateFetch) return null;

    try {
      // Capture the sequence token BEFORE the fetch: a response snapshotted
      // earlier must not mint a fresh token on arrival and clobber a newer
      // sync that started while this request was in flight.
      const token = beginAuthoritativeModelSync();
      const modeSeq = modeSyncSeqRef.current;
      const stateRes = await stateFetch;
      if (!stateRes.ok) throw new Error(`HTTP ${stateRes.status}`);
      const agentState = await stateRes.json() as LiveAgentState;
      if (sessionIdRef.current !== sid) return null;
      if (fenceRunId !== undefined && promptRunIdRef.current !== fenceRunId) return null;

      const liveState = agentState.state;
      adoptContextUsage(agentState, contextTicket);
      dispatchCompactionStatus({ type: "reconcile", sessionId: sid, active: liveState?.isCompacting === true, now: Date.now() });
      adoptSessionModels(liveState);
      adoptSessionModes(liveState, sid, modeSeq);
      adoptSessionPromptCapabilities(liveState, sid);
      const modelApplied = applyAuthoritativeModel(toThinkingModelMeta(liveState?.model, liveState?.thinkingLevels), token);
      if (liveState) {
        setPendingRefusalDecision(readRefusalDecision(liveState.pendingRefusalDecision));
        if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt || null);
        if (modelApplied && liveState.thinkingLevel !== undefined) adoptThinkingLevel(liveState.thinkingLevel, liveState.configuredThinkingLevel, liveState.pendingThinkingLevel);
        if (modelApplied) adoptFastModeState(liveState, sid);
        if (liveState.autoRetryEnabled !== undefined) setAutoRetryEnabled(liveState.autoRetryEnabled);
        if (liveState.interruptMode !== undefined) setInterruptMode(liveState.interruptMode);
        if (liveState.autoCompactionEnabled !== undefined) setAutoCompactionEnabled(liveState.autoCompactionEnabled);
        if (liveState.steeringMode !== undefined) setSteeringMode(liveState.steeringMode);
        if (liveState.followUpMode !== undefined) setFollowUpMode(liveState.followUpMode);
        if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
        if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
        // THE reload path. A page load never sees the permission_request
        // event that fired before it, so without adopting state here a tab
        // reopened on a blocked turn shows a session that waits forever with
        // nothing to click. Engines with no approval channel omit the field
        // entirely, and undefined must not be read as "none pending".
        if (liveState.pendingPermissions !== undefined) adoptPermissionRequests(liveState.pendingPermissions);
        adoptPendingUiRequests(liveState.pendingUiRequests);
        if (liveState.todoPhases !== undefined) setTodoPhases(liveState.todoPhases ?? []);
        if (liveState.planOverlay !== undefined) setPlanOverlay(readPlanOverlay(liveState.planOverlay) ?? null);
        adoptGoalState(liveState, sid);
      } else if (!agentState.running) {
        // No live engine at all (confirmed — not merely a stale/timed-out
        // read), so nothing can be blocked on an approval. A card carried
        // over from the previous session would be unanswerable — the
        // request it names died with its process. A `running: true` but
        // `state: null` read proves nothing either way (the bounded
        // get_state timed out, or a brand-new child has no snapshot yet
        // to report) — leave whatever is on screen alone until a
        // definitive read arrives.
        setPendingRefusalDecision(null);
        adoptPermissionRequests(undefined);
        // Nobody is running this chat, so its goal is the one the file left.
        setGoal((prev) => adoptGoal(prev, { state: persistedGoal, now: Date.now() }));
      }
      return agentState;
    } catch (e) {
      if (signal?.aborted) return null;
      console.error("Failed to load agent state:", e);
      return null;
    }
  }, [adoptContextUsage, contextUsageOrder, sessionKind, refreshSubagentUsage, adoptFastModeState, adoptGoalState, adoptThinkingLevel, applyAuthoritativeModel, beginAuthoritativeModelSync, adoptPermissionRequests, adoptPendingUiRequests, adoptSessionModels, adoptSessionModes, adoptSessionPromptCapabilities]);

  /** Load another branch's newest page and make it the window. Resolves true once it is in place. */
  const loadContext = useCallback(async (sid: string, leafId: string | null): Promise<boolean> => {
    const seq = ++contextRequestSeqRef.current;
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      if (sessionKind !== "sidebar") params.set("page", "1");
      if (leafId) params.set("leafId", leafId);
      const url = `/api/sessions/${encodeURIComponent(sid)}/context?${params}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { context: WindowContext & { todoPhases: TodoPhase[] }; historyStats?: SessionData["historyStats"] };
      // Fence like loadSession: drop the response if the session changed or a
      // newer navigate started while this request was in flight.
      if (sessionIdRef.current !== sid || contextRequestSeqRef.current !== seq) return false;
      // A different branch is a different window: its epoch voids the old
      // one's reader position and any history page still in flight for it.
      const epoch = ++windowEpochRef.current;
      branchLeafRef.current = leafId ? { epoch, leafId } : null;
      setHistoryWindow(windowFromContext(d.context, epoch));
      // The counts, usage and latest turn shown are this branch's, not the session leaf's.
      setData((prev) => (prev ? { ...prev, historyStats: d.historyStats } : prev));
      setOlderStatus("idle");
      setNewerStatus("idle");
      completionScrollAllowedRef.current = true;
      readerAnchorRef.current = null;
      pendingScrollToUserRef.current = true;
      setTodoPhases(d.context.todoPhases ?? []);
      return true;
    } catch (e) {
      console.error("Failed to load context:", e);
      return false;
    }
  }, [sessionKind]);

  /** One history page next to the window's edge: `before` the oldest held message or `after` the newest. */
  const fetchHistoryPage = useCallback(async (sid: string, direction: "before" | "after", cursor: string): Promise<WindowContext> => {
    const params = new URLSearchParams({ page: "1", deferThinking: "1", deferMedia: "1", [direction]: cursor });
    const branch = branchLeafRef.current;
    if (branch && branch.epoch === historyWindowRef.current.meta.epoch) params.set("leafId", branch.leafId);
    const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json() as { context: WindowContext };
    return body.context;
  }, []);

  /** Jump to the newest messages: the live end, attached again. Resolves true once the fresh tail is in place. */
  const latestInFlightRef = useRef<Promise<boolean> | null>(null);
  const [latestStatus, setLatestStatus] = useState<HistoryLoadStatus>("idle");
  const returnToLive = useCallback((): Promise<boolean> => {
    if (latestInFlightRef.current) return latestInFlightRef.current;
    const sid = sessionIdRef.current;
    if (!sid) return Promise.resolve(false);
    const branch = branchLeafRef.current;
    const viewedBranch = branch !== null && branch.epoch === historyWindowRef.current.meta.epoch ? branch.leafId : null;
    const before = tailAdoptedCountRef.current;
    setLatestStatus("loading");
    const run = (async () => {
      // Back to the live end of the branch being viewed. Sending must not
      // change which branch is shown, so a viewed branch reloads itself; the
      // session's own leaf takes over at the run's terminal reload, as before.
      let landed: boolean;
      if (viewedBranch !== null) {
        landed = await loadContext(sid, viewedBranch);
      } else {
        await loadSession(sid, false, false, undefined, undefined, true);
        landed = tailAdoptedCountRef.current !== before;
      }
      if (hookAliveRef.current) setLatestStatus(landed ? "idle" : "error");
      if (landed) {
        setOlderStatus("idle");
        setNewerStatus("idle");
        completionScrollAllowedRef.current = true;
        readerAnchorRef.current = null;
        pendingScrollToUserRef.current = true;
      }
      return landed;
    })().finally(() => {
      latestInFlightRef.current = null;
    });
    latestInFlightRef.current = run;
    return run;
  }, [loadSession, loadContext]);

  /**
   * A history request failed with 410: the cursor names a message no longer on
   * the branch (compacted away, another branch). The window cannot be walked
   * any further, so take the fresh tail.
   */
  const recoverGoneCursor = useCallback(() => {
    void returnToLive();
  }, [returnToLive]);

  /** Load the page before the oldest held message. Resolves the number of messages added. */
  const loadOlder = useCallback(async (): Promise<number> => {
    const sid = sessionIdRef.current;
    const start = historyWindowRef.current;
    const cursor = start.meta.olderCursor;
    if (!sid || cursor === null || olderInFlightRef.current) return 0;
    olderInFlightRef.current = true;
    setOlderStatus("loading");
    try {
      const page = await fetchHistoryPage(sid, "before", cursor);
      if (!hookAliveRef.current || sessionIdRef.current !== sid) return 0;
      // The window may have been replaced, branched, or trimmed at this edge
      // while the request was out: then the page answers a question nobody asks.
      const current = historyWindowRef.current;
      if (current.meta.epoch !== start.meta.epoch || current.meta.olderCursor !== cursor) {
        setOlderStatus("idle");
        return 0;
      }
      const result = prependPage(current, page, cursor);
      if (typeof result === "string") throw new Error(`history page ${result}`);
      const added = result.messages.length - current.messages.length;
      setHistoryWindow((latest) => {
        const applied = prependPage(latest, page, cursor);
        return typeof applied === "string" ? latest : settleHistoryWindow(applied, readerProbeRef.current(), added);
      });
      setOlderStatus("idle");
      return added;
    } catch (e) {
      console.error("Failed to load earlier messages:", e);
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        setOlderStatus("error");
        if (e instanceof Error && e.message === "HTTP 410") recoverGoneCursor();
      }
      return 0;
    } finally {
      olderInFlightRef.current = false;
    }
  }, [fetchHistoryPage, recoverGoneCursor]);

  /** Load the page after the newest held message of a window that is away from the live end. */
  const loadNewer = useCallback(async (): Promise<number> => {
    const sid = sessionIdRef.current;
    const start = historyWindowRef.current;
    const cursor = start.meta.newerCursor;
    if (!sid || cursor === null || newerInFlightRef.current) return 0;
    newerInFlightRef.current = true;
    setNewerStatus("loading");
    try {
      const page = await fetchHistoryPage(sid, "after", cursor);
      if (!hookAliveRef.current || sessionIdRef.current !== sid) return 0;
      const current = historyWindowRef.current;
      if (current.meta.epoch !== start.meta.epoch || current.meta.newerCursor !== cursor) {
        setNewerStatus("idle");
        return 0;
      }
      const result = appendPage(current, page, cursor);
      if (typeof result === "string") throw new Error(`history page ${result}`);
      const added = result.messages.length - current.messages.length;
      setHistoryWindow((latest) => {
        const applied = appendPage(latest, page, cursor);
        return typeof applied === "string" ? latest : settleHistoryWindow(applied, readerProbeRef.current());
      });
      setNewerStatus("idle");
      // Reaching the live end: whatever completed while the reader was away is
      // in the transcript, not in this window. One merge-reload brings it in.
      if (result.meta.newerCursor === null) void loadSession(sid);
      return added;
    } catch (e) {
      console.error("Failed to load newer messages:", e);
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        setNewerStatus("error");
        if (e instanceof Error && e.message === "HTTP 410") recoverGoneCursor();
      }
      return 0;
    } finally {
      newerInFlightRef.current = false;
    }
  }, [fetchHistoryPage, loadSession, recoverGoneCursor]);

  // Live-only messages (streamed or optimistic, no entry id yet) cannot be
  // trimmed: nothing addresses them for a "load it back". A run that never
  // idles would grow them without bound, so past a threshold the tail is
  // re-read from disk, where they gain ids and become ordinary, trimmable
  // history. One request at a time, never per frame; the live messages the
  // transcript has not written yet are kept (fastTailRef, as on a switch's
  // fast attach); a failure backs off before the next try. A detached window
  // holds no live-only messages (enforceWindow strips them), so only an
  // attached one - following or reading - can be under this pressure.
  const underPressure = useMemo(() => liveOnlyUnderPressure(messages, historyMeta.persisted), [messages, historyMeta.persisted]);
  const detachedWindow = historyMeta.newerCursor !== null;
  const pressureReloadRef = useRef({ inFlight: false, notBefore: 0 });
  useEffect(() => {
    if (sessionKind === "sidebar" || detachedWindow || !underPressure) return;
    const state = pressureReloadRef.current;
    const run = () => {
      const sid = sessionIdRef.current;
      const held = historyWindowRef.current;
      // A viewed branch is display-only: the session's own tail is not its tail.
      if (branchLeafRef.current?.epoch === held.meta.epoch) return;
      if (!sid || state.inFlight || isDetached(held) || fastTailRef.current !== null) return;
      const delivered = new Set<string>();
      for (const message of held.messages.slice(held.meta.persisted)) {
        const key = messageReplayKey(message);
        if (key !== null) delivered.add(key);
      }
      state.inFlight = true;
      const adoptedBefore = tailAdoptedCountRef.current;
      fastTailRef.current = { sid, delivered };
      // Fenced on the run in progress: a new run starting mid-request drops the answer.
      void loadSession(sid, false, false, promptRunIdRef.current).finally(() => {
        if (fastTailRef.current?.delivered === delivered) fastTailRef.current = null;
        state.inFlight = false;
        state.notBefore = Date.now() + (tailAdoptedCountRef.current === adoptedBefore ? LIVE_ONLY_REHYDRATE_BACKOFF_MS : LIVE_ONLY_REHYDRATE_MIN_GAP_MS);
      });
    };
    const wait = state.notBefore - Date.now();
    if (wait <= 0) {
      run();
      return;
    }
    const timer = setTimeout(run, wait);
    return () => clearTimeout(timer);
  }, [underPressure, messages.length, detachedWindow, sessionKind, loadSession]);

  /** Manual retry for the full-page "Loading session failed" error view —
   * the one case where loadSession had nothing on screen to keep, so it fell
   * back to `error` instead of a background notice. */
  const retryLoadSession = useCallback(() => {
    const sid = sessionIdRef.current;
    if (sid) void loadSession(sid, true, true);
  }, [loadSession]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage?: string) => {
    firstMessage ??= translate("agentSession.noMessages");
    const sid = sessionIdRef.current;
    if (!isNew || !newSessionCwd || !sid || newSessionPromotedRef.current) return;
    newSessionPromotedRef.current = true;
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd: newSessionCwd,
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage,
    });
  }, [isNew, newSessionCwd, onSessionCreated]);

  const ensureNewSession = useCallback(async () => {
      if (sessionIdRef.current) return sessionIdRef.current;
      if (!isNew || !newSessionCwd) return sessionIdRef.current;
      if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

      const promise = (async () => {
        const selectedModel = newSessionModel ?? newSessionDefaultModel;
        // No explicit pick and no manual pre-spawn reasoning-level pick is
        // Smart. Persist that source against the real session identity
        // before its first reconciliation can resolve a concrete model.
        const spawn = newSessionSpawnPlan({
          modelPicked: newSessionModel !== null,
          localOnly: newSessionLocalOnlyRef.current,
          manualLevelPicked: manualPreSpawnLevelRef.current,
          presetId: opts.newSessionPresetId,
        });
        if (selectedModel && spawn.sendModel) setPendingModel(selectedModel);
        const toolNames = getToolNamesForPreset(toolPreset);
        // A pick from a per-chat engine's group (Antigravity) names that engine
        // instead of a provider; the server applies model and level before the first prompt.
        const pickedEngineId = engineIdOfProvider(selectedModel?.provider);
        const res = await fetch("/api/agent/new", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            cwd: newSessionCwd,
            type: "ensure_session",
            ...(sessionKind ? { kind: sessionKind } : {}),
            ...(sessionKind === "sidebar" && contextSessionId ? { contextSessionId } : {}),
            toolNames,
            ...(pickedEngineId && selectedModel ? { engine: pickedEngineId, modelId: selectedModel.modelId } : {}),
            ...(!pickedEngineId && selectedModel && spawn.sendModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
            ...(thinkingLevel !== "auto" && spawn.sendThinkingLevel ? { thinkingLevel } : {}),
            ...(newSessionLocalOnlyRef.current ? { localOnly: true } : {}),
            ...(opts.newSessionPresetId !== undefined && spawn.sendPresetId ? { presetId: opts.newSessionPresetId } : {}),
            ...opts.newSessionSpawnExtra,
            ...deviceTimeZoneField(),
          }),
        });
        if (!res.ok) {
          // A refusal for a nearly full disk (lib/disk/gate.ts) says what is full and
          // how to clean it, so it travels as it is; every other failure stays the
          // bare status it always was.
          const failure = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
          throw new Error(failure?.code === "disk_full" && typeof failure.error === "string" ? failure.error : `HTTP ${res.status}`);
        }
        const result = await res.json() as { sessionId: string; state?: AgentStateResponse };
        const realId = result.sessionId;
        // The server read the engine's state while creating it: take what the composer needs from that now, not at the next 15 s state read.
        adoptSessionPromptCapabilities(result.state, realId);
        if (pickedEngineId) void noteNewChatEngine(realId, pickedEngineId);
        sessionIdRef.current = realId;
        ++compactionGenerationRef.current;
        dispatchCompactionStatus({ type: "reset", sessionId: realId });
        if (newSessionLocalOnlyRef.current) setLocalOnly((current) => ({ ...current, active: true, pending: false }));
        updateSessionControlScope(realId, selectedModel, true);
        if (spawn.smartSpawn) {
          pendingSmartSpawnRef.current = realId;
          setSmartModelProvenance({ forSession: realId });
        }
        return realId;
      })();

      ensuringNewSessionRef.current = promise;
      try {
        return await promise;
      } finally {
        ensuringNewSessionRef.current = null;
      }
    }, [adoptSessionPromptCapabilities, contextSessionId, isNew, newSessionCwd, opts.newSessionPresetId, opts.newSessionSpawnExtra, sessionKind, newSessionModel, newSessionDefaultModel, setSmartModelProvenance, thinkingLevel, toolPreset, updateSessionControlScope]);

  const selectLocalOnly = useCallback(async (): Promise<boolean> => {
    if (localOnly.pending || !localOnly.supported) return false;
    // Already on: re-selecting must not restart the engine for nothing.
    if (localOnly.active) return true;
    const sid = sessionIdRef.current;
    setLocalOnly((current) => ({ ...current, pending: true, error: undefined }));
    try {
      if (!sid) {
        newSessionLocalOnlyRef.current = true;
        const created = await ensureNewSession();
        if (!created) throw new Error("Could not create a Local-only session.");
        setLocalOnly((current) => ({ ...current, active: true, pending: false }));
        return true;
      }
      const response = await fetch(`/api/sessions/${encodeURIComponent(sid)}/local-routing`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      const body = await response.json() as { active?: unknown; error?: unknown; models?: unknown };
      if (!response.ok || body.active !== true) throw new Error(typeof body.error === "string" ? body.error : "Local-only routing could not be applied.");
      const models = Array.isArray(body.models) ? body.models.filter((entry): entry is string => typeof entry === "string") : undefined;
      if (sessionIdRef.current === sid) setLocalOnly((current) => ({ ...current, active: true, pending: false, supported: true, models }));
      // The server moved the session onto the local primary; show it.
      void refreshLiveModelState(sid);
      return true;
    } catch (error) {
      if (sessionIdRef.current === sid || sid === null) {
        setLocalOnly((current) => ({ ...current, active: false, pending: false, error: error instanceof Error ? error.message : String(error) }));
      }
      newSessionLocalOnlyRef.current = false;
      return false;
    }
  }, [ensureNewSession, localOnly.active, localOnly.pending, localOnly.supported, refreshLiveModelState]);

  const loadSlashCommands = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) {
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    }
    setSlashCommandsLoading(true);
    try {
      const data = await sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" });
      const commands = (data?.commands ?? [])
        .map(toSlashCommandInfo)
        .filter((c): c is SlashCommandInfo => c !== null);
      setSlashCommands(commands);
      return commands;
    } catch (e) {
      console.error("Failed to load slash commands:", e);
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    } finally {
      setSlashCommandsLoading(false);
    }
  }, [ensureNewSession]);

  // Reconnect actions captured after their definitions (host-tool and URI
  // registrations are per-wrapper and are not persisted by omp, and the
  // roster needs a fresh get_subagents snapshot) so the fatal-error reconnect
  // below can restore everything the mount flow sets up — not just the stream.
  const reconnectActionsRef = useRef<((sid: string) => void) | null>(null);

  const connectEvents = useCallback((sid: string): Promise<EventStreamConnectionResult> => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    // A pending coalesced update belongs to the stream being replaced.
    eventCoalescer.reset();
    // Health is per-connection: the new socket has delivered nothing yet, and
    // the previous one's unhealthy stretch does not carry over.
    streamFramesRef.current = 0;
    streamUnhealthySinceRef.current = null;
    streamAttachedRef.current = true;
    const es = new EventSource(`/api/agent/${encodeURIComponent(sid)}/events?replay=1`);
    eventSourceRef.current = es;

    return new Promise((resolve) => {
      let settled = false;
      const settle = (status: EventStreamConnectionStatus) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve({ status, source: es });
      };
      const timeout = setTimeout(() => settle("timeout"), EVENT_STREAM_CONNECT_TIMEOUT_MS);

      // The stream is live as soon as the response headers land, whether or not
      // the server also sends an explicit `connected` frame.
      let hasOpened = false;
      es.onopen = () => {
        settle("connected");
        if (hasOpened) {
          // The browser re-opened this stream on its own. The server ends a
          // stream when the session behind it closes (idle, a settings
          // restart, a crash), so this reconnect may have reached a NEW
          // child: re-register what the old one knew, and re-check every
          // unfinished send against the server's record.
          reconnectActionsRef.current?.(sid);
          refreshOutboxLedgerRef.current?.(sid);
        }
        hasOpened = true;
      };

      es.onmessage = (e) => {
        // Liveness first: even a frame we cannot parse proves the stream is
        // delivering, which is all the watchdog asks of it.
        streamFramesRef.current += 1;
        try {
          const event = JSON.parse(e.data) as AgentEvent;
          if (event.type === "connected") {
            settle("connected");
            refreshOutboxLedgerRef.current?.(sid);
            // A frame arrived, so this connection succeeded: end the failure
            // streak that drives the backoff and its give-up budget.
            reconnectAttemptRef.current = 0;
            reconnectFailingSinceRef.current = null;
            // Ground truth. The server stamps the engine's real run state on
            // every (re)connect; an idle engine under a client that is still
            // waiting means the turn ended or died while this page was away.
            if (shouldClearLostTurn(agentRunningRef.current && runConfirmedRef.current, event)) {
              lostTurnRecoveryRef.current?.(sid, event.ended === true);
            }
            // Reconnect can happen after a terminal compaction when no chat
            // turn is believed running, so the normal turn-only reconcile is
            // insufficient. Read only the engine's authoritative state.
            const compactionStateReadStartedAt = Date.now();
            const compactionStateReadGeneration = compactionGenerationRef.current;
            void fetch(`/api/agent/${encodeURIComponent(sid)}`)
              .then((response) => (response.ok ? response.json() as Promise<{ state?: AgentStateResponse }> : null))
              .then((snapshot) => {
                if (sessionIdRef.current !== sid || compactionGenerationRef.current !== compactionStateReadGeneration) return;
                const active = snapshot?.state?.isCompacting === true;
                isCompactingRef.current = active;
                setIsCompacting(active);
                dispatchCompactionStatus({ type: "reconcile", sessionId: sid, active, now: Date.now(), observedAt: compactionStateReadStartedAt, generation: compactionStateReadGeneration });
              })
              .catch(() => {});
            // Side-question frames sent while this page was not connected were
            // missed; read the topics again.
            sideQuestionsRef.current?.noteStreamConnected();
          }
          // A side question runs beside the turn and never enters its
          // transcript. Its frames skip the coalescer: they carry no transcript
          // state, and routed through it every delta would flush the pending
          // message_update early and defeat the coalescing the main reply needs.
          if (event.type === "btw_delta" || event.type === "btw_record") {
            sideQuestionsRef.current?.applyFrame(event);
            return;
          }
          // message_update frames arrive at network rate (often 30-100+/s);
          // the coalescer buffers the latest one and dispatches at display
          // rate, flushing synchronously before any other event type.
          eventCoalescer.push(event);
        } catch {
          // ignore
        }
      };
      es.onerror = () => {
        if (es.readyState === EventSource.CLOSED) {
          // Fatal error (404/500/content-type mismatch): browser won't
          // auto-reconnect. Settle the Promise and manually reconnect for
          // already-running sessions. Keep the timer in a ref so unmount or a
          // session switch cancels it — otherwise an orphaned stream respawns
          // after the hook is torn down.
          settle("closed");
          if (eventSourceRef.current === es && agentRunningRef.current) {
            eventSourceRef.current = null;
            const now = Date.now();
            reconnectFailingSinceRef.current ??= now;
            if (shouldGiveUpReconnecting(reconnectFailingSinceRef.current, now)) {
              // The session is not coming back on its own. Stop retrying (the
              // old fixed-interval loop could hammer a 404 forever) and hand
              // the user an explicit retry instead of an endless spinner.
              setStreamAlert({ kind: "stream_lost" });
              return;
            }
            // Exponential backoff, capped: 1s, 2s, 4s, 8s, then 15s.
            const retryDelay = reconnectDelayMs(reconnectAttemptRef.current);
            reconnectAttemptRef.current += 1;
            if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = setTimeout(() => {
              reconnectTimerRef.current = null;
              if (agentRunningRef.current && sessionIdRef.current === sid) {
                void connectEvents(sid);
                // The reconnect restores the event stream, but host tools, URI
                // schemes, and the subagent roster were registered on the old
                // connection — re-register them so the agent keeps working.
                reconnectActionsRef.current?.(sid);
              }
            }, retryDelay);
          }
        }
        // Recoverable errors (CONNECTING): let EventSource auto-reconnect.
        // The timeout above resolves only to let callers decide whether this
        // connection must be ready before they continue.
      };
    });
  }, [eventCoalescer]);

  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: ExtensionDialogResponse,
  ) => {
    const sid = sessionIdRef.current;
    // A tick on one of the `ask` walk's checkbox steps: omp asks the same question again a moment
    // later, so the dialog stays up with the tick showing instead of vanishing and coming back.
    const staying = askWalk.reply(request, response);
    if (staying !== null && request.method === "select") {
      setExtensionDialog((current) => current?.id === request.id ? { ...request, walk: staying, settling: true } : current);
      // omp's next question replaces this dialog. If it never comes (the ask ended another way), do not leave a dead one.
      window.setTimeout(() => {
        setExtensionDialog((current) => current?.id === request.id ? null : current);
      }, ASK_WALK_SETTLE_MS);
    } else {
      setExtensionDialog((current) => current?.id === request.id ? null : current);
    }
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
    }
  }, [askWalk]);

  /**
   * Answer one approval the agent is blocked on. Optimistic like the
   * extension-UI reply above: the card goes as soon as it is clicked, because
   * the click is the decision and leaving it on screen invites a second one.
   *
   * A failure is logged, never thrown — the caller is a click handler in the
   * transcript, and the server already treats a stale answer as a no-op
   * (`{ answered: false }`) rather than an error. The authoritative removal is
   * the `permission_resolved` event, which arrives for every settlement:
   * this answer, an abort, the turn ending, or the session dying.
   */
  const respondToPermission = useCallback(async (requestId: string, optionId: string) => {
    const sid = sessionIdRef.current;
    setPermissionRequests((prev) => prev.filter((request) => request.requestId !== requestId));
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "respond_permission", requestId, optionId });
    } catch (e) {
      console.error("Failed to answer permission request:", e);
    }
  }, []);

  const publishRewoundDraft = useCallback((value: unknown) => {
    const draft = readRestoredRefusalDraft(value);
    if (!draft) return;
    const handled = restoredRefusalDecisionIdsRef.current;
    if (handled.has(draft.decisionId)) return;
    if (handled.size >= 128) handled.clear();
    handled.add(draft.decisionId);
    setRewoundDraft(draft);
  }, []);

  const respondToRefusalDecision = useCallback(async (
    decisionId: string,
    choice: "rewind" | "continue" | "keep",
    remember: boolean,
  ) => {
    const sid = sessionIdRef.current;
    if (!sid) throw new Error("No active session for this refusal decision.");
    const result = await sendAgentCommand<{ success: boolean; rewoundDraft?: unknown; remembered?: boolean }>(sid, {
      type: "respond_to_refusal_decision",
      decisionId,
      choice,
      remember,
    });
    if (result?.rewoundDraft) publishRewoundDraft(result.rewoundDraft);
    return result;
  }, [publishRewoundDraft]);

  // A request belongs to the conversation that raised it. Switching sessions
  // must drop the cards immediately rather than let another session's approval
  // hang over the new transcript — clicking it would answer a request in a
  // conversation the user is no longer looking at. The new session's own
  // pending approvals arrive from its get_state hydration.
  useEffect(() => {
    setPermissionRequests((prev) => (prev.length === 0 ? prev : []));
    setApprovalRequests((prev) => (prev.length === 0 ? prev : []));
  }, [session?.id]);

  // The server settles an expired card too; this covers a stream that was down at that moment. One timer, for the soonest.
  useEffect(() => {
    if (approvalRequests.length === 0) return;
    const soonest = Math.min(...approvalRequests.map((card) => card.expiresAt));
    const timer = setTimeout(() => setApprovalRequests((prev) => liveApprovals(prev, Date.now())), Math.max(0, soonest - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [approvalRequests]);

  // The "Let the agent control <device>?" question of this chat's device bridge. It lives in the page-global trust
  // hub, keyed by the same session id the Devices panel opens its bridge with (AppShell's selectedSession).
  const { requests: deviceTrustRequests, respond: respondToDeviceTrust } = useDeviceTrustRequests(session?.id ?? null);

  // The model's own `ask` tool is what is waiting when it runs: its plain dialogs look like any extension's. The live
  // tool start says so; after a page reload only the loaded transcript does (its last call has no result yet), and only
  // while the agent is running: a run that was cut off leaves the same call behind with nobody waiting on it.
  const askToolRunning = useMemo(
    () => (agentPhase?.kind === "running_tools" && agentPhase.tools.some((tool) => tool.ask === true)) || (agentRunning && askCallPending(messages)),
    [agentPhase, agentRunning, messages],
  );

  // Collect user-response prompts for the shared, non-modal composer panel.
  const pendingInputs = useMemo<PendingInput[]>(() => {
    const inputs: PendingInput[] = [];
    if (extensionDialog) {
      const walkStep = extensionDialog.method === "select" && extensionDialog.walk !== undefined;
      inputs.push({ kind: "extension", request: extensionDialog, fromAsk: walkStep || dialogBelongsToAsk(extensionDialog, askToolRunning) });
    }
    for (const request of permissionRequests) inputs.push({ kind: "permission", request });
    if (pendingRefusalDecision) inputs.push({ kind: "refusal", decision: pendingRefusalDecision });
    for (const request of deviceTrustRequests) inputs.push({ kind: "device-trust", request });
    for (const request of approvalRequests) inputs.push({ kind: "approval", request });
    return inputs;
  }, [extensionDialog, askToolRunning, permissionRequests, pendingRefusalDecision, deviceTrustRequests, approvalRequests]);

  /** The tap on a one-tap approval. The card goes at once (the click is the decision); the server's `cody_approval_resolved` is the authoritative removal. */
  const respondToApproval = useCallback(async (approvalId: string, approved: boolean) => {
    const sid = sessionIdRef.current;
    setApprovalRequests((prev) => removeApproval(prev, approvalId));
    if (!sid) return;
    try {
      await answerApproval(sid, approvalId, approved);
    } catch (error) {
      addNoticeRef.current({ type: "error", message: translate("approval.answerFailed", { message: error instanceof Error ? error.message : String(error) }) });
    }
  }, []);

  const respondToInput = useCallback(async (item: PendingInput, response: PendingInputResponse) => {
    switch (item.kind) {
      case "extension":
        if (response.kind === "extension") await respondToExtensionUi(item.request, response.response);
        return;
      case "permission":
        if (response.kind === "permission") await respondToPermission(item.request.requestId, response.optionId);
        return;
      case "refusal":
        if (response.kind === "refusal") {
          await respondToRefusalDecision(item.decision.id, response.choice, response.remember ?? false);
        }
        return;
      case "approval":
        if (response.kind === "approval") await respondToApproval(item.request.id, response.approved);
        return;
      case "device-trust":
        if (response.kind === "device-trust") {
          try {
            const result = await respondToDeviceTrust(item.request.id, { allow: response.allow, remember: response.remember });
            if (result.error) addNoticeRef.current({ type: "warning", message: translate("deviceTrust.rememberFailed", { message: result.error }) });
          } catch (error) {
            addNoticeRef.current({ type: "error", message: translate("deviceTrust.answerFailed", { message: error instanceof Error ? error.message : String(error) }) });
          }
        }
        return;
    }
  }, [respondToExtensionUi, respondToPermission, respondToRefusalDecision, respondToDeviceTrust, respondToApproval]);

  // ---------------------------------------------------------------------
  // Host-tool bridge: Cody registers tools the AGENT can call. The server
  // emits host_tool_call frames; this UI executes them and answers with
  // host_tool_result (lib/rpc-manager routes registered tools to listeners).
  // The built-in ask tool already covers user questions via the extension
  // UI protocol, so we only register web-UI-specific capabilities.
  // ---------------------------------------------------------------------
  const HOST_TOOL_DEFINITIONS = BROWSER_HOST_TOOLS as HostToolDefinition[];

  /** Re-register host tools on run start / SSE reconnect so the agent always
   * has them available (set_host_tools is per-wrapper, not persisted). */
  const registerHostTools = useCallback(async (sid: string) => {
    try {
      await sendAgentCommand(sid, { type: "set_host_tools", tools: HOST_TOOL_DEFINITIONS });
    } catch {
      // Older omp builds without host tools: the UI simply stays passive.
    }
  }, [HOST_TOOL_DEFINITIONS]);

  /** URI schemes the agent's read/write tools can resolve through the web UI.
   * `pi-web://clipboard` lets the agent read the user's clipboard (best-effort:
   * the browser may gate clipboard reads behind a permission prompt) and copy
   * text back. */
  const HOST_URI_SCHEMES = BROWSER_HOST_URI_SCHEMES as HostUriSchemeDefinition[];

  const registerHostUriSchemes = useCallback(async (sid: string) => {
    try {
      await sendAgentCommand(sid, { type: "set_host_uri_schemes", schemes: HOST_URI_SCHEMES });
    } catch {
      // Older omp builds: no URI bridge, nothing to do.
    }
  }, [HOST_URI_SCHEMES]);

  reconnectActionsRef.current = (sid: string) => {
    void registerHostTools(sid);
    void registerHostUriSchemes(sid);
    void refreshSubagentRoster(sid);
  };

  /** Answer a host_tool_call with a toolResult payload. */
  const respondHostTool = useCallback(async (sid: string, id: string, text: string, isError = false) => {
    try {
      await sendAgentCommand(sid, {
        type: "host_tool_result",
        id,
        isError,
        result: { content: [{ type: "text", text }] },
      });
    } catch (e) {
      console.error("Failed to send host tool result:", e);
    }
  }, []);

  const handleHostToolCall = useCallback(async (id: string, toolName: string, args: Record<string, unknown>) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
    switch (toolName) {
      case "open_url": {
        const raw = typeof args.url === "string" ? args.url : "";
        // Loopback URLs render in the workspace Preview panel instead of a
        // new tab: a host_tool_call arrives outside any user gesture, so
        // window.open is at the popup blocker's mercy — and the embedded
        // panel is the surface built for local dev servers anyway.
        const loopback = normalizePreviewUrl(raw);
        if (loopback && onOpenPreview) {
          onOpenPreview(loopback, sid);
          await respondHostTool(sid, id, `Opened ${loopback} in the workspace Preview panel`);
          break;
        }
        const safe = isSafeOpenUrl(raw);
        const url = safe ? raw : "";
        if (url && typeof window !== "undefined") {
          const opened = window.open(url, "_blank", "noopener,noreferrer");
          opened?.focus?.();
        }
        const message = safe ? (raw ? `Opened ${raw}` : "No URL provided") : "Unsafe or invalid URL not opened";
        await respondHostTool(sid, id, message, !safe && !!raw);
        break;
      }
      case "notify": {
        const title = str(args.title) ?? "OMP";
        const message = str(args.message) ?? "";
        if (typeof Notification !== "undefined") {
          try {
            if (Notification.permission === "granted") {
              new Notification(title, { body: message });
            } else if (Notification.permission === "default") {
              const permission = await Notification.requestPermission();
              if (permission === "granted") new Notification(title, { body: message });
            }
          } catch {
            // Notification API blocked — the result still succeeds.
          }
        }
        await respondHostTool(sid, id, "Notification shown");
        break;
      }
      case "open_file": {
        const path = str(args.path) ?? "";
        if (path && onOpenFile) {
          try {
            const name = path.split(/[\\/]/).pop() || path;
            onOpenFile(path, name, sid);
          } catch {
            // ignore navigation failures
          }
        }
        await respondHostTool(sid, id, path ? `Opened ${path}` : "No path provided", !path);
        break;
      }
      default:
        await respondHostTool(sid, id, `Host tool \"${toolName}\" is not available in Cody`, true);
    }
  }, [onOpenFile, onOpenPreview, respondHostTool]);

  /** Answer a host_uri_request (agent read/write of a registered scheme). */
  const respondHostUri = useCallback(async (sid: string, id: string, frame: { content?: string; contentType?: "text/markdown" | "application/json" | "text/plain"; isError?: boolean; error?: string }) => {
    try {
      await sendAgentCommand(sid, { type: "host_uri_result", id, ...frame });
    } catch (e) {
      console.error("Failed to send host URI result:", e);
    }
  }, []);

  const handleHostUriRequest = useCallback(async (id: string, operation: "read" | "write", url: string, content?: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    const resource = url.replace(/^pi-web:\/\//i, "") || "";
    if (resource === "clipboard") {
      if (operation === "read") {
        if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
          await respondHostUri(sid, id, { isError: true, error: "Clipboard read is not available in this browser" });
          return;
        }
        try {
          const text = await navigator.clipboard.readText();
          await respondHostUri(sid, id, { content: text || "(clipboard is empty)", contentType: "text/plain" });
        } catch {
          // Permission denied / document not focused: surface a readable error.
          await respondHostUri(sid, id, { isError: true, error: "Clipboard read was denied. Click into the Cody window and try again." });
        }
        return;
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(content ?? "");
          await respondHostUri(sid, id, {});
          return;
        } catch {
          await respondHostUri(sid, id, { isError: true, error: "Clipboard write failed in this browser" });
          return;
        }
      }
      await respondHostUri(sid, id, { isError: true, error: "Clipboard write is not available in this browser" });
      return;
    }
    await respondHostUri(sid, id, { isError: true, error: `Unknown pi-web resource: ${resource}` });
  }, [respondHostUri]);

  const sendExtensionCustomInput = useCallback(async (request: ExtensionUiCustomRequest, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, []);

  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType; dedupeKey?: string; errorKind?: ErrorKind }) => {
    const message = notice.message.trim();
    if (!message) return;
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createNoticeId(),
        message,
        type: notice.type ?? "info",
        dedupeKey: notice.dedupeKey,
        errorKind: notice.errorKind,
      },
    });
  }, []);
  addNoticeRef.current = addNotice;

  /** Route a raw engine/provider error string through {@link engineErrorNotice}
   * and post the result as a notice — or say nothing at all for a
   * user-initiated abort, which is not a failure to report. */
  const addEngineErrorNotice = useCallback((rawMessage: string, fallbackProvider?: string) => {
    const described = engineErrorNotice(rawMessage, fallbackProvider);
    if (!described) return;
    addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
  }, [addNotice]);

  const dispatchPendingModelSwitch = useCallback(async (): Promise<boolean> => {
    const pending = modelSwitchPendingRef.current;
    if (!pending) return false;
    if (modelSwitchAwaitingIdleRef.current === pending.scope.sessionId) return false;
    const dispatchingSession = modelSwitchDispatchingSessionRef.current;
    if (dispatchingSession !== null && dispatchingSession === pending.scope.sessionId) return true;
    const released = releaseModelSwitchAtBoundary(pending, modelSwitchScopeRef.current, true);
    if (!released.command) {
      if (released.pending === null) writeModelSwitchPending(null);
      return false;
    }
    const applying: PendingModelSwitchRequest = { ...pending, phase: "applying" };
    const sid = applying.scope.sessionId;
    if (!sid) {
      writeModelSwitchPending(null);
      return false;
    }
    modelSwitchDispatchingSessionRef.current = sid;
    writeModelSwitchPending(applying);
    try {
      await sendAgentCommand(sid, { type: "set_model", provider: applying.provider, modelId: applying.modelId });
      if (modelSwitchPendingRef.current === applying && sameSessionControlScope(modelSwitchScopeRef.current, applying.scope)) {
        pendingSmartSpawnRef.current = null;
        if (applying.selection === "smart") {
          setSmartModelProvenance(resolveSmartModel({ forSession: sid }, sid, { provider: applying.provider, modelId: applying.modelId }));
        } else {
          clearSmartModelProvenance(sid, true);
        }
        setAutoModelSwitch(null);
      }
      void refreshLiveModelState(sid);
      return true;
    } catch (error) {
      const current = modelSwitchPendingRef.current;
      if (error instanceof AgentCommandError && error.code === "session_busy") {
        // The backend emits this code only when the chosen model crosses a
        // prompt-profile boundary. Keep the explicit pick, but wait for an
        // actual idle boundary: message_end and tool frames are still part of
        // the provider operation that cannot be restarted safely.
        if (current?.scope.sessionId === sid) {
          modelSwitchAwaitingIdleRef.current = sid;
          writeModelSwitchPending({ ...(current.phase === "waiting" ? current : applying), phase: "waiting" });
        }
        return false;
      }
      if (current === applying && sameSessionControlScope(modelSwitchScopeRef.current, applying.scope)) {
        writeModelSwitchPending(null);
        const described = noticeFromCaughtError(error);
        if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
      } else if (
        current?.phase === "waiting"
        && sameSessionControlScope(current.scope, sessionControlScope(sid, { provider: applying.provider, modelId: applying.modelId }))
        && sameSessionControlScope(modelSwitchScopeRef.current, applying.scope)
      ) {
        // A newer pick was waiting for this rejected command's target. Rebase
        // it to the still-authoritative model so the user's latest choice wins.
        writeModelSwitchPending({ ...current, scope: applying.scope });
      }
      return false;
    } finally {
      if (modelSwitchDispatchingSessionRef.current === sid) modelSwitchDispatchingSessionRef.current = null;
      const next = modelSwitchPendingRef.current;
      if (modelSwitchAwaitingIdleRef.current !== sid
        && !assistantProviderCallRef.current
        && next?.phase === "waiting"
        && sameSessionControlScope(next.scope, modelSwitchScopeRef.current)) {
        dispatchPendingModelSwitchRef.current?.();
      }
    }
  }, [addNotice, clearSmartModelProvenance, refreshLiveModelState, setSmartModelProvenance, writeModelSwitchPending]);
  dispatchPendingModelSwitchRef.current = () => { void dispatchPendingModelSwitch(); };

  // Routing events arrive in bursts — a retry, its fallback, a second job's
  // fallback, three subagents recovering at once — and each one used to
  // raise its own toast. Six toasts in ten seconds is not six pieces of
  // information; it is none. They are collected briefly and delivered as
  // ONE message. A lone event still reads exactly as it did before.
  const routingBurstRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; entries: { message: string; kind: "info" | "success"; silent: boolean }[] }>({ timer: null, entries: [] });

  const flushRoutingBurst = useCallback(() => {
    const burst = routingBurstRef.current;
    burst.timer = null;
    const entries = burst.entries;
    burst.entries = [];
    if (entries.length === 0) return;
    if (entries.length === 1) {
      const [only] = entries;
      if (!only.silent) toast[only.kind](only.message, undefined, { durationMs: MODEL_SWITCH_TOAST_MS, clamp: true });
      addNotice({ type: only.kind, message: only.message });
      return;
    }
    const message = entries.map((entry) => entry.message).join("\n");
    const summary = translate("agentSession.routingSummary", { count: String(entries.length) });
    // The detail stays in the transcript, where it can be read at leisure;
    // the toast only says how much happened and points at it.
    if (entries.some((entry) => !entry.silent)) toast.info(summary, undefined, { durationMs: MODEL_SWITCH_TOAST_MS, clamp: true });
    addNotice({ type: "info", message: `${summary}\n${message}` });
  }, [addNotice]);

  const queueRoutingNotice = useCallback((message: string, kind: "info" | "success", silent: boolean) => {
    const burst = routingBurstRef.current;
    burst.entries.push({ message, kind, silent });
    clearTimeout(burst.timer ?? undefined);
    burst.timer = setTimeout(() => flushRoutingBurst(), ROUTING_BURST_MS);
  }, [flushRoutingBurst]);

  const announceFallbackApplied = useCallback((attribution: ModelFallbackAttribution, from: string, to: string, signedOutProvider?: string | null, preflightReason?: string) => {
    if (signedOutProvider) {
      // omp 18.15+ hopped before the turn because this provider has no login.
      // Not a limit and not the credits overlay: say it is a sign-out, offer
      // the sign-in button, and let the composer chip explain the same.
      if (attribution.job.kind === "main" && sessionIdRef.current) {
        setAutoModelSwitch({ from, to, role: attribution.role, reason: `no credential for ${signedOutProvider}`, reasonKind: "signed_out", job: attribution.job, forSession: sessionIdRef.current });
        setSmartPinnedModel(null);
      }
      addNotice({
        type: "warning",
        message: translate("agentSession.signedOutFallback", { provider: credentialProviderName(signedOutProvider), to }),
        dedupeKey: signedOutDedupeKey(signedOutProvider),
      });
      return;
    }
    const reason = preflightReason ?? retryErrorByJobRef.current.get(fallbackJobKey(attribution.job));
    // Plan -> API credits is the one hand-off with its own plain sentence:
    // the provider's limit text would only repeat what the sentence says.
    const toCredits = creditsNoticeKind(from, to) === "switch";
    const message = toCredits ? claudeCreditsSwitchMessage(attribution) : fallbackAppliedMessage(attribution, from, to, reason);
    if (attribution.job.kind === "main" && sessionIdRef.current) {
      setAutoModelSwitch({ from, to, role: attribution.role, reason, reasonKind: toCredits ? "credits" : classifyFallbackReason(reason), job: attribution.job, forSession: sessionIdRef.current });
      setSmartPinnedModel(null);
    }
    // A subagent's switch already has a home in the subagent panel; it is
    // recorded in the transcript but never interrupts.
    queueRoutingNotice(message, "info", attribution.job.kind !== "main");
  }, [addNotice, queueRoutingNotice]);

  const announceFallbackSucceeded = useCallback((attribution: ModelFallbackAttribution, model: string) => {
    retryErrorByJobRef.current.delete(fallbackJobKey(attribution.job));
    // The credits switch notice already said the chat is on the credits.
    if (isClaudeCreditsSelector(model)) return;
    queueRoutingNotice(fallbackSucceededMessage(attribution, model), "success", attribution.job.kind !== "main");
  }, [queueRoutingNotice]);

  // omp restored the Claude plan after the API credits served a while.
  const announceClaudeCreditsReturn = useCallback((sid: string) => {
    setAutoModelSwitch((current) => (current && current.forSession === sid ? null : current));
    queueRoutingNotice(translate("agentSession.claudeCreditsReturned"), "success", false);
  }, [queueRoutingNotice]);

  // Plan-limit warnings waiting to see whether the credits take over (one per
  // session). Cancelled by auto_retry_start; posted by the timer otherwise.
  const heldPlanLimitNoticeRef = useRef(new Map<string, number>());
  const cancelHeldPlanLimitNotice = useCallback((sid: string | null) => {
    if (!sid) return;
    clearTimeout(heldPlanLimitNoticeRef.current.get(sid));
    heldPlanLimitNoticeRef.current.delete(sid);
  }, []);
  const holdPlanLimitNotice = useCallback((sid: string, post: () => void) => {
    const held = heldPlanLimitNoticeRef.current;
    // A second failure before the first resolved: post nothing twice, keep the latest.
    clearTimeout(held.get(sid));
    held.set(sid, window.setTimeout(() => {
      held.delete(sid);
      if (sessionIdRef.current === sid) post();
    }, PLAN_LIMIT_NOTICE_HOLD_MS));
  }, []);

  // The retry banner for a Claude plan limit waits to see whether the credits
  // take over, so the plan's raw limit text never flashes (one timer per
  // session; a second retry replaces it). `lastFailedProviderRef` is the
  // provider of the latest failed call: by auto_retry_start the model itself
  // may already read as the credits.
  const lastFailedProviderRef = useRef<string | null>(null);
  const heldRetryBannerRef = useRef(new Map<string, number>());
  /** Take the retry banner down, and cancel one still waiting to appear. */
  const dropRetryBanner = useCallback((sid: string | null) => {
    if (sid) {
      clearTimeout(heldRetryBannerRef.current.get(sid));
      heldRetryBannerRef.current.delete(sid);
    }
    setRetryInfo(null);
  }, []);
  const holdRetryBanner = useCallback((sid: string, info: NonNullable<typeof retryInfo>) => {
    const held = heldRetryBannerRef.current;
    clearTimeout(held.get(sid));
    setRetryInfo(null);
    held.set(sid, window.setTimeout(() => {
      held.delete(sid);
      if (sessionIdRef.current === sid) setRetryInfo(info);
    }, PLAN_LIMIT_RETRY_BANNER_HOLD_MS));
  }, []);
  // A held warning or banner belongs to the chat that raised it: leaving the
  // chat or closing the hook drops it.
  useEffect(() => {
    const heldNotices = heldPlanLimitNoticeRef.current;
    const heldBanners = heldRetryBannerRef.current;
    return () => {
      for (const timer of heldNotices.values()) clearTimeout(timer);
      heldNotices.clear();
      for (const timer of heldBanners.values()) clearTimeout(timer);
      heldBanners.clear();
    };
  }, [session?.id]);

  // Declared after addNotice: the dependency array below is evaluated during
  // render, so addNotice must already be initialized.
  const ensureEventsConnected = useCallback(async (sid: string) => {
    // Only this (send-blocking) path announces a slow connect; the mount and
    // auto-reconnect paths call connectEvents directly and stay silent.
    const slowNotice = setTimeout(() => {
      addNotice({ type: "info", message: translate("agentSession.startingAgent", { name: getSessionEngineFacts(sid)?.name ?? engineNameRef.current }) });
    }, EVENT_STREAM_SLOW_CONNECT_MS);
    let result: EventStreamConnectionResult;
    try {
      result = await connectEvents(sid);
    } finally {
      clearTimeout(slowNotice);
    }
    if (result.status === "connected" || result.source.readyState === EventSource.OPEN) return;
    if (eventSourceRef.current === result.source) eventSourceRef.current = null;
    result.source.close();
    throw new EventStreamConnectionError(result.status);
  }, [addNotice, connectEvents]);

  // Side questions (omp's `/btw`). An ask from a chat whose event stream is
  // not open opens it first, which also starts a cold chat's engine: the
  // answer streams over that stream, and a page that is not listening would
  // only see it once it had ended.
  const ensureSideQuestionStream = useCallback(async (sid: string) => {
    if (eventSourceRef.current && eventSourceRef.current.readyState !== EventSource.CLOSED) return;
    await ensureEventsConnected(sid);
  }, [ensureEventsConnected]);
  const sideQuestions = useSideQuestions({
    sessionId: session ? (sessionIdRef.current ?? session.id) : null,
    capable: opts.sideQuestionsCapable === true && session !== null,
    ensureStream: ensureSideQuestionStream,
  });
  sideQuestionsRef.current = sideQuestions;

  const handleExtensionUiRequest = useCallback((request: IncomingExtensionUiRequest) => {
    switch (request.method) {
      case "select": {
        // omp's `ask` tool walks its form with plain selects (lib/ask-walk.ts): mark the ones that are a step of it.
        const walk = askWalk.observe(request);
        setExtensionDialog(walk ? { ...request, walk } : request);
        break;
      }
      case "confirm":
      case "input":
      case "editor":
      case "ask":
      case "form":
        askWalk.observe(request);
        setExtensionDialog(request);
        break;
      case "cancel":
        // A withdrawn step (a message sent while a question is open, a Stop, a timeout) ends the whole ask.
        askWalk.withdrawn(request.targetId);
        setExtensionDialog((current) => current?.id === request.targetId ? null : current);
        break;
      case "open_url": {
        // OAuth and similar flows: try to open a tab (often blocked outside a
        // user gesture), and always surface the URL as a notice fallback.
        // Reject unsafe schemes (javascript:/data:/file:/protocol-relative).
        const url = request.launchUrl ?? request.url;
        const safeUrl = isSafeOpenUrl(url) ? url : "";
        if (safeUrl) {
          try {
            window.open(safeUrl, "_blank", "noopener,noreferrer");
          } catch {
            // Pop-up blocked — the notice below still carries the URL.
          }
        }
        addNotice({
          id: request.id,
          type: "info",
          message: safeUrl
            ? (request.instructions ? `${request.instructions}\n${safeUrl}` : translate("agentSession.openInBrowser", { url: safeUrl }))
            : translate("agentSession.unsafeUrlBlocked"),
        });
        break;
      }
      case "notify": {
        addNotice({
          id: request.id,
          message: request.message,
          type: request.notifyType ?? "info",
        });
        break;
      }
      case "setStatus":
        setExtensionStatuses((prev) => {
          const rest = prev.filter((item) => item.key !== request.statusKey);
          return request.statusText ? [...rest, { key: request.statusKey, text: request.statusText }] : rest;
        });
        break;
      case "setWidget":
        setExtensionWidgets((prev) => {
          const rest = prev.filter((item) => item.key !== request.widgetKey);
          return request.widgetLines
            ? [...rest, {
                key: request.widgetKey,
                lines: request.widgetLines,
                placement: request.widgetPlacement ?? "aboveEditor",
              }]
            : rest;
        });
        break;
      case "setTitle":
        if (request.title) document.title = request.title;
        break;
      case "set_editor_text":
        opts.chatInputRef?.current?.insertText(request.text);
        break;
      case "custom":
        setExtensionCustomUi((current) => {
          if (request.closed) return current?.id === request.id ? null : current;
          return request as ExtensionUiCustomRequest;
        });
        break;
    }
  }, [addNotice, opts.chatInputRef, askWalk]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId?: number, onTranscript?: (messages: AgentMessage[] | null) => void) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (runId !== undefined && promptRunIdRef.current !== runId) return;
    try {
      // The reload below replaces `messages` wholesale. A follower is
      // re-pinned instantly through the reflow (the terminal re-pin effect);
      // a reader keeps their place through the reader pin, and the finished
      // turn stays unfolded under them until they return to the bottom.
      completionRepinFromRef.current = messagesRef.current;
      holdTailForReader();
      // Pass the fence into loadSession: the pre-check above only guards the
      // start — a next prompt that begins while the reload is in flight must
      // not be overwritten by the finished run's snapshot.
      if (sid) await loadSession(sid, false, true, runId, undefined, false, onTranscript);
    } finally {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      optimisticUserMessageKeyRef.current = null;
      if (!agentRunningRef.current) return;
      agentRunningRef.current = false;
      assistantProviderCallRef.current = false;
      if (modelSwitchAwaitingIdleRef.current === sid) modelSwitchAwaitingIdleRef.current = null;
      void dispatchPendingModelSwitch();
      setAgentRunning(false);
      setAgentPhase(null);
      dropRetryBanner(sid);
      retryErrorByJobRef.current.clear();
      // The run is over: its finished children leave the roster. Children
      // still working in the background (async tasks) stay, and one missing
      // anyway re-adopts itself from its next progress frame.
      setSubagents((prev) => keepRunningSubagents(prev));
      subagentRosterGenerationRef.current += 1;
      // Bound per-run activity state: without this, subagentEvents and the
      // transcript-version map retain one entry per subagent id forever.
      resetSubagentActivityState();
      // Only the usage headline is refreshed from the settled child transcripts.
      if (sid) void refreshSubagentUsage(sid);
      dispatch({ type: "end" });
      onAgentEnd?.();
    }
  }, [dispatchPendingModelSwitch, dropRetryBanner, holdTailForReader, loadSession, onAgentEnd, refreshSubagentUsage, resetSubagentActivityState]);

  // This client was waiting for a turn and finds the engine idle: the turn
  // ended while the page was cut off (a phone with its screen off), or it died
  // with its engine. Either way no agent_end is coming. Settle the run through
  // the path a missed agent_end takes, which re-reads the transcript, and let
  // that say which it was: only a turn that really died raises the banner that
  // asks for the message again (`turnWasLost`; `ended` is the server's own word
  // that it did not). The prompt is NOT re-sent: a duplicated mutating
  // instruction is worse than a lost one. The connected frame, the wake and the
  // polls race to get here, so each of them asks.
  const settleUnseenEnd = useCallback(async (sid: string, runId: number | undefined, ended: boolean) => {
    const before = messagesRef.current;
    await finishPromptWithoutStream(sid, runId, ended || !runConfirmedRef.current ? undefined : (transcript) => {
      if (turnWasLost(before, transcript)) setStreamAlert({ kind: "turn_lost" });
    });
  }, [finishPromptWithoutStream]);
  // Assigned during render like reconnectActionsRef below, because
  // connectEvents is declared before finishPromptWithoutStream exists.
  lostTurnRecoveryRef.current = (sid: string, ended: boolean) => void settleUnseenEnd(sid, promptRunIdRef.current, ended);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (
      hookAliveRef.current
      && sessionIdRef.current === sid
      && agentRunningRef.current
      && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS
    ) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse; ended?: boolean };
          const state = data.state;
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning)) {
            await settleUnseenEnd(sid, runId, data.ended === true);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [settleUnseenEnd]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same path as prompt_done.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current) return;
    const runId = promptRunIdRef.current;
    const contextTicket = contextUsageOrder.ask();
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse; stale?: boolean; ended?: boolean };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (promptRunIdRef.current !== runId) return;
      // A stale response with NO state snapshot proves nothing (a brand-new
      // child, or a bounded get_state that has never once completed):
      // treating it as idle would finish a turn that has not actually
      // ended, exactly like a missed agent_end. Wait for a read that
      // actually has something to say. A stale response that DOES carry a
      // state object is fine to use below — its isStreaming/isPromptRunning/
      // isBashRunning are the wrapper's own live bookkeeping, not a stale
      // cache, even when `stale` is set.
      if (data.stale && !data.state) return;
      const state = data.state;
      // Mid-run too: a turn end is how the context figure grows during a run.
      adoptContextUsage(data, contextTicket);
      if (state) setPendingRefusalDecision(readRefusalDecision(state.pendingRefusalDecision));
      else if (data.running === false) setPendingRefusalDecision(null);
      adoptSessionPromptCapabilities(state, sid);
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      isCompactingRef.current = state?.isCompacting ?? false;
      setIsCompacting(state?.isCompacting ?? false);
            dispatchCompactionStatus({ type: "reconcile", sessionId: sid, active: state?.isCompacting === true, now: Date.now() });
      // Also mid-run: this poll is the only todo-phase refresh while streaming.
      if (state?.todoPhases !== undefined) setTodoPhases(state.todoPhases ?? []);
      if (state?.planOverlay !== undefined) setPlanOverlay(readPlanOverlay(state.planOverlay) ?? null);
      // The engine's change frames keep the goal live; this poll is the net for
      // one lost with a dropped stream.
      adoptGoalState(state, sid);
      // Approvals are mirrored BEFORE the busy check below, because a turn
      // blocked on one is precisely a busy turn — reading them after the early
      // return would only ever see a session that no longer has any. This is
      // the recovery net for a permission event lost to a dropped stream;
      // the reload case is handled in loadSession, which does not require a
      // run to be in flight at all.
      if (state?.pendingPermissions !== undefined) adoptPermissionRequests(state.pendingPermissions);
      adoptPendingUiRequests(state?.pendingUiRequests);
      // And the only reliable re-sync for a missed subagent lifecycle frame.
      void refreshSubagentRoster(sid);
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      if (busy || !agentRunningRef.current) return;
      if (state) {
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
      }
      await settleUnseenEnd(sid, runId, data.ended === true);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [adoptContextUsage, contextUsageOrder, settleUnseenEnd, refreshSubagentRoster, adoptPermissionRequests, adoptPendingUiRequests, adoptSessionPromptCapabilities, adoptGoalState]);

  // todo_auto_update means "todoPhases (and planOverlay) changed, go
  // refetch" — unlike todo_reminder/todo_auto_clear (omp-native frames that
  // only ever fire while a turn is actively running, so reconcileAgentState's
  // run-gate is correct for them), the plan keeper's own final pass fires on
  // TERMINAL agent_end and finishes its model call well after that — by the
  // time todo_auto_update arrives, agentRunningRef has already flipped
  // false and reconcileAgentState would silently no-op, dropping exactly
  // the completions a trailing keeper pass is most likely to contain. This
  // refresh is intentionally unconditional and narrow: just the two fields
  // the keeper owns, regardless of whether a turn is running.
  const refreshTodoState = useCallback((sid: string) => {
    fetch(`/api/agent/${encodeURIComponent(sid)}`)
      .then((r) => (r.ok ? r.json() as Promise<{ state?: AgentStateResponse }> : null))
      .then((d) => {
        if (sessionIdRef.current !== sid) return;
        if (d?.state?.todoPhases !== undefined) setTodoPhases(d.state.todoPhases ?? []);
        if (d?.state?.planOverlay !== undefined) setPlanOverlay(readPlanOverlay(d.state.planOverlay) ?? null);
      })
      .catch(() => {
        // Network still down — the next todo_auto_update / turn_end / reload retries.
      });
  }, []);

  // A session with no name of its own shows a 50-character slice of its first
  // message in the sidebar — a sentence fragment, not a name. Once the first
  // turn has ended (the transcript is on disk and the engine has had its own
  // chance to title the session) ask the server for a real one.
  //
  // Fire-and-forget by contract: nothing is awaited and every failure is
  // silent, because naming is a convenience the turn must never wait on — the
  // sidebar simply keeps the fallback it already had.
  const maybeAutoNameSession = useCallback((sid: string) => {
    if (session?.name) return;
    const attempts = autoNameAttemptsRef.current.get(sid) ?? 0;
    if (attempts >= AUTO_NAME_MAX_ATTEMPTS) return;
    autoNameAttemptsRef.current.set(sid, attempts + 1);
    fetch(`/api/sessions/${encodeURIComponent(sid)}/auto-name`, { method: "POST" })
      .then((res) => {
        // Either the session now has a name or it has nothing nameable in it
        // (409); neither is worth a second call.
        if (res.ok || res.status === 409) autoNameAttemptsRef.current.set(sid, AUTO_NAME_MAX_ATTEMPTS);
        if (res.ok && hookAliveRef.current) onSessionNamed?.();
      })
      .catch(() => {});
  }, [onSessionNamed, session?.name]);

  // Recovery net for missed SSE events: while the agent is running, verify
  // against the server periodically. A tab returning to the foreground or the
  // network coming back is the page-wake signal further down: it re-checks the
  // run too, and also re-reads the transcript and attaches the stream again.
  useEffect(() => {
    if (!agentRunning) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) void reconcileAgentState(sid);
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    return () => clearInterval(interval);
  }, [agentRunning, reconcileAgentState]);

  // Reconnect by hand after the automatic attempts were exhausted (the
  // stream_lost banner's action). Clears the failure streak so the backoff
  // starts over, and re-checks the run against the server — the stream may
  // have been down across a turn that has since ended.
  const retryEventStream = useCallback(() => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    reconnectAttemptRef.current = 0;
    reconnectFailingSinceRef.current = null;
    setStreamAlert(null);
    void connectEvents(sid);
    reconnectActionsRef.current?.(sid);
    void reconcileAgentState(sid);
  }, [connectEvents, reconcileAgentState]);

  const dismissStreamAlert = useCallback(() => setStreamAlert(null), []);

  // Watchdog: while a turn is believed to be in flight, a stream that is not
  // OPEN — or that has never delivered a single frame, which is what a
  // half-open connection looks like — must stop being rendered as a healthy
  // "Waiting for model…". Verdict and grace period live in lib/stream-recovery.
  useEffect(() => {
    if (!agentRunning) {
      streamUnhealthySinceRef.current = null;
      setStreamDegraded(false);
      return;
    }
    const tick = () => {
      // Nothing has been connected yet (a new session is still being minted):
      // there is no stream to call unhealthy.
      if (!streamAttachedRef.current) {
        streamUnhealthySinceRef.current = null;
        setStreamDegraded(false);
        return;
      }
      const health = evaluateStreamHealth({
        agentRunning: true,
        readyState: eventSourceRef.current?.readyState ?? null,
        framesSeen: streamFramesRef.current,
        unhealthySince: streamUnhealthySinceRef.current,
        now: Date.now(),
      });
      streamUnhealthySinceRef.current = health.unhealthySince;
      setStreamDegraded(health.degraded);
    };
    tick();
    const interval = setInterval(tick, STREAM_HEALTH_POLL_MS);
    return () => clearInterval(interval);
  }, [agentRunning]);

  // A stream problem belongs to one session; never carry its banner — or the
  // previous session's stream bookkeeping — across a session switch or into a
  // freshly composed workspace.
  useEffect(() => {
    setStreamAlert(null);
    setModelRecovery(null);
    setStreamDegraded(false);
    streamAttachedRef.current = false;
    streamUnhealthySinceRef.current = null;
    reconnectAttemptRef.current = 0;
    reconnectFailingSinceRef.current = null;
  }, [session?.id, newSessionCwd]);

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  const applyOutboxDelivery = useCallback((sid: string, id: string, status: ServerDeliveryStatus, error?: string, held?: boolean) => {
    // Still in flight on the server: nothing to record, and a retry timer must not be cancelled or fired by it.
    if (status === "pending") return;
    const entries = mutatePersistedOutbox(sid, (current) => applyServerDelivery(current, id, status, error, held));
    if (sessionIdRef.current === sid) setOutbox(entries);
    const timer = outboxTimersRef.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      outboxTimersRef.current.delete(id);
    }
    if (status === "delivered" || status === "failed" || status === "withdrawn") outboxOptimisticRunIdRef.current.delete(id);
  }, []);
  /** Take a queued message back (Delete, or Edit). The server drops one it
   *  still holds and asks omp to remove one the engine already has (omp
   *  18.4.4+); a build without that, or a message omp already read, says so
   *  instead of pretending. The row disappears on the server's `withdrawn`. */
  const withdrawQueuedMessage = useCallback(async (id: string): Promise<{ text: string; images: OutboxImage[] } | null> => {
    const sid = sessionIdRef.current;
    if (!sid || !id) return null;
    try {
      const result = await sendAgentCommand<{ withdrawn?: boolean; text?: unknown; images?: unknown }>(sid, { type: "withdraw_queued", clientMessageId: id });
      if (result?.withdrawn === true) {
        applyOutboxDelivery(sid, id, "withdrawn");
        return { text: typeof result.text === "string" ? result.text : "", images: readReturnedImages(result.images) };
      }
      addNotice({ type: "warning", message: translate("agentSession.queuedAlreadySent") });
    } catch (e) {
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
    return null;
  }, [addNotice, applyOutboxDelivery]);

  const removeQueuedMessage = useCallback((id: string) => {
    void withdrawQueuedMessage(id);
  }, [withdrawQueuedMessage]);

  const editQueuedMessage = useCallback(async (id: string) => {
    const returned = await withdrawQueuedMessage(id);
    if (returned) opts.chatInputRef?.current?.prependDraft({ ...returned, source: "queue" });
  }, [withdrawQueuedMessage, opts.chatInputRef]);

  /** "Steer now" on a queued message (held follow-up or a steer the engine
   *  has not read yet): the server cuts the model's current reply short so the
   *  agent reads it at once, never aborting a running tool or subagent. */
  const steerQueuedNow = useCallback(async (id: string) => {
    const sid = sessionIdRef.current;
    if (!sid || !id) return;
    try {
      const result = await sendAgentCommand<SteerNowResult>(sid, { type: "steer_now", clientMessageId: id });
      if (!result?.steered) {
        const reason = result?.reason;
        const key = reason === "not_steer" ? "agentSession.steerNotSteer"
          : reason === "sending" ? "agentSession.steerStillSending"
          : reason === "already_read" ? null
          : "agentSession.queuedAlreadySent";
        if (key) addNotice({ type: "warning", message: translate(key) });
        return;
      }
      const entries = mutatePersistedOutbox(sid, (current) => current.map((entry) => (
        entry.id === id && entry.status === "queued" ? { ...entry, behavior: "steer" as const, held: false } : entry
      )));
      if (sessionIdRef.current === sid) setOutbox(entries);
      if (result.mode === "next_step") addNotice({ type: "info", message: translate("agentSession.steerAfterTool") });
    } catch (e) {
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }, [addNotice]);

  const refreshOutboxLedger = useCallback((sid: string, attempt = 0) => {
    const candidates = readPersistedOutbox(sid).filter((entry) => entry.status !== "delivered" && !(entry.status === "failed" && entry.failureOrigin === "server"));
    if (candidates.length === 0) return;
    void getPromptDeliveryLedger(sid, candidates.map((entry) => entry.id)).then((deliveries) => {
      if (sessionIdRef.current !== sid) return;
      const byId = new Map(deliveries.map((delivery) => [delivery.clientMessageId, delivery]));
      const unknownIds = candidates
        .filter((entry) => {
          const delivery = byId.get(entry.id);
          return !delivery || delivery.status === "unknown";
        })
        .map((entry) => entry.id);
      const updated = mutatePersistedOutbox(sid, (current) => {
        let next = current;
        for (const entry of candidates) {
          const delivery = byId.get(entry.id);
          if (delivery && delivery.status !== "unknown") {
            next = applyServerDelivery(next, entry.id, delivery.status, delivery.error, delivery.held);
          }
        }
        return next;
      });
      if (sessionIdRef.current === sid) setOutbox(updated);
      setResumeLedger({ sessionId: sid, unknownIds });
      // Still in flight on the server: look again shortly (for about two minutes), neither resending nor offering Retry meanwhile.
      if (deliveries.some((delivery) => delivery.status === "pending") && attempt < 60) {
        setTimeout(() => { if (sessionIdRef.current === sid) refreshOutboxLedgerRef.current?.(sid, attempt + 1); }, 2_000);
      }
    }).catch(() => {
      // Keep persisted state intact; the next reconnect or session resume retries the lookup.
    });
  }, []);
  refreshOutboxLedgerRef.current = refreshOutboxLedger;

  /** Undo the optimistic start of a send that never reached the engine: drop
   *  the optimistic user bubble and fall back to idle. Says nothing to the user —
   *  the caller decides whether that is a failure or just a wait. */
  const undoOptimisticRun = useCallback(() => {
    const optimisticKey = optimisticUserMessageKeyRef.current;
    if (optimisticKey) {
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        return last?.role === "user" && userMessageKey(last) === optimisticKey
          ? prev.slice(0, -1)
          : prev;
      });
    }
    optimisticUserMessageKeyRef.current = null;
    agentRunningRef.current = false;
    assistantProviderCallRef.current = false;
    setAgentRunning(false);
    setAgentPhase(null);
    dispatch({ type: "end" });
  }, [setMessages]);

  /** The chat could not be reopened because its saved model is gone: raise the
   *  way out, and drop the event stream. The server ends it after telling us, and
   *  a browser re-opens an ended stream by itself — into the same failure, every
   *  second. Recovery opens a fresh one. */
  const noteModelUnrestorable = useCallback((sid: string, provider: string, modelId: string) => {
    if (sessionIdRef.current !== sid) return;
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    streamAttachedRef.current = false;
    // A send is waiting on a refusal that has just come: nothing is running, so
    // the "Waiting for model…" spinner and Stop button come down. A turn the
    // engine confirmed is real and stays (the refusal cannot be about it).
    if (agentRunningRef.current && !runConfirmedRef.current) undoOptimisticRun();
    // Every message still on its way waits for the pick, shown as such. The
    // banner can arrive before the message's own answer does.
    setOutbox(mutatePersistedOutbox(sid, blockWaiting));
    setModelRecovery((current) => (
      current?.sessionId === sid && current.provider === provider && current.modelId === modelId
        ? current
        : { sessionId: sid, provider, modelId, busy: false }
    ));
  }, [undoOptimisticRun]);

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    switch (event.type) {
      case "model_unrestorable": {
        const provider = typeof event.provider === "string" ? event.provider : "";
        const modelId = typeof event.modelId === "string" ? event.modelId : "";
        const sid = sessionIdRef.current;
        if (sid && provider && modelId) noteModelUnrestorable(sid, provider, modelId);
        break;
      }
      case "cody_refusal_decision": {
        setPendingRefusalDecision(event.decision === null ? null : readRefusalDecision(event.decision));
        break;
      }
      case "cody_rewound": {
        publishRewoundDraft({ decisionId: event.decisionId, text: event.text, images: event.images });
        // The declined message is off the branch now: show the conversation
        // as the engine will continue it.
        if (sessionIdRef.current) void loadSession(sessionIdRef.current, false, true);
        const purged = event.purged;
        if (isRecord(purged) && typeof purged.skipped === "string") {
          addNotice({ type: "warning", message: translate("refusal.rewindMemoryCleanupSkipped") });
        } else if (isRecord(purged)) {
          const count = typeof purged.deleted === "number" && Number.isSafeInteger(purged.deleted) ? Math.max(0, purged.deleted) : 0;
          addNotice({ type: "success", message: translate("refusal.rewindComplete", { count }) });
        }
        break;
      }
      case "cody_refusal_error": {
        if (event.code === "rewind_failed") {
          addNotice({ type: "error", message: translate("refusal.rewindFailed") });
        } else if (event.code === "policy_save_failed") {
          addNotice({ type: "warning", message: translate("refusal.rememberFailed") });
        }
        break;
      }
      case "cody_delivery": {
        const sid = sessionIdRef.current;
        const id = typeof event.clientMessageId === "string" ? event.clientMessageId : "";
        const status = event.status;
        if (sid && id && (status === "queued" || status === "started" || status === "delivered" || status === "failed" || status === "withdrawn")) {
          applyOutboxDelivery(sid, id, status, typeof event.error === "string" ? event.error : undefined, event.held === true);
        }
        break;
      }
      case "cody_queue_returned": {
        // Stop handed the held messages back instead of letting them start a
        // run: they return to the composer, never silently lost or sent.
        const returned = Array.isArray(event.messages) ? event.messages.filter(isRecord) : [];
        const text = returned.map((message) => (typeof message.text === "string" ? message.text : "")).filter(Boolean).join("\n\n");
        const images = returned.flatMap((message) => readReturnedImages(message.images));
        if (text || images.length) {
          opts.chatInputRef?.current?.prependDraft({ text, images, source: "queue" });
          addNotice({ type: "info", message: returned.length === 1 ? translate("agentSession.queueReturnedOnStopOne") : translate("agentSession.queueReturnedOnStop", { count: returned.length }) });
        }
        // omp could not fit everything in its one answer: say what is missing
        // rather than let the draft look complete.
        if (event.truncated === true) addNotice({ type: "warning", message: translate("stopQueue.truncated") });
        if (event.imagesDropped === true) addNotice({ type: "warning", message: translate("stopQueue.imagesDropped") });
        break;
      }
      case "cody_agent_model_switch": {
        // The agent's `switch_model` tool is about to move this chat onto another
        // model and/or reasoning level, because the user asked it to. The server
        // sends this just BEFORE it tells the engine, so the model_changed /
        // thinking_level_changed that follow are read as what they are: the
        // composer's own kind of switch (an echo, leaving Smart, no fallback
        // marker), not the engine acting on its own.
        const now = Date.now();
        const announced = readAgentModelSwitch(event, sessionIdRef.current, now);
        if (!announced) break;
        agentModelSwitchRef.current = announced;
        if (announced.modelChanges) {
          recentUserModelPicksRef.current = [
            ...recentUserModelPicksRef.current.filter((recent) => now - recent.at < 15_000),
            { provider: announced.provider, modelId: announced.modelId, at: now },
          ].slice(-4);
        }
        // Snapshots read before the switch must not win over what it brings.
        beginAuthoritativeModelSync();
        // The engine's echo of an explicit level carries no `configured` field,
        // so the selector asked for is recorded up front (as the composer does).
        if (announced.thinkingLevel) thinkingConfiguredAutoRef.current = announced.thinkingLevel === "auto";
        break;
      }
      case "cody_session_moved": {
        // omp moved this live session to a NEW file under a NEW id (another
        // process had the original open for writing) and the server has
        // already re-keyed it. Adopt the new id the way a fork's is adopted:
        // the next send, the transcript and the stream must use the file
        // being written, not the frozen original. The adoption remounts this
        // page's chat, so the explanation is a global toast, which outlives it.
        // `reason: "continued"` is the other way in: this page asked for an
        // older copy and the server opened the newer one omp had carried the
        // chat on to (the same adoption, a different explanation).
        const movedTo = typeof event.sessionId === "string" ? event.sessionId : "";
        const movedFrom = sessionIdRef.current;
        if (movedTo && movedFrom && movedTo !== movedFrom && onSessionForked) {
          carrySessionClientState(movedFrom, movedTo);
          const continued = event.reason === "continued";
          // `reason: "switched"`: the chat went on to another engine (lib/threads); its divider says so, no toast.
          if (event.reason !== "switched") {
            toast.info(
              translate(continued ? "agentSession.sessionContinuedTitle" : "agentSession.sessionMovedTitle"),
              translate(continued ? "agentSession.sessionContinuedBody" : "agentSession.sessionMovedBody"),
              { clamp: true },
            );
          }
          onSessionForked(movedTo);
        }
        break;
      }
      case "agent_start":
        interruptReplyPendingRef.current = false;
        // A run this page did not start (a held follow-up the server handed
        // over when the last run ended, a queued message the engine drained)
        // is still a new run: give it its own id, so the previous run's
        // terminal reload — often still in flight — cannot land on top of it.
        if (!agentRunningRef.current) promptRunIdRef.current += 1;
        agentRunningRef.current = true;
        assistantProviderCallRef.current = true;
        retryErrorByJobRef.current.clear();
        // The engine acknowledged this run, so from here a `connected` frame
        // reporting an idle engine means the run was lost, not that it never
        // started. A new run also resolves any stale lost-turn banner.
        runConfirmedRef.current = true;
        setStreamAlert(null);
        setAgentRunning(true);
        setAgentPhase({ kind: "waiting_model" });
        dispatch({ type: "start" });
        break;
      case "agent_end":
        // isTerminal === false means an async delivery resumes this run soon.
        if (event.isTerminal === false) break;
        // An interrupt-and-reply aborts the current turn: its terminal
        // agent_end arrives while abort_and_prompt is already starting the new
        // run — keep the running state alive for it.
        if (interruptReplyPendingRef.current) {
          interruptReplyPendingRef.current = false;
          break;
        }
        // A late agent_end can arrive over SSE after reconcileAgentState
        // already finished this run — don't re-trigger completion.
        if (!agentRunningRef.current) break;
        // Capture sid + runId BEFORE clearing: the terminal reload below is
        // async, and a next prompt (or session switch) that starts while it is
        // in flight must not be overwritten by this finished run's snapshot.
        const endedSid = sessionIdRef.current;
        const endedRunId = promptRunIdRef.current;
        agentRunningRef.current = false;
        assistantProviderCallRef.current = false;
        if (modelSwitchAwaitingIdleRef.current === endedSid) modelSwitchAwaitingIdleRef.current = null;
        void dispatchPendingModelSwitch();
        setAgentRunning(false);
        setAgentPhase(null);
        dropRetryBanner(endedSid);
        retryErrorByJobRef.current.clear();
        setSubagents((prev) => keepRunningSubagents(prev));
        subagentRosterGenerationRef.current += 1;
        resetSubagentActivityState();
        dispatch({ type: "end" });
        if (endedSid) {
          // Same contract as finishPromptWithoutStream: re-pin a follower,
          // hold the tail unfolded for a reader.
          completionRepinFromRef.current = messagesRef.current;
          holdTailForReader();
          void loadSession(endedSid, false, false, endedRunId);
          const endToken = beginAuthoritativeModelSync();
          const endModeSeq = modeSyncSeqRef.current;
          const endContextTicket = contextUsageOrder.ask();
          fetch(`/api/agent/${encodeURIComponent(endedSid)}`)
            .then((r) => (r.ok ? r.json() as Promise<{ running?: boolean; state?: AgentStateResponse }> : null))
            .then((d) => {
              // The engine clears a finished goal's state at the end of the turn
              // without an event; adoptGoal keeps the "complete" card through it.
              adoptGoalState(d?.state, endedSid);
              // Not behind the model check below: an engine may offer no model.
              if (sessionIdRef.current === endedSid) adoptContextUsage(d, endContextTicket);
              if (!d?.state?.model) return;
              // Stale terminal snapshot: the user switched sessions or started
              // the next run while this request was in flight — drop it.
              if (sessionIdRef.current !== endedSid || promptRunIdRef.current !== endedRunId) return;
              adoptSessionModels(d.state);
              adoptSessionModes(d.state, endedSid, endModeSeq);
              adoptSessionPromptCapabilities(d.state, endedSid);
              const applied = applyAuthoritativeModel(toThinkingModelMeta(d.state.model, d.state.thinkingLevels), endToken);
              if (!applied) return; // stale snapshot — drop everything derived from it
              if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt || null);
              // A terminal model snapshot may carry a newly learned Fast state.
              adoptFastModeState(d.state, endedSid);
              if (d.state?.extensionStatuses !== undefined) setExtensionStatuses(d.state.extensionStatuses ?? []);
              if (d.state?.extensionWidgets !== undefined) setExtensionWidgets(d.state.extensionWidgets ?? []);
              if (d.state?.todoPhases !== undefined) setTodoPhases(d.state.todoPhases ?? []);
              if (d.state?.planOverlay !== undefined) setPlanOverlay(readPlanOverlay(d.state.planOverlay) ?? null);
            })
            .catch(() => {});
        }
        onAgentEnd?.();
        break;
      case "prompt_result":
        const promptResult = event as typeof event & { id?: unknown; status?: unknown; error?: unknown };
        if (promptResult.status === "error") {
          const details = promptResult.error as { message?: unknown; provider?: unknown } | undefined;
          const raw = typeof details?.message === "string" ? details.message : "";
          if (raw) {
            const rpcId = typeof promptResult.id === "string" ? promptResult.id : errorDedupeKey(raw);
            const seenKey = `${sessionIdRef.current ?? ""}:${rpcId}`;
            const seen = handledPromptResultErrorsRef.current;
            if (!seen.has(seenKey)) {
              if (seen.size >= 256) seen.clear();
              seen.add(seenKey);
              const fingerprint = errorDedupeKey(raw);
              const transcriptHasError = messagesRef.current.some((message) => {
                const candidate = message as { role?: string; stopReason?: string; errorMessage?: unknown };
                return candidate.role === "assistant" && candidate.stopReason === "error" && typeof candidate.errorMessage === "string" && errorDedupeKey(candidate.errorMessage) === fingerprint;
              });
              if (!transcriptHasError) addEngineErrorNotice(raw, typeof details?.provider === "string" ? details.provider : engineNameRef.current);
            }
          }
        }
        // A prompt handled entirely by a builtin/extension slash command, or
        // refused by omp's spend limit (18.13+, `error.code: "cost_cap"`)
        // before any model request: no agent_start/agent_end pair will follow.
        if (event.agentInvoked !== false && !(isRecord(promptResult.error) && promptResult.error.code === "cost_cap")) break;
        if (!agentRunningRef.current) break;
        // Fence with the current run id like agent_end does: the reload below
        // is async, and a prompt that starts while it is in flight must not be
        // overwritten by this finished run's snapshot.
        void finishPromptWithoutStream(sessionIdRef.current, promptRunIdRef.current);
        break;
      case "prompt_error": {
        const raw = (event.errorMessage as string | undefined) ?? translate("agentSession.commandFailed");
        addEngineErrorNotice(raw, engineNameRef.current);
        // A failed prompt is terminal: no agent_end follows it. Without this the
        // spinner and the locked input wait for the 15s reconcile poll. Fenced
        // with the run id for the same reason as prompt_result above.
        if (agentRunningRef.current) void finishPromptWithoutStream(sessionIdRef.current, promptRunIdRef.current);
        break;
      }
      case "notice": {
        const level = event.level as string | undefined;
        const message = (event.message as string | undefined)?.trim() ?? "";
        if (isToolMountNotice(event.source, message)) {
          // omp's own tool-inventory line (`xd://: mounted …` through 19.0, `Tool commands: added …` from 19.1) is
          // for the model. Tools now mount all the time (Cody's host tools at every start, `load_tools` toolsets
          // on demand, again on resume), and the chat already shows the `load_tools` call, so a pop-up per mount was only spam.
        } else if (event.source === "device") {
          // Hardware pop-ups are decided on the server (lib/devices/operation-notices.ts), so the few that arrive are
          // worth showing, in plain words. Run through the engine-error describer they would read as provider faults.
          const item = shelfItemFor(event);
          if (item) addNotice(item);
        } else if (event.source === "btw-history") {
          // omp could not save a side-question topic. It belongs to the panel
          // that shows those topics, not to the chat's engine-error shelf.
          sideQuestionsRef.current?.noteHistoryNotice(message);
        } else if (event.source === "cost-gate") {
          // omp 18.13+ spend limits. The error is the refusal the prompt's own
          // result carries too (both land on one notice: same key); the warning
          // is a one-time heads-up that the chat passed its warning level.
          if (level === "error") addEngineErrorNotice(message, engineNameRef.current);
          else addNotice(costWarningNotice(message, sessionIdRef.current));
        } else if (event.source === "session-persistence" && level === "warning") {
          // omp moved this live session to a new file (cody_session_moved
          // adopts the new id): worth saying, but not an engine failure.
          addNotice({ type: "info", message });
        } else if (event.source === "claude-auto-reset" || event.source === "codex-auto-reset") {
          // omp spends (or offers to spend) saved rate-limit resets itself.
          // "Eligible but auto-redeem is unset" gets the buttons; its other
          // lines (redeemed, already redeemed elsewhere, will retry) are plain
          // status in omp's own words, not engine failures to describe.
          const resetProvider = savedResetEligibleProvider(event.source, message);
          if (resetProvider) {
            addNotice({
              type: "info",
              message: translate("agentSession.savedResetsEligible", { provider: credentialProviderName(resetProvider) }),
              dedupeKey: savedResetDedupeKey(resetProvider),
            });
          } else {
            addNotice({ type: level === "warning" || level === "error" ? "warning" : "info", message });
          }
        } else if ((event.reason === "engine_exit" || event.reason === "token_burn" || event.reason === "helper_switched" || event.reason === "push_allowed") && readEngineCrashNotice(event.crash)) {
          // The engine stopped on its own, the burn guard stopped a run or a helper (lib/run-recovery/burn-guard.ts), or the person moved a helper to another model (lib/omp/agent-switch.ts). The words (why, and what happens next) are a line that stays in the chat, like the one a reload brings back, not a notice on the shelf that goes away.
          const crash = readEngineCrashNotice(event.crash);
          if (crash) {
            const row = engineCrashRow(crash);
            setMessages((prev) => (prev.some((m) => m.role === "custom" && m.customType === row.customType && m.timestamp === row.timestamp) ? prev : [...prev, row]));
          }
        } else if (level === "error" || level === "warning") {
          // This is the one choke point every ACP engine's raw notice text
          // (`lib/harness/acp-session.ts`, e.g. "Claude Code: Error: 429
          // {...}") passes through, same as omp's own events — so a refusal,
          // an outdated engine build or a rate limit reads identically no
          // matter which engine said it.
          addEngineErrorNotice(message, engineNameRef.current);
        } else {
          const recovered = modelAfterUsageRecovery(message);
          if (recovered) announceFallbackSucceeded(fallbackAttributionForRole("default", subagentsRef.current), recovered);
          else addNotice({ type: "info", message });
        }
        break;
      }
      // An ACP engine has stopped mid-turn to ask whether it may do the thing
      // it is about to do. The turn genuinely blocks on the answer, so this
      // card is not a notification — it is the only way the turn finishes.
      case "permission_request": {
        const request = readPermissionRequest(event);
        // Nothing clickable means nothing to render; the server already
        // declines those, and a card that can never be answered would read as
        // the hang it exists to prevent.
        if (!request) break;
        setPermissionRequests((prev) => (
          prev.some((existing) => existing.requestId === request.requestId)
            ? prev
            : [...prev, request]
        ));
        break;
      }
      // Settled — by this browser, another tab, an abort, the turn ending, or
      // the session dying. Every one of those emits this, so it is the single
      // removal path and the card can never outlive the request.
      // A guard's one-tap question (lib/approvals). Replayed on every attach, so adding one twice changes nothing;
      // `cody_approval_resolved` is the single removal path (a tap, the timeout, the caller giving up).
      case "cody_approval_request": {
        const card = readApprovalCard(event.approval);
        if (card) setApprovalRequests((prev) => addApproval(prev, card));
        break;
      }
      case "cody_approval_resolved": {
        if (typeof event.id === "string") setApprovalRequests((prev) => removeApproval(prev, event.id as string));
        break;
      }
      case "permission_resolved": {
        const requestId = typeof event.requestId === "string" ? event.requestId : "";
        if (!requestId) break;
        setPermissionRequests((prev) => (
          prev.some((existing) => existing.requestId === requestId)
            ? prev.filter((existing) => existing.requestId !== requestId)
            : prev
        ));
        break;
      }
      case "command_output": {
        const text = (event.text as string | undefined)?.trim() ?? "";
        if (isToolMountNotice(undefined, text)) break; // a mount line is for the model (see "notice" above)
        if (text) addNotice({ type: "info", message: text });
        break;
      }
      case "thinking_level_changed": {
        adoptThinkingLevel(event.thinkingLevel as string | undefined, event.configured as string | undefined);
        // The agent changed only this chat's reasoning level, at the user's request:
        // no model report will follow, so the level echo is what lands it.
        const levelSid = sessionIdRef.current;
        const levelSwitch = agentSwitchSettledByLevel(agentModelSwitchRef.current, levelSid, Date.now());
        if (levelSid && levelSwitch) settleAgentModelSwitch(levelSid, levelSwitch);
        break;
      }
      case "mode_changed": {
        // The agent moved itself (a command typed at it, an escalation after a
        // refusal) or echoed our own set_mode — the picker follows either way.
        // An id the list never offered is ignored: it cannot be shown selected.
        const modeId = typeof (event as { modeId?: unknown }).modeId === "string" ? (event as unknown as { modeId: string }).modeId : null;
        const sid = sessionIdRef.current;
        if (!modeId || !sid) break;
        setSessionModes((held) => (
          held.forSession === sid && held.current !== modeId && held.options.some((option) => option.id === modeId)
            ? { ...held, current: modeId }
            : held
        ));
        break;
      }
      case "model_changed": {
        // Bare event: omp switched the resolved model (explicit /model,
        // retry-fallback, prewalk hand-off). No payload — sync from state.
        const sid = sessionIdRef.current;
        if (!sid) break;
        const token = beginAuthoritativeModelSync();
        const contextTicket = contextUsageOrder.ask();
        void fetch(`/api/agent/${encodeURIComponent(sid)}`)
          .then((r) => (r.ok ? r.json() as Promise<{ running?: boolean; state?: AgentStateResponse }> : null))
          .then((d) => {
            if (sessionIdRef.current !== sid) return;
            // The window the fill is measured against is the new model's.
            adoptContextUsage(d, contextTicket);
            if (!d?.state?.model) return;
            const previous = lastAuthoritativeModelRef.current;
            const applied = applyAuthoritativeModel(toThinkingModelMeta(d.state.model, d.state.thinkingLevels), token);
            if (!applied) return; // stale snapshot — drop its thinking level too
            // A switch with no fallback attribution and no matching recent
            // user pick is still the engine acting on its own — mark it, so
            // even paths that emit only this bare event stay explicable. A
            // marker whose `to` already matches (the fallback event landed
            // first, with role + reason) is kept, not overwritten.
            const next = { provider: String(d.state.model.provider ?? ""), modelId: String(d.state.model.id ?? "") };
            const now = Date.now();
            const recentPicks = recentUserModelPicksRef.current.filter((pick) => now - pick.at < 15_000);
            recentUserModelPicksRef.current = recentPicks;
            const isOwnEcho = recentPicks.some((pick) => pick.provider === next.provider && pick.modelId === next.modelId);
            if (!isOwnEcho && previous && (previous.provider !== next.provider || previous.modelId !== next.modelId)) {
              const from = modelSelector(previous);
              const to = modelSelector(next);
              if (creditsNoticeKind(from, to) === "return") {
                // omp put the Claude plan back after the API credits served a
                // while: not a downgrade to explain, the good news instead.
                announceClaudeCreditsReturn(sid);
              } else {
                setAutoModelSwitch((current) => {
                  if (current && current.forSession === sid) {
                    if (current.to.endsWith(next.modelId)) return current;
                    // Back on the model it had left (its limit reset, its usage recovered): nothing is left to mark.
                    if (current.from === to || current.from.startsWith(`${to}:`)) return null;
                  }
                  return { from, to, job: fallbackAttributionForRole("default", subagentsRef.current).job, forSession: sid };
                });
              }
              setSmartPinnedModel((current) => (
                current && current.provider === next.provider && current.modelId === next.modelId ? current : null
              ));
            }
            if (d.state.thinkingLevel !== undefined) adoptThinkingLevel(d.state.thinkingLevel, d.state.configuredThinkingLevel, d.state.pendingThinkingLevel);
            adoptFastModeState(d.state, sid);
            if (d.state.autoRetryEnabled !== undefined) setAutoRetryEnabled(d.state.autoRetryEnabled);
            if (d.state.interruptMode !== undefined) setInterruptMode(d.state.interruptMode);
            if (d.state.autoCompactionEnabled !== undefined) setAutoCompactionEnabled(d.state.autoCompactionEnabled);
            if (d.state.steeringMode !== undefined) setSteeringMode(d.state.steeringMode);
            if (d.state.followUpMode !== undefined) setFollowUpMode(d.state.followUpMode);
          })
          .catch(() => {});
        break;
      }
      case "config_update": {
        // Payload event: model + thinkingLevel snapshot after a
        // config-affecting slash command (e.g. /model).
        const model = event.model as { provider?: string; id?: string; name?: string; reasoning?: boolean; thinking?: { efforts?: string[]; unverified?: boolean } } | undefined;
        if (model) applyAuthoritativeModel(toThinkingModelMeta(model));
        if (event.thinkingLevel !== undefined) adoptThinkingLevel(event.thinkingLevel as string | undefined);
        if (model && sessionIdRef.current) void refreshContextUsage(sessionIdRef.current);
        break;
      }
      case "context_usage":
        // An ACP agent pushes its figure (`usage_update`); no read needed.
        adoptContextUsage({ state: { contextUsage: event.contextUsage } }, contextUsageOrder.ask());
        break;
      case "available_commands_update": {
        const commands = (event.commands as RpcAvailableSlashCommand[] | undefined) ?? [];
        setSlashCommands(commands.map(toSlashCommandInfo).filter((c): c is SlashCommandInfo => c !== null));
        break;
      }
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current) break;
        const msg = event.message as Partial<AgentMessage> | undefined;
        if (msg && isInternalBackgroundMessage(msg as AgentMessage)) break;
        if (msg?.role === "user") {
          break;
        }
        assistantProviderCallRef.current = true;
        if (msg) {
          dispatch({ type: "update", message: normalizeToolCalls(msg as AgentMessage) });
        }
        setAgentPhase(null);
        break;
      }
      case "message_end": {
        const completed = event.message as AgentMessage | undefined;
        const fastTail = fastTailRef.current;
        if (completed && fastTail && fastTail.sid === sessionIdRef.current) {
          const key = messageReplayKey(completed);
          if (key !== null) fastTail.delivered.add(key);
        }
        if (event.replayed === true) {
          // Finished before this stream attached and re-sent on attach
          // (`?replay=1`; replies and tool results only): the gap between
          // the transcript read and the subscription. Add only what the list lacks.
          const missed = viewerResult(completed, false);
          if (missed) onToolResultRef.current?.(missed, sessionIdRef.current);
          if (completed && agentRunningRef.current) {
            const replayedMessage = normalizeToolCalls(completed);
            setMessages((prev) => (holdsMessage(prev, completed) ? prev : [...prev, replayedMessage]));
          }
          break;
        }
        // Every engine ends a tool call with its result as a message (an ACP
        // agent's `tool_execution_end` frame carries no text of its own).
        const shown = viewerResult(completed, true);
        if (shown) onToolResultRef.current?.(shown, sessionIdRef.current);
        if (completed && isInternalBackgroundMessage(completed)) {
          setMessages((previous) => appendBackgroundMessage(previous, completed));
          break;
        }
        if (completed && completed.role === "user") {
          // Delivered user messages must render even when a late frame arrives
          // after the client has already marked the run idle.
          const delivered = normalizeToolCalls(completed);
          const deliveredKey = userMessageKey(delivered);
          const optimisticKey = optimisticUserMessageKeyRef.current;
          optimisticUserMessageKeyRef.current = null;
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (optimisticKey && last?.role === "user" && userMessageKey(last) === optimisticKey) {
              return optimisticKey === deliveredKey ? prev : [...prev.slice(0, -1), delivered];
            }
            if (last?.role === "user" && userMessageKey(last) === deliveredKey) return prev;
            return [...prev, delivered];
          });
          if (!agentRunningRef.current) break;
        } else {
          // Same late-event guard: after reconcile finished this run,
          // loadSession already loaded this message from the session file —
          // appending it again would duplicate it.
          if (!agentRunningRef.current) break;
          if (completed?.role === "custom" && ((completed as CustomMessage).customType === "xdev-mount-notice" || (completed as CustomMessage).customType === "tool-command-mount-notice")) {
            // For the model only, and never a pop-up (see the "notice" case): skip it.
          } else if (completed?.role === "assistant" && completed.stopReason === "error") {
            // The engine could not produce a reply at all — no credentials, an
            // invalid key, a provider outage. Both rpc-dialect engines report it
            // exactly like this: an assistant message with no content and the
            // provider's own error text. Appending that as a bubble showed the
            // user nothing, silently; the failure belongs in a notice, in the
            // provider's words, so they know what to fix.
            const detail = typeof completed.errorMessage === "string" && completed.errorMessage.trim()
              ? completed.errorMessage.trim()
              : translate("agentSession.commandFailed");
            // describeEngineError tells a refusal from an auth failure from an
            // outdated-engine error from a plain outage, and cleans out the
            // JSON/request-id/URL junk a provider body carries; the auth branch
            // still gets the one hint that actually fixes it, the keys panel.
            // A Claude plan at its limit is usually followed at once by the
            // switch to the API credits, which gets its own single notice —
            // so that one warning waits a moment to see if a retry starts.
            lastFailedProviderRef.current = typeof completed.provider === "string" ? completed.provider : null;
            const heldSid = sessionIdRef.current;
            if (heldSid && shouldHoldPlanLimitNotice(completed)) {
              holdPlanLimitNotice(heldSid, () => addEngineErrorNotice(detail, engineNameRef.current));
            } else {
              addEngineErrorNotice(detail, engineNameRef.current);
            }
            const hasContent = Array.isArray(completed.content) ? completed.content.length > 0 : Boolean(completed.content);
            if (hasContent) setMessages((prev) => [...prev, normalizeToolCalls(completed)]);
          } else if (completed) {
            // omp's own `<system-reminder>` developer nudges render as slim rows
            // (same fold the session-file reader applies).
            const folded = completed.role === "developer" ? foldSystemReminder(completed) : null;
            setMessages((prev) => [...prev, folded ?? normalizeToolCalls(completed)]);
            if (completed.role === "assistant" && onPreviewUrlsSeen) {
              // Loopback URLs in a live assistant reply are candidates for
              // auto-opening the Preview panel; the shell probes reachability
              // before acting, so mere mentions of a dead port stay quiet.
              const urls = extractLoopbackUrls(extractMessageText(completed));
              if (urls.length > 0) onPreviewUrlsSeen(urls, sessionIdRef.current ?? undefined);
            }
          }
        }
        dispatch({ type: "reset" });
        if (completed?.role === "assistant") {
          assistantProviderCallRef.current = false;
          void dispatchPendingModelSwitch();
        }
        setAgentPhase({ kind: "waiting_model" });
        break;
      }
      case "tool_execution_start": {
        assistantProviderCallRef.current = false;
        void dispatchPendingModelSwitch();
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        const ask = isAskToolCall(name, event.args);
        liveToolOutput.begin(id, name, Date.now());
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) tools.push({ id, name, startedAt: Date.now(), ask });
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_update": {
        // Long-running tools stream progress about themselves (omp's gh
        // run_watch reports every CI poll this way, a build prints its
        // output). The status surfaces keep one line per tool; the card
        // draws the last few lines from the store. Neither reaches the
        // transcript or the model.
        const id = event.toolCallId as string;
        const name = typeof event.toolName === "string" ? event.toolName : "";
        liveToolOutput.update(id, name, event.partialResult);
        const statusText = toolUpdateStatusText(event.partialResult, name);
        if (!statusText) break;
        const statusAt = Date.now();
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const index = prev.tools.findIndex((t) => t.id === id);
          if (index === -1 || prev.tools[index].statusText === statusText) return prev;
          // The status line crossfades on every text change: a chatty build
          // must not turn it into a strobe, so it moves at most every 2 s.
          const previousAt = prev.tools[index].statusAt;
          if (previousAt !== undefined && statusAt - previousAt < STATUS_TEXT_MIN_INTERVAL_MS) return prev;
          const tools = [...prev.tools];
          tools[index] = { ...tools[index], statusText, statusAt };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_end": {
        assistantProviderCallRef.current = true;
        const id = event.toolCallId as string;
        liveToolOutput.end(id);
        if (event.toolName === "todo" && sessionIdRef.current) {
          void reconcileAgentState(sessionIdRef.current);
        }
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "todo_reminder":
      case "todo_auto_clear":
        if (sessionIdRef.current) void reconcileAgentState(sessionIdRef.current);
        break;
      // omp 19.8.7+: the list changed outside the `todo` tool (`/todo`, a
      // subagent), possibly with no turn running, so it takes the same
      // unconditional refetch.
      case "todo_updated":
      case "todo_auto_update":
        if (sessionIdRef.current) refreshTodoState(sessionIdRef.current);
        break;
      case "goal_updated": {
        // The engine announces every change to the goal: created, paused,
        // resumed, dropped, each flush of its tokens and time, the budget
        // running out, completion. Same shape as the state's `goal`.
        const update = readGoalUpdate(event as { goal?: unknown; state?: unknown });
        if (update !== undefined) setGoal((prev) => adoptGoal(prev, { state: update, now: Date.now() }));
        break;
      }
      case "plan_overlay_update": {
        const overlay = readPlanOverlay(event.overlay);
        if (overlay) setPlanOverlay(overlay);
        break;
      }
      case "auto_retry_start": {
        const attribution = fallbackAttributionForRole(event.role, subagentsRef.current);
        const rawErrorMessage = typeof event.errorMessage === "string" && event.errorMessage.trim()
          ? event.errorMessage.trim()
          : undefined;
        // The retry banner is a compact one-liner, not a full notice — clean
        // the provider's text the same way (no JSON, no request id, no
        // trailing URL) but keep it as the bare detail rather than wrapping
        // it in a refusal/usage sentence, which would not fit next to
        // "Retrying 2/5".
        const errorMessage = rawErrorMessage ? describeEngineError(rawErrorMessage).detail : undefined;
        if (attribution.job.kind === "main") {
          const sid = sessionIdRef.current;
          const retryInfoNow = { attempt: event.attempt as number, maxAttempts: event.maxAttempts as number, errorMessage };
          // A Claude plan at its limit is expected to hand over to the API
          // credits within ~1.2 s; its raw limit text must not flash first.
          // The failed call's provider is what counts (the model may already
          // read as the credits by now).
          const failedProvider = lastFailedProviderRef.current ?? lastAuthoritativeModelRef.current?.provider;
          if (sid && shouldHoldRetryBanner({ job: "main", provider: failedProvider, errorMessage: rawErrorMessage })) {
            holdRetryBanner(sid, retryInfoNow);
          } else {
            dropRetryBanner(sid);
            setRetryInfo(retryInfoNow);
          }
        }
        if (rawErrorMessage) retryErrorByJobRef.current.set(fallbackJobKey(attribution.job), rawErrorMessage);
        // The retry follows a held plan-limit warning within milliseconds: the
        // credits (or the next model) take over, and their own notice speaks.
        if (attribution.job.kind === "main") cancelHeldPlanLimitNotice(sessionIdRef.current);
        break;
      }
      case "auto_retry_end": {
        const attribution = fallbackAttributionForRole(event.role, subagentsRef.current);
        if (attribution.job.kind === "main") dropRetryBanner(sessionIdRef.current);
        break;
      }
      case "retry_fallback_applied": {
        const attribution = fallbackAttributionForRole(event.role, subagentsRef.current);
        const from = typeof event.from === "string" ? event.from : "?";
        const to = typeof event.to === "string" ? event.to : "?";
        const signedOutProvider = missingCredentialProvider(event.reason);
        announceFallbackApplied(attribution, from, to, signedOutProvider, usagePreflightReason(event.reason));
        // The credits took over: the held retry banner is never shown.
        if (attribution.job.kind === "main" && creditsNoticeKind(from, to, event.reason) === "switch") dropRetryBanner(sessionIdRef.current);
        break;
      }
      case "retry_fallback_succeeded": {
        const attribution = fallbackAttributionForRole(event.role, subagentsRef.current);
        const model = typeof event.model === "string" ? event.model : "?";
        announceFallbackSucceeded(attribution, model);
        break;
      }
      // Turn boundaries are where todo items flip (the model checks phases
      // off between turns, and subagent-driven updates land without any
      // parent-session tool frame). Refresh there instead of waiting for the
      // 15s reconcile poll, so items check off as they complete instead of
      // arriving in poll-sized batches.
      case "turn_end":
        assistantProviderCallRef.current = false;
        void dispatchPendingModelSwitch();
        if (sessionIdRef.current) {
          void reconcileAgentState(sessionIdRef.current);
          maybeAutoNameSession(sessionIdRef.current);
        }
        break;
      case "usage_event": {
        // Claude Code and codex account for themselves instead of recording
        // usage on the messages they emit, so their figures arrive as frames.
        // Every frame is a delta to add: no frame restates an earlier one (see
        // lib/harness/types.ts), so a turn that dies after reporting still
        // leaves what it spent counted, and a reconnect cannot inflate a total.
        const usage = event.usage;
        if (!isRecord(usage)) break;
        setEngineUsage((prev) => addUsageTotals(prev ?? emptyUsageTotals(), {
          input: asCount(usage.input),
          output: asCount(usage.output),
          cacheRead: asCount(usage.cacheRead),
          cacheWrite: asCount(usage.cacheWrite),
          cost: asCount(usage.cost),
          unpricedModels: [],
        }));
        break;
      }
      case "auto_compaction_start": {
        const sid = sessionIdRef.current;
        if (!sid) break;
        isCompactingRef.current = true;
        setIsCompacting(true);
        setCompactError(null);
        clearCompactResult();
        const compactionGeneration = ++compactionGenerationRef.current;
        dispatchCompactionStatus({ type: "running", sessionId: sid, source: "automatic", now: Date.now(), generation: compactionGeneration });
        break;
      }
      case "auto_compaction_end": {
        const sid = sessionIdRef.current;
        isCompactingRef.current = false;
        setIsCompacting(false);
        if (!sid) break;
        if (event.skipped === true) {
          dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome: "noop", source: "automatic", now: Date.now() });
        } else if (event.aborted === true) {
          dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome: "cancelled", source: "automatic", now: Date.now() });
        } else if (typeof event.errorMessage === "string" && event.errorMessage.length > 0) {
          setCompactError(event.errorMessage);
          dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome: "failed", source: "automatic", now: Date.now(), message: event.errorMessage });
        } else {
          setCompactReason("auto");
          dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome: "completed", source: "automatic", now: Date.now() });
          void loadSession(sid);
        }
        if (compactionRewroteContext(event)) contextRewritten(sid);
        else void refreshContextUsage(sid);
        break;
      }
      case "manual_compaction_start": {
        // omp 18.13.3+ announces every manual compaction: this page's own button
        // (already showing its banner), but also a typed command, an extension
        // or another tab, which would otherwise be invisible until it ended.
        const sid = sessionIdRef.current;
        if (!sid) break;
        isCompactingRef.current = true;
        setIsCompacting(true);
        const own = compactRpcInFlightRef.current > 0;
        if (!own) {
          setCompactError(null);
          clearCompactResult();
        }
        const compactionGeneration = own ? compactionGenerationRef.current : ++compactionGenerationRef.current;
        dispatchCompactionStatus({ type: "running", sessionId: sid, source: "manual", now: Date.now(), generation: compactionGeneration, phase: typeof event.mode === "string" && event.mode ? event.mode : undefined });
        break;
      }
      case "manual_compaction_end": {
        const sid = sessionIdRef.current;
        if (!sid) break;
        if (compactionRewroteContext(event)) contextRewritten(sid);
        else void refreshContextUsage(sid);
        // This page's own request settles from the response to its `compact`
        // command, which carries the same outcome. Only a compaction nobody
        // here asked for is settled from the frame.
        if (compactRpcInFlightRef.current > 0) break;
        isCompactingRef.current = false;
        setIsCompacting(false);
        if (event.skipped === true) {
          dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome: "noop", source: "manual", now: Date.now() });
        } else if (event.aborted === true) {
          dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome: "cancelled", source: "manual", now: Date.now() });
        } else if (typeof event.errorMessage === "string" && event.errorMessage.length > 0) {
          setCompactError(event.errorMessage);
          dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome: "failed", source: "manual", now: Date.now(), message: event.errorMessage });
        } else {
          setCompactReason("manual");
          dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome: "completed", source: "manual", now: Date.now() });
          void loadSession(sid);
        }
        break;
      }
      case "subagent_lifecycle": {
        // Roster fed by omp's subagent_lifecycle frames. Payload mirrors
        // SubagentLifecyclePayload (oh-my-pi task/types.ts); defensive
        // parsing degrades to ignoring the frame, never breaking the run.
        const info = parseSubagentLifecycle(event.payload);
        if (!info) break;
        mergeSubagents([info]);
        break;
      }
      case "cody_late_jobs": {
        const jobs = readLateJobs(event, Date.now());
        setLateJobs((prev) => (prev.length === 0 && jobs.length === 0 ? prev : jobs));
        break;
      }
      case "host_tool_call": {
        // The wrapper only forwards REGISTERED host tools (see rpc-manager),
        // so a frame here is always one this UI can answer.
        const id = typeof event.id === "string" ? event.id : "";
        const toolName = typeof event.toolName === "string" ? event.toolName : "";
        const args = isRecord(event.arguments) ? event.arguments : {};
        if (id && toolName) void handleHostToolCall(id, toolName, args);
        break;
      }
      case "host_uri_request": {
        // The wrapper only forwards REGISTERED schemes (see rpc-manager).
        const id = typeof event.id === "string" ? event.id : "";
        const url = typeof event.url === "string" ? event.url : "";
        const operation = event.operation === "write" ? "write" as const : "read" as const;
        const content = typeof event.content === "string" ? event.content : undefined;
        if (id && url) void handleHostUriRequest(id, operation, url, content);
        break;
      }
      case "subagent_progress": {
        // Progress frames carry the full AgentProgress snapshot (throttled by
        // omp to one per ~150ms per child and flushed at terminal). They are
        // the ONLY per-child stream Cody subscribes to (rpc-manager
        // SUBAGENT_SUBSCRIPTION_LEVEL), so they also drive the live activity
        // list and the transcript dialog's follow. The reliable key is
        // progress.id; parentToolCallId/index are fallbacks.
        const payload = event.payload as { index?: unknown; agent?: unknown; agentSource?: unknown; task?: unknown; parentToolCallId?: unknown; sessionFile?: unknown; assignment?: unknown; detached?: unknown; progress?: unknown } | undefined;
        const progress = parseSubagentProgress(payload?.progress);
        const progressId = progress?.id;
        if (progressId && progress?.retryState?.errorMessage) {
          retryErrorByJobRef.current.set("subagent:" + progressId, progress.retryState.errorMessage);
        }
        const index = typeof payload?.index === "number" ? payload.index : (progress?.index ?? -1);
        const parentToolCallId = typeof payload?.parentToolCallId === "string" ? payload.parentToolCallId : null;
        const task = typeof payload?.task === "string" && payload.task.trim() ? payload.task : (progress?.task ?? null);
        const assignment = typeof payload?.assignment === "string" ? payload.assignment : progress?.assignment;
        if (!progressId && !task && !parentToolCallId && index < 0) break;
        const agentSource = typeof payload?.agentSource === "string"
          && (payload.agentSource === "bundled" || payload.agentSource === "user" || payload.agentSource === "project")
          ? payload.agentSource
          : undefined;
        const findTarget = (list: SubagentInfo[]): number => {
          if (progressId) return list.findIndex((subagent) => subagent.id === progressId);
          // ID-less fallback frames: prefer the exact (parent, index) pair
          // (batch children share parentToolCallId), then each key alone.
          let target = -1;
          if (parentToolCallId && index >= 0) {
            target = list.findIndex((subagent) => subagent.parentToolCallId === parentToolCallId && subagent.index === index);
          }
          if (target === -1 && parentToolCallId) target = list.findIndex((subagent) => subagent.parentToolCallId === parentToolCallId);
          if (target === -1 && index >= 0) target = list.findIndex((subagent) => subagent.index === index);
          return target;
        };
        // A still-working child the roster does not know is adopted: the
        // roster is cleared when the main run ends and starts empty after a
        // session switch, while background (async) children keep running.
        // Their lifecycle `started` frame is long gone, so without this they
        // were invisible until they finished. A finished child is never
        // adopted from a late frame.
        const adoptable = progressId !== undefined && (progress?.status === "running" || progress?.status === "pending");
        const known = findTarget(subagentsRef.current);
        const previousProgress = known === -1 ? undefined : subagentsRef.current[known].progress;
        const subagentId = known === -1 ? (adoptable ? progressId : undefined) : subagentsRef.current[known].id;
        setSubagents((prev) => {
          const target = findTarget(prev);
          if (target === -1 && !adoptable) return prev;
          const current: SubagentInfo = target === -1
            ? { id: progressId as string, agent: "subagent", status: "started", index, lastUpdate: Date.now(), source: "live" }
            : prev[target];
          const nextEntry: SubagentInfo = {
            ...current,
            agent: typeof payload?.agent === "string" ? payload.agent : current.agent,
            // The snapshot's agent-source literal lives in payload.agentSource,
            // not payload.agent (which holds the agent name).
            agentSource: agentSource ?? current.agentSource,
            ...(typeof payload?.sessionFile === "string" ? { sessionFile: payload.sessionFile } : {}),
            ...(parentToolCallId ? { parentToolCallId } : {}),
            ...(typeof payload?.detached === "boolean" ? { detached: payload.detached } : {}),
            ...(task ? { task } : {}),
            ...(assignment !== undefined ? { assignment } : {}),
            ...(progress ? { progress } : {}),
            lastUpdate: Date.now(),
            source: "live",
          };
          if (target === -1) {
            const next = [...prev, nextEntry];
            subagentsRef.current = next;
            return next;
          }
          // Progress frames arrive every ~150ms; skip the rerender when no
          // displayed field actually changed (lastUpdate is never rendered;
          // undefined values are omitted by JSON.stringify).
          if (JSON.stringify({ ...current, lastUpdate: undefined }) === JSON.stringify({ ...nextEntry, lastUpdate: undefined })) return prev;
          const next = [...prev];
          // A running child changing model is a handoff worth showing; a
          // fallback is reported as one (activity + notice) instead.
          next[target] = progress?.resolvedModelIsFallback ? nextEntry : withModelHandoff(current, nextEntry);
          subagentsRef.current = next;
          return next;
        });
        if (!subagentId || !progress) break;
        const activity = activityFromProgressChange(previousProgress, progress);
        const fallback = activity.find((entry) => entry.kind === "retry_fallback_applied");
        if (fallback?.from && fallback.to) {
          announceFallbackApplied(fallbackAttributionForSubagent(subagentId, progress.modelRole, subagentsRef.current), fallback.from, fallback.to);
        }
        if (activity.length > 0) {
          setSubagentEvents((prev) => {
            const existing = prev[subagentId] ?? [];
            const merged = [...existing, ...activity];
            const nextEvents = merged.length > SUBAGENT_ACTIVITY_BUFFER_MAX
              ? merged.slice(merged.length - SUBAGENT_ACTIVITY_BUFFER_MAX)
              : merged;
            // Re-key first so pruning evicts the LEAST recently UPDATED ids
            // (a plain spread keeps an existing key at its original position
            // and can evict an actively-updated early id).
            const next = { ...prev };
            delete next[subagentId];
            next[subagentId] = nextEvents;
            return pruneSubagentIdMap(next);
          });
        }
        // A per-child revision tells an open transcript dialog to fetch only
        // the byte range appended since; batched to one bump per frame.
        const pending = subagentVersionFlushRef.current ?? (subagentVersionFlushRef.current = new Set());
        pending.add(subagentId);
        if (subagentVersionFlushFrameRef.current === null) {
          subagentVersionFlushFrameRef.current = requestAnimationFrame(() => {
            subagentVersionFlushFrameRef.current = null;
            const queued = subagentVersionFlushRef.current;
            subagentVersionFlushRef.current = null;
            if (!queued || queued.size === 0) return;
            setSubagentTranscriptVersions((prev) => {
              let next = prev;
              for (const id of queued) next = { ...next, [id]: (next[id] ?? 0) + 1 };
              return pruneSubagentIdMap(next);
            });
          });
        }
        break;
      }
      case "extension_ui_request":
        handleExtensionUiRequest(event as unknown as IncomingExtensionUiRequest);
        break;
    }
  }, [adoptContextUsage, clearCompactResult, contextRewritten, contextUsageOrder, refreshContextUsage, addNotice, liveToolOutput, addEngineErrorNotice, announceClaudeCreditsReturn, announceFallbackApplied, announceFallbackSucceeded, applyAuthoritativeModel, adoptFastModeState, adoptGoalState, adoptThinkingLevel, adoptSessionModels, adoptSessionModes, adoptSessionPromptCapabilities, applyOutboxDelivery, beginAuthoritativeModelSync, cancelHeldPlanLimitNotice, dispatchPendingModelSwitch, dropRetryBanner, finishPromptWithoutStream, handleExtensionUiRequest, handleHostToolCall, handleHostUriRequest, holdPlanLimitNotice, holdRetryBanner, holdTailForReader, loadSession, maybeAutoNameSession, mergeSubagents, noteModelUnrestorable, onAgentEnd, onPreviewUrlsSeen, onSessionForked, opts.chatInputRef, publishRewoundDraft, reconcileAgentState, refreshTodoState, resetSubagentActivityState, setMessages, settleAgentModelSwitch]);
  handleAgentEventRef.current = handleAgentEvent;

  /** Shared recovery for a send that never actually started a run: undo the
   *  optimistic bubble, drop back to idle, and raise the persistent
   *  send-failed banner (a toast fades before anyone reads why). Used by a
   *  brand-new session's spawn failure, an existing session's stream-connect
   *  failure, and an outbox entry that exhausted its retries — all three mean
   *  "this turn never started", never "silently repeat a mutating
   *  instruction the user cannot see". */
  const rollBackFailedSend = useCallback((typedMessage: string, detail: string, streamErrorMessage?: string, restoreText = true) => {
    undoOptimisticRun();
    // omp refused the prompt because the provider has no login: say so and
    // offer the sign-in button instead of the raw "No API key found" text.
    const signedOutProvider = streamErrorMessage ? null : missingApiKeyProvider(detail);
    if (signedOutProvider) {
      detail = translate("agentSession.signedOutPrompt", { provider: credentialProviderName(signedOutProvider) });
      addNotice({ type: "warning", message: detail, dedupeKey: signedOutDedupeKey(signedOutProvider) });
    } else {
      addNotice({
        type: "error",
        message: streamErrorMessage ?? translate("agentSession.sendFailed", { detail }),
      });
    }
    // A toast fades; the wedge this replaces did not. The banner stays until
    // dismissed so a prompt that never started can never read as one still
    // running — whatever the failure was (refused frame, timeout, network).
    setStreamAlert({ kind: "send_failed", detail });
    // Restore the user's text into the input instead of losing it. Mirrors the
    // shell-command recovery in executeBash; insertIfEmpty avoids clobbering
    // anything typed since.
    if (restoreText && typedMessage) opts.chatInputRef?.current?.insertIfEmpty(typedMessage);
  }, [addNotice, opts.chatInputRef, undoOptimisticRun]);

  /**
   * Drives one outbox entry (lib/outbox.ts) to a settled state: attempt,
   * classify per the send contract (local://send-contract.md), retry with
   * backoff, or resolve as queued/started/failed. Reads/writes storage
   * directly (not just React state) so a background session's entry keeps
   * retrying even while a DIFFERENT session is on screen — only the live
   * `outbox` state, and an optimistic-bubble rollback, are gated on this
   * still being the current session.
   */
  const deliverOutboxEntry = useCallback(async (sid: string, entryId: string) => {
    if (outboxInFlightRef.current.has(entryId)) return;
    outboxInFlightRef.current.add(entryId);
    try {
    outboxTimersRef.current.delete(entryId);
    outboxLiveIdsRef.current.add(entryId);
    const attemptStartedAt = Date.now();
    const started = mutatePersistedOutbox(sid, (current) => beginAttempt(current, entryId));
    if (sessionIdRef.current === sid) setOutbox(started);
    const entry = started.find((candidate) => candidate.id === entryId);
    if (!entry) return;

    const settle = (outcome: DeliveryOutcome, response?: PromptDeliveryResponse) => {
      const settled = mutatePersistedOutbox(sid, (current) => applyOutcome(current, entryId, outcome));
      if (sessionIdRef.current === sid) setOutbox(settled);
      const resolved = settled.find((candidate) => candidate.id === entryId);
      if (!resolved) return;
      if (resolved.status === "sending" && resolved.nextRetryAt !== null) {
        const delay = Math.max(0, resolved.nextRetryAt - Date.now());
        outboxTimersRef.current.set(entryId, setTimeout(() => { void deliverOutboxEntry(sid, entryId); }, delay));
        return;
      }
      // An interactive-only send the server has taken but not yet answered for: its ledger decides, nothing is posted again.
      if (resolved.interactiveOnly && resolved.status === "sending" && resolved.nextRetryAt === null && !resolved.blocked) {
        refreshOutboxLedgerRef.current?.(sid);
        return;
      }
      if (resolved.blocked) {
        outboxOptimisticRunIdRef.current.delete(entryId);
        // The person picked a model while this attempt was still out, so the
        // refusal describes a chat that has since been reopened: send it again
        // now rather than leave it waiting for a pick that already happened.
        if (modelRecoveredAtRef.current >= attemptStartedAt && sessionIdRef.current === sid) {
          const freed = mutatePersistedOutbox(sid, (current) => releaseBlocked(current).entries);
          setOutbox(freed);
          setTimeout(() => { void deliverOutboxEntry(sid, entryId); }, 0);
          return;
        }
        // Not a failure: the chat's saved model is gone and the message waits,
        // untouched, for a model pick (recoverModel sends it afterwards). Nothing
        // is running, so the optimistic start comes down with the banner going up.
        const provider = response?.provider;
        const modelId = response?.modelId;
        if (provider && modelId) noteModelUnrestorable(sid, provider, modelId);
        return;
      }
      if (resolved.status !== "failed") return;
      const optimisticRunId = outboxOptimisticRunIdRef.current.get(entryId);
      outboxOptimisticRunIdRef.current.delete(entryId);
      if (
        optimisticRunId !== undefined
        && sessionIdRef.current === sid
        && agentRunningRef.current
        && promptRunIdRef.current === optimisticRunId
      ) {
        // This entry believed it was starting a fresh run and never actually
        // did — the same "this turn never started" recovery a definitive
        // send failure takes today, just reached from the outbox's own
        // retry-exhaustion instead of an inline catch.
        const detail = describeEngineError(resolved.error ?? translate("agentSession.commandFailed")).detail;
        rollBackFailedSend(entry.text, detail);
      } else if (response?.code === "disk_full" && sessionIdRef.current === sid) {
        // The server will not start work while a disk is almost full. A message
        // queued behind a running reply has no run to roll back, and its row shows
        // the reason only on hover: say it once, in the server's own words
        // (identical notices collapse into one).
        const raw = resolved.error ?? "";
        addNotice({
          type: "error",
          message: translate("agentSession.sendFailed", { detail: describeEngineError(raw).detail }),
          dedupeKey: errorDedupeKey(raw),
          errorKind: "disk",
        });
      }
    };

    // A wasIdle send optimistically opened the stream in handleSend; only
    // when that never actually connected does a retry attempt here need to
    // try again — a "believed running" send never touches the connection.
    if (outboxOptimisticRunIdRef.current.has(entryId) && sessionIdRef.current === sid && !eventSourceRef.current) {
      try {
        await ensureEventsConnected(sid);
      } catch (e) {
        // Nothing has been posted yet, so even an interactive-only chat may try again.
        settle({ kind: "retry", detail: e instanceof Error ? e.message : String(e), unsent: true });
        return;
      }
    }

    const piImages = entry.images.length
      ? entry.images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }))
      : undefined;
    const response = await sendPromptDelivery(sid, {
      type: "prompt",
      message: entry.text,
      ...(piImages ? { images: piImages } : {}),
      streamingBehavior: entry.behavior,
      clientMessageId: entry.id,
      ...(entry.switchTo ? { switchTo: entry.switchTo } : {}),
    }, { timeoutMs: PROMPT_SEND_TIMEOUT_MS });
    const outcome = classifyDeliveryOutcome(response);
    settle(outcome, response);
    if (entry.switchTo) {
      // The chat now runs on the session the answer names: this page follows it (the sidebar row, the open chat and the address become that session's), carrying what this page still holds for the old id.
      if (response.movedTo && response.movedTo !== sid && sessionIdRef.current === sid) {
        carrySessionClientState(sid, response.movedTo);
        onSessionForked?.(response.movedTo);
      }
      if (outcome.kind !== "retry" && outcome.kind !== "pending") settleSwitch(sid);
    }
    } finally {
      outboxInFlightRef.current.delete(entryId);
    }
  }, [addNotice, ensureEventsConnected, noteModelUnrestorable, onSessionForked, rollBackFailedSend]);

  const handleSend = useCallback(async (message: string, images?: AttachedImage[], behaviorOverride?: OutboxEntry["behavior"]): Promise<boolean> => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return false;
    if (bashRunningRef.current) return false;
    // A message belongs at the live end. A reader who walked away from it goes
    // back first, so the bubble and the reply appear where the chat is, not
    // under a gap in old history. If the way back fails nothing is sent.
    if (isDetached(historyWindowRef.current) && !(await returnToLive())) return false;
    const isSlashCommandPrompt = !images?.length && trimmedMessage.startsWith("/");

    // Shell mode belongs to the rpc-dialect engines. An ACP session accepts no
    // `bash` command, so intercepting the `!` there would turn the user's line
    // into a request the engine rejects as unsupported and nothing would be
    // sent at all; the flag keeps it an ordinary first character so the line
    // falls through to the prompt path verbatim. The hook has no props path to
    // the capability set, so it reads the same memoized `/api/info` snapshot.
    const isBashCommand = !images?.length && trimmedMessage.startsWith("!")
      && await engineFlagFor(sessionIdRef.current ?? session?.id, newSessionModel?.provider, session?.engine, "chatExtras");
    if (isBashCommand) {
      // Shelling out mid-turn would race the active turn for the same child;
      // a send to a RUNNING session belongs to the outbox path below.
      if (agentRunningRef.current) return false;
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) return false;
      await executeBashRef.current?.(bashCmd, isExcluded);
      return true;
    }
    // A pick to move the chat to another engine (model menu) decides it: the message goes to THAT engine.
    const pendingSwitch = getPendingSwitch(session?.id);
    const interactiveOnly = pendingSwitch
      ? pendingSwitch.interactiveOnly
      : await isInteractiveOnlyChat(sessionIdRef.current ?? session?.id, newSessionModel?.provider, session?.engine);
    // Only the engine with omp's composer extras has a follow-up queue. Elsewhere a message sent mid-turn is a steer whatever the submit preference says: a follow-up would be refused.
    const queues = !interactiveOnly && await engineFlagFor(sessionIdRef.current ?? session?.id, newSessionModel?.provider, session?.engine, "chatExtras");
    // Take a place in the send line NOW, in Enter order: a new chat's first
    // message is slow (it creates the chat), and a quick follow-up must not
    // overtake it. Every path below either hands the slot to its delivery
    // or releases it.
    const slot = takeSendSlot();
    const behavior: OutboxEntry["behavior"] = queues ? (behaviorOverride ?? (getSubmitDuringRunBehavior() === "queue" ? "followUp" : "steer")) : "steer";
    const outboxImages = images?.map((img) => ({ data: img.data, mimeType: img.mimeType, ...(img.name ? { name: img.name } : {}) })) ?? [];

    // A brand-new (unspawned) chat spawns through /api/agent/new — unrelated
    // to the outbox pipeline below, which only ever targets an EXISTING
    // session (one that may already be idle or running).
    // Only the FIRST send of a brand-new chat creates it. A send made while
    // that is still in flight (or after it, before the parent re-renders this
    // hook as an existing session) must not re-apply the model or fake a new
    // run: it waits for the chat's id and joins the ordinary outbox below.
    const creatingNewSession = isNew && newSessionCwd && !newSessionFirstSendRef.current;
    if (creatingNewSession) {
      newSessionFirstSendRef.current = true;
      const promptRunId = promptRunIdRef.current + 1;
      const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
      const userMsg: AgentMessage = {
        role: "user",
        content: imageBlocks?.length
          ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
          : message,
        timestamp: Date.now(),
      };
      setMessages((prev) => [...prev, userMsg]);
      optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
      promptRunIdRef.current = promptRunId;
      agentRunningRef.current = true;
      assistantProviderCallRef.current = true;
      // Optimistic: the stream is opened and the prompt posted below, so the
      // server has not acknowledged this run yet (see runConfirmedRef).
      runConfirmedRef.current = false;
      setStreamAlert(null);
      setAgentRunning(true);
      setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
      dispatch({ type: "start" });
      pendingScrollToUserRef.current = true;
      completionScrollAllowedRef.current = true;
      // The send click bubbles through the global pointer listener below. It is
      // not a request to stop following the response that this prompt starts.
      userScrollIntentUntilRef.current = 0;


      try {
        let sentSessionId: string | null = null;
        const selectedModel = newSessionModel;
        const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        const sid = existingSid ?? await ensureNewSession();

        if (sid) {
          sentSessionId = sid;
          // omp assigns the real id before the first prompt finishes. Promote
          // now so the sidebar can show this active session during streaming.
          promoteNewSession(1, message);
          if (selectedModel) {
            setPendingModel(selectedModel);
            if (existingSid) {
              await sendAgentCommand(sid, { type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId });
              // set_model re-applies the model's own default thinking level, so
              // a reasoning pick made before the first prompt goes back on top.
              if (thinkingLevel !== "auto") {
                await sendAgentCommand(sid, { type: "set_thinking_level", level: thinkingLevel });
              }
            }
          }
          const entry = createOutboxEntry({ sessionId: sid, text: trimmedMessage, images: outboxImages, behavior, interactiveOnly });
          outboxLiveIdsRef.current.add(entry.id);
          const nextOutbox = mutatePersistedOutbox(sid, (entries) => [...entries, entry]);
          if (sessionIdRef.current === sid) setOutbox(nextOutbox);
          outboxOptimisticRunIdRef.current.set(entry.id, promptRunId);
          void refreshSubagentRoster(sid);
          void slot.wait.then(() => deliverOutboxEntry(sid, entry.id)).finally(slot.release);
        } else {
          slot.release();
        }
        if (isSlashCommandPrompt && sentSessionId) {
          void waitForPromptSettlement(sentSessionId, promptRunId);
        }
        return true;
      } catch (e) {
        console.error("Failed to send message:", e);
        // Every failure here (stream connect, ensure_session, set_model, the
        // prompt POST itself) means the prompt never started.
        const detail = describeEngineError(e instanceof Error ? e.message : String(e)).detail;
        slot.release();
        if (!sessionIdRef.current) newSessionFirstSendRef.current = false;
        rollBackFailedSend(message, detail, e instanceof EventStreamConnectionError ? e.message : undefined, false);
        return false;
      }
    }

    // An existing session: the ONE send pipeline (local://send-contract.md).
    // Enter (or the send button), running or not, always attaches
    // streamingBehavior (the Settings submit-during-run preference) and a
    // fresh clientMessageId, and the message lives in the outbox — sending →
    // queued|started → delivered, or failed with a Retry/Edit chip — from the
    // moment it clears the composer.
    const sid = session?.id
      ?? (isNew ? (sessionIdRef.current ?? await ensuringNewSessionRef.current) : null);
    if (!sid) {
      slot.release();
      return false;
    }
    // The pick travels with this message from here: it is no longer the composer's to cancel.
    const switching = pendingSwitch && pendingSwitch === getPendingSwitch(sid) ? consumeSwitch(sid) : null;
    const entry = createOutboxEntry({
      sessionId: sid,
      text: trimmedMessage,
      images: outboxImages,
      behavior,
      interactiveOnly,
      ...(switching ? { switchTo: { engine: switching.engine, modelId: switching.modelId, modelName: switching.modelName, ...(switching.provider ? { provider: switching.provider } : {}), ...(switching.thinkingLevel ? { thinkingLevel: switching.thinkingLevel } : {}) } } : {}),
    });
    outboxLiveIdsRef.current.add(entry.id);

    const wasIdle = !agentRunningRef.current;
    if (wasIdle) {
      // Keep the optimistic first-prompt bubble behaviour for a new run:
      // shown before the network call, exactly like the isNew branch above.
      const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
      const userMsg: AgentMessage = {
        role: "user",
        content: imageBlocks?.length
          ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
          : message,
        timestamp: Date.now(),
      };
      setMessages((prev) => [...prev, userMsg]);
      optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
      const optimisticRunId = promptRunIdRef.current + 1;
      promptRunIdRef.current = optimisticRunId;
      outboxOptimisticRunIdRef.current.set(entry.id, optimisticRunId);
      agentRunningRef.current = true;
      assistantProviderCallRef.current = true;
      runConfirmedRef.current = false;
      setStreamAlert(null);
      setAgentRunning(true);
      setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
      dispatch({ type: "start" });
      pendingScrollToUserRef.current = true;
      completionScrollAllowedRef.current = true;
      userScrollIntentUntilRef.current = 0;
      if (isSlashCommandPrompt) void waitForPromptSettlement(sid, optimisticRunId);
    }

    const nextOutbox = mutatePersistedOutbox(sid, (entries) => [...entries, entry]);
    if (sessionIdRef.current === sid) setOutbox(nextOutbox);
    // The message goes out FIRST. omp answers ordinary RPC commands one at a
    // time, so anything posted ahead of it waits in the same line: a mid-run
    // send used to re-register host tools and URI schemes before its prompt,
    // and set_host_tools waits behind every tool-registry change (an MCP
    // server reconnecting mid-run), which held steers at "sending". Host
    // tools are registered on stream (re)connect and re-sent by the server
    // after its own restarts; the subagent roster refresh follows the ack.
    void slot.wait
      .then(() => deliverOutboxEntry(sid, entry.id))
      .finally(slot.release)
      .then(() => {
        if (!wasIdle) void refreshSubagentRoster(sid);
      });
    return true;
  }, [isNew, newSessionCwd, newSessionModel, session, thinkingLevel, addNotice, ensureNewSession, ensureEventsConnected, promoteNewSession, waitForPromptSettlement, rollBackFailedSend, refreshSubagentRoster, deliverOutboxEntry, returnToLive, setMessages]);

  /** Abort the running agent and send the message as a fresh prompt
   * (abort_and_prompt). Only valid mid-run; the old turn's agent_end is
   * consumed by the pending-interrupt guard so the new run keeps streaming. */
  const handleInterruptAndReply = useCallback(async (message: string, images?: AttachedImage[]): Promise<boolean> => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return false;
    const sid = sessionIdRef.current;
    if (!sid || !agentRunningRef.current) return false;
    if (isDetached(historyWindowRef.current) && !(await returnToLive())) return false;

    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const userMsg: AgentMessage = {
      role: "user",
      content: imageBlocks?.length
        ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
        : message,
      timestamp: Date.now(),
    };
    setMessages((prev) => [...prev, userMsg]);
    optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
    interruptReplyPendingRef.current = true;
    pendingScrollToUserRef.current = true;
    completionScrollAllowedRef.current = true;
    userScrollIntentUntilRef.current = 0;

    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    try {
      await ensureEventsConnected(sid);
      await sendAgentCommand(sid, {
        type: "abort_and_prompt",
        message: trimmedMessage,
        ...(piImages?.length ? { images: piImages } : {}),
      }, { timeoutMs: PROMPT_SEND_TIMEOUT_MS });
      // After the reply is in omp's queue, never ahead of it (see handleSend).
      void refreshSubagentRoster(sid);
      return true;
    } catch (e) {
      console.error("Failed to interrupt and reply:", e);
      interruptReplyPendingRef.current = false;
      const optimisticKey = optimisticUserMessageKeyRef.current;
      if (optimisticKey) {
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          return last?.role === "user" && userMessageKey(last) === optimisticKey
            ? prev.slice(0, -1)
            : prev;
        });
      }
      optimisticUserMessageKeyRef.current = null;
      const detail = describeEngineError(e instanceof Error ? e.message : String(e)).detail;
      addNotice({ type: "error", message: detail });
      // The interrupted turn keeps running; what failed is THIS message, and it
      // was never delivered. Same banner as a failed first send.
      setStreamAlert({ kind: "send_failed", detail });
      return false;
    }
  }, [addNotice, ensureEventsConnected, refreshSubagentRoster, returnToLive, setMessages]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (agentRunningRef.current || bashRunningRef.current) return;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashRunningRef.current = true;
    setPendingBash({ command, excludeFromContext });
    setBashRunning(true);
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error(translate("agentSession.shellSessionFailed"));
      await sendAgentCommand(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      await loadSession(sid);
      void refreshContextUsage(sid);
      promoteNewSession(1, inputText);
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      opts.chatInputRef?.current?.insertIfEmpty(inputText);
    } finally {
      bashRunningRef.current = false;
      setPendingBash(null);
      setBashRunning(false);
    }
  }, [addNotice, ensureNewSession, loadSession, opts.chatInputRef, promoteNewSession, refreshContextUsage, session]);
  executeBashRef.current = executeBash;

  const handleAbort = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    if (bashRunningRef.current) {
      try {
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
      }
      return;
    }
    // Stop is immediate here: the turn ends on the click, through the same
    // completion path a terminal agent_end takes (late frames from the aborted
    // run are then ignored). The server stops the engine and keeps the main
    // agent stopped until the next send; once it confirms, the transcript is
    // reloaded so the partial reply the abort left behind appears.
    const stoppedRunId = promptRunIdRef.current;
    if (agentRunningRef.current) handleAgentEventRef.current?.({ type: "agent_end", isTerminal: true, messages: [] });
    try {
      await sendAgentCommand(sid, { type: "abort" });
    } catch (e) {
      console.error("Failed to abort:", e);
    }
    if (sessionIdRef.current === sid && promptRunIdRef.current === stoppedRunId) void loadSession(sid, false, false, stoppedRunId);
    // The read the click made ran before the engine had stopped.
    void refreshContextUsage(sid);
  }, [loadSession, refreshContextUsage]);

  const handleFork = useCallback(async (entryId: string) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        type: "fork",
        entryId,
      });
      const { cancelled, newSessionId } = result ?? {};
      if (!cancelled && newSessionId) {
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      console.error("Fork failed:", e);
    } finally {
      setForkingEntryId(null);
    }
  }, [onSessionForked]);

  /** "Fork from here" under a reply: omp's own `fork` keeps the conversation
   *  through that reply in a new chat, and this page moves to it. Only an idle
   *  chat can be forked, which the button's own visibility already follows. */
  const handleForkHere = useCallback(async (entryId: string) => {
    if (bashRunningRef.current || agentRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    setForkingEntryId(entryId);
    try {
      const newSessionId = await forkChatWithFeedback(sid, entryId, "fork");
      if (newSessionId) onSessionForked?.(newSessionId);
    } finally {
      setForkingEntryId(null);
    }
  }, [onSessionForked]);

  // omp's RPC protocol has no navigate-within-tree command, so branch
  // selection is display-only: the viewed branch is loaded from the session
  // file, while a live agent keeps prompting from its own current leaf.
  const handleNavigate = useCallback(async (entryId: string) => {
    // While a run is active its streaming frames append to the displayed
    // message list — swapping in another branch's context mid-run would mix
    // the running turn into the wrong branch (same gating as MessageView's
    // sessionBusy-navigable check).
    if (bashRunningRef.current || agentRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    setActiveLeafId(entryId);
    await loadContext(sid, entryId);
  }, [loadContext]);

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    if (bashRunningRef.current || agentRunningRef.current) return;
    setActiveLeafId(leafId);
    const sid = sessionIdRef.current;
    if (!sid) return;
    await loadContext(sid, leafId);
  }, [loadContext]);

  /** Turn Local-only off for a live session when a pick needs a model it
   * forbids. Resolves true when the pick may proceed: the model is inside
   * the Local-only set (a manual local pick keeps the mode), or the mode was
   * turned off. A refusal (a turn still running) is reported, never swallowed. */
  const leaveLocalOnlyFor = useCallback(async (sid: string, provider: string, modelId: string, selection: "manual" | "smart"): Promise<boolean> => {
    if (!localOnlyRef.current.active) return true;
    const key = `${provider}/${modelId}`;
    if (selection === "manual") {
      let allowed = localOnlyRef.current.models;
      if (!allowed) {
        try {
          const response = await fetch(`/api/sessions/${encodeURIComponent(sid)}/local-routing`);
          const body = response.ok ? await response.json() as { active?: unknown; models?: unknown } : null;
          if (body && body.active !== true) {
            if (sessionIdRef.current === sid) setLocalOnly((current) => ({ ...current, active: false, pending: false, models: undefined }));
            return true;
          }
          allowed = Array.isArray(body?.models) ? body.models.filter((entry): entry is string => typeof entry === "string") : undefined;
        } catch {
          allowed = undefined;
        }
      }
      if (allowed?.includes(key)) return true;
    }
    setLocalOnly((current) => ({ ...current, pending: true, error: undefined }));
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sid)}/local-routing`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      const body = await response.json().catch(() => ({})) as { active?: unknown; error?: unknown };
      if (!response.ok || body.active !== false) throw new Error(typeof body.error === "string" ? body.error : translate("agentSession.localOnlyLeaveFailed"));
      if (sessionIdRef.current === sid) setLocalOnly((current) => ({ ...current, active: false, pending: false, models: undefined }));
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (sessionIdRef.current === sid) setLocalOnly((current) => ({ ...current, pending: false, error: message }));
      addNotice({ type: "error", message });
      return false;
    }
  }, [addNotice]);

  const handleModelChange = useCallback(async (provider: string, modelId: string, selection: "manual" | "smart" = "manual"): Promise<boolean> => {
    if (isNew) {
      // Smart on an already-spawned new session still reads as Smart.
      setNewSessionModel(selection === "smart" ? null : { provider, modelId });
      setPendingModel({ provider, modelId });
      updateSessionControlScope(sessionIdRef.current, { provider, modelId });
    }
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return isNew;
    if (sessionIdRef.current !== sid) return false;
    // Smart or a model outside the Local-only set is a request to leave
    // Local-only. The server refuses such a set_model while the mode is on,
    // so the mode goes first and the switch follows.
    if (localOnlyRef.current.active && !(await leaveLocalOnlyFor(sid, provider, modelId, selection))) return false;
    if (sessionIdRef.current !== sid) return false;
    // ACP transports do not yet guarantee that set_model is safe while a
    // prompt is live. The picker is disabled there, and this guards races.
    if (agentRunningRef.current && !(await engineSupports("chatExtras"))) return false;
    if (sessionIdRef.current !== sid) return false;

    const scope = modelSwitchScopeRef.current.sessionId === sid
      ? modelSwitchScopeRef.current
      : updateSessionControlScope(
        sid,
        isNew
          ? { provider, modelId }
          : (liveModelMeta ? { provider: liveModelMeta.provider, modelId: liveModelMeta.modelId } : null),
      );
    const applying = modelSwitchPendingRef.current?.phase === "applying"
      && modelSwitchPendingRef.current.scope.sessionId === sid
      ? modelSwitchPendingRef.current
      : null;
    if (applying && applying.provider === provider && applying.modelId === modelId) return true;
    // Re-selecting the current model cancels a waiting request. If a previous
    // command is already applying, it instead queues a reversal after that
    // command's acknowledgement so the latest user choice still wins.
    if (!isNew && !applying && scope.provider === provider && scope.modelId === modelId) {
      writeModelSwitchPending(null);
      setAutoModelSwitch(null);
      return true;
    }

    const name = ((modelCatalogSource === "session" || chatOnPerChatEngine)
      ? sessionModels.list.find((entry) => entry.provider === provider && entry.id === modelId)?.name
      : modelNames[provider + ":" + modelId]) ?? modelId;
    const now = Date.now();
    const pick = { provider, modelId, at: now };
    recentUserModelPicksRef.current = [
      ...recentUserModelPicksRef.current.filter((recent) => now - recent.at < 15_000),
      pick,
    ].slice(-4);
    const requestScope = applying
      ? sessionControlScope(sid, { provider: applying.provider, modelId: applying.modelId })
      : scope;
    const pending: PendingModelSwitchRequest = {
      ...queueModelSwitch(requestScope, { provider, modelId, name }),
      selection,
      pick,
    };
    writeModelSwitchPending(pending);
    if (agentRunningRef.current && assistantProviderCallRef.current) return true;
    return dispatchPendingModelSwitch();
  }, [dispatchPendingModelSwitch, isNew, leaveLocalOnlyFor, liveModelMeta, modelCatalogSource, chatOnPerChatEngine, modelNames, sessionModels.list, setNewSessionModel, updateSessionControlScope, writeModelSwitchPending]);

  // An unspawned session delegates the default choice to the engine's role
  // plan. A spawned one answers false: the picker then resolves Smart to the
  // configured default and applies it through handleModelChange(…, "smart"),
  // which leaves Local-only first.
  const selectSmartModel = useCallback((): boolean => {
    if (sessionIdRef.current) return false;
    newSessionLocalOnlyRef.current = false;
    manualPreSpawnLevelRef.current = false;
    setLocalOnly((current) => ({ ...current, active: false, pending: false, error: undefined, models: undefined }));
    setNewSessionModel(null);
    pendingSmartSpawnRef.current = null;
    return true;
  }, [setNewSessionModel]);

  const handleFastModeChange = useCallback(async (enabled: boolean) => {
      if (fastModePendingLatchRef.current) return;
      // Latch before session creation so a double-click cannot issue two commands.
      const request = fastModePendingRequestRef.current + 1;
      fastModePendingRequestRef.current = request;
      fastModePendingLatchRef.current = true;
      setFastModePending(true);
      // Drop state snapshots captured before this control request.
      beginAuthoritativeModelSync();
      let scope = fastModeScopeRef.current;
      try {
        const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current ?? await ensureNewSession();
        if (!sid || fastModePendingRequestRef.current !== request) return;
        scope = fastModeScopeRef.current;
        const result = await sendAgentCommand<{ enabled?: boolean; active?: boolean }>(sid, { type: "set_fast_mode", enabled });
        if (fastModePendingRequestRef.current !== request || !sameSessionControlScope(fastModeScopeRef.current, scope)) return;
        if (typeof result?.enabled === "boolean") setFastModeEnabled(result.enabled);
        if (typeof result?.active === "boolean") {
          fastModeActiveRef.current = result.active;
          setFastModeActive(result.active);
          if (result.active) setFastModeUnavailable(false);
          if (enabled && result.enabled && !result.active) {
            addNotice({ type: "info", message: translate("agentSession.fastModeInactive") });
          }
        }
        void refreshLiveModelState(sid);
      } catch (error) {
        if (fastModePendingRequestRef.current !== request || !sameSessionControlScope(fastModeScopeRef.current, scope)) return;
        console.error("Failed to change Fast mode:", error);
        if (enabled && isFastModeUnavailableError(error)) setFastModeUnavailable(true);
        const described = noticeFromCaughtError(error);
        if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
      } finally {
        if (fastModePendingRequestRef.current === request && sameSessionControlScope(fastModeScopeRef.current, scope)) {
          fastModePendingLatchRef.current = false;
          setFastModePending(false);
        }
      }
    }, [addNotice, beginAuthoritativeModelSync, ensureNewSession, refreshLiveModelState]);

  /** Turn omp's `/slow` on or off for the active model. The scope is the
   * engine's call (a Claude subscription's low priority is global config, an
   * OpenAI/Google flex tier is this chat's own), so the result is re-read
   * rather than assumed — the usage-limit stage can change with it. */
  const handleSlowModeChange = useCallback(async (enabled: boolean) => {
    const sid = sessionIdRef.current;
    if (!sid || slowModePendingLatchRef.current) return;
    slowModePendingLatchRef.current = true;
    setSlowModePending(true);
    const scope = fastModeScopeRef.current;
    try {
      const result = await sendAgentCommand<{ enabled?: boolean }>(sid, { type: "set_slow_mode", enabled });
      if (sessionIdRef.current === sid && sameSessionControlScope(fastModeScopeRef.current, scope)) {
        const applied = typeof result?.enabled === "boolean" ? result.enabled : enabled;
        setSlowMode((current) => (current ? { ...current, enabled: applied } : current));
      }
      void refreshLiveModelState(sid);
    } catch (error) {
      // An engine that predates the command has no slow mode: hide the switch.
      if (isUnsupportedCommandError(error)) {
        setSlowMode(null);
        return;
      }
      console.error("Failed to change slow mode:", error);
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
      // The model may have changed under the switch; re-read what it supports.
      void refreshLiveModelState(sid);
    } finally {
      slowModePendingLatchRef.current = false;
      setSlowModePending(false);
    }
  }, [addNotice, refreshLiveModelState]);

  /** Toggle automatic retry for transient model failures. */
  const handleAutoRetryChange = useCallback(async (enabled: boolean) => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setAutoRetryEnabled(enabled);
    try {
      await sendAgentCommand(sid, { type: "set_auto_retry", enabled });
    } catch (error) {
      setAutoRetryEnabled((current) => (current === enabled ? !enabled : current));
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
    }
  }, [addNotice]);

  /** Change how steering interrupts the running agent (immediate vs wait). */
  const handleInterruptModeChange = useCallback(async (mode: "immediate" | "wait") => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setInterruptMode(mode);
    try {
      await sendAgentCommand(sid, { type: "set_interrupt_mode", mode });
    } catch (error) {
      console.error("Failed to change interrupt mode:", error);
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
    }
  }, [addNotice]);

  /** Toggle automatic context compaction on the live session. */
  const handleAutoCompactionChange = useCallback(async (enabled: boolean) => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setAutoCompactionEnabled(enabled);
    try {
      await sendAgentCommand(sid, { type: "set_auto_compaction", enabled });
    } catch (error) {
      console.error("Failed to change auto-compaction:", error);
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
    }
  }, [addNotice]);

  /** Change how queued steering messages are delivered (all at once / one at a time). */
  const handleSteeringModeChange = useCallback(async (mode: "all" | "one-at-a-time") => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setSteeringMode(mode);
    try {
      await sendAgentCommand(sid, { type: "set_steering_mode", mode });
    } catch (error) {
      console.error("Failed to change steering mode:", error);
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
    }
  }, [addNotice]);

  /** Change how queued follow-up messages are delivered. */
  const handleFollowUpModeChange = useCallback(async (mode: "all" | "one-at-a-time") => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setFollowUpMode(mode);
    try {
      await sendAgentCommand(sid, { type: "set_follow_up_mode", mode });
    } catch (error) {
      console.error("Failed to change follow-up mode:", error);
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
    }
  }, [addNotice]);

  /** Cycle to the next available model (⌘/Ctrl+Alt+M). */
  const handleCycleModel = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "cycle_model" });
      void refreshLiveModelState(sid);
    } catch (error) {
      console.error("Failed to cycle model:", error);
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
    }
  }, [addNotice, refreshLiveModelState]);

  /** Cycle to the next thinking level (⌘/Ctrl+Alt+T). */
  const handleCycleThinkingLevel = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "cycle_thinking_level" });
      void refreshLiveModelState(sid);
    } catch (error) {
      console.error("Failed to cycle thinking level:", error);
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
    }
  }, [addNotice, refreshLiveModelState]);

  /** Stop an in-progress automatic retry from the retry banner. */
  const handleAbortRetry = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    dropRetryBanner(sid);
    try {
      await sendAgentCommand(sid, { type: "abort_retry" });
    } catch (error) {
      console.error("Failed to abort retry:", error);
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
    }
  }, [addNotice, dropRetryBanner]);

  const handleHandoff = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || isCompactingRef.current || agentRunningRef.current || bashRunningRef.current) return;
    try {
      await sendAgentCommand(sid, { type: "handoff" });
      await loadSession(sid, true);
      void refreshLiveModelState(sid);
    } catch (error) {
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
    }
  }, [addNotice, loadSession, refreshLiveModelState]);

  const handleCompact = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || isCompactingRef.current || isCompacting) return;
    isCompactingRef.current = true;
    setIsCompacting(true);
    setCompactError(null);
    clearCompactResult();
    const compactionGeneration = ++compactionGenerationRef.current;
    dispatchCompactionStatus({ type: "request", sessionId: sid, source: "manual", now: Date.now(), generation: compactionGeneration });
    compactRpcInFlightRef.current += 1;
    try {
      const result = await sendAgentCommand<unknown>(sid, { type: "compact" });
      if (sessionIdRef.current !== sid) return;
      const outcome = readCompactOutcome(result);
      if (outcome === "completed") setCompactReason("manual");
      dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome, now: Date.now() });
      await loadSession(sid, true);
      void refreshLiveModelState(sid);
    } catch (error) {
      if (sessionIdRef.current !== sid) return;
      const outcome = compactionErrorOutcome(error);
      if (outcome === "failed") setCompactError(error instanceof Error ? error.message : String(error));
      dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome, now: Date.now(), message: outcome === "failed" ? (error instanceof Error ? error.message : String(error)) : undefined });
    } finally {
      compactRpcInFlightRef.current -= 1;
      if (sessionIdRef.current === sid) {
        isCompactingRef.current = false;
        setIsCompacting(false);
      }
    }
  }, [clearCompactResult, isCompacting, loadSession, refreshLiveModelState]);

  // `background`: the list on screen stays usable and a failed read keeps it, for a re-read nobody asked for.
  const loadModels = useCallback(async (signal?: AbortSignal, background = false) => {
    if (!background) setModelsLoading(true);
    try {
      const modelCwd = newSessionCwd ?? session?.cwd ?? "";
      const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
      const res = await fetch(modelsUrl, signal ? { signal } : undefined);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as ModelsResponse;
      setModelNames(d.models);
      setModelError(d.modelError ?? null);
      setModelErrorCode(d.modelErrorCode ?? null);
      setModelCatalogSource(d.catalogSource === "session" ? "session" : "global");
      setModelThinkingLevels(d.thinkingLevels ?? {});
      const nextModelList = d.modelList ?? [];
      setModelList(nextModelList);
      // A session-scoped engine has no default to seed a new session with:
      // the agent resolves its own on session/new and reports it back through
      // get_state. Seeding from an empty global list would pin the composer to
      // nothing at all.
      if (isNew && d.catalogSource !== "session") {
        const match = d.defaultModel
          ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
          : undefined;
        const displayModel = match ?? nextModelList[0];
        setNewSessionDefaultModel(displayModel ? { provider: displayModel.provider, modelId: displayModel.id } : null);
      }
    } catch (e) {
      // Surface fetch/parse failures instead of silently rendering an empty
      // model list with no error state.
      if (!signal?.aborted && !background) setModelError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!background) setModelsLoading(false);
    }
  }, [isNew, newSessionCwd, session?.cwd]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };
    // An interactive-only engine (Antigravity) gets exactly what the person typed: Cody never writes a prompt on their behalf there, so `/review` or `/goal` are not expanded and nothing is started for them.
    if (await isInteractiveOnlyChat(sessionIdRef.current ?? session?.id, newSessionModel?.provider, session?.engine)) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const sid = sessionIdRef.current ?? await ensureNewSession();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (result.action !== "openSessionStats") {
        addNotice({ type: "success", message: result.message ?? translate("agentSession.commandCompleted") });
      }
      return result;
    };

    try {
      switch (commandName) {
        case "compact": {
          if (!sid) return complete({ handled: true, error: translate("agentSession.noSessionToCompact") });
          if (isCompactingRef.current || isCompacting) return { handled: true };
          isCompactingRef.current = true;
          setIsCompacting(true);
          setCompactError(null);
          clearCompactResult();
          const compactionGeneration = ++compactionGenerationRef.current;
          dispatchCompactionStatus({ type: "request", sessionId: sid, source: "manual", now: Date.now(), generation: compactionGeneration });
          compactRpcInFlightRef.current += 1;
          try {
            const result = await sendAgentCommand<unknown>(sid, {
              type: "compact",
              ...(args ? { customInstructions: args } : {}),
            });
            if (sessionIdRef.current !== sid) return { handled: true };
            const outcome = readCompactOutcome(result);
            if (outcome === "completed") setCompactReason("manual");
            dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome, now: Date.now() });
            await loadSession(sid, true);
            void refreshContextUsage(sid);
            promoteNewSession();
            return complete({ handled: true, message: outcome === "noop" ? translate("compaction.nothingToCompact") : translate("agentSession.compactedContext") });
          } catch (error) {
            if (sessionIdRef.current !== sid) return { handled: true };
            const outcome = compactionErrorOutcome(error);
            const message = error instanceof Error ? error.message : String(error);
            if (outcome === "failed") setCompactError(message);
            dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome, now: Date.now(), message: outcome === "failed" ? message : undefined });
            return outcome === "failed" ? complete({ handled: true, error: message }) : complete({ handled: true, message: outcome === "noop" ? translate("compaction.nothingToCompact") : undefined });
          } finally {
            compactRpcInFlightRef.current -= 1;
          }
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: translate("agentSession.noSessionToReload") });
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadSlashCommands(),
            loadModels(),
          ]);
          return complete({ handled: true, message: translate("agentSession.reloadedResources") });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: translate("agentSession.noSessionToName") });
          if (!args) return complete({ handled: true, error: translate("agentSession.nameUsage") });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          await loadSession(sid);
          promoteNewSession();
          return complete({ handled: true, message: translate("agentSession.sessionRenamed", { name: args }) });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: translate("agentSession.noActiveSession") });
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) {
            setSessionStatsOverride(stats);
          }
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "copy": {
          if (!sid) return complete({ handled: true, error: translate("agentSession.noActiveSession") });
          const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
          const textToCopy = data?.text ?? "";
          if (!textToCopy) return complete({ handled: true, error: translate("agentSession.noMessageToCopy") });
          await navigator.clipboard.writeText(textToCopy);
          return complete({ handled: true, message: translate("agentSession.copiedLastMessage") });
        }

        default: {
          // Web-native prompt commands (/goal, /plan, ...). omp's same-named
          // builtins are TUI-only and never execute over RPC (its OTHER
          // builtins do: /session, /unpin and /forget-approvals run and answer
          // with a command_output frame, shown as an info notice), so the palette
          // shows these instead (CLIENT_BUILTIN_COMMAND_NAMES drops omp's
          // copies). handleSend runs the full prompt pipeline — optimistic
          // bubble, running state, settlement — with the expanded text.
          // /goal creates the engine's own goal when it has one (omp 18.4.11+).
          // An engine that answers "unsupported" / "Unknown command" (older omp,
          // pi, ACP) falls through to the web-hosted behaviour below.
          let webText = text;
          let fallbackGoalObjective = args;
          if (commandName === "goal") {
            const parsed = parseGoalCommand(args);
            if (!parsed.ok) {
              return complete({
                handled: true,
                error: parsed.reason === "budget"
                  ? translate("goal.budgetInvalid")
                  : translate("agentSession.commandRequiresArgs", { command: "/goal", usage: translate("chatInput.cmdGoalArg") }),
              });
            }
            const heldStatus = goalRef.current?.state.goal.status;
            if (heldStatus === "active" || heldStatus === "paused" || heldStatus === "budget-limited") {
              return complete({ handled: true, error: translate("goal.alreadyActive") });
            }
            if (!sid) return complete({ handled: true, error: translate("goal.startFailed") });
            try {
              const created = await sendAgentCommand<{ goal?: unknown; state?: unknown } | null>(sid, {
                type: "goal",
                op: "create",
                objective: parsed.value.objective,
                ...(parsed.value.tokenBudget !== undefined ? { token_budget: parsed.value.tokenBudget } : {}),
              });
              const update = readGoalUpdate(created ?? {});
              if (update !== undefined && sessionIdRef.current === sid) setGoal((prev) => adoptGoal(prev, { state: update, now: Date.now() }));
              // Like the terminal, the objective is the goal's first prompt. As a
              // STEER: with Keep working automatically on, the engine starts a turn
              // of its own the moment the goal exists, and a plain prompt would race it.
              await handleSend(parsed.value.objective, undefined, "steer");
              return { handled: true };
            } catch (error) {
              if (sid && !isUnsupportedCommandError(error)) {
                const message = error instanceof Error ? error.message : String(error);
                const known = goalErrorKey(message);
                return complete({ handled: true, error: known ? translate(known) : message });
              }
              // No native goal mode here: the old behaviour, minus a budget it cannot honour.
              if (parsed.value.tokenBudget !== undefined) addNotice({ type: "info", message: translate("goal.budgetIgnored", { name: engineNameRef.current }) });
              fallbackGoalObjective = parsed.value.objective;
              webText = `/goal ${parsed.value.objective}`;
            }
          }
          const expansion = expandWebSlashCommand(webText);
          if (expansion.kind === "not-web") return { handled: false };
          if (expansion.kind === "usage-error") {
            // error keeps the user's text in the input so they can append args.
            return complete({
              handled: true,
              error: translate("agentSession.commandRequiresArgs", {
                command: expansion.command,
                usage: translate(expansion.argumentHintKey),
              }),
            });
          }
          if (commandName === "plan") setActivePlan({ objective: args });
          const sent = await handleSend(expansion.prompt);
          if (!sent) {
            if (commandName === "plan") setActivePlan(null);
            return { handled: true, retainInput: true };
          }
          if (commandName === "goal") {
            const webGoal = createActiveGoal(fallbackGoalObjective);
            setActiveGoal(webGoal);
            const activeSessionId = sessionIdRef.current;
            if (activeSessionId) sessionStorage.setItem(`${SESSION_STORAGE_PREFIXES.goal}${activeSessionId}`, JSON.stringify(webGoal));
          }
          return { handled: true };
        }
      }
    } catch (e) {
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (commandName === "compact" && sid && sessionIdRef.current === sid) {
        isCompactingRef.current = false;
        setIsCompacting(false);
      }
    }
  }, [addNotice, clearCompactResult, ensureNewSession, newSessionModel?.provider, session?.engine, session?.id, handleSend, isCompacting, loadModels, loadSession, loadSlashCommands, promoteNewSession, onSessionStatsPanelOpen, refreshContextUsage]);

  /** Pause, resume or drop the engine's goal. The answer is the engine's own new
   *  state; the `goal_updated` frame that precedes it says the same, and both
   *  fold in through adoptGoal. */
  const runGoalOp = useCallback(async (op: "pause" | "resume" | "drop") => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    setGoalBusy(op);
    try {
      const answer = await sendAgentCommand<{ goal?: unknown; state?: unknown } | null>(sid, { type: "goal", op });
      const update = readGoalUpdate(answer ?? {});
      if (update !== undefined && sessionIdRef.current === sid) setGoal((prev) => adoptGoal(prev, { state: update, now: Date.now() }));
    } catch (error) {
      toast.error(translate(op === "pause" ? "goal.pauseFailed" : op === "resume" ? "goal.resumeFailed" : "goal.dropFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setGoalBusy((current) => (current === op ? null : current));
    }
  }, []);

  /** Remove a finished goal's card, or the web-hosted fallback's note. */
  const dismissGoal = useCallback(() => {
    setGoal((prev) => (prev?.state.goal.status === "complete" ? null : prev));
    setActiveGoal(null);
    const sid = sessionIdRef.current;
    if (sid) sessionStorage.removeItem(`${SESSION_STORAGE_PREFIXES.goal}${sid}`);
  }, []);

  /** "Keep working automatically" was just switched on. An engine decides to
   *  continue only when a turn ends or a goal starts or resumes, so an active
   *  goal sitting idle would wait for the next reply; `resume` does nothing for
   *  a goal that is already active, hence pause then resume. The engine watches
   *  its config file (a 200 ms debounce), so it gets a moment to have read the
   *  change first. */
  const kickGoal = useCallback(async () => {
    const sid = sessionIdRef.current;
    const idleAndActive = () => sessionIdRef.current === sid && !agentRunningRef.current && goalRef.current?.state.goal.status === "active";
    if (!sid || !idleAndActive()) return;
    const { promise: configPickedUp, resolve: afterPickup } = Promise.withResolvers<void>();
    setTimeout(afterPickup, 800);
    await configPickedUp;
    if (!idleAndActive()) return;
    await runGoalOp("pause");
    await runGoalOp("resume");
  }, [runGoalOp]);

  // The subagent steer action keeps its explicit behavior while sharing the
  // durable delivery path used by the main composer.
  const handleSteer = useCallback(async (message: string, images?: AttachedImage[]): Promise<void> => {
    const accepted = await handleSend(message, images, "steer");
    if (!accepted) throw new Error(translate("agentSession.commandFailed"));
  }, [handleSend]);

  /** Retry a failed entry as a new delivery, preserving its content and
   *  assigning a new clientMessageId so the prior terminal failure is immutable. */
  const handleRetryOutboxEntry = useCallback(async (id: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    const original = readPersistedOutbox(sid).find((entry) => entry.id === id && entry.status === "failed");
    if (!original) return;
    const timer = outboxTimersRef.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      outboxTimersRef.current.delete(id);
    }
    outboxOptimisticRunIdRef.current.delete(id);
    let ledgerStatus: ServerDeliveryStatus | "unknown" = "unknown";
    try {
      const deliveries = await getPromptDeliveryLedger(sid, [id]);
      if (sessionIdRef.current !== sid) return;
      const delivery = deliveries.find((candidate) => candidate.clientMessageId === id);
      ledgerStatus = delivery?.status ?? "unknown";
      if (ledgerStatus === "pending") {
        // Still being delivered: a second post could duplicate it.
        addNotice({ type: "info", message: translate("agentSession.deliveryPending") });
        return;
      }
      if (ledgerStatus !== "unknown") {
        applyOutboxDelivery(sid, id, ledgerStatus, delivery?.error);
        if (ledgerStatus !== "failed") return;
      } else {
        if (loadedTranscriptSessionIdRef.current !== sid) return;
        const reconciled = mutatePersistedOutbox(sid, (entries) => reconcileTranscriptDeliveries(entries, messagesRef.current, new Set([id])));
        if (sessionIdRef.current === sid) setOutbox(reconciled);
        if (reconciled.find((entry) => entry.id === id)?.status === "delivered") return;
      }
    } catch (error) {
      const notice = noticeFromCaughtError(error);
      if (notice) addNotice({ type: notice.type, message: notice.message, dedupeKey: notice.dedupeKey, errorKind: notice.kind });
      return;
    }
    if (sessionIdRef.current !== sid) return;
    const retryId = createClientMessageId();
    const entries = mutatePersistedOutbox(sid, (current) => retryEntry(current, id, Date.now(), retryId));
    setOutbox(entries);
    void deliverOutboxEntry(sid, retryId);
  }, [addNotice, applyOutboxDelivery, deliverOutboxEntry]);

  /** Continue a chat whose saved model is gone on the model the person picked:
   *  the server reopens it on that model and records the choice, the event stream
   *  comes back, and every message that was waiting for a model goes out under
   *  its own id. A failed reopen leaves the chat as it was, with the reason. */
  const recoverModel = useCallback(async (provider: string, modelId: string) => {
    const sid = sessionIdRef.current;
    const current = modelRecovery;
    if (!sid || !current || current.sessionId !== sid || current.busy) return;
    const setBusy = (next: Partial<ModelRecovery>) => setModelRecovery((prev) => (prev?.sessionId === sid ? { ...prev, ...next } : prev));
    setBusy({ busy: true, error: undefined });
    try {
      await recoverSessionModel(sid, provider, modelId);
    } catch (error) {
      setBusy({ busy: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (sessionIdRef.current !== sid) return;
    modelRecoveredAtRef.current = Date.now();
    setModelRecovery(null);
    // The composer still names the model the chat used to have (read from the
    // session file when it opened): show the one it now runs on, then let the
    // engine's own state confirm it.
    setCurrentModelOverride({ provider, modelId });
    void refreshLiveModelState(sid);
    reconnectAttemptRef.current = 0;
    reconnectFailingSinceRef.current = null;
    // Stream first, as an idle send does: the held message's events must find it open.
    await connectEvents(sid).catch(() => undefined);
    if (sessionIdRef.current !== sid) return;
    reconnectActionsRef.current?.(sid);
    void reconcileAgentState(sid);
    let ids: string[] = [];
    const released = mutatePersistedOutbox(sid, (entries) => {
      const freed = releaseBlocked(entries);
      ids = freed.ids;
      return freed.entries;
    });
    setOutbox(released);
    for (const id of ids) void deliverOutboxEntry(sid, id);
  }, [connectEvents, deliverOutboxEntry, modelRecovery, reconcileAgentState, refreshLiveModelState]);

  /** Remove a failed outbox entry and hand its text + images back to the
   *  composer for editing — the next Enter creates a fresh entry and
   *  clientMessageId, exactly like any other send. */
  const handleEditOutboxEntry = useCallback((id: string): { text: string; images: OutboxEntry["images"] } | null => {
    const sid = sessionIdRef.current;
    if (!sid) return null;
    const timer = outboxTimersRef.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      outboxTimersRef.current.delete(id);
    }
    outboxOptimisticRunIdRef.current.delete(id);
    const { entry, entries } = restoreForEdit(readPersistedOutbox(sid), id);
    if (!entry) return null;
    persistOutbox(sid, entries);
    setOutbox(entries);
    return { text: entry.text, images: entry.images };
  }, []);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
      if (sessionIdRef.current === sid) dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome: "cancelled", now: Date.now() });
    } catch (error) {
      if (sessionIdRef.current !== sid) return;
      const message = error instanceof Error ? error.message : String(error);
      setCompactError(message);
      dispatchCompactionStatus({ type: "settle", sessionId: sid, outcome: "failed", now: Date.now(), message });
    }
  }, []);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption, source: ThinkingLevelChangeSource = "manual") => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) {
      // A new conversation has no engine yet. The pick is held here and
      // ensureNewSession applies it at spawn, before the first prompt; dropping
      // it left the selector stuck on Auto and the first turn on the default.
      if (!isNew) return;
      // A MANUAL pick here leaves Smart, same as an explicit pre-spawn model
      // pick — the picker hides and the eventual spawn drops any bound
      // preset (see `newSessionSpawnPlan`). A "preset"-sourced call never
      // reaches this branch (it only fires from a live PUT's success, which
      // requires a real session id), but source is still checked so a
      // future caller cannot fall into this by accident.
      if (source === "manual") manualPreSpawnLevelRef.current = true;
      thinkingConfiguredAutoRef.current = level === "auto";
      setThinkingLevel(level);
      return;
    }
    const scope = thinkingLevelScopeRef.current;
    const request = thinkingLevelPendingRequestRef.current + 1;
    thinkingLevelPendingRequestRef.current = request;
    setThinkingLevelPending(true);
    setThinkingLevelTarget(level);
    // The accepted level must win over any snapshot captured before this request.
    beginAuthoritativeModelSync();
    // An explicit level's thinking_level_changed echo carries no `configured`
    // field, so the selector the user asked for is recorded up front and put
    // back if the engine refuses.
    const previousConfiguredAuto = thinkingConfiguredAutoRef.current;
    thinkingConfiguredAutoRef.current = level === "auto";
    try {
      const applied = await sendAgentCommand<{ deferred?: boolean } | null>(sid, { type: "set_thinking_level", level });
      if (thinkingLevelPendingRequestRef.current !== request || !sameSessionControlScope(thinkingLevelScopeRef.current, scope)) return;
      // "If I change the reasoning level or model then it's no longer smart
      // mode" — but only a MANUAL pick means that; a preset's own default
      // level, applied right after a preset switch, must not cancel the
      // preset the user just chose (source distinguishes the two).
      clearSmartModelForThinkingLevel(sid, source, true);
      await refreshLiveModelState(sid);
      if (thinkingLevelPendingRequestRef.current !== request || !sameSessionControlScope(thinkingLevelScopeRef.current, scope)) return;
      // A level the agent takes only after the turn stays on the control as pending; it has not been applied.
      if (!applied?.deferred) addNotice({ type: "info", message: translate("agentSession.thinkingLevelApplied", { level: thinkingLevelLabel(level, translate) }) });
    } catch (error) {
      if (thinkingLevelPendingRequestRef.current !== request || !sameSessionControlScope(thinkingLevelScopeRef.current, scope)) return;
      thinkingConfiguredAutoRef.current = previousConfiguredAuto;
      console.error("Failed to set thinking level:", error);
      const described = noticeFromCaughtError(error);
      if (described) addNotice({ type: described.type, message: described.message, dedupeKey: described.dedupeKey, errorKind: described.kind });
    } finally {
      if (thinkingLevelPendingRequestRef.current === request && sameSessionControlScope(thinkingLevelScopeRef.current, scope)) {
        setThinkingLevelPending(false);
        setThinkingLevelTarget(null);
      }
    }
  }, [addNotice, beginAuthoritativeModelSync, clearSmartModelForThinkingLevel, isNew, refreshLiveModelState]);

  const handleModeChange = useCallback(async (modeId: string) => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    // Optimistic: the picker shows the pick at once; the engine's mode_changed
    // echo confirms it, and a refused switch is put back from live state.
    modeSyncSeqRef.current += 1;
    setSessionModes((held) => (
      held.forSession === sid && held.options.some((option) => option.id === modeId) ? { ...held, current: modeId } : held
    ));
    try {
      await sendAgentCommand(sid, { type: "set_mode", modeId });
    } catch (e) {
      addNotice({ type: "error", message: e instanceof Error ? e.message : translate("agentSession.commandFailed") });
      void refreshLiveModelState(sid);
    }
  }, [refreshLiveModelState, addNotice]);



  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const container = scrollContainerRef.current;
    const end = messagesEndRef.current;
    if (!container || !end) return;
    // `behavior: "auto"` falls back to the container's computed
    // `scroll-behavior` (which inherits `html { scroll-behavior: smooth }`),
    // so a per-frame live follow would restart an eased scroll animation
    // every frame — an endless chase that lags the growing content. Callers
    // pass "instant" for live follow; "smooth" stays for idle scrolls.
    const instant = reducedMotion || behavior === "instant";
    end.scrollIntoView({ block: "nearest", behavior: instant ? "instant" : behavior });
    if (instant) {
      // An instant scroll has landed: its scroll event will report exactly this value.
      expectedScrollTopRef.current = container.scrollTop;
    } else {
      // A UA-animated scroll reports intermediate values we cannot predict; window it.
      ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
    }
  }, [reducedMotion]);

  const markUserScrollIntent = useCallback((event: Event) => {
    if (event instanceof KeyboardEvent) {
      if (!SCROLL_KEYS.has(event.key)) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) return;
    }
    userScrollIntentUntilRef.current = Date.now() + USER_SCROLL_INTENT_MS;
  }, []);

  const handleTouchStart = useCallback(() => {
    touchActiveRef.current = true;
    userScrollIntentUntilRef.current = Date.now() + USER_SCROLL_INTENT_MS;
  }, []);
  const handleTouchEnd = useCallback(() => {
    touchActiveRef.current = false;
    touchEndedAtRef.current = Date.now();
  }, []);
  /** A finger is down, or momentum after a flick is still delivering scroll events. */
  const isTouchScrolling = useCallback(() => {
    if (touchActiveRef.current) return true;
    const now = Date.now();
    return now - touchEndedAtRef.current < TOUCH_MOMENTUM_MAX_MS && now - lastScrollEventAtRef.current < TOUCH_MOMENTUM_IDLE_MS;
  }, []);

  /** Re-assert the reader pin: the anchored content back at its offset. No-op while following. */
  const repinReader = useCallback(() => {
    if (completionScrollAllowedRef.current) return;
    const container = scrollContainerRef.current;
    const anchor = readerAnchorRef.current;
    if (!container || !anchor || isTouchScrolling()) return;
    if (restoreTranscriptAnchor(container, anchor) !== 0) expectedScrollTopRef.current = container.scrollTop;
  }, [isTouchScrolling]);

  const handleScrollPositionChange = useCallback(() => {
    const now = Date.now();
    lastScrollEventAtRef.current = now;
    const container = scrollContainerRef.current;
    const end = messagesEndRef.current;
    if (!container || !end) return;
    // A user wheel, keyboard, touch, or scrollbar scroll must win over the
    // suppression of our own scroll events: during a busy stream those are
    // issued every frame, so checking them first would trap the user at the
    // bottom. Our own scrolls are told apart by VALUE (an instant write lands
    // on a known scrollTop) or, for a UA-animated one, by a short window.
    // What remains is a scroll no input event announced: a momentum flick
    // past the intent window, find-in-page, the browser's own anchoring
    // adjustment, a clamp when content below shrank. For a READER every one
    // of those must re-capture the anchor, or the pin would drag them back to
    // where the flick started. A FOLLOWER is never demoted by one: a clamp's
    // scroll event is delivered a frame late, by which time new tokens have
    // grown the content again and the geometry reads "not at bottom" —
    // measured stranding a follower 180px above the tail.
    const userScrollIntent = now <= userScrollIntentUntilRef.current;
    if (!userScrollIntent) {
      if (now < ignoreProgrammaticScrollUntilRef.current) return;
      const expected = expectedScrollTopRef.current;
      if (expected !== null && Math.abs(container.scrollTop - expected) <= 1) return;
      if (completionScrollAllowedRef.current) return;
    }
    // Recompute even while idle: otherwise the flag stays false after a run
    // ends while the user is scrolled up, and a message that arrives outside
    // a run (queued follow-up, steering reply) would never auto-scroll.
    // A window away from the live end has no bottom to follow: it ends where history does.
    const following = !isDetached(historyWindowRef.current) && end.getBoundingClientRect().bottom - container.getBoundingClientRect().bottom <= 24;
    completionScrollAllowedRef.current = following;
    if (following) {
      readerAnchorRef.current = null;
      if (readerHoldsTailRef.current) {
        readerHoldsTailRef.current = false;
        setReaderHoldsTail(false);
      }
    } else {
      readerAnchorRef.current = captureTranscriptAnchor(container);
    }
  }, []);

  // What a live engine needs from this page: the run it is in the middle of,
  // an event stream, the host-tool bridges and the subagent roster. The load on
  // mount and a wake both end here (a page that slept may have missed any of
  // it). `alreadyRunning`: this page was tracking that run before, so it needs
  // no second settlement poller.
  // `reuseStream`: the mount's fast phase read (`/state?fast=1`) already
  // attached this page to the live engine and applied its run phase. The full
  // state that lands later must not reconnect (frames could fall into the gap)
  // or restart the turn's bubble; it only adds what get_state alone knows.
  const adoptLiveEngine = (sid: string, agentState: LiveAgentState | null, alreadyRunning: boolean, reuseStream = false) => {
    if (agentState?.running) {
      const knownActive = agentState.state?.isStreaming === true || agentState.state?.isPromptRunning === true;
      // A stale/unconfirmed read (the wrapper's bounded get_state timed
      // out behind a slow serial command, or a brand-new child has no
      // snapshot yet) proves nothing either way, but the child IS
      // alive. Treating it as idle would leave the stream unconnected
      // and silently drop every live frame from a genuinely active
      // turn until the next 15s reconcile poll — connecting
      // defensively costs nothing when the guess is wrong (the
      // reconcile-while-running effect below settles it on the next
      // read, and now safely no-ops on a stale one instead of
      // finishing a turn that never actually ended).
      const maybeActive = knownActive || (agentState.stale === true && !agentState.state);
      if (maybeActive && !reuseStream) {
        agentRunningRef.current = true;
        assistantProviderCallRef.current = agentState.state?.isStreaming === true;
        if (knownActive) {
          // The server itself reported this run in flight, so it counts
          // as acknowledged: if the engine dies later, the reconnect's
          // `connected` frame is allowed to declare the turn lost.
          runConfirmedRef.current = true;
        }
        setAgentRunning(true);
        setAgentPhase(agentState.state?.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
        dispatch({ type: "start" });
        if (!alreadyRunning && knownActive && !agentState.state?.isStreaming && agentState.state?.isPromptRunning) {
          void waitForPromptSettlement(sid);
        }
      }
      // Any live engine gets the event stream and a roster read, even
      // when its main agent is idle: background (async) subagents keep
      // working after the main turn ends, and their frames only reach a
      // page that is listening. Attaching to a live child spawns nothing
      // (only `running: false` means there is none), and an attached
      // stream is also what keeps a viewed session warm. The server replays
      // the helpers already running as soon as the stream opens; the roster
      // read below reconciles finished ones.
      if (!reuseStream) {
        const attached = connectEvents(sid);
        // Register the host-tool + URI bridges so the agent can call
        // open_url/notify/open_file and resolve pi-web://clipboard.
        void registerHostTools(sid);
        void registerHostUriSchemes(sid);
        // Rehydrate the live roster (missed lifecycle/progress frames) as soon
        // as the stream is open: the server subscribes a live session's stream
        // before it answers, so from then on no lifecycle frame can fall between
        // the snapshot and the stream. The timer only covers a stream slow to
        // open. Tracked + session-guarded: a session switch in between must not
        // issue a stale get_subagents against the old session.
        if (rosterRefreshTimerRef.current) {
          clearTimeout(rosterRefreshTimerRef.current);
          rosterRefreshTimerRef.current = null;
        }
        const rosterTimer = setTimeout(() => {
          rosterRefreshTimerRef.current = null;
          if (sessionIdRef.current !== sid) return;
          void refreshSubagentRoster(sid);
        }, 600);
        rosterRefreshTimerRef.current = rosterTimer;
        void attached.then(() => {
          // Fired already, or cancelled by a switch, unmount or a newer attach.
          if (rosterRefreshTimerRef.current !== rosterTimer) return;
          clearTimeout(rosterTimer);
          rosterRefreshTimerRef.current = null;
          if (sessionIdRef.current !== sid) return;
          void refreshSubagentRoster(sid);
        });
      }
      // One settlement poller per command, whichever read saw it first.
      if (agentState.state?.isBashRunning && !bashRunningRef.current) {
        bashRunningRef.current = true;
        setBashRunning(true);
        void waitForBashSettlement(sid);
      }
    }
    if (agentState?.state) {
      // Model + thinking level are owned by loadSession (token-guarded);
      // re-applying this same snapshot here would mint a fresh token and
      // bypass the stale-response guard.
      if (agentState.state.isCompacting !== undefined) {
        setIsCompacting(agentState.state.isCompacting);
        dispatchCompactionStatus({ type: "reconcile", sessionId: sid, active: agentState.state.isCompacting, now: Date.now() });
      }
      if (agentState.state.systemPrompt !== undefined) setSystemPrompt(agentState.state.systemPrompt || null);
      if (agentState.state.extensionStatuses !== undefined) setExtensionStatuses(agentState.state.extensionStatuses ?? []);
      if (agentState.state.extensionWidgets !== undefined) setExtensionWidgets(agentState.state.extensionWidgets ?? []);
    }
  };

  // Load session on mount
  useEffect(() => {
    let controller: AbortController | null = null;
    if (session) {
      sessionIdRef.current = session.id;
      // A session opens at its bottom, whatever the previous one was scrolled to.
      completionScrollAllowedRef.current = true;
      readerAnchorRef.current = null;
      readerHoldsTailRef.current = false;
      setReaderHoldsTail(false);
      ++compactionGenerationRef.current;
      dispatchCompactionStatus({ type: "reset", sessionId: session.id });
      updateSessionControlScope(session.id, null);
      // Aborted in this effect's cleanup below: a session switched away from
      // and back to quickly must not let the OLD mount's still-in-flight
      // fetch land after the new one's and clobber fresh data with stale —
      // this is also what stops a page-load's StrictMode double-invoke from
      // paying for two full loads.
      controller = new AbortController();
      const sid = session.id;
      const signal = controller.signal;
      mountPendingRef.current = true;
      // Live picture first. `/state?fast=1` answers from the run phase this
      // server already holds (no get_state round trip), so a running chat is
      // attached (stream, replayed helper roster, run state) while the
      // transcript and the full state are still loading: a busy engine can
      // hold get_state for the whole 3 s wait. The full state then adds only
      // what get_state knows (model, context use, statuses), on the same stream.
      let fastStream: EventSource | null = null;
      let fastTail: { sid: string; delivered: Set<string> } | null = null;
      let fullAdopted = false;
      void fetch(`/api/sessions/${encodeURIComponent(sid)}/state?fast=1`, { signal })
        .then((response) => (response.ok ? response.json() as Promise<LiveAgentState> : null))
        .then((fast) => {
          if (!fast?.running || fullAdopted || signal.aborted || sessionIdRef.current !== sid) return;
          fastTail = { sid, delivered: new Set() };
          fastTailRef.current = fastTail;
          adoptLiveEngine(sid, fast, false);
          fastStream = eventSourceRef.current;
        })
        .catch(() => {});
      // A cache hit already painted this session synchronously on first
      // render (see initialCachedData above) — do not flash the spinner
      // back on top of it just to revalidate in the background.
      loadSession(sid, !initialCachedData, true, undefined, signal).then((agentState) => {
        fullAdopted = true;
        if (fastTail !== null && fastTailRef.current === fastTail) fastTailRef.current = null;
        const reuse = fastStream !== null && eventSourceRef.current === fastStream && fastStream.readyState !== EventSource.CLOSED;
        adoptLiveEngine(sid, agentState, reuse, reuse);
        if (!signal.aborted) mountPendingRef.current = false;
      });
    } else {
      updateSessionControlScope(null, null);
    }
    return () => {
      controller?.abort();
      bashRecoveryIdRef.current += 1;
      eventCoalescerRef.current?.reset();
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      fastTailRef.current = null;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (rosterRefreshTimerRef.current) {
        clearTimeout(rosterRefreshTimerRef.current);
        rosterRefreshTimerRef.current = null;
      }
      if (subagentVersionFlushFrameRef.current !== null) {
        cancelAnimationFrame(subagentVersionFlushFrameRef.current);
        subagentVersionFlushFrameRef.current = null;
      }
      subagentVersionFlushRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSubagentRoster, registerHostTools, registerHostUriSchemes, updateSessionControlScope]);

  // The page woke up: the tab came back, the device slept with it open, or the
  // network returned. A phone freezes the page when the screen goes off and the
  // event stream's socket dies without a word (the browser still calls it
  // OPEN); the server replays nothing on a new connection, so a chat left open
  // shows the transcript and run state of the moment the device fell asleep.
  // Do what a manual refresh does for this chat, in place: settle a turn this
  // page was tracking that has ended meanwhile, re-read the transcript, and
  // attach again to a live engine — which also picks up a turn that was
  // started from another device while this one slept.
  const refreshChatAfterWake = async () => {
    const sid = sessionIdRef.current;
    if (!sid || !hookAliveRef.current) return;
    // Woke without a network: the `online` signal wakes the page again.
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const gone = () => !hookAliveRef.current || sessionIdRef.current !== sid;
    const wasRunning = agentRunningRef.current;
    if (wasRunning) {
      await reconcileAgentState(sid);
      // The turn ended while the page slept; settling it re-read the transcript.
      if (gone() || !agentRunningRef.current) return;
      // A send the server has not acknowledged yet owns its own state and stream.
      if (!runConfirmedRef.current) return;
    }
    // A command this page is waiting on settles itself.
    if (bashRunningRef.current) return;
    const runId = promptRunIdRef.current;
    const agentState = await loadSession(sid, false, true, runId);
    // A send or a session switch overtook the read: its own flow owns the view now.
    if (gone() || promptRunIdRef.current !== runId) return;
    if (agentState?.running) {
      // Whatever the sleep did to the reconnect budget, this is a fresh start.
      reconnectAttemptRef.current = 0;
      reconnectFailingSinceRef.current = null;
      setStreamAlert((current) => (current?.kind === "stream_lost" ? null : current));
    }
    adoptLiveEngine(sid, agentState, wasRunning);
  };
  usePageWake(() => {
    void refreshChatAfterWake();
    // Models added, removed or re-signed in (in Settings, on another device) while this page was away.
    void loadModels(undefined, true);
  });

  // A run that started elsewhere (another device, a schedule, another chat) reaches an open page only through the
  // sidebar's running set: a chat with no live engine has no event stream of its own. Read it as a wake does.
  const catchUpRef = useRef(refreshChatAfterWake);
  catchUpRef.current = refreshChatAfterWake;
  useEffect(() => {
    const sid = session?.id;
    if (!sid) return;
    return watchSessionRun(sid, () => {
      const stream = eventSourceRef.current;
      // A live stream carries the run's own events.
      if (mountPendingRef.current || (stream && stream.readyState !== EventSource.CLOSED)) return;
      void catchUpRef.current();
    });
  }, [session?.id]);

  // The server ledger is authoritative after a reload or session switch.
  // Transcript matching is reserved for IDs the ledger does not know.
  useEffect(() => {
    const sid = session?.id;
    if (!sid) {
      setOutbox([]);
      setResumeLedger(null);
      return;
    }
    setResumeLedger(null);
    setOutbox(readPersistedOutbox(sid));
    refreshOutboxLedger(sid);
  }, [session?.id, refreshOutboxLedger]);

  // A send the server accepted (queued or started) settles by a cody_delivery
  // frame. A frame can still be missed — a stream that dropped and came back,
  // a tab the browser throttled — and nothing else would ever revisit that row,
  // which is how "Sent" sat on screen until a manual refresh. While any row is
  // waiting on the server, re-read its status. The ledger read is a map lookup
  // on the server, never a round trip to the engine.
  const outboxAwaitingServer = outbox.some((entry) => entry.status === "queued" || entry.status === "started");
  useEffect(() => {
    const sid = session?.id;
    if (!sid || !outboxAwaitingServer) return;
    const timer = setInterval(() => {
      const ids = readPersistedOutbox(sid)
        .filter((entry) => entry.status === "queued" || entry.status === "started")
        .map((entry) => entry.id);
      if (ids.length === 0) return;
      void getPromptDeliveryLedger(sid, ids).then((deliveries) => {
        if (sessionIdRef.current !== sid) return;
        for (const delivery of deliveries) {
          if (delivery.status === "unknown") continue;
          applyOutboxDelivery(sid, delivery.clientMessageId, delivery.status, delivery.error, delivery.held);
        }
      }).catch(() => {
        // The next tick, a reconnect, or a session resume asks again.
      });
    }, OUTBOX_LEDGER_POLL_MS);
    return () => clearInterval(timer);
  }, [session?.id, outboxAwaitingServer, applyOutboxDelivery]);

  useEffect(() => {
    const resume = resumeLedger;
    if (!resume || session?.id !== resume.sessionId
      || loadedTranscriptSessionIdRef.current !== resume.sessionId) return;
    const sid = resume.sessionId;
    // Messages this page is still sending are driven by their own delivery.
    const pendingIds = idsNeedingResumeCheck(readPersistedOutbox(sid), resume.unknownIds, outboxLiveIdsRef.current);
    if (pendingIds.length === 0) {
      setResumeLedger(null);
      return;
    }

    const unknownIds = new Set(pendingIds);
    const reconciled = mutatePersistedOutbox(sid, (current) =>
      reconcileTranscriptDeliveries(current, messages, unknownIds));
    if (sessionIdRef.current === sid) setOutbox(reconciled);

    // An interactive-only chat is never re-posted by a reload: what neither the ledger nor the transcript can show as delivered stays a failed row with a manual Retry.
    const unproven = reconciled.filter((entry) => entry.interactiveOnly === true && unknownIds.has(entry.id) && entry.status !== "delivered");
    if (unproven.length > 0) {
      const held = mutatePersistedOutbox(sid, (current) => holdUnproven(current, new Set(unproven.map((entry) => entry.id)), translate("agentSession.deliveryUnproven")));
      if (sessionIdRef.current === sid) setOutbox(held);
    }
    const toRetry = reconciled
      .filter((entry) => unknownIds.has(entry.id)
        && entry.interactiveOnly !== true
        && entry.status !== "delivered"
        && !(entry.status === "failed" && entry.failureOrigin === "server"))
      .flatMap((entry) => reviveForResume([entry]));
    if (toRetry.length > 0) {
      const retryById = new Map(toRetry.map((entry) => [entry.id, entry]));
      const ready = mutatePersistedOutbox(sid, (current) =>
        current.map((entry) => retryById.get(entry.id) ?? entry));
      if (sessionIdRef.current === sid) setOutbox(ready);
      for (const entry of toRetry) {
        const timer = outboxTimersRef.current.get(entry.id);
        if (timer !== undefined) {
          clearTimeout(timer);
          outboxTimersRef.current.delete(entry.id);
        }
        if (!outboxInFlightRef.current.has(entry.id)) void deliverOutboxEntry(sid, entry.id);
      }
    }
    setResumeLedger(null);
  }, [session?.id, resumeLedger, messages, deliverOutboxEntry]);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange);
  }, [data?.tree, activeLeafId, handleLeafChange, onBranchDataChange]);

  useEffect(() => {
    window.addEventListener("keydown", markUserScrollIntent);
    window.addEventListener("pointerdown", markUserScrollIntent, { passive: true });
    return () => {
      window.removeEventListener("keydown", markUserScrollIntent);
      window.removeEventListener("pointerdown", markUserScrollIntent);
    };
  }, [markUserScrollIntent]);

  // Re-runs only when the scroll container can appear or disappear (the empty
  // new-session view and the loading state both render without one), not on
  // every appended message: tearing down and re-adding three listeners per
  // message happens at the busiest moment and throws away the browser's
  // event-handler fast paths. The handlers themselves read through refs.
  const hasMessages = messages.length > 0;
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.addEventListener("wheel", markUserScrollIntent, { passive: true });
    container.addEventListener("touchstart", handleTouchStart, { passive: true });
    container.addEventListener("touchend", handleTouchEnd, { passive: true });
    container.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    return () => {
      container.removeEventListener("wheel", markUserScrollIntent);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchend", handleTouchEnd);
      container.removeEventListener("touchcancel", handleTouchEnd);
      container.removeEventListener("scroll", handleScrollPositionChange);
    };
  }, [hasMessages, loading, handleScrollPositionChange, markUserScrollIntent, handleTouchStart, handleTouchEnd]);

  // The reader pin, React half: after EVERY commit of the host component —
  // a token batch, a message boundary swapping the streaming bubble for its
  // committed row, the run's end, the terminal reload re-keying the tail, a
  // lazy-loaded page prepending above — put the anchored content back at its
  // offset before the frame paints. Cheap (one attribute query and one rect)
  // and a no-op while following.
  useLayoutEffect(() => {
    repinReader();
  });

  // Follow the conversation: scroll to the user's latest message when they
  // send one, then keep the newest content in view while the agent streams.
  // `messages` identity changes on every message boundary and `streamState`
  // on every streaming token batch, so the scroll is throttled to one frame
  // during a run to avoid layout thrash. A manual scroll-up
  // (completionScrollAllowedRef === false) disables following.
  const followScrollFrameRef = useRef<number | null>(null);
  useEffect(() => {
    const hasContent = messages.length > 0 || streamState.isStreaming;
    if (!hasContent) return;
    if (pendingScrollToUserRef.current) {
      pendingScrollToUserRef.current = false;
      initialScrollDoneRef.current = true;
      scrollToBottom(streamState.isStreaming || agentRunningRef.current ? "instant" : "smooth");
    } else if (!initialScrollDoneRef.current) {
      // Wait for the message list to actually be mounted: while `loading` is
      // true the scroll container does not exist, so scrolling now would
      // no-op yet mark the initial scroll as done - leaving the viewport at
      // the top (which then auto-loads the full history) after load ends.
      // The `loading` dep re-runs this effect once the list is rendered.
      if (loading) return;
      initialScrollDoneRef.current = true;
      scrollToBottom("instant");
    } else if (completionScrollAllowedRef.current) {
      if (followScrollFrameRef.current === null) {
        followScrollFrameRef.current = requestAnimationFrame(() => {
          followScrollFrameRef.current = null;
          if (!completionScrollAllowedRef.current) return;
          scrollToBottom(completionRepinFromRef.current !== null || agentRunningRef.current || streamState.isStreaming ? "instant" : "smooth");
        });
      }
    }
  }, [messages, streamState, agentRunning, agentPhase, extensionWidgets, isCompacting, retryInfo, activeSubagentCount, todoPhases, permissionRequests, scrollToBottom, loading]);

  // The follow effect above only runs on React state changes, but the scroll
  // geometry also moves without one, in two directions:
  //  - the CONTAINER shrinks — composer panels mounting/expanding, the input
  //    growing a line, the window resizing — pushing the live tail (status
  //    line, pending tool headers) below the fold: the owner sees it "hidden
  //    behind the composer";
  //  - the CONTENT grows or shrinks after commit — deferred tool-result
  //    images arriving, fonts swapping, a collapse animating frame by frame,
  //    a content-visibility placeholder realizing its true height.
  // A follower is re-pinned to the bottom on either ("instant" because an
  // eased chase during a drag-resize lags the pointer); a reader is re-pinned
  // to their anchor — the ResizeObserver half of the reader pin, which is
  // what holds a reader still on Safari (no native scroll anchoring) and
  // through animations React never commits.
  const transcriptMounted = !loading && (messages.length > 0 || streamState.isStreaming);
  useEffect(() => {
    if (!transcriptMounted || typeof ResizeObserver === "undefined") return;
    const container = scrollContainerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => {
      if (completionScrollAllowedRef.current) scrollToBottom("instant");
      else repinReader();
    });
    observer.observe(container);
    // The content wrapper is the scroller's only child; its border-box height
    // IS the scrollHeight, so observing it catches late content growth.
    if (container.firstElementChild) observer.observe(container.firstElementChild);
    return () => observer.disconnect();
  }, [transcriptMounted, scrollToBottom, repinReader]);

  // Terminal re-pin for a FOLLOWER. When a run ends, the transcript is
  // reloaded from disk and `messages` is replaced: the streamed tail unmounts
  // and every turn re-enters a `.chat-turn` wrapper whose content-visibility
  // placeholder only realizes its true height as it paints. A smooth scroll
  // issued against the pre-reload geometry animates toward a stale offset and
  // lands mid-conversation, so pin the bottom before this commit paints and
  // once more a frame later after realized heights settle. A reader needs
  // nothing here: the reader pin already ran for this commit.
  useLayoutEffect(() => {
    const from = completionRepinFromRef.current;
    if (from === null || from === messages) return;
    completionRepinFromRef.current = null;
    if (!completionScrollAllowedRef.current) return;
    scrollToBottom("instant");
    requestAnimationFrame(() => {
      if (completionScrollAllowedRef.current) scrollToBottom("instant");
    });
  }, [messages, scrollToBottom]);

  useEffect(() => {
    // Armed again on every mount: StrictMode runs this effect's cleanup once
    // before the real mount, and a ref left false would silence every guard.
    hookAliveRef.current = true;
    return () => {
      hookAliveRef.current = false;
      if (followScrollFrameRef.current !== null) cancelAnimationFrame(followScrollFrameRef.current);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const sid = session?.id ?? null;
    void (async () => {
      try {
        const configResponse = await fetch("/api/local-routing");
        const config = await configResponse.json() as { supported?: unknown; error?: unknown };
        if (cancelled) return;
        const supported = config.supported === true;
        if (!sid) {
          setLocalOnly((current) => ({ ...current, supported, active: false, pending: false, ...(typeof config.error === "string" ? { error: config.error } : {}) }));
          return;
        }
        const sessionResponse = await fetch(`/api/sessions/${encodeURIComponent(sid)}/local-routing`);
        const sessionState = sessionResponse.ok ? await sessionResponse.json() as { active?: unknown; error?: unknown; models?: unknown } : null;
        if (cancelled || sessionIdRef.current !== sid) return;
        setLocalOnly({
          active: sessionState?.active === true,
          ...(Array.isArray(sessionState?.models) ? { models: sessionState.models.filter((entry): entry is string => typeof entry === "string") } : {}),
          pending: false,
          supported,
          ...(typeof sessionState?.error === "string" ? { error: sessionState.error } : typeof config.error === "string" ? { error: config.error } : {}),
        });
      } catch {
        if (!cancelled) setLocalOnly({ active: false, pending: false, supported: false, error: "Local-only routing is unavailable." });
      }
    })();
    return () => { cancelled = true; };
  }, [session?.id]);

  // Load model list
  useEffect(() => {
    const controller = new AbortController();
    loadModels(controller.signal).catch((e) => {
      if (e instanceof DOMException && e.name === "AbortError") return;
    });
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  // Compact error auto-dismiss
  useEffect(() => {
    if (!compactError) return;
    const t = setTimeout(() => setCompactError(null), 3000);
    return () => clearTimeout(t);
  }, [compactError]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(clearCompactResult, 6000);
    return () => clearTimeout(t);
  }, [compactResult, clearCompactResult]);

  useEffect(() => {
    if (noticeState.visible.length === 0) return;
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const t = setTimeout(() => {
        dispatchNotice({ type: "remove", id: exiting.id });
      }, NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(t);
    }
    const oldest = noticeState.visible[0];
    if (!oldest) return;
    const t = setTimeout(() => {
      dispatchNotice({ type: "mark_oldest_exiting" });
    }, noticeCtaForDedupeKey(oldest.dedupeKey) ? ACTIONABLE_NOTICE_VISIBLE_MS : NOTICE_VISIBLE_MS);
    return () => clearTimeout(t);
  }, [noticeState.visible]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  // What the composer must show. A session-scoped engine's models arrive on
  // get_state, not from /api/models, and its `modelNames` map is built here so
  // a name resolves the same way for every engine.
  const sessionScopedCatalog = modelCatalogSource === "session" || chatOnPerChatEngine;
  const effectiveModelList = sessionScopedCatalog ? sessionModels.list : modelList;
  const effectiveModelNames = useMemo(() => (
    sessionScopedCatalog
      ? Object.fromEntries(sessionModels.list.map((entry) => [`${entry.provider}:${entry.id}`, entry.name]))
      : modelNames
  ), [sessionScopedCatalog, sessionModels.list, modelNames]);
  /** Whether THIS session can change model at all. A global registry means
   * the engine's own set_model surface (gated by chatExtras upstream); a
   * session-scoped engine decides per session, because whether an ACP agent
   * publishes a selector depends on the account it opened with. */
  const modelSelectable = sessionScopedCatalog ? sessionModels.selectable : null;

  return {
    // State
    data, loading, error, activeLeafId, messages, entryIds, streamState,
    agentRunning, modelNames: effectiveModelNames, modelList: effectiveModelList, modelSelectable, modelsLoading, modelError, modelErrorCode, modelThinkingLevels, newSessionModel, toolPreset, thinkingLevel, thinkingLevelPending, thinkingLevelTarget: thinkingLevelTarget ?? thinkingLevelDeferred, fastModeEnabled, fastModeActive, fastModePending, fastModeUnavailable, promptCapabilities, steeringSupported, autoRetryEnabled, interruptMode, autoCompactionEnabled, steeringMode, followUpMode,
    liveModelMeta,
    slowMode, slowModePending, usageLimit,
    // Keep provenance session-scoped at the public boundary too: consumers
    // must never infer this conversation's routing from a prior session's pin.
    smartPinnedModel: smartModelForSession(smartPinnedModel, session?.id ?? sessionIdRef.current),
    modelSwitchPending: modelSwitchPending && modelSwitchPending.scope.sessionId === (session?.id ?? sessionIdRef.current)
      ? { provider: modelSwitchPending.provider, modelId: modelSwitchPending.modelId, name: modelSwitchPending.name, phase: modelSwitchPending.phase }
      : null,
    // Mode list and current mode, only while they belong to THIS session.
    availableModes: sessionModes.forSession === (session?.id ?? sessionIdRef.current) ? sessionModes.options : NO_MODES,
    currentModeId: sessionModes.forSession === (session?.id ?? sessionIdRef.current) ? sessionModes.current : null,
    retryInfo, contextUsage, systemPrompt, forkingEntryId,
    isCompacting, compactError, compactResult, compactionStatus, currentModel, displayModel, sessionStats,
    slashCommands, slashCommandsLoading, outbox,
    notices: noticeState.visible, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    permissionRequests, respondToPermission,
    // Smart is on for an unpinned new session, and stays on after the pin —
    // whether Smart resolved it (live pick) or the engine did (Smart spawn) —
    // for as long as the running model is still the one Smart chose in THIS
    // session (both facts are id-scoped, so a switch to another conversation
    // can never inherit them).
    isAutoModelSelection: (isNew && newSessionSpawnPlan({
      modelPicked: newSessionModel !== null,
      localOnly: localOnly.active,
      manualLevelPicked: manualPreSpawnLevelRef.current,
      presetId: opts.newSessionPresetId,
    }).smartSpawn)
      || (smartPinnedModel !== null
        && smartPinnedModel.forSession === (session?.id ?? sessionIdRef.current)
        && displayModelProvider === smartPinnedModel.provider
        && displayModelId === smartPinnedModel.modelId),
    autoModelSwitch: autoModelSwitch && autoModelSwitch.forSession === (session?.id ?? sessionIdRef.current)
      ? { from: autoModelSwitch.from, to: autoModelSwitch.to, role: autoModelSwitch.role, reason: autoModelSwitch.reason, reasonKind: autoModelSwitch.reasonKind, job: autoModelSwitch.job }
      : null,
    agentPhase, liveToolOutput,
    pendingRefusalDecision, rewoundDraft,
    // Event-stream health: `streamDegraded` replaces the "Waiting for model…"
    // label while the stream is not delivering; `streamAlert` is the banner for
    // a lost turn or an exhausted reconnect, with its two actions.
    streamDegraded, streamAlert, dismissStreamAlert, retryEventStream,
    // The chat's saved model is gone: the notice's state and its way out.
    modelRecovery, recoverModel,
    // Side questions (omp's `/btw`): topics, live answers and the ways to ask.
    sideQuestions,
    subagents, lateJobs, subagentEvents, subagentTranscriptVersions, activeSubagentCount, currentTodoPhase, todoPhases, planOverlay,
    activeGoal, activePlan,
    goal, goalBusy, runGoalOp, dismissGoal, kickGoal,
    localOnly,
    isNew,
    // Refs
    sessionIdRef, messagesEndRef, scrollContainerRef,
    pendingScrollToUserRef, initialScrollDoneRef,
    // The reader pin, for the transcript: whether the viewport follows the
    // tail, what a reader is anchored on, and whether the finished turn must
    // stay unfolded under them.
    followingRef: completionScrollAllowedRef, readerAnchorRef, readerHoldsTail,
    // The bounded working set: where the window sits in the chat, and how to
    // walk it. `detached` means the reader is away from the live end.
    history: {
      olderCursor: historyMeta.olderCursor,
      newerCursor: historyMeta.newerCursor,
      detached: historyMeta.newerCursor !== null,
      liveAhead: historyMeta.liveAhead,
      totalMessages: historyMeta.totalMessages,
      // The messages the server already has, and its per-model turn counts for
      // them: whole-chat figures a window cannot compute from what it holds.
      persistedCount: historyMeta.persisted,
      persistedModelTurns: data?.historyStats?.modelTurns ?? null,
      olderStatus, newerStatus, latestStatus,
      loadOlder, loadNewer, returnToLive,
    },
    // Actions
    handleSend, handleAbort, handleFork, handleForkHere, handleNavigate, handleModelChange, selectSmartModel, selectLocalOnly, handleFastModeChange, handleAutoRetryChange, handleInterruptModeChange, handleAutoCompactionChange, handleSteeringModeChange, handleFollowUpModeChange, handleCycleModel, handleCycleThinkingLevel, handleAbortRetry, handleInterruptAndReply,
    handleCompact, handleHandoff, handleSteer, handleAbortCompaction,
    handleSlowModeChange,
    respondToRefusalDecision,
    pendingInputs, respondToInput,
    handleRetryOutboxEntry, handleEditOutboxEntry,
    removeQueuedMessage, editQueuedMessage, steerQueuedNow,
    handleBuiltinSlashCommand,
    handleThinkingLevelChange, handleModeChange, loadSlashCommands, setActiveLeafId, setData, setMessages,
    retryLoadSession,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash,
    // Subscriptions
    handleAgentEventRef,
  };
}
