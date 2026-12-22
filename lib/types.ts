// Types mirrored from oh-my-pi coding-agent session-entries (v3 format).
import type { OmpSelectMarkers, TodoPhase } from "./pi-types";
import type { GoalModeState } from "./goal-state";

// Cody cannot import the Bun-only @oh-my-pi packages, so the on-disk
// shapes are re-declared here. Legacy pi v1/v2 fields are kept optional.

export type SessionTitleSource = "auto" | "user";

export interface SessionHeader {
  type: "session";
  version?: number;
  id: string;
  /** Current title, folded in from the fixed-width title slot (line 1) on load. */
  title?: string;
  titleSource?: SessionTitleSource;
  timestamp: string;
  cwd: string;
  /** Extra workspace roots beyond cwd (multi-root workspace). */
  additionalDirectories?: string[];
  parentSession?: string;
  /** Id of the session this file CONTINUES (omp 18.13.2+): when omp cannot
   *  keep writing a file (another live process holds it, or it changed under
   *  it) the chat goes on in a sibling file with a new id (omp also puts the
   *  old id in `parentSession`), and a resume of the old id opens the newest
   *  copy. A deliberate fork never sets it. */
  continuationOf?: string;
  providerPromptCacheKey?: string;
}

export interface SessionEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  /**
   * omp 18.12.4+: for an entry written OFF the active branch (a late
   * `model_usage`, a background bash result, discarded-turn usage) the leaf
   * the session was on when it was appended. A reload replays that leaf
   * instead of treating this entry as the end of the chat. Absent means
   * the entry selects itself; `null` records a cleared leaf. Read it only
   * through `resolveSessionLeafId` (lib/omp/session-files.ts).
   */
  activeLeafId?: string | null;
  timestamp: string;
}

export interface TextContent {
  type: "text";
  text: string;
  /** Oversized persisted text: `text` is only a preview of this many UTF-16 units; the rest loads on demand from
   *  `lazyEntry` (lib/lazy-blocks.ts). */
  lazyChars?: number;
  lazyEntry?: string;
}

/**
 * Image block. omp persists the flat {data, mimeType} shape (data may be a
 * `blob:sha256:` reference until resolved); legacy pi entries used the nested
 * Anthropic-style `source` shape. The UI handles both.
 */
export interface ImageContent {
  type: "image";
  data?: string;
  mimeType?: string;
  source?: {
    type: "base64" | "url";
    media_type?: string;
    data?: string;
    url?: string;
  };
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
  /** Historical content omitted from the initial response and loaded on demand. */
  deferred?: boolean;
  /** Oversized thinking: `thinking` is empty and this many UTF-16 units load on demand from `lazyEntry`. */
  lazyChars?: number;
  lazyEntry?: string;
  /**
   * omp 18.12+ (Anthropic/Bedrock): the model's prose to the user between tool
   * calls, which the provider returned as thinking. It is answer text: shown
   * as such, never inside the collapsed thinking box.
   */
  narration?: boolean;
}

export interface ToolCallContent {
  type: "toolCall";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** Oversized argument strings (RFC 6901 pointer into `input` -> original UTF-16 length); each is replaced in
   *  `input` by a preview and loads on demand from `lazyEntry`. */
  lazyInput?: Record<string, number>;
  lazyEntry?: string;
}

export type AssistantContentBlock = TextContent | ImageContent | ThinkingContent | ToolCallContent;

export interface UserMessage {
  role: "user";
  content: string | (TextContent | ImageContent)[];
  timestamp?: number;
  /** omp 18.18+: set when a parent agent steered this message into a subagent.
   * `content` then holds the model-facing `<irc …>` wrapper; show `body`. */
  parentIrc?: { from: string; body: string };
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContentBlock[];
  model: string;
  provider: string;
  stopReason?: string;
  errorMessage?: string;
  timestamp?: number;
  /** Engine-measured request timings, in ms. omp records all three on every
   * assistant message it writes and sends them on `message_end`; an engine
   * that does not report them leaves them absent, which is never 0. They are
   * what makes the transcript's token rate and tool durations measured values
   * rather than wall-clock guesses (`lib/message-rate.ts`). */
  duration?: number;
  ttft?: number;
  completedAt?: number;
  contextSnapshot?: {
    promptTokens?: number;
    /** omp: tokens a later shake removed from what `promptTokens` counted. */
    historyRewriteTokensRemoved?: number;
  };
  /** Cody, not the engine: the turn was answered before the branch's newest compaction, so its prompt size
   *  describes a context that no longer exists (lib/session-reader.ts). */
  precedesCompaction?: boolean;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens?: number;
    cost: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
    };
  };
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName?: string;
  content: (TextContent | ImageContent)[];
  isError?: boolean;
  details?: unknown;
  timestamp?: number;
}
/** How transcript activity (tool calls/results and structured background work)
 * is presented. Ordinary user/assistant content and thinking are unaffected. */
export type ActivityDisplayMode = "compact" | "full" | "hidden";
export interface CustomMessage {
  role: "custom";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  display: boolean;
  details?: unknown;
  attribution?: "agent" | "user";
  timestamp?: number;
}

export interface BashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
  fullOutputPath?: string;
  excludeFromContext?: boolean;
  /** omp's size report for this output: truncation, column cuts, minimizer (lib/bash-output-meta.ts). */
  meta?: Record<string, unknown>;
  timestamp?: number;
}

/** System-slot instruction message (steering envelopes, file-mention text). */
export interface DeveloperMessage {
  role: "developer";
  content: string | (TextContent | ImageContent)[];
  timestamp?: number;
}

/** User-initiated Python execution via the $ command (omp-only). */
export interface PythonExecutionMessage {
  role: "pythonExecution";
  code: string;
  output: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
  excludeFromContext?: boolean;
  timestamp?: number;
}

/** Auto-read @filepath mentions packed into a single message (omp-only). */
export interface FileMentionMessage {
  role: "fileMention";
  files: Array<{
    path: string;
    content: string;
    lineCount?: number;
    byteSize?: number;
    skippedReason?: "tooLarge" | "binary";
    image?: ImageContent;
  }>;
  timestamp?: number;
}

export type AgentMessage =
  | UserMessage
  | AssistantMessage
  | ToolResultMessage
  | CustomMessage
  | BashExecutionMessage
  | DeveloperMessage
  | PythonExecutionMessage
  | FileMentionMessage;

export type ExtensionUiRequest =
  | ({
      type: "extension_ui_request";
      id: string;
      method: "select";
      title: string;
      options: string[];
      timeout?: number;
      expiresAt?: number;
    } & OmpSelectMarkers)
  | {
      type: "extension_ui_request";
      id: string;
      method: "confirm";
      title: string;
      message: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "input";
      title: string;
      placeholder?: string;
      /** omp 18.13.2+: an extension asked for a secret (a token, a password); the box masks what is typed. */
      secret?: boolean;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "editor";
      title: string;
      prefill?: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "notify";
      message: string;
      notifyType?: "info" | "warning" | "error";
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setStatus";
      statusKey: string;
      statusText?: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setWidget";
      widgetKey: string;
      widgetLines?: string[];
      widgetPlacement?: "aboveEditor" | "belowEditor";
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setTitle";
      title: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "set_editor_text";
      text: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "custom";
      lines: string[];
      closed?: boolean;
    };

export type ExtensionUiResponse =
  | { type: "extension_ui_response"; id: string; value: string }
  | { type: "extension_ui_response"; id: string; confirmed: boolean }
  | { type: "extension_ui_response"; id: string; cancelled: true };

export interface ExtensionStatusItem {
  key: string;
  text: string;
}

export interface ExtensionWidgetItem {
  key: string;
  lines: string[];
  placement: "aboveEditor" | "belowEditor";
}

export interface SessionMessageEntry extends SessionEntryBase {
  type: "message";
  message: AgentMessage;
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
  type: "thinking_level_change";
  thinkingLevel?: string | null;
  /** Configured selector ("auto" or a concrete level); absent on old entries. */
  configured?: string | null;
}

export interface ModelChangeEntry extends SessionEntryBase {
  type: "model_change";
  /** omp format: "provider/modelId". */
  model?: string;
  /** Model role ("default", "smol", ...); undefined means "default". */
  role?: string;
  /** Legacy pi format kept for pre-migration files. */
  provider?: string;
  modelId?: string;
}

export interface ServiceTierChangeEntry extends SessionEntryBase {
  type: "service_tier_change";
  serviceTier: unknown;
}

export interface CompactionEntry extends SessionEntryBase {
  type: "compaction";
  summary: string;
  shortSummary?: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: unknown;
  preserveData?: Record<string, unknown>;
  fromExtension?: boolean;
  fromHook?: boolean;
  warning?: string;
}

export interface BranchSummaryEntry extends SessionEntryBase {
  type: "branch_summary";
  fromId: string;
  summary: string;
  details?: unknown;
  fromExtension?: boolean;
  fromHook?: boolean;
}

export interface CustomEntry extends SessionEntryBase {
  type: "custom";
  customType: string;
  data?: unknown;
}

export interface CustomMessageEntry extends SessionEntryBase {
  type: "custom_message";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  details?: unknown;
  display: boolean;
  attribution?: "agent" | "user";
}

export interface LabelEntry extends SessionEntryBase {
  type: "label";
  targetId: string;
  label: string | undefined;
}

/** Legacy pi rename entry; omp replaced it with the title slot + title_change. */
export interface SessionInfoEntry extends SessionEntryBase {
  type: "session_info";
  name?: string;
}

/** Append-only audit entry recording a session title change (omp). */
export interface TitleChangeEntry extends SessionEntryBase {
  type: "title_change";
  title: string;
  previousTitle?: string;
  source: SessionTitleSource;
  trigger?: string;
}

/** Tracks which time-traveling rules have been injected this session (omp). */
export interface TtsrInjectionEntry extends SessionEntryBase {
  type: "ttsr_injection";
  injectedRules: string[];
}

/** Initial context capture for subagent sessions (omp). */
export interface SessionInitEntry extends SessionEntryBase {
  type: "session_init";
  systemPrompt: string;
  task: string;
  tools: string[];
  outputSchema?: unknown;
  outputSchemaMode?: string;
  restrictToolNames?: boolean;
  spawns?: string;
  readSummarize?: boolean;
}

/** Agent mode transitions, e.g. plan mode (omp). */
export interface ModeChangeEntry extends SessionEntryBase {
  type: "mode_change";
  /** Current mode name, or "none" when exiting a mode. */
  mode: string;
  data?: Record<string, unknown>;
}

/**
 * Billed usage of a model call that is not a transcript message (omp): the
 * helper calls (`auto-thinking`, titles, recaps), a late response, a
 * discarded empty or length-stopped turn (`purpose: "discarded-turn"`), a
 * cache-warm refresh. It carries no chat rendering but it IS spend: omp
 * counts it in the session total, the cost cap and `omp stats`.
 */
export interface ModelUsageEntry extends SessionEntryBase {
  type: "model_usage";
  purpose?: string;
  role?: string;
  api?: string;
  provider?: string;
  model?: string;
  usage?: AssistantMessage["usage"];
  stopReason?: string;
  errorMessage?: string;
  /** A cache-warm refresh: when it was sent and whether it read the cache. */
  cacheRefresh?: { sentAt: number; hit: boolean };
}

export type SessionEntry =
  | SessionMessageEntry
  | ThinkingLevelChangeEntry
  | ModelChangeEntry
  | ServiceTierChangeEntry
  | CompactionEntry
  | BranchSummaryEntry
  | CustomEntry
  | CustomMessageEntry
  | LabelEntry
  | SessionInfoEntry
  | TitleChangeEntry
  | TtsrInjectionEntry
  | SessionInitEntry
  | ModeChangeEntry
  | ModelUsageEntry;

export type FileEntry = SessionHeader | SessionEntry;

export interface SessionTreeNode {
  entry: SessionEntry;
  children: SessionTreeNode[];
  label?: string;
  /** Entry ids of the single-child chain this node stands for. A paged response (lib/session-history-page.ts) leaves
   *  it out, or holds only the active leaf when the leaf sits inside the chain, and sends `compressedCount` instead. */
  compressedEntryIds?: string[];
  /** How many entries the chain this node stands for holds. Only on a paged response's tree; prefer it over
   *  `compressedEntryIds.length`. */
  compressedCount?: number;
}

export interface SessionInfo {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  created: string;
  modified: string;
  /** ISO time of the newest user message or assistant reply. Absent when the
   *  server could not read one; order by `modified` then (see lastActiveOf). */
  lastActiveAt?: string;
  messageCount: number;
  firstMessage: string;
  parentSessionId?: string; // set if this session was forked from another
  /** Per-chat engine this chat runs on (e.g. "antigravity"); absent = the active engine. */
  engine?: string;
  /** Id of the session this one carries on from in a new file (header `continuationOf`:
   *  omp 18.13.2+ moves a chat to a sibling file when it cannot keep writing the first).
   *  The sidebar list hides the earlier copy once this one has taken over; see
   *  collapseContinuedSessions. */
  continuationOf?: string;
  /** The earlier sessions of a chat that moved between engines in place, which this
   *  row stands in for (lib/threads). A page holding one of these ids follows to this row. */
  standsInFor?: string[];
  /** Main repo root shared by all worktrees of this cwd (cwd itself for non-git dirs).
   *  Always set by the server; optional because the client builds transient
   *  SessionInfo objects before the first refresh. Fall back to cwd. */
  projectRoot?: string;
  /** Branch name when cwd is a linked git worktree (not the main checkout) */
  worktreeBranch?: string;
}

/** A project in the sidebar: an explicitly added directory (registered in the
 *  on-disk registry) or one discovered from existing sessions. Paths are the
 *  canonical projectRoot — worktrees resolve to their main repository. */
export interface ManagedProject {
  path: string;
  /** ISO timestamp of the last explicit add; present only for registered
   *  projects and used to order the project list (most recently added
   *  first). The order is stable and never driven by session activity. */
  addedAt?: string;
}

export interface SessionContext {
  messages: AgentMessage[];
  entryIds: string[]; // parallel to messages — the session entry id for each message
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
  /** Latest persisted todo snapshot on the selected session branch. */
  todoPhases: TodoPhase[];
  /** The goal this session's file leaves it in (omp 18.4.11+), as a chat nobody
   *  is running would show it. `null`: none. Live sessions report their own via
   *  `get_state`, which wins over this. */
  goal?: GoalModeState | null;
}

/** Answer to `steer_now`. `interrupted`: the model's reply was cut short and
 *  the agent continues with this message now. `next_step`: a tool (or other
 *  engine work) is running, which is never aborted for a steer, so the
 *  message lands the moment that step ends. */
export type SteerNowResult =
  | { steered: true; mode: "interrupted" | "next_step" }
  | { steered: false; reason: "unknown" | "sending" | "not_sent" | "already_read" | "not_steer" };
