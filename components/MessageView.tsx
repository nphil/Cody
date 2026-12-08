"use client";

import { memo, useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback, useContext, type ComponentProps, type TransitionEvent } from "react";
import { Copy, Check, GitFork, CornerUpLeft, ChevronRight, Brain, ListChecks, Info, TriangleAlert } from "lucide-react";
import { readThreadDividerDetails, THREAD_DIVIDER_CUSTOM_TYPE } from "@/lib/threads/compose";
import { describeEngineCrash, ENGINE_CRASH_CUSTOM_TYPE, readEngineCrashNotice } from "@/lib/engine-crash";
import { MarkdownBody } from "./MarkdownBody";
import { ClickableImage } from "./ImageLightbox";
import { TranscriptViewportContext } from "./TranscriptViewportContext";
import { anchorIsInsideOpenBlock } from "@/lib/transcript-anchor";
import { translate, translatePlural, useI18n, type Locale } from "@/lib/i18n";
import { taskCallPreview } from "@/lib/task-call-preview";
import { askAnswersFromDetails, askCallInput, askCallPreview } from "@/lib/ask-result";
import { toolCommandCall } from "@/lib/tool-command";
import { ircSender, ircTags, parentIrcAsCustomMessage } from "@/lib/irc-display";
import { parseCompactionSummary } from "@/lib/compaction-summary";
import { isActionableCustomDetails, isEmptyThinkingBlock, isInternalBackgroundMessage, isVisibleTranscriptMessage } from "@/lib/message-display";
import { ENGINE_NOTE_CUSTOM_TYPE, isTodoReminderDetails, TODO_REMINDER_CUSTOM_TYPE } from "@/lib/system-reminder";
import { estimateTokensFromChars, estimateTokensPerSecond, messageTokenRate, tokenRateTier, MIN_RATE_OUTPUT_TOKENS } from "@/lib/message-rate";
import { parseUnifiedPatch, type SplitDiffCell } from "@/lib/patch";
import { Tooltip, Collapsible, CollapsibleTrigger, CollapsiblePanel } from "./ui/primitives";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { LazyDetailText, LazyStub, fetchLazyPage } from "./LazyDetailText";
import { decodePointer, lazyBlockChars, type LazyDetailRef } from "@/lib/lazy-blocks";

import { requestDistill, retryDistill, thinkingSummaryKeys, useDistillChatSettings, useDistillState, useOnScreen, type DistillRequest, type DistillState } from "@/hooks/useDistill";
import { SubagentStatusIcon } from "./SubagentStatusIcon";
import { AskResultPanel } from "./AskResultPanel";
import { ApprovalChip, ApprovalStatusRow, TONE_COLOR, TONE_FRAME, useApprovalCard } from "./HomelabberApproval";
import { LiveToolTail } from "./LiveToolTail";
import { approvalTone } from "@/lib/homelabber-approval";
import { formatCost, formatDuration, formatTokens, shortModel } from "@/lib/subagent-format";
import { bashOutputNotes, type BashOutputNote } from "@/lib/bash-output-meta";
import { formatBytes } from "@/lib/format-bytes";
import { formatModelDisplayName } from "@/lib/model-display";
import type {
  AgentMessage,
  UserMessage,
  AssistantMessage,
  CustomMessage,
  ToolResultMessage,
  BashExecutionMessage,
  AssistantContentBlock,
  TextContent,
  ImageContent,
  ToolCallContent,
  ThinkingContent,
  ActivityDisplayMode,
} from "@/lib/types";

const MAX_MARKDOWN_CHARS = 100_000;
/** Tool output rendered inline before the "view full output" reveal. */
const MAX_INLINE_RESULT_CHARS = 200_000;
/** Live thinking is re-summarized only after this much NEW reasoning, and
 *  never more often than THINKING_DISTILL_INTERVAL_MS — one collapsed line
 *  is not worth a model call per token batch. */
const THINKING_DISTILL_GROWTH_CHARS = 600;
const THINKING_DISTILL_INTERVAL_MS = 4_000;
/** Below this a reply is already its own summary: distilling "Done." costs a
 *  model call and gives back a longer sentence. */
const REPLY_DISTILL_MIN_CHARS = 400;
/** A collapsed thinking box is its header alone (~32px); anything taller
 *  measured at the reader's anchor was an open box. */
const THINKING_HEADER_MAX_PX = 48;

function formatMessageSize(chars: number): string {
  return chars >= 1_000_000 ? `${(chars / 1_000_000).toFixed(1)} MB` : `${Math.round(chars / 1_000)} KB`;
}

export function SafeMarkdownBody({ children, className, ...props }: ComponentProps<typeof MarkdownBody>) {
  const { t } = useI18n();
  const [showRaw, setShowRaw] = useState(false);

  if (children.length <= MAX_MARKDOWN_CHARS) {
    return <MarkdownBody className={className} {...props}>{children}</MarkdownBody>;
  }

  if (!showRaw) {
    return (
      <button
        type="button"
        onClick={() => setShowRaw(true)}
        style={{ display: "block", width: "100%", margin: "4px 0", padding: "7px 10px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text-muted)", cursor: "pointer", fontSize: 12, textAlign: "left" }}
      >
        {t("messageView.largeMessageReveal", { size: formatMessageSize(children.length) })}
      </button>
    );
  }

  return (
    <div className={className} style={{ maxHeight: 420, overflow: "auto", overscrollBehavior: "contain", fontSize: 12, lineHeight: 1.5 }}>
      <pre style={{ margin: 0, padding: "8px 10px", whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
        {children}
      </pre>
    </div>
  );
}

interface Props {
  message: AgentMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  entryId?: string;
  onFork?: (entryId: string) => void;
  /** "Fork from here" under a reply (omp's own `fork`, 18.4.11+): a new chat that keeps the conversation through this reply. */
  onForkHere?: (entryId: string) => void;
  forking?: boolean;
  onNavigate?: (entryId: string) => void;
  prevAssistantEntryId?: string;
  onEditContent?: (content: string) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  thinkingDefaultExpanded?: boolean;
  activityDisplayMode?: ActivityDisplayMode;
  /** False for a transcript that is only being READ (the subagent viewer):
   *  no reply or thinking summary is ever requested, so opening it can never
   *  start a model call. Default true — the main chat distills. */
  allowDistill?: boolean;
}

function formatTime(ts: number | undefined, locale: Locale): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (isToday) return time;
  const date = d.toLocaleDateString(locale, { month: "short", day: "numeric", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined });
  return `${date} ${time}`;
}

function haveSameRelevantToolResults(
  message: AgentMessage,
  previous: Map<string, ToolResultMessage> | undefined,
  next: Map<string, ToolResultMessage> | undefined,
): boolean {
  if (previous === next || message.role !== "assistant") return true;
  for (const block of (message as AssistantMessage).content ?? []) {
    if (block.type === "toolCall" && previous?.get(block.toolCallId) !== next?.get(block.toolCallId)) {
      return false;
    }
  }
  return true;
}

export const MessageView = memo(function MessageView({ message, isStreaming, toolResults, modelNames, cwd, onOpenFile, entryId, onFork, onForkHere, forking, onNavigate, prevAssistantEntryId, onEditContent, showTimestamp, prevTimestamp, sessionId, thinkingDefaultExpanded = false, activityDisplayMode = "compact", allowDistill = true }: Props) {
  if (!isVisibleTranscriptMessage(message, activityDisplayMode, toolResults)) return null;
  if (message.role === "user") {
    const parentIrcCard = parentIrcAsCustomMessage(message as UserMessage);
    if (parentIrcCard) return <CustomMessageView message={parentIrcCard} cwd={cwd} onOpenFile={onOpenFile} activityDisplayMode={activityDisplayMode} />;
    return <UserMessageView message={message as UserMessage} cwd={cwd} onOpenFile={onOpenFile} entryId={entryId} onFork={onFork} forking={forking} onNavigate={onNavigate} prevAssistantEntryId={prevAssistantEntryId} onEditContent={onEditContent} />;
  }
  if (message.role === "assistant") {
    return <AssistantMessageView message={message as AssistantMessage} isStreaming={isStreaming} toolResults={toolResults} modelNames={modelNames} cwd={cwd} onOpenFile={onOpenFile} showTimestamp={showTimestamp} prevTimestamp={prevTimestamp} sessionId={sessionId} entryId={entryId} onForkHere={onForkHere} forking={forking} thinkingDefaultExpanded={thinkingDefaultExpanded} activityDisplayMode={activityDisplayMode} allowDistill={allowDistill} />;
  }
  if (message.role === "toolResult") {
    // Rendered inline under its toolCall — skip standalone rendering if paired
    return null;
  }
  if (message.role === "custom") {
    // Hidden messages are filtered by isVisibleTranscriptMessage above.
    if ((message as CustomMessage).customType === "compaction") return <CompactionMessageView message={message as CustomMessage} />;
    if (message.customType === ENGINE_CRASH_CUSTOM_TYPE) return <EngineCrashRow message={message as CustomMessage} />;
    if (message.customType === THREAD_DIVIDER_CUSTOM_TYPE) return <ThreadDividerRow message={message as CustomMessage} />;
    // Hidden messages normally remain slim notes; actionable internal alerts
    // are shown in full so the reader cannot miss a failure or required action.
    if (message.customType === TODO_REMINDER_CUSTOM_TYPE || message.customType === ENGINE_NOTE_CUSTOM_TYPE || (message.display === false && message.attribution !== "user" && !(isInternalBackgroundMessage(message) && isActionableCustomDetails(message.details)))) {
      return <EngineReminderRow message={message as CustomMessage} />;
    }
    return <CustomMessageView message={message as CustomMessage} cwd={cwd} onOpenFile={onOpenFile} activityDisplayMode={activityDisplayMode} />;
  }
  if (message.role === "bashExecution") {
    return <BashExecutionView message={message as BashExecutionMessage} sessionId={sessionId} activityDisplayMode={activityDisplayMode} />;
  }
  return null;
}, (prev, next) => {
  return prev.message === next.message
    && prev.isStreaming === next.isStreaming
    && haveSameRelevantToolResults(prev.message, prev.toolResults, next.toolResults)
    && prev.modelNames === next.modelNames
    && prev.cwd === next.cwd
    && prev.onOpenFile === next.onOpenFile
    && prev.entryId === next.entryId
    && prev.onFork === next.onFork
    && prev.onForkHere === next.onForkHere
    && prev.forking === next.forking
    && prev.onNavigate === next.onNavigate
    && prev.prevAssistantEntryId === next.prevAssistantEntryId
    && prev.onEditContent === next.onEditContent
    && prev.showTimestamp === next.showTimestamp
    && prev.prevTimestamp === next.prevTimestamp
    && prev.sessionId === next.sessionId
    && prev.thinkingDefaultExpanded === next.thinkingDefaultExpanded
    && prev.allowDistill === next.allowDistill
    && prev.activityDisplayMode === next.activityDisplayMode;
});

function UserMessageView({ message, cwd, onOpenFile, entryId, onFork, forking, onNavigate, prevAssistantEntryId, onEditContent }: {  message: UserMessage;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  entryId?: string;
  onFork?: (entryId: string) => void;
  forking?: boolean;
  onNavigate?: (entryId: string) => void;
  prevAssistantEntryId?: string;
  onEditContent?: (content: string) => void;
}) {
  const { t, locale } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [actionsActive, setActionsActive] = useState(false);
  const { copied, copy: copyContent } = useCopyFeedback();

  const content =
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("\n");

  const imageBlocks: ImageContent[] =
    typeof message.content === "string"
      ? []
      : message.content.filter((b): b is ImageContent => b.type === "image");

  const time = formatTime(message.timestamp, locale);
  const canFork = !!entryId && !!onFork;
  const canNavigate = !!prevAssistantEntryId && !!onNavigate;

  return (
    <div
      style={{ marginBottom: 18, display: "flex", flexDirection: "column", alignItems: "flex-end", paddingRight: 6 }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", maxWidth: "85%", minWidth: 0 }}>
        <div
          className="chat-message-card"
          style={{
            maxWidth: "100%",
            minWidth: 0,
            background: "var(--user-bg)",
            border: "1px solid color-mix(in srgb, var(--accent) 28%, transparent)",
            borderRadius: "var(--radius-card)",
            boxShadow: "var(--shadow-card)",
            padding: "8px 12px",
            fontSize: 14,
            lineHeight: 1.6,
            color: "var(--text)",
            wordBreak: "break-word",
          }}
        >
          {imageBlocks.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: content ? 8 : 0 }}>
              {imageBlocks.map((img, i) => {
                // lib/types.ts ImageContent uses {source:{type,data,media_type,url}}
                // pi-ai on-disk format uses flat {data, mimeType} — handle both
                const flat = img as unknown as { data?: string; mimeType?: string };
                const src = img.source
                  ? img.source.type === "base64"
                    ? `data:${img.source.media_type};base64,${img.source.data}`
                    : img.source.url ?? ""
                  : flat.data
                    ? `data:${flat.mimeType};base64,${flat.data}`
                    : "";
                return (
                  <ClickableImage
                    key={i}
                    src={src}
                    alt=""
                    style={{ maxWidth: 240, maxHeight: 240, borderRadius: 6, objectFit: "contain", display: "block", border: "1px solid color-mix(in srgb, var(--accent) 18%, transparent)" }}
                  />
                );
              })}
            </div>
          )}
          {content && <SafeMarkdownBody className="markdown-user-message" cwd={cwd} onOpenFile={onOpenFile}>{content}</SafeMarkdownBody>}
        </div>

        {/* Bottom row: action buttons + timestamp — inside the bubble's column,
            spanning its width, so the timestamp aligns with its right edge. */}
        {(time || canFork || canNavigate || true) && (
          <div style={{
            display: "flex", alignItems: "center", justifyContent: "flex-end",
            gap: 6, marginTop: 3, width: "100%",
          }}>
          <div
            className="touch-reveal"
            style={{
              display: "flex", gap: 3,
              opacity: hovered || actionsActive ? 1 : 0,
              pointerEvents: hovered || actionsActive ? "auto" : "none",
              transition: "opacity var(--dur-fast) var(--ease-out-warm)",
            }}
            onFocusCapture={() => setActionsActive(true)}
            onBlurCapture={() => setActionsActive(false)}
          >
            <Tooltip content={t("messageView.copyMessage")}>
              <button
                onClick={() => copyContent(content)}
                aria-label={t("messageView.copyMessage")}
                style={{
                  display: "flex", alignItems: "center", gap: 4,
                  padding: "3px 8px", height: 22,
                  background: "none", border: "none",
                  borderRadius: 5,
                  color: copied ? "var(--accent)" : "var(--text-dim)",
                  cursor: "pointer",
                  fontSize: 11, fontWeight: 400,
                  whiteSpace: "nowrap",
                  transition: "color var(--dur-fast) var(--ease-out-warm)",
                }}
                onMouseEnter={(e) => { if (!copied) e.currentTarget.style.color = "var(--accent)"; }}
                onMouseLeave={(e) => { if (!copied) e.currentTarget.style.color = "var(--text-dim)"; }}
              >
                {copied ? <Check size={11} strokeWidth={1.8} /> : <Copy size={11} strokeWidth={1.8} />}
                {copied ? t("messageView.copied") : t("messageView.copy")}
              </button>
            </Tooltip>
          </div>
          {(canFork || canNavigate) && (
            <div
              style={{
                display: "flex", gap: 3,
                opacity: (hovered || actionsActive || forking) ? 1 : 0,
                pointerEvents: (hovered || actionsActive || forking) ? "auto" : "none",
                transition: "opacity var(--dur-fast) var(--ease-out-warm)",
              }}
              onFocusCapture={() => setActionsActive(true)}
              onBlurCapture={() => setActionsActive(false)}
            >
              {canNavigate && (
                <Tooltip content={t("messageView.editFromHereTitle")}>
                  <button
                    onClick={() => { onNavigate!(prevAssistantEntryId!); onEditContent?.(content); }}
                    aria-label={t("messageView.editFromHereTitle")}
                    style={{
                      display: "flex", alignItems: "center", gap: 4,
                      padding: "3px 8px", height: 22,
                      background: "none", border: "none",
                      borderRadius: 5,
                      color: "var(--text-dim)",
                      cursor: "pointer",
                      fontSize: 11, fontWeight: 400,
                      whiteSpace: "nowrap",
                      transition: "color var(--dur-fast) var(--ease-out-warm)",
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; }}
                  >
                    <CornerUpLeft size={11} strokeWidth={1.8} />
                    {t("messageView.editFromHere")}
                  </button>
                </Tooltip>
              )}
              {canFork && (
                <Tooltip content={forking ? t("messageView.creatingSession") : t("messageView.newSessionTitle")}>
                  <button
                    onClick={() => { onFork!(entryId!); }}
                    disabled={forking}
                    aria-label={forking ? t("messageView.creatingSession") : t("messageView.newSessionTitle")}
                    style={{
                      display: "flex", alignItems: "center", gap: 4,
                      padding: "3px 8px", height: 22,
                      background: "none", border: "none",
                      borderRadius: 5,
                      color: forking ? "var(--accent)" : "var(--text-dim)",
                      cursor: forking ? "not-allowed" : "pointer",
                      fontSize: 11, fontWeight: 400,
                      whiteSpace: "nowrap",
                      transition: "color var(--dur-fast) var(--ease-out-warm)",
                    }}
                    onMouseEnter={(e) => { if (!forking) e.currentTarget.style.color = "var(--accent)"; }}
                    onMouseLeave={(e) => { if (!forking) e.currentTarget.style.color = "var(--text-dim)"; }}
                  >
                    <GitFork size={11} strokeWidth={1.8} />
                    {forking ? t("messageView.creating") : t("messageView.newSession")}
                  </button>
                </Tooltip>
              )}
            </div>
          )}
          {time && <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{time}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

function AssistantMessageView({
  message,
  isStreaming,
  toolResults,
  modelNames,
  cwd,
  onOpenFile,
  showTimestamp,
  prevTimestamp,
  sessionId,
  entryId,
  onForkHere,
  forking,
  thinkingDefaultExpanded,
  allowDistill,
  activityDisplayMode,
}: {
  message: AssistantMessage;
  isStreaming?: boolean;
  activityDisplayMode: ActivityDisplayMode;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  entryId?: string;
  onForkHere?: (entryId: string) => void;
  forking?: boolean;
  thinkingDefaultExpanded: boolean;
  allowDistill: boolean;
}) {
  const { t, locale } = useI18n();
  const time = showTimestamp ? formatTime(message.timestamp, locale) : null;
  const blockItems = (message.content ?? [])
    .map((block, originalIndex) => ({ block, originalIndex }))
    .filter(({ block }) => !isEmptyThinkingBlock(block, { isStreaming }));
  // Only block types BlockView draws get a wrapper: an empty wrapper would
  // still take a slot (and a gap) in the column below.
  const visibleBlockItems = blockItems.filter(({ block }) => (
    (block.type === "text" || block.type === "thinking" || block.type === "toolCall")
    && (activityDisplayMode !== "hidden"
      || block.type !== "toolCall"
      || Boolean(toolResults?.get((block as ToolCallContent).toolCallId)?.isError))
  ));
  const blocks = visibleBlockItems.map(({ block }) => block);
  // Only the last block of the live message is still growing; earlier blocks
  // became final the moment a successor appeared and must render (and flush)
  // as settled text, so live rendering (the streaming reveal, thinking auto-expand) applies to exactly one block.
  const activeStreamIndex = isStreaming && blockItems.length > 0 ? blockItems[blockItems.length - 1].originalIndex : -1;
  const [hovered, setHovered] = useState(false);
  const [actionsActive, setActionsActive] = useState(false);
  const { copied, copy: copyContent } = useCopyFeedback();
  const streamStartRef = useRef<number | null>(null);
  const [tps, setTps] = useState<number | null>(null);
  const blockItemsRef = useRef(blockItems);
  blockItemsRef.current = blockItems;

  // Streaming-based timing for thinking blocks
  const blockStartTimesRef = useRef<Map<number, number>>(new Map());
  const [streamingDurations, setStreamingDurations] = useState<Map<number, number>>(new Map());

  // Generation time for a settled message. The engine measures it
  // (`duration`: queue + prefill + decode) and that is what a thinking box
  // should report. The wall-clock gap from the previous message is the
  // fallback for an engine that reports no duration — it overstates, because
  // it also contains whatever ran between the two messages.
  const measuredRate = useMemo(
    () => messageTokenRate(message, isStreaming),
    [message, isStreaming],
  );
  // A rate is only worth showing once there is enough output for it to mean
  // throughput rather than latency (see MIN_RATE_OUTPUT_TOKENS).
  const shownRate = measuredRate && measuredRate.outputTokens >= MIN_RATE_OUTPUT_TOKENS ? measuredRate : null;
  const thinkingDurationFromFile = useMemo<number | undefined>(() => {
    if (typeof message.duration === "number" && message.duration > 0) {
      return Math.max(1, Math.round(message.duration / 1000));
    }
    if (!message.timestamp || !prevTimestamp) return undefined;
    const secs = Math.round((message.timestamp - prevTimestamp) / 1000);
    return secs > 0 ? secs : undefined;
  }, [message.duration, message.timestamp, prevTimestamp]);

  // Tool durations from the session file. `message.timestamp` is when the
  // request STARTED, so measuring from it charges the model's own generation
  // time to the first tool; `completedAt` is when the tools were actually
  // dispatched. Falling back to the start keeps older files rendering, even
  // though that number is an overstatement.
  const toolsStartedAt = message.completedAt ?? message.timestamp;
  const toolCallDurations = useMemo<Map<string, number>>(() => {
    const map = new Map<string, number>();
    if (!toolResults || !toolsStartedAt) return map;
    for (const [callId, result] of toolResults) {
      if (result.timestamp) {
        const secs = Math.round((result.timestamp - toolsStartedAt) / 1000);
        if (secs > 0) map.set(callId, secs);
      }
    }
    return map;
  }, [toolResults, toolsStartedAt]);

  // The copy control (the only consumer) is hidden while streaming — don't
  // re-join the growing text blocks on every token frame.
  const textContent = isStreaming
    ? ""
    : blocks
        .filter((b): b is TextContent => b.type === "text")
        .map((b) => b.text)
        .join("\n");

  // ── Distill ──
  // A message is distilled only if it FINISHED in this page session. A
  // freshly appended assistant message renders once before the reconcile
  // that assigns entry ids, so "first seen without an entryId, has one now"
  // is exactly the set of replies this reader watched arrive; history always
  // arrives with its id already attached and is left alone.
  const distill = useDistillChatSettings();
  const firstSeenEntryIdRef = useRef(entryId);
  const finalizedHere = firstSeenEntryIdRef.current === undefined && entryId !== undefined;
  const replyRequest = useMemo<DistillRequest | null>(() => {
    if (!allowDistill || !distill.supported || distill.replies === "off") return null;
    if (isStreaming === true || !finalizedHere) return null;
    if (sessionId === undefined || entryId === undefined) return null;
    if (textContent.length < REPLY_DISTILL_MIN_CHARS) return null;
    return {
      key: `${sessionId}:${entryId}:reply:${distill.replies}:${distill.plainLanguage ? "plain" : "normal"}`,
      sessionId,
      entryId,
      kind: "reply",
      text: textContent,
      verbosity: distill.replies,
      plain: distill.plainLanguage,
      final: true,
    };
  }, [allowDistill, distill.supported, distill.replies, distill.plainLanguage, isStreaming, finalizedHere, sessionId, entryId, textContent]);
  const replyState = useDistillState(replyRequest?.key ?? null);
  const [showFullReply, setShowFullReply] = useState(false);
  useEffect(() => {
    if (replyRequest !== null) requestDistill(replyRequest);
  }, [replyRequest]);
  const distillShown = replyState.text;
  const distilledReply = !showFullReply && distillShown !== "" && replyState.errorCode === null ? distillShown : null;
  // The thinking summary needs nothing per-block beyond this flag; sessionId,
  // entryId and the block index are already on their way down.
  const distillThinking = allowDistill && distill.supported && distill.thinking;
  const distillPlainLanguage = distill.plainLanguage;
  useEffect(() => {
    if (!isStreaming) {
      // Finalise any un-finished thinking block durations on stream end
      const now = new Date().getTime();
      setStreamingDurations((prev: Map<number, number>) => {
        const next = new Map(prev);
        for (const [idx, start] of blockStartTimesRef.current) {
          if (!next.has(idx)) next.set(idx, Math.round((now - start) / 1000));
        }
        return next;
      });
      streamStartRef.current = null;
      setTps(null);
      return;
    }
    const tick = () => {
      const items = blockItemsRef.current;
      const bs = items.map(({ block }) => block);
      const now = Date.now();

      // Record start time for each block the first time we see it
      items.forEach(({ originalIndex }) => {
        if (!blockStartTimesRef.current.has(originalIndex)) blockStartTimesRef.current.set(originalIndex, now);
      });

      // When a non-last block has a successor already started, finalise its duration
      setStreamingDurations((prev: Map<number, number>) => {
        let changed = false;
        const next = new Map(prev);
        for (let i = 0; i < items.length - 1; i++) {
          const originalIndex = items[i].originalIndex;
          const nextOriginalIndex = items[i + 1].originalIndex;
          if (!next.has(originalIndex) && blockStartTimesRef.current.has(originalIndex)) {
            const start = blockStartTimesRef.current.get(originalIndex)!;
            const nextStart = blockStartTimesRef.current.get(nextOriginalIndex) ?? now;
            next.set(originalIndex, Math.round((nextStart - start) / 1000));
            changed = true;
          }
        }
        return changed ? next : prev;
      });

      let chars = 0;
      for (const b of bs) {
        if (b.type === "text") chars += (b as TextContent).text?.length ?? 0;
        else if (b.type === "thinking") chars += (b as ThinkingContent).thinking?.length ?? 0;
      }
      if (chars === 0) return;
      if (streamStartRef.current === null) streamStartRef.current = now;
      // Rounded to the displayed precision before it hits state: the raw float
      // changes on essentially every tick, forcing a re-render of the live
      // message (and its markdown block) 3.3×/s independently of token arrival.
      const rate = estimateTokensPerSecond(chars, now - streamStartRef.current);
      if (rate !== null) {
        const next = Math.round(rate * 10) / 10;
        setTps((prev) => (prev === next ? prev : next));
      }
    };
    const id = setInterval(tick, 300);
    return () => clearInterval(id);
  }, [isStreaming]);

  if (blocks.length === 0) return null;

  // The --live bar is an unboxed-text affordance: boxed blocks (tool calls,
  // thinking) carry their own borders, and the full-height accent bar would
  // paint over their left edge while a tool is running.
  const isLiveText = isStreaming && !blocks.some((b) => b.type === "toolCall" || (b.type === "thinking" && !b.narration));

  // Where the distilled body renders: in place of the FIRST text block, so
  // it keeps the reply's position among the thinking and tool blocks.
  const distilledTextIndex = distilledReply === null
    ? -1
    : visibleBlockItems.find((item) => item.block.type === "text")?.originalIndex ?? -1;

  return (
    <div
      className={`chat-message collapse-scope${isLiveText ? " chat-message--live" : ""}`}
      style={{ marginBottom: 18 }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {/* Model label */}
      <div
        style={{
          fontSize: 11,
          color: "var(--text-dim)",
          marginBottom: 4,
          display: "flex",
          alignItems: "center",
          gap: 6,
        }}
      >
        {message.provider && (
          <span>{formatModelDisplayName(message.model, modelNames?.[`${message.provider}:${message.model}`] ?? modelNames?.[message.model])}</span>
        )}
        {isStreaming && (() => {
          let chars = 0;
          for (const b of blocks) {
            if (b.type === "text") chars += (b as TextContent).text?.length ?? 0;
            else if (b.type === "thinking") chars += (b as ThinkingContent).thinking?.length ?? 0;
          }
          // The provider's own output count the moment it reports one; the
          // char heuristic only until then. Both are labelled for what they
          // are — the estimate is understated for CJK and dense code, and its
          // rate is a cumulative average that every pause drags down.
          const measured = shownRate;
          const tokens = measured?.outputTokens ?? estimateTokensFromChars(chars);
          const rate = measured?.tokensPerSecond ?? tps;
          const exact = measured !== null;
          if (tokens <= 0) return null;
          return (
            <span
              style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text)" }}
              title={exact ? t("messageView.measuredTokens") : t("messageView.estimatedTokens")}
            >
              <span style={{ display: "flex", alignItems: "center", gap: 2, fontSize: 11, fontWeight: 400 }}>
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="5" y1="1.5" x2="5" y2="8.5" /><polyline points="2 6 5 8.5 8 6" />
                </svg>
                {exact ? tokens : `~${tokens}`}
              </span>
              {rate !== null && (() => {
                // Speed tiers use the semantic status tokens as TEXT color
                // (theme-adaptive, AA-verified) over a subtle tint — the
                // old hardcoded palette failed AA for white-on-fill.
                const tone = `var(--status-${tokenRateTier(rate)})`;
                return (
                  <span style={{ marginLeft: 6, padding: "1px 6px", borderRadius: 4, background: `color-mix(in srgb, ${tone} 14%, var(--bg-panel))`, color: tone, fontSize: 11, fontWeight: 400 }}>
                    {t(exact ? "messageView.tokensPerSecond" : "messageView.tokensPerSecondEstimate", { tps: rate.toFixed(1) })}
                  </span>
                );
              })()}
            </span>
          );
        })()}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {/* Each block wrapper names the block by its index in the message's
              content, so a scrolled-up reader's anchor (lib/transcript-anchor)
              survives the streaming bubble becoming a committed row. */}
          {visibleBlockItems.map(({ block, originalIndex }) => {
          // The distilled body stands in for the reply text only: thinking
          // and tool activity are not a reply and keep rendering as they do
          // today. Later text blocks fold into the one distilled view.
          if (distilledReply !== null && block.type === "text") {
            return originalIndex === distilledTextIndex
              ? (
                <div key={`${entryId ?? "stream"}-distilled`} data-block-index={originalIndex}>
                  <DistilledReply text={distilledReply} cwd={cwd} onOpenFile={onOpenFile} />
                </div>
              )
              : null;
          }
          return (
            <div key={`${entryId ?? "stream"}-${originalIndex}`} data-block-index={originalIndex}>
              <BlockView block={block} toolResults={toolResults} isStreaming={isStreaming} isActiveStreamBlock={originalIndex === activeStreamIndex} streamingDuration={streamingDurations.get(originalIndex) ?? (block.type === "thinking" ? thinkingDurationFromFile : undefined)} toolCallDurations={toolCallDurations} cwd={cwd} onOpenFile={onOpenFile} sessionId={sessionId} entryId={entryId} blockIndex={originalIndex} thinkingDefaultExpanded={thinkingDefaultExpanded} activityDisplayMode={activityDisplayMode} distillThinking={distillThinking} distillPlainLanguage={distillPlainLanguage} />
            </div>
          );
        })}
      </div>

      <div style={{
        display: "flex", alignItems: "center", gap: 8, marginTop: 4,
      }}>
        {replyRequest !== null && (
          <ReplyDistillFooter
            state={replyState}
            distillKey={replyRequest.key}
            showFull={showFullReply}
            onToggle={() => setShowFullReply((prev) => !prev)}
          />
        )}
        {message.usage && !isStreaming && (
          <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
            {formatUsage(message.usage, t, locale)}
          </div>
        )}
        {shownRate !== null && !isStreaming && (
          // Measured, not estimated: the provider's own output count over the
          // request's own duration — the same arithmetic the engine reports.
          <Tooltip content={formatRateDetail(shownRate, t, locale)}>
            <span style={{ fontSize: 11, color: `var(--status-${tokenRateTier(shownRate.tokensPerSecond)})`, whiteSpace: "nowrap" }}>
              {t("messageView.tokensPerSecond", { tps: shownRate.tokensPerSecond.toFixed(1) })}
            </span>
          </Tooltip>
        )}
        {textContent && !isStreaming && (
          <Tooltip content={t("messageView.copyMessage")}>
            <button
              className="touch-reveal"
              onClick={() => copyContent(textContent)}
              aria-label={t("messageView.copyMessage")}
              style={{
                display: "flex", alignItems: "center", gap: 4,
                padding: "3px 8px", height: 22,
                background: "none", border: "none",
                borderRadius: 5,
                color: copied ? "var(--accent)" : "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11, fontWeight: 400,
                whiteSpace: "nowrap",
                opacity: (hovered || actionsActive) ? 1 : 0,
                pointerEvents: (hovered || actionsActive) ? "auto" : "none",
                transition: "opacity var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
              }}
              onFocus={() => setActionsActive(true)}
              onBlur={() => setActionsActive(false)}
              onMouseEnter={(e) => { if (!copied) e.currentTarget.style.color = "var(--accent)"; }}
              onMouseLeave={(e) => { if (!copied) e.currentTarget.style.color = "var(--text-dim)"; }}
            >
              {copied ? <Check size={11} strokeWidth={1.8} /> : <Copy size={11} strokeWidth={1.8} />}
              {copied ? t("messageView.copied") : t("messageView.copy")}
            </button>
          </Tooltip>
        )}
        {textContent && !isStreaming && entryId && onForkHere && (
          <Tooltip content={forking ? t("fork.forking") : t("fork.fromHereTitle")}>
            <button
              className="touch-reveal"
              onClick={() => onForkHere(entryId)}
              disabled={forking}
              aria-label={forking ? t("fork.forking") : t("fork.fromHere")}
              style={{
                display: "flex", alignItems: "center", gap: 4,
                padding: "3px 8px", height: 22,
                background: "none", border: "none",
                borderRadius: 5,
                color: forking ? "var(--accent)" : "var(--text-dim)",
                cursor: forking ? "not-allowed" : "pointer",
                fontSize: 11, fontWeight: 400,
                whiteSpace: "nowrap",
                opacity: (hovered || actionsActive || forking) ? 1 : 0,
                pointerEvents: (hovered || actionsActive || forking) ? "auto" : "none",
                transition: "opacity var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
              }}
              onFocus={() => setActionsActive(true)}
              onBlur={() => setActionsActive(false)}
              onMouseEnter={(e) => { if (!forking) e.currentTarget.style.color = "var(--accent)"; }}
              onMouseLeave={(e) => { if (!forking) e.currentTarget.style.color = "var(--text-dim)"; }}
            >
              <GitFork size={11} strokeWidth={1.8} />
              <span className="fork-here-label">{forking ? t("fork.forking") : t("fork.fromHere")}</span>
            </button>
          </Tooltip>
        )}
        {time && !isStreaming && (
          <span style={{ fontSize: 10, color: "var(--text-dim)", marginLeft: "auto" }}>{time}</span>
        )}
      </div>
    </div>
  );
}

// Narration (omp 18.12+): prose the model wrote to the user between tool calls
// that the provider returned as thinking. It reads as the answer it is. The text
// block is rebuilt only when the text changes, so TextBlock's memo still holds.
const NarrationBlock = memo(function NarrationBlock({ block, isStreaming, isActiveStreamBlock, cwd, onOpenFile }: { block: ThinkingContent; isStreaming?: boolean; isActiveStreamBlock?: boolean; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  const text = useMemo<TextContent>(() => ({ type: "text", text: block.thinking }), [block.thinking]);
  return <TextBlock block={text} isStreaming={isStreaming} isActiveStreamBlock={isActiveStreamBlock} cwd={cwd} onOpenFile={onOpenFile} />;
});

function BlockView({ block, toolResults, isStreaming, isActiveStreamBlock, streamingDuration, toolCallDurations, cwd, onOpenFile, sessionId, entryId, blockIndex, thinkingDefaultExpanded, activityDisplayMode, distillThinking, distillPlainLanguage }: { block: AssistantContentBlock; toolResults?: Map<string, ToolResultMessage>; isStreaming?: boolean; isActiveStreamBlock?: boolean; streamingDuration?: number; toolCallDurations?: Map<string, number>; cwd?: string; onOpenFile?: (filePath: string) => void; sessionId?: string; entryId?: string; blockIndex: number; thinkingDefaultExpanded: boolean; activityDisplayMode: ActivityDisplayMode; distillThinking: boolean; distillPlainLanguage: boolean }) {
  if (block.type === "text") {
    return <TextBlock block={block as TextContent} isStreaming={isStreaming} isActiveStreamBlock={isActiveStreamBlock} cwd={cwd} onOpenFile={onOpenFile} />;
  }
  if (block.type === "thinking" && block.narration === true && !block.deferred) {
    return <NarrationBlock block={block} isStreaming={isStreaming} isActiveStreamBlock={isActiveStreamBlock} cwd={cwd} onOpenFile={onOpenFile} />;
  }
  if (block.type === "thinking") {
    return <ThinkingBlock block={block as ThinkingContent} duration={streamingDuration} sessionId={sessionId} entryId={entryId} blockIndex={blockIndex} defaultExpanded={thinkingDefaultExpanded} isStreaming={isStreaming} isActiveStreamBlock={isActiveStreamBlock} distillThinking={distillThinking} distillPlainLanguage={distillPlainLanguage} />;
  }
  if (block.type === "toolCall") {
    const tc = block as ToolCallContent;
    const result = toolResults?.get(tc.toolCallId);
    const duration = toolCallDurations?.get(tc.toolCallId);
    return <ToolCallBlock block={tc} result={result} duration={duration} isStreaming={isStreaming} isActiveStreamBlock={isActiveStreamBlock} activityDisplayMode={activityDisplayMode} sessionId={sessionId} blockIndex={blockIndex} />;
  }
  return null;
}

// Every message_update frame delivers freshly parsed block objects, so the
// block memos below compare content (text/thinking strings, tool call ids)
// instead of object identity: finished blocks of the streaming message then
// skip their ReactMarkdown re-parse and only the actively growing block
// re-renders per frame.
const TextBlock = memo(function TextBlock({ block, isStreaming, isActiveStreamBlock, cwd, onOpenFile }: { block: TextContent; isStreaming?: boolean; isActiveStreamBlock?: boolean; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  return <StreamingMarkdown text={block.text} streaming={isStreaming === true && isActiveStreamBlock === true} plain={false} />;
}, (prev, next) => (
  prev.block.text === next.block.text
  && prev.isStreaming === next.isStreaming
  && prev.isActiveStreamBlock === next.isActiveStreamBlock
  && prev.cwd === next.cwd
  && prev.onOpenFile === next.onOpenFile
));

/**
 * The distilled body that stands in for a finished reply — the full
 * distilled text renders at once. Presentational only: AssistantMessageView
 * decides whether to render it at all, based on whether the distillation
 * has produced any text yet.
 */
function DistilledReply({ text, cwd, onOpenFile }: { text: string; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  return (
    <div className="distill-reply" data-testid="distilled-reply">
      <SafeMarkdownBody cwd={cwd} onOpenFile={onOpenFile}>{text}</SafeMarkdownBody>
    </div>
  );
}

/**
 * The distilled reply's one quiet row: switch between the two versions, and
 * — only when a distillation actually failed — say so once, with a retry.
 * `unsupported` says nothing at all: the feature is dormant, not broken.
 */
function ReplyDistillFooter({ state, distillKey, showFull, onToggle }: { state: DistillState; distillKey: string; showFull: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  const failed = state.errorCode !== null && state.errorCode !== "unsupported";
  const rowStyle = { display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-dim)" } as const;
  const buttonStyle = {
    padding: "2px 6px", background: "none", border: "none", borderRadius: 4,
    color: "var(--text-dim)", cursor: "pointer", fontSize: 11, fontWeight: 400, whiteSpace: "nowrap",
  } as const;
  if (failed) {
    return (
      <div style={rowStyle}>
        <span>{t("distill.failed")}</span>
        <button type="button" className="ui-focus-ring" style={buttonStyle} onClick={() => retryDistill(distillKey)}>
          {t("distill.retry")}
        </button>
      </div>
    );
  }
  if (state.text === "") {
    return state.status === "running"
      ? <div style={rowStyle}><span className="distill-summary-wait">{t("distill.distilling")}</span></div>
      : null;
  }
  return (
    <div style={rowStyle}>
      <button
        type="button"
        className="ui-focus-ring"
        data-testid="distill-toggle"
        style={buttonStyle}
        onClick={onToggle}
        title={state.model === null ? undefined : t("distill.byModel", { model: state.model })}
      >
        {showFull ? t("distill.showDistilled") : t("distill.showFull")}
      </button>
    </div>
  );
}

/**
 * Motion state for a collapsible box (tool call / thinking): `animating` is
 * true from the moment the user toggles until the panel's height/max-width
 * transition ends, so `will-change` (the --motion modifier) exists only while
 * the resize is in flight. The timeout is a safety net for engines whose
 * panel transition never fires.
 */
function useCollapseMotion() {
  const [animating, setAnimating] = useState(false);
  useEffect(() => {
    if (!animating) return;
    const id = window.setTimeout(() => setAnimating(false), 600);
    return () => window.clearTimeout(id);
  }, [animating]);
  const beginToggle = useCallback(() => setAnimating(true), []);
  const onPanelTransitionEnd = useCallback((e: TransitionEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.propertyName === "height" || e.propertyName === "max-width") setAnimating(false);
  }, []);
  return { animating, beginToggle, onPanelTransitionEnd };
}

/**
 * The one-line summary a collapsed thinking box carries when Distill is on.
 *
 * Three sources, in priority order, all optional and all failure-tolerant:
 * the settled block's own summary (server-cached, so a re-read is free), the
 * live one written while the block was still growing, and nothing at all.
 * A block whose summary never arrives renders exactly as it does today.
 *
 * While the reasoning streams AND the box is collapsed, a new running summary
 * is asked for once the block has grown THINKING_DISTILL_GROWTH_CHARS since
 * the last request and at least THINKING_DISTILL_INTERVAL_MS has passed —
 * there is nothing to show a running summary for while the box is open, so
 * nothing is asked for then either. The FINAL summary is asked for once the
 * block settles regardless of whether it happens to be expanded right then,
 * so it is already there — or already in flight — the moment the reader
 * later collapses it; settled HISTORY blocks still wait until actually
 * scrolled to, so opening a long session distills nothing up front.
 */
function useThinkingSummary({ distillOn, collapsed, plain, sessionId, entryId, blockIndex, thinking, deferred, detailRef, isStreaming, isActiveStreamBlock }: {
  /** Distill is on AND this instance can serve it. Gates BOTH keys — with
   *  it off, nothing is ever asked for. */
  distillOn: boolean;
  /** Whether the box is closed right now. Gates ONLY the live (streaming)
   *  key: the final (settled) request is asked regardless, so it is ready
   *  the moment the reader collapses the block later — see
   *  thinkingSummaryKeys in hooks/useDistill.ts. */
  collapsed: boolean;
  plain: boolean;
  sessionId?: string;
  entryId?: string;
  blockIndex: number;
  thinking: string;
  deferred: boolean;
  /** Where a deferred block's text lives (null when it cannot be asked for). */
  detailRef: LazyDetailRef | null;
  isStreaming: boolean;
  isActiveStreamBlock: boolean;
}): { text: string; working: boolean; ref: (node: HTMLElement | null) => void } {
  const { liveKey, finalKey } = thinkingSummaryKeys({ distillOn, collapsed, plain, sessionId, entryId, blockIndex });
  const liveState = useDistillState(liveKey);
  const finalState = useDistillState(finalKey);

  const latestRef = useRef(thinking);
  latestRef.current = thinking;
  const askedLenRef = useRef(0);
  const askedAtRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const growing = liveKey !== null && sessionId !== undefined && isStreaming && isActiveStreamBlock;
  useEffect(() => {
    // No cleanup on text change: a pending timer must survive the next token
    // batch, or a fast stream would clear it before it ever fires.
    if (!growing || liveKey === null || sessionId === undefined) return;
    if (timerRef.current !== null) return;
    if (latestRef.current.length - askedLenRef.current < THINKING_DISTILL_GROWTH_CHARS) return;
    const wait = Math.max(0, THINKING_DISTILL_INTERVAL_MS - (Date.now() - askedAtRef.current));
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      const text = latestRef.current;
      askedLenRef.current = text.length;
      askedAtRef.current = Date.now();
      requestDistill({ key: liveKey, sessionId, blockIndex, kind: "thinking", text, plain, final: false });
    }, wait);
  }, [growing, liveKey, sessionId, blockIndex, thinking, plain]);
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const [attach, onScreen] = useOnScreen(finalKey !== null && !isStreaming);
  const summaryDone = finalState.text !== "";
  useEffect(() => {
    if (!onScreen || finalKey === null || sessionId === undefined || entryId === undefined || summaryDone) return;
    if (!deferred) {
      if (thinking !== "") requestDistill({ key: finalKey, sessionId, entryId, blockIndex, kind: "thinking", text: thinking, plain, final: true });
      return;
    }
    // Deferred history keeps the reasoning behind the detail route. Its first page is what gets summarized, and
    // it is handed straight to the summarizer: the collapsed box keeps none of it.
    if (detailRef === null) return;
    const controller = new AbortController();
    fetchLazyPage(detailRef, 0, controller.signal)
      .then((page) => {
        if (page.text !== "") requestDistill({ key: finalKey, sessionId, entryId, blockIndex, kind: "thinking", text: page.text, plain, final: true });
      })
      .catch(() => { /* unreadable history: no summary, the box is unchanged */ });
    return () => controller.abort();
  }, [onScreen, finalKey, sessionId, entryId, blockIndex, deferred, detailRef, thinking, plain, summaryDone]);

  const text = useMemo(() => {
    if (finalState.text !== "") return finalState.text;
    // The live summary stands in until the settled one lands, but only when
    // it was written about a PREFIX of this block: keys are per session and
    // block index, so a later turn's live summary must not leak backwards.
    if (liveState.text !== "" && liveState.source !== "" && thinking.startsWith(liveState.source)) return liveState.text;
    return "";
  }, [finalState.text, liveState.text, liveState.source, thinking]);

  return {
    text,
    working: text === "" && (finalState.status === "running" || liveState.status === "running"),
    ref: attach,
  };
}

const ThinkingBlock = memo(function ThinkingBlock({ block, duration, sessionId, entryId, blockIndex, defaultExpanded, isStreaming, isActiveStreamBlock, distillThinking, distillPlainLanguage }: {
  block: ThinkingContent;
  duration?: number;
  sessionId?: string;
  entryId?: string;
  blockIndex: number;
  /** The Interface & Behavior preference. Only the initial state: a block the
   * user has opened or closed keeps that choice, so flipping the preference
   * moves every untouched block without reopening ones they dismissed. */
  defaultExpanded: boolean;
  isStreaming?: boolean;
  isActiveStreamBlock?: boolean;
  /** Distill is on AND this instance can serve it: summarize while collapsed. */
  distillThinking: boolean;
  /** Everyday language instead of developer shorthand; see
   *  lib/distill-preferences.ts's `plainLanguage`. */
  distillPlainLanguage: boolean;
}) {
  const { t } = useI18n();
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const expanded = userExpanded ?? (defaultExpanded || (isStreaming === true && isActiveStreamBlock === true));
  const { animating, beginToggle, onPanelTransitionEnd } = useCollapseMotion();
  // History loads strip thinking text (session-reader deferThinking, or the stub of an oversized block) and
  // leave it behind the detail route. The panel exists only while the box is open, so the text is fetched when
  // it opens and dropped when it closes (LazyDetailText); the collapsed box holds none of it.
  const detailEntry = block.lazyEntry ?? entryId;
  const detailRef = useMemo<LazyDetailRef | null>(
    () => (block.deferred === true && sessionId && detailEntry ? { sessionId, entryId: detailEntry, kind: "thinking", blockIndex } : null),
    [block.deferred, sessionId, detailEntry, blockIndex],
  );
  const unavailable = block.deferred === true && detailRef === null;
  const summary = useThinkingSummary({
    distillOn: distillThinking,
    collapsed: !expanded,
    plain: distillPlainLanguage,
    sessionId,
    entryId,
    blockIndex,
    thinking: block.thinking ?? "",
    deferred: block.deferred === true,
    detailRef,
    isStreaming: isStreaming === true,
    isActiveStreamBlock: isActiveStreamBlock === true,
  });

  // A box the reader is inside does not close under them. Auto-expansion ends
  // when the next block starts streaming (this instance) or when the
  // committed row replaces the streaming bubble (a fresh instance that never
  // saw the stream). Either way, if the reader pin says the container's top
  // edge is inside THIS block — and the anchored box was taller than a bare
  // header, i.e. open — the box is latched open as if they had opened it;
  // a click still closes it. Layout effect: the re-render lands before paint.
  const viewport = useContext(TranscriptViewportContext);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const autoExpanded = isStreaming === true && isActiveStreamBlock === true;
  useLayoutEffect(() => {
    if (autoExpanded || userExpanded !== null || defaultExpanded) return;
    if (!viewport || viewport.followingRef.current) return;
    const turn = rootRef.current?.closest<HTMLElement>("[data-turn-index]");
    const turnIndex = turn ? Number(turn.dataset.turnIndex) : NaN;
    if (!anchorIsInsideOpenBlock(viewport.anchorRef.current, turnIndex, blockIndex, THINKING_HEADER_MAX_PX)) return;
    setUserExpanded(true);
  }, [autoExpanded, userExpanded, defaultExpanded, viewport, blockIndex]);
  const attachSeen = summary.ref;
  const attachRoot = useCallback((node: HTMLDivElement | null) => {
    rootRef.current = node;
    attachSeen(node);
  }, [attachSeen]);

  const handleOpenChange = (nextOpen: boolean) => {
    beginToggle();
    setUserExpanded(nextOpen);
  };

  return (
    <div
      ref={attachRoot}
      className="collapse-box chat-block-in"
      data-expanded={expanded ? "" : undefined}
      data-streaming={isStreaming === true && isActiveStreamBlock === true ? "" : undefined}
      style={{
        border: "1px solid var(--border)",
        borderRadius: 6,
        overflow: "hidden",
        fontSize: 13,
      }}
    >
      <Collapsible
        open={expanded}
        onOpenChange={handleOpenChange}
      >
        <CollapsibleTrigger
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            width: "100%",
            padding: "6px 10px",
            background: "var(--bg-panel)",
            border: "none",
            color: "var(--text-muted)",
            cursor: "pointer",
            fontSize: 12,
            fontWeight: 400,
            textAlign: "left",
          }}
        >
          <Brain size={11} strokeWidth={1.8} style={{ flexShrink: 0 }} />
          <span>{t("messageView.thinking")}</span>
          {duration !== undefined && (
            <span style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}>{t("messageView.durationSeconds", { seconds: duration })}</span>
          )}
          <ChevronRight
            size={10}
            strokeWidth={1.6}
            style={{
              flexShrink: 0,
              marginLeft: duration === undefined ? "auto" : 4,
              transform: expanded ? "rotate(90deg)" : "none",
              transition: "transform var(--dur-fast) var(--ease-out-warm)",
            }}
          />
        </CollapsibleTrigger>
        {!expanded && (summary.text !== "" || summary.working) && (
          <div className="distill-summary" data-testid="thinking-summary" title={summary.text === "" ? undefined : summary.text}>
            {summary.text === ""
              ? <span className="distill-summary-wait">{t("distill.summarizing")}</span>
              : <span key={summary.text} className="distill-summary-line">{summary.text}</span>}
          </div>
        )}
        <CollapsiblePanel
          className={`collapse-box-panel${animating ? " collapse-box-panel--motion" : ""}`}
          onTransitionEnd={onPanelTransitionEnd}
        >
          <div
            className="collapse-box-inner"
            style={{
              padding: "8px 10px",
              color: unavailable ? "var(--status-error)" : "var(--text-muted)",
              fontSize: 12,
              lineHeight: 1.6,
              whiteSpace: "pre-wrap",
              background: "var(--bg-panel)",
              borderTop: "1px solid var(--border)",
            }}
          >
            {block.deferred
              ? (detailRef
                ? <LazyDetailText detailRef={detailRef} bodyStyle={{ maxHeight: "none" }} />
                : t("messageView.thinkingUnavailable"))
              : <StreamingMarkdown text={block.thinking ?? ""} streaming={isStreaming === true && expanded} plain={true} />}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}, (prev, next) => (
  prev.block.thinking === next.block.thinking
  && prev.block.deferred === next.block.deferred
  && prev.block.lazyEntry === next.block.lazyEntry
  && prev.block.lazyChars === next.block.lazyChars
  && prev.duration === next.duration
  && prev.sessionId === next.sessionId
  && prev.entryId === next.entryId
  && prev.blockIndex === next.blockIndex
  && prev.defaultExpanded === next.defaultExpanded
  && prev.isStreaming === next.isStreaming
  && prev.isActiveStreamBlock === next.isActiveStreamBlock
  && prev.distillThinking === next.distillThinking
  && prev.distillPlainLanguage === next.distillPlainLanguage
));


const ToolCallBlock = memo(function ToolCallBlock({ block, result, duration, isStreaming, isActiveStreamBlock, activityDisplayMode = "compact", sessionId, blockIndex }: { block: ToolCallContent; result?: ToolResultMessage; duration?: number; isStreaming?: boolean; isActiveStreamBlock?: boolean; activityDisplayMode?: ActivityDisplayMode; sessionId?: string; blockIndex?: number }) {
  const { t } = useI18n();
  const rawError = result?.isError ?? false;
  // HomeLabber answers a call that needs Nitin's Face ID with a request that is
  // still waiting, which the MCP layer flags as an error. It is not one: an
  // approval card draws its own state (waiting, approved, done, denied, …)
  // instead of the red error look, and is never auto-expanded as a failure.
  const approval = useApprovalCard(block, result);
  const tone = approval ? approvalTone(approval.phase) : (rawError ? "error" : "success");
  const isError = approval ? false : rawError;
  const hidden = activityDisplayMode === "hidden" && !rawError;
  const [expanded, setExpanded] = useState(activityDisplayMode === "full" || isError);
  useEffect(() => {
    if (activityDisplayMode === "full" || isError) setExpanded(true);
    else if (activityDisplayMode === "compact") setExpanded(false);
  }, [activityDisplayMode, isError]);
  const { animating, beginToggle, onPanelTransitionEnd } = useCollapseMotion();
  // The model's own `ask`, however it reached the tool: `ask`, or `write xd://ask` (omp 18.19+) with the ask's
  // arguments in the write's JSON `content`. Null for every other call.
  const askInput = useMemo(() => askCallInput(block.toolName, block.input), [block.toolName, block.input]);
  const inputJson = useMemo(() => JSON.stringify(askInput ?? block.input, null, 2) ?? "", [askInput, block.input]);
  const displayedJson = inputJson;
  // omp 19.1 runs Cody's host tools, MCP tools and the other rarely-used tools as commands in `bash`
  // (`open_url -j '{…}'`): the card names the tool and previews its arguments. Null for every other call.
  const toolCommand = useMemo(() => toolCommandCall(block.toolName, block.input, result?.details), [block.toolName, block.input, result?.details]);
  const shownToolName = askInput ? "ask" : toolCommand?.tool ?? block.toolName;
  const displayedPreview = toolCommand ? toolCommand.rest.slice(0, 120) : getToolPreview(block, askInput);
  const isEditTool = isEditToolName(block.toolName);
  const resultDiff = result && !result.isError ? getResultDiff(result) : null;
  // A settled `ask` shows its answers as rows instead of the raw HTML form /
  // question JSON plus omp's JSON-ish result text; an error or cancelled ask
  // keeps the plain args + result text.
  const askAnswered = askInput !== null && !!result && !result.isError
    && askAnswersFromDetails(result.details).rows.length > 0;
  const activityStatus = getStructuredActivityStatus(result);
  const editRejection = activityStatus === "error" ? getEditRejectionReason(result) : null;

  // Result display. An oversized text block arrives as a stub (lib/lazy-blocks.ts): its preview is drawn by the
  // LazyStub of PairedResult, which asks the detail route for the rest only when the reader opens it.
  const resultBlocks = result && Array.isArray(result.content) ? result.content : [];
  const lazyResultParts = resultBlocks.flatMap((b, index) => (b.type === "text" && lazyBlockChars(b) > 0
    ? [{
        key: index,
        chars: lazyBlockChars(b),
        preview: b.text,
        detailRef: sessionId && b.lazyEntry ? { sessionId, entryId: b.lazyEntry, kind: "result" as const, blockIndex: index } : null,
      }]
    : []));
  const resultText = result
    ? (typeof result.content === "string"
        ? result.content
        : resultBlocks
            .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string" && lazyBlockChars(b) === 0)
            .map((b) => b.text)
            .join("\n"))
    : null;
  const resultIsEmpty = resultText === null ? false : lazyResultParts.length === 0 && (resultText.trim() === "(no output)" || resultText.trim() === "");
  // Oversized arguments (a `write` of a huge file): the JSON above shows each one's preview; the rest is opened
  // per field, never fetched for a collapsed card.
  const lazyArgs = Object.entries(block.lazyInput ?? {});
  // Tool-result images (preview_screenshot and friends) render as
  // always-visible thumbnails, not behind the collapse — a screenshot the
  // agent took of its work is the point of the tool call.
  const resultImages = result && Array.isArray(result.content)
    ? result.content.filter((b): b is ImageContent => b.type === "image")
    : [];

  if (hidden) return null;
  return (
    <div
      className="collapse-box chat-block-in"
      data-expanded={expanded ? "" : undefined}
      style={{
        borderRadius: 7,
        overflow: "hidden",
        fontSize: 12,
        border: TONE_FRAME[tone].border,
        background: TONE_FRAME[tone].background,
      }}
    >
      <Collapsible
        open={expanded}
        onOpenChange={(next) => { beginToggle(); setExpanded(next); }}
      >
        {/* ── Tool call header ── */}
        <CollapsibleTrigger
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            width: "100%",
            padding: "6px 10px",
            background: "none",
            border: "none",
            color: "var(--text-muted)",
            cursor: "pointer",
            fontSize: 12,
            fontWeight: 400,
            textAlign: "left",
            minWidth: 0,
          }}
        >
          <span style={{ color: TONE_COLOR[tone], fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: 11, flexShrink: 0 }}>
            {shownToolName}
          </span>
          <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, maxWidth: "64ch", marginRight: "auto" }}>
            {displayedPreview}
          </span>
          {approval ? <ApprovalChip phase={approval.phase} /> : activityStatus && <span style={{ color: activityStatus === "error" ? "var(--status-error)" : "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 11, flexShrink: 0 }}>{editRejection ? `${activityStatus} · ${editRejection}` : activityStatus}</span>}
          {duration !== undefined && (
            <span style={{ fontSize: 11, color: "var(--text-dim)", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>{t("messageView.durationSeconds", { seconds: duration })}</span>
          )}
          <ChevronRight
            size={10}
            strokeWidth={1.6}
            style={{
              flexShrink: 0,
              transform: expanded ? "rotate(90deg)" : "none",
              transition: "transform var(--dur-fast) var(--ease-out-warm)",
            }}
          />
        </CollapsibleTrigger>
        {approval?.role === "request" && <ApprovalStatusRow card={approval} />}
        {/* The last lines a running call prints; outside the collapsible panel so
            it shows while the card is collapsed. Renders nothing for a settled call. */}
        <LiveToolTail toolCallId={block.toolCallId} toolName={shownToolName} />

        {/* ── Expanded content (input args + paired result), mounted by the
            panel and width-pinned by .collapse-box-inner so the grow
            animation never re-wraps text ── */}
        <CollapsiblePanel
          className={`collapse-box-panel${animating ? " collapse-box-panel--motion" : ""}`}
          onTransitionEnd={onPanelTransitionEnd}
        >
          <div className="collapse-box-inner">
            {!isEditTool && !askAnswered && (
              <pre
                style={{
                  margin: 0,
                  padding: "8px 10px",
                  color: "var(--text-muted)",
                  fontSize: 12,
                  lineHeight: 1.5,
                  overflow: "auto",
                  overscrollBehavior: "contain",
                  backgroundColor: "var(--bg-subtle)",
                  borderTop: TONE_FRAME[tone].rule,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-all",
                }}
              >
                {displayedJson}
              </pre>
            )}
            {!isEditTool && !askAnswered && lazyArgs.map(([pointer, chars]) => (
              <div key={pointer} style={{ borderTop: TONE_FRAME[tone].rule, backgroundColor: "var(--bg-subtle)" }}>
                <LazyStub
                  detailRef={sessionId && block.lazyEntry && blockIndex !== undefined ? { sessionId, entryId: block.lazyEntry, kind: "arg", blockIndex, pointer } : null}
                  chars={chars}
                  field={decodePointer(pointer)?.join(".") ?? pointer}
                  bodyStyle={{ padding: "8px 10px", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5, wordBreak: "break-all" }}
                  mono
                />
              </div>
            ))}
            {result && (
              resultDiff ? (
                <PairedDiffResult
                  diff={resultDiff}
                />
              ) : (
                <>
                  {askAnswered ? (
                    <AskResultPanel details={result.details} input={askInput} />
                  ) : (
                    <>
                      <TaskResultPanel details={result.details} />
                      {/* A picture-only result (a screenshot) has nothing to say in text: no "(no output)" above it. */}
                      {!(resultIsEmpty && resultImages.length > 0) && (
                        <PairedResult
                          text={resultText ?? ""}
                          isEmpty={resultIsEmpty}
                          isError={isError}
                          lazy={lazyResultParts}
                        />
                      )}
                    </>
                  )}
                </>
              )
            )}
          </div>
        </CollapsiblePanel>
      </Collapsible>
      {(expanded || isError) && resultImages.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "8px 10px", borderTop: "1px solid color-mix(in srgb, var(--status-success) 20%, transparent)" }}>
          {resultImages.map((img, i) => {
            const src = imageSource(img);
            return src ? (
              <ClickableImage
                key={i}
                src={src}
                alt=""
                style={{ maxWidth: "min(440px, 100%)", maxHeight: 260, borderRadius: 6, objectFit: "contain", display: "block", border: "1px solid var(--border)", background: "#fff" }}
              />
            ) : null;
          })}
        </div>
      )}
    </div>
  );
}, (prev, next) => (
  // Input compares by reference: a streaming tool call re-parses its input
  // each frame (new object) and correctly re-renders; settled transcript
  // blocks keep their identity and skip.
  prev.block.toolCallId === next.block.toolCallId
  && prev.block.toolName === next.block.toolName
  && prev.block.input === next.block.input
  && prev.result === next.result
  && prev.duration === next.duration
  && prev.isStreaming === next.isStreaming
  && prev.isActiveStreamBlock === next.isActiveStreamBlock
  && prev.activityDisplayMode === next.activityDisplayMode
  && prev.sessionId === next.sessionId
  && prev.blockIndex === next.blockIndex
));

interface ResultDiff {
  text: string;
}

type TaskResultRowLike = Record<string, unknown>;

function taskRowStatus(row: TaskResultRowLike): "started" | "completed" | "failed" | "aborted" {
  if (row.aborted === true) return "aborted";
  if (typeof row.error === "string" && row.error) return "failed";
  if (typeof row.exitCode === "number") return row.exitCode === 0 ? "completed" : "failed";
  const status = row.status;
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "aborted") return "aborted";
  return "started";
}

function TaskResultStatusIcon({ status }: { status: "started" | "completed" | "failed" | "aborted" }) {
  return <SubagentStatusIcon status={status} />;
}

/**
 * Compact per-subagent summary rendered inside an expanded `task` tool call.
 * Feeds off the size-bounded task details allowlisted by the session reader
 * (lib/session-reader.ts stripToolResultDetails): settled results when
 * present, otherwise the mid-run progress snapshot.
 */
export function TaskResultPanel({ details }: { details: unknown }) {
  const { t, tn } = useI18n();
  if (!isRecord(details)) return null;
  const results = (Array.isArray(details.results) ? details.results : []).filter(isRecord);
  const progress = (Array.isArray(details.progress) ? details.progress : []).filter(isRecord);
  const asyncInfo = isRecord(details.async) ? details.async : null;
  if (results.length === 0 && progress.length === 0 && !asyncInfo) return null;

  // Settled results win; otherwise the mid-run progress snapshot; a bare
  // async marker (spawn recorded, no rows yet) still names the job.
  const rows = results.length > 0
    ? results
    : progress.length > 0
      ? progress
      : asyncInfo && typeof asyncInfo.jobId === "string"
        ? [{ id: asyncInfo.jobId, agent: "task", status: "started", task: asyncInfo.jobId } as TaskResultRowLike]
        : [];
  const totalTokens = rows.reduce((sum, row) => sum + (typeof row.tokens === "number" ? row.tokens : 0), 0);
  const totalCost = rows.reduce((sum, row) => sum + (typeof row.cost === "number" ? row.cost : 0), 0);
  const totalDurationMs = typeof details.totalDurationMs === "number" ? details.totalDurationMs : undefined;
  const totalTokensLabel = formatTokens(totalTokens);
  const totalParts = [
    tn("chatWindow.subagentCount", rows.length),
    totalTokensLabel ? t("chatWindow.tokensUnit", { count: totalTokensLabel }) : null,
    formatCost(totalCost),
    formatDuration(totalDurationMs),
  ].filter(Boolean);

  return (
    <div
      style={{
        borderTop: "1px solid var(--border)",
        background: "var(--bg-subtle)",
        padding: "8px 10px",
        display: "grid",
        gap: 4,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: "var(--text-muted)" }}>
        <span style={{ fontWeight: 600, color: "var(--text)" }}>{t("messageView.taskSubagents")}</span>
        <span style={{ marginLeft: "auto", fontFamily: "var(--font-mono)", color: "var(--text-dim)", fontSize: 10.5 }}>
          {totalParts.join(" · ")}
        </span>
        {asyncInfo && (
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-dim)" }}>⤴</span>
        )}
      </div>
      {rows.map((row, index) => {
        const id = typeof row.id === "string" ? row.id : `row-${index}`;
        const status = taskRowStatus(row);
        const task = typeof row.task === "string" && row.task ? row.task : (typeof row.assignment === "string" ? row.assignment : null);
        const rowTokens = formatTokens(typeof row.tokens === "number" ? row.tokens : undefined);
        const rowParts = [
          rowTokens ? t("chatWindow.tokensUnit", { count: rowTokens }) : null,
          formatCost(typeof row.cost === "number" ? row.cost : undefined),
          status !== "started" ? formatDuration(typeof row.durationMs === "number" ? row.durationMs : undefined) : null,
          shortModel(typeof row.resolvedModel === "string" ? row.resolvedModel : undefined),
        ].filter(Boolean);
        return (
          <div
            key={id}
            aria-label={`${typeof row.agent === "string" ? row.agent : "subagent"}: ${t(`chatWindow.subagentState.${status}`)}${task ? ` — ${task}` : ""}`}
            style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, fontSize: 11.5 }}
          >
            <TaskResultStatusIcon status={status} />
            <span style={{ fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: 10.5, color: "var(--accent)", flexShrink: 0 }}>
              {typeof row.agent === "string" ? row.agent : "subagent"}
            </span>
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, color: "var(--text)" }}>
              {task ?? ""}
            </span>
            {rowParts.length > 0 && (
              <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-dim)" }}>
                {rowParts.join(" · ")}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function PairedDiffResult({ diff }: {
  diff: ResultDiff;
}) {
  return (
    <div
      style={{
        borderTop: "1px solid color-mix(in srgb, var(--status-success) 15%, transparent)",
        background: "var(--bg)",
      }}
    >
      <SplitPatchView text={diff.text} />
    </div>
  );
}

function SplitPatchView({ text }: { text: string }) {
  const { t } = useI18n();
  const files = useMemo(() => parseUnifiedPatch(text), [text]);
  if (!files) return <PatchTextView text={text} />;
  const showFileHeaders = files.length > 1;

  return (
    <div style={{ maxHeight: 560, overflowY: "auto", overflowX: "hidden", overscrollBehavior: "contain", background: "var(--bg)" }}>
      {files.map((file, fileIndex) => (
        <div
          key={fileIndex}
          style={{
            minWidth: 0,
            borderTop: fileIndex === 0 ? "none" : "1px solid var(--border)",
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.55,
          }}
        >
          {showFileHeaders && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                position: "sticky",
                top: 0,
                zIndex: 1,
                background: "var(--bg-panel)",
                borderBottom: "1px solid var(--border)",
              }}
            >
              <SplitDiffHeader title={file.oldPath || t("messageView.diffBefore")} side="left" />
              <SplitDiffHeader title={file.newPath || t("messageView.diffAfter")} side="right" />
            </div>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" }}>
            {file.rows.map((row, rowIndex) => {
              if (row.type === "hunk") {
                return null;
              }

              return (
                <div key={rowIndex} style={{ display: "contents" }}>
                  <SplitDiffCellView cell={row.left} side="left" />
                  <SplitDiffCellView cell={row.right} side="right" />
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function SplitDiffHeader({ title, side }: { title: string; side: "left" | "right" }) {
  return (
    <div
      title={title}
      style={{
        padding: "5px 10px",
        color: "var(--text-dim)",
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      }}
    >
      {title}
    </div>
  );
}

function SplitDiffCellView({ cell, side }: { cell: SplitDiffCell; side: "left" | "right" }) {
  const bg =
    cell.type === "added"
      ? "color-mix(in srgb, var(--status-success) 12%, transparent)"
      : cell.type === "removed"
      ? "color-mix(in srgb, var(--status-error) 13%, transparent)"
      : cell.type === "empty"
      ? "var(--bg-subtle)"
      : "transparent";
  const marker =
    cell.type === "added" ? "+" : cell.type === "removed" ? "-" : " ";
  const markerColor =
    cell.type === "added" ? "var(--status-success)" : cell.type === "removed" ? "var(--status-error)" : "var(--text-dim)";

  return (
    <div
      style={{
        display: "flex",
        minWidth: 0,
        background: bg,
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
      }}
    >
      <span
        style={{
          width: 42,
          padding: "0 6px",
          textAlign: "right",
          color: "var(--text-dim)",
          userSelect: "none",
          background: "var(--bg-panel)",
          borderRight: "1px solid var(--border)",
          flexShrink: 0,
        }}
      >
        {cell.lineNo ?? ""}
      </span>
      <span
        style={{
          width: 18,
          padding: "0 5px",
          color: markerColor,
          userSelect: "none",
          fontWeight: cell.type === "context" || cell.type === "empty" ? 400 : 700,
          flexShrink: 0,
        }}
      >
        {marker}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          padding: "0 10px 0 0",
          color: cell.type === "empty" ? "var(--text-dim)" : "var(--text)",
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {cell.text || "\u00a0"}
      </span>
    </div>
  );
}

function PatchTextView({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);

  return (
    <div style={{ maxHeight: 520, overflowY: "auto", overflowX: "hidden", overscrollBehavior: "contain", fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.55, minWidth: 0 }}>
      {lines.map((line, i) => {
        const kind =
          line.startsWith("@@") ? "hunk" :
          line.startsWith("+") && !line.startsWith("+++") ? "added" :
          line.startsWith("-") && !line.startsWith("---") ? "removed" :
          "context";
        const bg =
          kind === "added" ? "color-mix(in srgb, var(--status-success) 12%, transparent)" :
          kind === "removed" ? "color-mix(in srgb, var(--status-error) 13%, transparent)" :
          kind === "hunk" ? "color-mix(in srgb, var(--accent) 12%, transparent)" :
          "transparent";
        const color =
          kind === "added" ? "var(--status-success)" :
          kind === "removed" ? "var(--status-error)" :
          kind === "hunk" ? "var(--accent)" :
          "var(--text)";

        return (
          <div
            key={i}
            style={{
              display: "flex",
              background: bg,
              borderLeft: kind === "added"
                ? "3px solid var(--status-success)"
                : kind === "removed"
                ? "3px solid var(--status-error)"
                : kind === "hunk"
                ? "3px solid var(--accent)"
                : "3px solid transparent",
            }}
          >
            <span
              style={{
                width: 48,
                padding: "0 8px",
                color: "var(--text-dim)",
                background: "var(--bg-panel)",
                borderRight: "1px solid var(--border)",
                textAlign: "right",
                userSelect: "none",
                flexShrink: 0,
              }}
            >
              {i + 1}
            </span>
            <span style={{ padding: "0 10px", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color }}>
              {line || "\u00a0"}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function getResultDiff(result: ToolResultMessage): ResultDiff | null {
  const details = (result as ToolResultMessage & { details?: unknown }).details;
  if (!isRecord(details)) return null;

  const patch = typeof details.patch === "string" ? details.patch : null;
  if (patch) return { text: patch };

  const diff = typeof details.diff === "string" ? details.diff : null;
  if (diff) return { text: diff };

  return null;
}

function isEditToolName(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return name === "edit" ||
    name.startsWith("edit_") ||
    name.endsWith(".edit") ||
    name.endsWith("_edit") ||
    name.includes("str_replace") ||
    name.includes("replace_editor");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function getStructuredActivityStatus(result?: ToolResultMessage): string | null {
  if (!result) return null;
  if (result.isError) return "error";
  if (!isRecord(result.details)) return null;
  const asyncDetails = result.details.async;
  if (isRecord(asyncDetails) && typeof asyncDetails.state === "string") return asyncDetails.state;
  return null;
}

/**
 * Why a failed `edit` was refused, as plain words (`stale tag`). omp >= 18.13
 * records the engine's reason on the failed result as `details.errorKind`
 * (session-reader keeps just that string of an edit error's details); an older
 * engine records none, so the chip stays a bare "error".
 */
export function getEditRejectionReason(result?: ToolResultMessage): string | null {
  if (!result?.isError || result.toolName !== "edit" || !isRecord(result.details)) return null;
  const kind = result.details.errorKind;
  return typeof kind === "string" && kind.length > 0 ? kind.replaceAll("_", " ") : null;
}

function PairedResult({ text, isEmpty, isError, lazy = [] }: {
  text: string;
  isEmpty: boolean;
  isError: boolean;
  /** Oversized text blocks of this result, shown as preview + "show full". */
  lazy?: { key: number; chars: number; preview: string; detailRef: LazyDetailRef | null }[];
}) {
  const { t } = useI18n();
  const [showFull, setShowFull] = useState(false);
  // A tool result can hold megabytes in a single text node, and `pre-wrap` +
  // `break-all` makes the engine line-break the whole blob even though only
  // 400px of it is visible — then redo it on every width change (sidebar
  // drag). Show the head until the rest is asked for.
  const truncated = !isEmpty && !showFull && text.length > MAX_INLINE_RESULT_CHARS;
  const textStyle = {
    margin: 0,
    padding: "8px 10px",
    color: isError ? "var(--status-error)" : "var(--text-muted)",
    fontSize: 12,
    lineHeight: 1.5,
    overflow: "auto",
    // Without this the wheel latches to this box and then chains out to
    // the transcript with a visible stall.
    overscrollBehavior: "contain",
    maxHeight: 400,
    backgroundColor: "var(--bg)",
    whiteSpace: "pre-wrap",
    wordBreak: "break-all",
  } as const;
  return (
    <div
      style={{
        borderTop: `1px solid ${isError ? "color-mix(in srgb, var(--status-error) 30%, transparent)" : "color-mix(in srgb, var(--status-success) 15%, transparent)"}`,
        background: isError ? "color-mix(in srgb, var(--status-error) 4%, transparent)" : "var(--bg-subtle)",
      }}
    >
      {(text !== "" || lazy.length === 0) && (
        <pre
          style={{
            ...textStyle,
            color: isError ? "var(--status-error)" : (isEmpty ? "var(--text-dim)" : "var(--text-muted)"),
            fontStyle: isEmpty ? "italic" : "normal",
            opacity: isEmpty ? 0.6 : 1,
          }}
        >
          {isEmpty ? t("messageView.noOutput") : (truncated ? text.slice(0, MAX_INLINE_RESULT_CHARS) : text)}
        </pre>
      )}
      {truncated && (
        <button
          type="button"
          onClick={() => setShowFull(true)}
          style={{
            display: "block", width: "100%",
            padding: "6px 10px",
            border: "none",
            borderTop: "1px solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--accent)",
            cursor: "pointer",
            fontSize: 12,
            textAlign: "left",
            fontFamily: "inherit",
          }}
        >
          {t("messageView.viewFullOutput")}
        </button>
      )}
      {lazy.map((part) => (
        <LazyStub key={part.key} detailRef={part.detailRef} chars={part.chars} preview={part.preview} previewStyle={textStyle} bodyStyle={textStyle} mono />
      ))}
    </div>
  );
}

function CompactionMessageView({ message }: { message: CustomMessage }) {
  const { t, locale } = useI18n();
  const summary = getMessageText(message.content);
  const parsedSummary = useMemo(() => parseCompactionSummary(summary), [summary]);
  const time = formatTime(message.timestamp, locale);

  return (
    <div style={{ marginBottom: 16 }}>
      <div
        style={{
          border: "1px solid var(--border)",
          borderRadius: 8,
          overflow: "hidden",
          background: "var(--bg)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text-muted)",
          }}
        >
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 }}>
            {t("messageView.compactionLabel")}
          </span>
          {time && <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 }}>{time}</span>}
        </div>

        <div style={{ padding: "11px 13px 12px" }}>
          <div style={{ color: "var(--text)", fontSize: 15, fontWeight: 700, lineHeight: 1.35 }}>
            {t("messageView.conversationCompacted")}
          </div>
          <div style={{ marginTop: 3, marginBottom: 10, color: "var(--text)", fontSize: 14, lineHeight: 1.5 }}>
            {t("messageView.compactionDescription")}
          </div>
          {parsedSummary.body ? (
            <MarkdownBody className="markdown-compaction-message">{parsedSummary.body}</MarkdownBody>
          ) : (
            <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("messageView.noSummary")}</span>
          )}
          <CompactionFileMetadata readFiles={parsedSummary.readFiles} modifiedFiles={parsedSummary.modifiedFiles} />
        </div>
      </div>
    </div>
  );
}

/** The line an engine that stopped on its own leaves in its chat (lib/engine-crash.ts): what happened, the engine's last error when it left one, and what happens next. It stays in the transcript, unlike the pop-up. */
/** Where the chat moved to another engine (lib/threads): a hairline with the sentence centred on it. */
function ThreadDividerRow({ message }: { message: CustomMessage }) {
  const { t } = useI18n();
  const details = readThreadDividerDetails(message.details);
  if (!details) return <EngineReminderRow message={message} />;
  const label = details.model
    ? t("chatWindow.threadDivider", { engine: details.engineName, model: details.model })
    : t("chatWindow.threadDividerNoModel", { engine: details.engineName });
  return (
    <div className="chat-message" style={{ margin: "6px 0 18px", display: "flex", alignItems: "center", gap: 10 }} data-testid="thread-divider" role="separator" aria-label={label}>
      <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
      <span style={{ flexShrink: 0, maxWidth: "80%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11.5, color: "var(--text-dim)" }}>{label}</span>
      <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
    </div>
  );
}

function EngineCrashRow({ message }: { message: CustomMessage }) {
  const { t, locale } = useI18n();
  const notice = readEngineCrashNotice(message.details);
  if (!notice) return <EngineReminderRow message={message} />;
  const words = describeEngineCrash(notice, (key, params) => t(key, params));
  // Moving a helper is the person's own choice, not a failure: a quiet line, not the red alert.
  const calm = notice.reason === "helper_switched";
  const time = formatTime(message.timestamp, locale);
  return (
    <div className="chat-message" style={{ marginBottom: 14 }} data-testid="engine-crash-row" role={calm ? "status" : "alert"}>
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          gap: 8,
          padding: "8px 11px",
          borderRadius: "var(--radius-control)",
          border: calm ? "1px solid var(--border)" : "1px solid color-mix(in srgb, var(--status-error) 35%, transparent)",
          background: calm ? "var(--bg-subtle)" : "color-mix(in srgb, var(--status-error) 8%, transparent)",
          fontSize: 12.5,
          lineHeight: 1.45,
        }}
      >
        {calm ? (
          <Info size={14} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2, color: "var(--text-muted)" }} />
        ) : (
          <TriangleAlert size={14} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2, color: "var(--status-error)" }} />
        )}
        <div style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>
          <div style={{ color: "var(--text)", fontWeight: 600 }}>{words.headline}</div>
          {words.detail && <div style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11 }}>{words.detail}</div>}
          <div style={{ color: "var(--text-muted)" }}>{words.next}</div>
        </div>
        {time && <span style={{ color: "var(--text-dim)", fontSize: 10, flexShrink: 0 }}>{time}</span>}
      </div>
    </div>
  );
}

/** omp's own `<system-reminder>` nudges (todo reminder, tool-use reminders):
 *  addressed to the model, so they show as one quiet collapsed line — the
 *  person reading only needs to know a nudge happened. */
function EngineReminderRow({ message }: { message: CustomMessage }) {
  const { t, tn } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const todo = message.customType === TODO_REMINDER_CUSTOM_TYPE && isTodoReminderDetails(message.details) ? message.details : null;
  const label = todo
    ? (() => {
        const tasks = tn("messageView.todoReminderTasks", todo.count);
        return todo.attempt !== undefined && todo.max !== undefined
          ? t("messageView.todoReminderAttempt", { tasks, attempt: todo.attempt, max: todo.max })
          : t("messageView.todoReminder", { tasks });
      })()
    : t("messageView.engineNote");
  const Icon = todo ? ListChecks : Info;
  const note = todo ? "" : getMessageText(message.content).replace(/<\/?system-reminder>/g, "").trim();
  return (
    <div className="chat-message" style={{ marginBottom: 10 }} data-testid="engine-reminder">
      <button
        type="button"
        onClick={() => setExpanded((open) => !open)}
        aria-expanded={expanded}
        aria-label={`${label} — ${expanded ? t("messageView.collapse") : t("messageView.expand")}`}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          maxWidth: "100%",
          padding: "2px 4px",
          background: "none",
          border: "none",
          color: "var(--text-dim)",
          cursor: "pointer",
          fontSize: 12,
          textAlign: "left",
        }}
      >
        <Icon size={12} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0 }} />
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
        <ChevronRight
          size={10}
          strokeWidth={1.6}
          aria-hidden="true"
          style={{
            flexShrink: 0,
            transform: expanded ? "rotate(90deg)" : "none",
            transition: "transform var(--dur-fast) var(--ease-out-warm)",
          }}
        />
      </button>
      {expanded && (
        <div
          style={{
            margin: "4px 0 0 4px",
            padding: "6px 10px",
            borderLeft: "2px solid var(--border)",
            color: "var(--text-muted)",
            fontSize: 12,
          }}
        >
          {todo ? (
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2 }}>
              {todo.items.map((item, index) => (
                <li key={index} style={{ paddingLeft: item.depth * 14, fontWeight: item.depth === 0 ? 600 : 400 }}>{item.text}</li>
              ))}
            </ul>
          ) : (
            <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 11 }}>{note}</div>
          )}
        </div>
      )}
    </div>
  );
}

function CompactionFileMetadata({ readFiles, modifiedFiles }: { readFiles: string[]; modifiedFiles: string[] }) {
  const { t } = useI18n();
  const total = readFiles.length + modifiedFiles.length;
  if (total === 0) return null;

  const parts = [];
  if (readFiles.length > 0) parts.push(t("messageView.filesReadCount", { count: readFiles.length }));
  if (modifiedFiles.length > 0) parts.push(t("messageView.filesModifiedCount", { count: modifiedFiles.length }));

  return (
    <details className="compaction-file-details">
      <summary>{t("messageView.fileContext", { parts: parts.join(", ") })}</summary>
      {modifiedFiles.length > 0 && <CompactionFileList title={t("messageView.modifiedFiles")} files={modifiedFiles} />}
      {readFiles.length > 0 && <CompactionFileList title={t("messageView.readFiles")} files={readFiles} />}
    </details>
  );
}

function CompactionFileList({ title, files }: { title: string; files: string[] }) {
  return (
    <div className="compaction-file-section">
      <div className="compaction-file-title">{title}</div>
      <ul className="compaction-file-list">
        {files.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
    </div>
  );
}

function CustomMessageView({ message, cwd, onOpenFile, activityDisplayMode }: { message: CustomMessage; cwd?: string; onOpenFile?: (filePath: string) => void; activityDisplayMode: ActivityDisplayMode }) {
  const { t, locale } = useI18n();
  const isHiddenDisplay = message.display === false && message.attribution !== "user" && !(isInternalBackgroundMessage(message) && isActionableCustomDetails(message.details));
  const [contentExpanded, setContentExpanded] = useState(!isHiddenDisplay);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const { copied, copy: copyContent } = useCopyFeedback();
  const text = getMessageText(message.content);
  const images = getMessageImages(message.content);
  const hasDetails = message.details !== undefined;
  const detailsText = hasDetails ? safeJson(message.details) : "";
  const isIrc = IRC_CUSTOM_TYPES.has(message.customType);
  const actionableError = (isRecord(message.details) && message.details.notifyType === "error") || (isInternalBackgroundMessage(message) && isActionableCustomDetails(message.details));
  if (activityDisplayMode === "hidden" && !actionableError && message.attribution !== "user") return null;
  const ircEnvelope = isIrc && !(isRecord(message.details) && message.details.plainBody === true) ? parseIrcEnvelope(text) : null;
  const displayText = ircEnvelope ? ircEnvelope.body : text;
  const title = isIrc
    ? (ircSender(message.details) ?? ircEnvelope?.sender ?? formatCustomType(message.customType))
    : message.customType === "advisor"
      ? t("messageView.advisorLabel")
      : message.customType === "session-transfer"
        ? t("messageView.sessionTransferLabel")
        : formatCustomType(message.customType);
  const time = formatTime(message.timestamp, locale);


  return (
    <div className="chat-message collapse-scope" style={{ marginBottom: 16 }}>
      <div
        className="collapse-box"
        data-expanded={contentExpanded ? "" : undefined}
        style={{
          border: "1px solid var(--border)",
          borderRadius: 8,
          overflow: "hidden",
          background: isHiddenDisplay ? "var(--bg-subtle)" : "var(--bg)",
          opacity: isHiddenDisplay && !contentExpanded ? 0.82 : 1,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text-muted)",
            fontSize: 12,
          }}
        >
          <span style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 }}>
            {isIrc && message.customType === "irc:incoming" ? `← ${title}` : title}
          </span>
          {isHiddenDisplay && <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{t("messageView.hiddenExtensionMessage")}</span>}
          {isIrc && ircTags(message.details).map((tag) => (
            <span key={tag} style={{ color: "var(--text-dim)", fontSize: 10, border: "1px solid var(--border)", borderRadius: 4, padding: "0 5px" }}>
              {t(`messageView.ircTag.${tag}`)}
            </span>
          ))}
          {time && <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 }}>{time}</span>}
        </div>

        {contentExpanded ? (
          <div style={{ padding: "6px 9px" }}>
            {images.length > 0 && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: displayText ? 8 : 0 }}>
                {images.map((img, i) => {
                  const src = imageSource(img);
                  if (!src) return null;
                  return (
                    <ClickableImage
                      key={i}
                      src={src}
                      alt=""
                      style={{ maxWidth: 240, maxHeight: 240, borderRadius: 6, objectFit: "contain", display: "block", border: "1px solid var(--border)" }}
                    />
                  );
                })}
              </div>
            )}
            {displayText ? <MarkdownBody className="markdown-custom-message" cwd={cwd} onOpenFile={onOpenFile}>{displayText}</MarkdownBody> : <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("messageView.noMessage")}</span>}
          </div>
        ) : (
          <button
            onClick={() => setContentExpanded(true)}
            style={{
              display: "block",
              width: "100%",
              padding: "8px 10px",
              border: "none",
              background: "transparent",
              color: "var(--text-dim)",
              cursor: "pointer",
              fontSize: 12,
              textAlign: "left",
            }}
          >
            {displayText ? previewText(displayText) : t("messageView.showExtensionMessage")}
          </button>
        )}

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "4px 9px",
            borderTop: "1px solid var(--border)",
            background: "var(--bg-subtle)",
          }}
        >
          {text || detailsText ? (
            <button
              onClick={() => copyContent(displayText || detailsText)}
              style={{
                padding: "3px 7px",
                border: "none",
                background: "none",
                color: copied ? "var(--accent)" : "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              {copied ? t("messageView.copied") : t("messageView.copy")}
            </button>
          ) : null}
          {(hasDetails || isHiddenDisplay) && (
            <button
              onClick={() => {
                if (isHiddenDisplay) setContentExpanded((v) => !v);
                else setDetailsExpanded((v) => !v);
              }}
              style={{
                marginLeft: "auto",
                padding: "3px 7px",
                border: "none",
                background: "none",
                color: "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              {isHiddenDisplay
                ? (contentExpanded ? t("messageView.collapse") : t("messageView.expand"))
                : (detailsExpanded ? t("messageView.hideDetails") : t("messageView.showDetails"))}
            </button>
          )}
        </div>

        {hasDetails && ((isHiddenDisplay && contentExpanded) || (!isHiddenDisplay && detailsExpanded)) && (
          <pre
            style={{
              margin: 0,
              padding: "9px 10px",
              borderTop: "1px solid var(--border)",
              backgroundColor: "var(--bg)",
              color: "var(--text-muted)",
              fontSize: 12,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              maxHeight: 360,
              overflow: "auto",
              overscrollBehavior: "contain",
              fontFamily: "var(--font-mono)",
            }}
          >
            {detailsText}
          </pre>
        )}
      </div>
    </div>
  );
}

function getMessageText(content: CustomMessage["content"] | UserMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function getMessageImages(content: CustomMessage["content"] | UserMessage["content"]): ImageContent[] {
  if (typeof content === "string") return [];
  return content.filter((b): b is ImageContent => b.type === "image");
}

/** data:/url src for an image block (nested source or pi-ai flat data shape).
 * Shared with ChatWindow's process-group thumbnail strip. */
export function imageSource(img: ImageContent): string {
  const flat = img as unknown as { data?: string; mimeType?: string };
  if (img.source) {
    return img.source.type === "base64"
      ? `data:${img.source.media_type};base64,${img.source.data}`
      : img.source.url ?? "";
  }
  return flat.data ? `data:${flat.mimeType};base64,${flat.data}` : "";
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatCustomType(type: string): string {
  return type || translate("messageView.extensionType");
}

// Peer IRC messages are persisted as custom_message entries whose content is
// an envelope: "<irc>\nIncoming IRC message from agent `Name`:\n<body>". The
// card title must show the SENDER, not the raw customType.
const IRC_CUSTOM_TYPES = new Set(["irc:incoming", "irc:autoreply", "irc:relay"]);

function parseIrcEnvelope(content: string): { sender: string | null; body: string } {
  const lines = content.split("\n");
  let sender: string | null = null;
  let bodyStart = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/agent\s*`([^`]+)`/);
    if (match) {
      sender = match[1];
      bodyStart = i + 1;
      break;
    }
  }
  return { sender, body: lines.slice(bodyStart).join("\n").trim() };
}

function previewText(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return translate("messageView.showExtensionMessage");
  return normalized.length > 140 ? `${normalized.slice(0, 140)}...` : normalized;
}


function getToolPreview(block: ToolCallContent, askInput: Record<string, unknown> | null): string {
  const input = block.input;
  if (!input || typeof input !== "object") return "";
  const keys = Object.keys(input);
  if (keys.length === 0) return "";

  if (block.toolName === "task") {
    const preview = taskCallPreview(input, {
      subagents: (count) => translatePlural("chatWindow.subagentCount", count),
      steps: (count) => translatePlural("messageView.taskSteps", count),
    });
    if (preview) return preview;
  }

  if (askInput) {
    const preview = askCallPreview(askInput, {
      more: (count) => translatePlural("askResult.moreQuestions", count),
    });
    if (preview) return preview;
  }

  // Common tool input patterns
  if ("command" in input) return String(input.command).slice(0, 120);
  if ("path" in input) return String(input.path).slice(0, 120);
  if ("file_path" in input) return String(input.file_path).slice(0, 120);
  if ("pattern" in input) return String(input.pattern).slice(0, 120);
  if ("query" in input) return String(input.query).slice(0, 120);

  const first = input[keys[0]];
  return String(first).slice(0, 120);
}

function formatUsage(
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: { total: number };
  },
  t: (key: string, vars?: Record<string, string | number>) => string,
  locale: Locale,
): string {
  const parts = [];
  if (usage.input) parts.push(t("messageView.usageInput", { tokens: usage.input.toLocaleString(locale) }));
  if (usage.output) parts.push(t("messageView.usageOutput", { tokens: usage.output.toLocaleString(locale) }));
  if (usage.cacheRead) parts.push(t("messageView.usageCacheRead", { tokens: usage.cacheRead.toLocaleString(locale) }));
  if (usage.cacheWrite) parts.push(t("messageView.usageCacheWrite", { tokens: usage.cacheWrite.toLocaleString(locale) }));
  if (usage.cost?.total) parts.push(`$${usage.cost.total.toFixed(4)}`);
  return parts.join(" · ");
}

/** Tooltip for the measured rate: what was counted, over how long, the wait
 * before the first token, and the rate after it — so a long provider wait
 * reads as a wait instead of as a slow model. */
function formatRateDetail(
  rate: { outputTokens: number; durationMs: number; ttftMs?: number; decodeTokensPerSecond?: number },
  t: (key: string, vars?: Record<string, string | number>) => string,
  locale: Locale,
): string {
  const parts = [t("messageView.rateMeasured", {
    tokens: rate.outputTokens.toLocaleString(locale),
    seconds: (rate.durationMs / 1000).toFixed(1),
  })];
  if (rate.ttftMs !== undefined) {
    parts.push(t("messageView.rateTtft", { seconds: (rate.ttftMs / 1000).toFixed(1) }));
  }
  if (rate.decodeTokensPerSecond !== undefined) {
    parts.push(t("messageView.rateDecode", { tps: rate.decodeTokensPerSecond.toFixed(1) }));
  }
  return parts.join(" · ");
}

/** One plain sentence for what omp cut from a shell command's output (lib/bash-output-meta.ts). */
function describeBashOutputNote(
  note: BashOutputNote,
  t: (key: string, vars?: Record<string, string | number>) => string,
  tn: (key: string, count: number, vars?: Record<string, string | number>) => string,
): string {
  switch (note.kind) {
    case "middle":
      if (note.lines !== null && note.bytes !== null) return tn("messageView.bashNoteMiddleLines", note.lines, { size: formatBytes(note.bytes) });
      if (note.lines !== null) return tn("messageView.bashNoteMiddleLinesOnly", note.lines);
      return t("messageView.bashNoteMiddleBytes", { size: formatBytes(note.bytes ?? 0) });
    case "shown":
      return t("messageView.bashNoteShown", { shown: note.shown, total: note.total });
    case "columns":
      return t(note.unit === "chars" ? "messageView.bashNoteColumnsChars" : "messageView.bashNoteColumnsBytes", { max: note.max });
    case "minimized":
      return note.filter !== null && note.inputBytes !== null && note.outputBytes !== null
        ? t("messageView.bashNoteMinimized", { filter: note.filter, from: formatBytes(note.inputBytes), to: formatBytes(note.outputBytes) })
        : t("messageView.bashNoteMinimizedPlain");
  }
}

function BashExecutionView({ message, sessionId, activityDisplayMode = "compact" }: { message: BashExecutionMessage; sessionId?: string; activityDisplayMode?: ActivityDisplayMode }) {
  const { t, tn } = useI18n();
  const notes = useMemo(() => bashOutputNotes(message.meta), [message.meta]);
  const [fullOutput, setFullOutput] = useState<{ phase: "loading" } | { phase: "error"; message: string } | { phase: "ready"; output: string } | null>(null);
  // Bumped on every message change; an in-flight fetch from the previous
  // message must not write into the reused component instance.
  const fullOutputGenRef = useRef(0);
  // Branch navigation can swap a different bashExecution message into the same
  // index; the component instance is reused, so drop any loaded full output
  // (and its "ready" re-load guard) whenever the message identity changes.
  useEffect(() => {
    fullOutputGenRef.current += 1;
    setFullOutput(null);
  }, [message.command, message.fullOutputPath, message.output, message.timestamp]);
  const isPending = !message.output && message.exitCode === undefined && !message.cancelled;
  const isError = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);

  // Reuse the existing ToolCallBlock so user-run bash looks identical to an
  // agent-run bash tool call: same header, collapse behavior, result pane.
  // Synthesize an equivalent ToolCallContent + ToolResultMessage pair.
  const toolName = message.excludeFromContext ? "bash (local)" : "bash";
  const block: ToolCallContent = {
    type: "toolCall",
    toolCallId: `bash-${message.timestamp ?? ""}`,
    toolName,
    input: { command: message.command },
  };
  const result: ToolResultMessage | undefined = isPending
    ? undefined
    : {
        role: "toolResult",
        toolCallId: block.toolCallId,
        toolName,
        content: message.output ? [{ type: "text", text: message.output }] : [],
        isError,
        timestamp: message.timestamp,
      };

  // Large executions record their full output to a temp file (fullOutputPath);
  // fetch it through the guarded bash-output route instead of re-reading the
  // truncated session payload.
  const loadFullOutput = useCallback(async () => {
    if (!message.fullOutputPath || !sessionId || fullOutput?.phase === "ready") return;
    const gen = fullOutputGenRef.current;
    setFullOutput({ phase: "loading" });
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}`);
      const data = await res.json() as { success?: boolean; data?: { output?: string }; error?: string };
      if (fullOutputGenRef.current !== gen) return;
      if (!res.ok || !data.success) throw new Error(data.error ?? `HTTP ${res.status}`);
      setFullOutput({ phase: "ready", output: data.data?.output ?? "" });
    } catch (e) {
      if (fullOutputGenRef.current !== gen) return;
      setFullOutput({ phase: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }, [message.fullOutputPath, sessionId, fullOutput?.phase]);

  const downloadUrl = message.fullOutputPath && sessionId
    ? `/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}&download=1`
    : null;

  if (activityDisplayMode === "hidden" && !isError) return null;
  return (
    <div className="chat-message collapse-scope" style={{ margin: "6px 0" }}>
      <ToolCallBlock block={block} result={result} activityDisplayMode={activityDisplayMode} />
      {notes.length > 0 && (
        <div style={{ marginTop: 4, display: "grid", gap: 2, fontSize: 11, color: "var(--text-dim)" }}>
          {notes.map((note, index) => <div key={index}>{describeBashOutputNote(note, t, tn)}</div>)}
        </div>
      )}
      {downloadUrl && (
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 6 }}>
          {fullOutput?.phase !== "ready" && (
            <button
              type="button"
              disabled={fullOutput?.phase === "loading"}
              onClick={() => void loadFullOutput()}
              style={{ padding: 0, border: "none", background: "none", color: "var(--accent)", cursor: fullOutput?.phase === "loading" ? "default" : "pointer", fontSize: 12, opacity: fullOutput?.phase === "loading" ? 0.6 : 1, fontFamily: "inherit" }}
            >
              {fullOutput?.phase === "loading" ? t("messageView.fullOutputLoading") : t("messageView.viewFullOutput")}
            </button>
          )}
          <a href={downloadUrl} download style={{ color: "var(--text-dim)", fontSize: 12, textDecoration: "none" }}>
            {t("messageView.fullOutputDownload")}
          </a>
        </div>
      )}
      {fullOutput?.phase === "ready" && (
        <div style={{ maxHeight: 420, overflow: "auto", overscrollBehavior: "contain", marginTop: 6, border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)" }}>
          <pre style={{ margin: 0, padding: "8px 10px", whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)", fontSize: 12, color: "var(--text-muted)" }}>
            {fullOutput.output}
          </pre>
        </div>
      )}
      {fullOutput?.phase === "error" && (
        <div style={{ marginTop: 6, fontSize: 12, color: "var(--status-error)" }}>{fullOutput.message}</div>
      )}
    </div>
  );
}
