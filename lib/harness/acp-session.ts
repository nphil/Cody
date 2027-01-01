import { spawn, type ChildProcess } from "child_process";
import { EMBED_CONTEXT_URI } from "../embed-chats";
import { existsSync } from "fs";
import { randomUUID } from "crypto";
import { Readable, Writable } from "stream";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION, type AnyMessage, type ClientConnection } from "@agentclientprotocol/sdk";
import type { EngineEvent, EngineSession, EngineSessionOptions, EngineUsage } from "./types";
import { engineSessionTitle, getEngineSession, touchEngineSession, upsertEngineSession } from "./engine-sessions";
import { ACP_UPDATE_KINDS, closeMessage, readAvailableCommands, translateSessionUpdate, type AcpStreamState, type AcpToolInfo } from "./acp-translate";
import { recordAcpFrame } from "./acp-trace";
import { AcpSubagents, type AcpHelperSource } from "./acp-subagents";
import { elicitationCard, elicitationContent, type ElicitationCard } from "./acp-elicitation";
import { AcpHistoryBuilder } from "./acp-replay";
import { writeEngineTranscript } from "./engine-transcript-cache";
import { EngineCommandError } from "./errors";
import { approvalEnv } from "../approvals/access";
import { replayApprovals } from "../approvals/broker";
import { engineChildEnv } from "./provider-keys";
import { BrowserHostCalls, type BrowserToolResult } from "../browser-host-calls";
import { recordEngineChatUsage } from "../statistics/engine-usage";
import type { CgroupCounters } from "../engine-crash";
import { readCgroupCounters } from "../engine-crash-host";
import { retainFinishedTurns } from "../memory/retention";
import { statisticsProviderFor } from "../usage/provider-map";
import { normalizeTimeZone } from "../time-zone";
import { validateAgentImages } from "../image-attachments";
import type { RpcAvailableSlashCommand, TodoPhase } from "../pi-types";
import { isRecord } from "../type-guards";
import packageJson from "../../package.json";

/**
 * A live chat session driven over the Agent Client Protocol.
 *
 * ACP (agentclientprotocol.com) is an open JSON-RPC-over-stdio standard for
 * editors driving coding agents — the same protocol Zed, VS Code and JetBrains
 * use. This module is deliberately ENGINE-NEUTRAL: it names no engine, so any
 * ACP server becomes a Cody engine by describing its CLI in an `AcpEngineSpec`
 * (see docs/specs/2026-08-22-acp-engines.md).
 *
 * Unlike the process-per-turn transport this replaced, an ACP session is one
 * long-lived process: one `session/new` up front, then a `session/prompt` per
 * turn. That is closer to how omp's rpc-ui already behaves, which is why this
 * satisfies `EngineSession` without any change to the seam.
 *
 * Two protocol properties shape the code below:
 * - `session/prompt` RESOLVES at end of turn with a stopReason; the streamed
 *   content arrives beforehand as `session/update` notifications. So the
 *   promise settling is the turn boundary, not a message.
 * - `session/cancel` is a NOTIFICATION. It cannot be awaited, and the pending
 *   prompt still resolves (with `cancelled`) — abort must not fabricate its
 *   own terminal event or the UI sees two.
 */

/** How to launch and drive one ACP server. Data, not code, so a new engine is
 * a description rather than a class. */
export interface AcpEngineSpec {
  /** Engine id ("codex"), used for command errors and session ids. */
  readonly id: string;
  /** Human name for messages ("Codex"). */
  readonly name: string;
  /** Absolute path of the resolved engine binary. */
  readonly binaryPath: string;
  /** Argv that puts the binary into ACP stdio mode (["acp"]). */
  readonly args: readonly string[];
  /** Extra environment for the child, merged over process.env. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Where in a tool call's `_meta` this agent puts the real tool NAME.
   *
   * ACP's `title` is a human SENTENCE — one adapter renders a Bash call as
   * "npm run typecheck" — so using it as the name fills Cody's tool chips with
   * whole command lines instead of "Bash". The schema's own `name` field is
   * marked UNSTABLE, which leaves `_meta`, and `_meta` is by definition each
   * agent's own namespace. So the agent that has one says where it is, as a
   * path of keys, and this module never learns any agent's name for itself.
   */
  readonly toolNameMetaPath?: readonly string[];
  /**
   * Where the agent's own helper agents can be read, so they show as Cody's helper chips and
   * windows. ACP carries nothing of their work, so an engine that keeps their logs says how to
   * read them (acp-subagents.ts); `parentId` is the agent's own session id, known once it starts.
   */
  readonly helperSource?: (parentId: () => string | null) => AcpHelperSource;
  /** Record the shape-only ACP trace unless CODY_ACP_TRACE=0 (an engine whose owner cannot set env vars). Others need CODY_ACP_TRACE=1. */
  readonly traceByDefault?: boolean;
  /**
   * MCP servers to attach to the session, built per Cody session id.
   *
   * A function because the descriptor is session-scoped: Cody's display bridge
   * (open_preview, preview_screenshot, read_app_logs) hands the server a
   * capability token minted for exactly one session. Returning an empty list
   * is normal and must stay cheap — it is what an engine without the bridge,
   * or a server that cannot issue a token, reports.
   */
  readonly mcpServers?: (sessionId: string) => readonly AcpMcpServer[];
  /** One sentence telling the user how to configure this engine, appended
   * when a turn ends with no reply — overwhelmingly the shape of an engine
   * with no model or credentials yet. Engine-specific wording belongs here,
   * not in this module. */
  readonly setupHint?: string;
  /**
   * Opt-in extras, all OFF unless an engine sets them, so an engine that does
   * not (Claude Code, Codex) behaves exactly as before.
   *
   * `clientName`: sent as `clientInfo` at initialize, so the agent is told
   * honestly which program is driving it.
   */
  readonly clientName?: string;
  /** `plan` updates become the session's todo phases. */
  readonly planUpdates?: boolean;
  /** `usage_update` becomes the context gauge (get_state `contextUsage`). */
  readonly usageUpdates?: boolean;
  /** `session_info_update` titles rename the session's index row. */
  readonly titleUpdates?: boolean;
  /** A `session/prompt` sent while a turn runs steers that turn (the agent's
   * documented behavior) instead of being refused as busy. */
  readonly promptSteers?: boolean;
  /** The agent's questions (`elicitation/create`, form mode) become the same
   * question card an omp `ask` gets: advertised at initialize, answered with the
   * card's answer, declined when the form cannot be shown. Without it the agent
   * asks in the chat text. */
  readonly elicitation?: boolean;
  /** Plain words shown instead of the raw error when the agent answers
   * JSON-RPC -32000 "Authentication required". */
  readonly authRequiredMessage?: string;
  /** Called with the model and thought-level selectors every time a session
   * opens or republishes them, so an adapter can cache what the account offers. */
  readonly onConfigOptions?: (surface: { models: AcpModelSurface | null; thought: AcpModelSurface | null }) => void;
  /**
   * Opt-in: when the agent publishes no `modes` field, a `mode` select in
   * `configOptions` is the session's mode surface, switched with
   * `session/set_config_option` (Antigravity's shape). Off for engines that
   * publish both (Claude Code, Codex), which keep `modes` and `set_mode`.
   */
  readonly modeConfigOption?: boolean;
  /** The mode the PERSON last chose for this engine, or null. Applied to every
   * new and resumed session before the first prompt, through the same call a
   * click in the composer makes. Cody never picks a mode on its own. */
  readonly preferredMode?: () => string | null;
  /** Called with the mode id each time the person picks one in the composer. */
  readonly onModeChosen?: (modeId: string) => void;
  /** Plain-words display names for mode ids, replacing the agent's own name. */
  readonly modeNames?: Readonly<Record<string, string>>;
  /**
   * The agent replays the whole conversation as `session/update`s when a
   * session is loaded (Antigravity). Cody keeps that replay as the chat's
   * HISTORY (get_messages), never as a live run, and saves the list in its own
   * store (engine-transcript-cache.ts) so a chat opened before the agent has
   * started still paints. Off: a load's updates are handled as before.
   */
  readonly replaysHistory?: boolean;
}

/**
 * A stdio MCP server offered to the agent at session/new (ACP's
 * `McpServerStdio`). The `type` field is deliberately absent: the shape is
 * discriminated by its absence, and at least one adapter reads a stdio server
 * as `!("type" in server)` — adding `type: "stdio"` makes it silently ignore
 * the server, i.e. tools that never appear and no error anywhere.
 */
export interface AcpStdioMcpServer {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: ReadonlyArray<{ name: string; value: string }>;
}

/** ACP's `McpServerHttp`, offered only to an agent that reports `mcpCapabilities.http`. Headers are a LIST of {name, value} pairs, like env. */
export interface AcpHttpMcpServer {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ name: string; value: string }>;
}

export type AcpMcpServer = AcpStdioMcpServer | AcpHttpMcpServer;

/** Commands this transport can honestly serve. Everything else throws
 * "unsupported", which the UI is built to tolerate by hiding the surface.
 *
 * `set_model` is here because the transport implements it — but implementing
 * it is not the same as the AGENT offering models, so it still answers
 * "unsupported" per session when the agent published no model selector (see
 * setModel). A command in this set is a promise about Cody, not about the
 * engine on the other end of the pipe. */
const SUPPORTED_COMMANDS = new Set(["prompt", "steer", "abort", "get_state", "get_messages", "get_commands", "respond_permission", "extension_ui_response", "set_model", "set_mode", "set_thinking_level", "cycle_thinking_level", "host_tool_result"]);
interface AcpPromptCapabilities {
  image: boolean;
  steering: boolean;
}

/** Read only the two extension capabilities Cody can faithfully implement.
 * Both are negotiated at initialize, before a session exists. */
export function readPromptCapabilities(raw: unknown): AcpPromptCapabilities {
  if (!raw || typeof raw !== "object") return { image: false, steering: false };
  const response = raw as { agentCapabilities?: { promptCapabilities?: { image?: unknown } }; _meta?: { steering?: { supported?: unknown } } };
  return {
    image: response.agentCapabilities?.promptCapabilities?.image === true,
    steering: response._meta?.steering?.supported === true,
  };
}

/** Whether the agent accepts `McpServerHttp` descriptors; ACP forbids sending one to an agent that did not say so. */
export function readMcpHttpCapability(raw: unknown): boolean {
  if (!isRecord(raw) || !isRecord(raw.agentCapabilities) || !isRecord(raw.agentCapabilities.mcpCapabilities)) return false;
  return raw.agentCapabilities.mcpCapabilities.http === true;
}

/** One choice the AGENT offered for a permission request. Cody renders the
 * agent's own options rather than inventing Allow/Deny buttons: only the agent
 * knows whether "always" is on the table, and `kind` is what tells the UI
 * which choice is the dangerous one. */
export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

/** The two answers the protocol allows. */
type PermissionOutcome = { outcome: "cancelled" } | { outcome: "selected"; optionId: string };

/** A permission request waiting on a human. */
interface PendingPermission {
  requestId: string;
  toolCall: unknown;
  options: AcpPermissionOption[];
  /** Settles the JSON-RPC request the agent is blocked on. */
  settle: (outcome: PermissionOutcome) => void;
}

/** The protocol's three answers to a question; `accept` carries the typed field values. */
type ElicitationReply =
  | { action: "accept"; content: Record<string, string | number | boolean | string[]> }
  | { action: "decline" }
  | { action: "cancel" };

/** A question waiting on a human: the card shown and how to settle the agent's request. */
interface PendingElicitation {
  id: string;
  card: ElicitationCard;
  event: EngineEvent;
  settle: (reply: ElicitationReply) => void;
}

/** Only the shapes Cody can render; an option missing a field is dropped
 * rather than shown as a button that means nothing. */
function readPermissionOptions(raw: unknown): AcpPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const kinds = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { optionId, name, kind } = entry as Record<string, unknown>;
    if (typeof optionId !== "string" || typeof name !== "string") return [];
    if (typeof kind !== "string" || !kinds.has(kind)) return [];
    return [{ optionId, name, kind: kind as AcpPermissionOption["kind"] }];
  });
}

/**
 * The model selector one ACP agent published for one session, normalized.
 *
 * ACP carries model selection as SESSION state, not as a global catalog: it
 * only exists once `session/new` (or `session/load`) has answered, and its
 * contents are whatever that agent, signed in to that account, can reach. So
 * there is nothing for a sessionless route to read, and `/api/models` answers
 * `catalogSource: "session"` for these engines rather than handing back the
 * catalog of some other engine that happens to be installed.
 *
 * TWO wire shapes are live in the ecosystem at once, and both are handled
 * because both were measured against a real agent:
 *
 *  - CONFIG OPTIONS (current spec, @agentclientprotocol/sdk 1.4.0). The
 *    `session/new` response carries `configOptions: SessionConfigOption[]`;
 *    the model one is the entry whose `category` is `"model"`, a
 *    `type: "select"` with `currentValue` and `options`. Changes arrive as a
 *    `session/update` of `sessionUpdate: "config_option_update"` carrying the
 *    full set again, and switching is
 *    `session/set_config_option {sessionId, configId, value}`, whose response
 *    is once more the full set. Both installed adapters use this shape.
 *
 *  - SESSION MODEL STATE (the older field, still shipped). `session/new`
 *    carries `models: {availableModels: [{modelId, name, description}],
 *    currentModelId}`; changes arrive as `current_model_update`; switching is
    `session/set_model {sessionId, modelId}`. This shape is still present in
    some agent implementations.
 *
 * `configId` is what tells the two apart at switch time: a string means the
 * config-option call, `null` means the `session/set_model` call. Nothing here
 * names an engine — the shape decides, and an agent that publishes neither
 * yields `null` and gets an honest "unsupported" when asked to switch.
 */
export interface AcpModelSurface {
  /** Config-option id for `session/set_config_option`, or null when the agent
   * published the older `models` field and switching goes through
   * `session/set_model`. */
  configId: string | null;
  /** The value id currently selected. */
  current: string;
  /** Everything selectable, flattened out of ACP's optionally-grouped list. */
  options: Array<{ value: string; name: string; description?: string }>;
}

function optionEntry(raw: unknown): { value: string; name: string; description?: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const { value, name, description } = raw as Record<string, unknown>;
  if (typeof value !== "string" || !value) return null;
  return {
    value,
    // `name` is required by the schema, but an agent that omits it leaves the
    // id, which reads fine — better than dropping a model the user has.
    name: typeof name === "string" && name ? name : value,
    ...(typeof description === "string" && description ? { description } : {}),
  };
}

/** ACP's `SessionConfigSelectOptions` is either a flat list of options or a
 * list of `{group, name, options}`. Cody renders one list, so a grouped
 * payload is flattened rather than dropped. */
function readSelectOptions(raw: unknown): Array<{ value: string; name: string; description?: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const flat = optionEntry(entry);
    if (flat) return [flat];
    const group = entry as { options?: unknown } | null;
    if (!group || typeof group !== "object" || !Array.isArray(group.options)) return [];
    return group.options.flatMap((option) => {
      const parsed = optionEntry(option);
      return parsed ? [parsed] : [];
    });
  });
}

/**
 * Pick the MODEL selector out of an agent's `configOptions`.
 *
 * `category` is the schema's own hint for exactly this ("help Clients
 * distinguish broadly common selectors … model selector vs session mode
 * selector"), and clients "MUST handle missing or unknown categories
 * gracefully" — so a bare `id` of "model" is accepted as the fallback, and an
 * agent that publishes neither yields nothing rather than a guess. A mode,
 * effort or fast-mode selector must never be mistaken for the model one: the
 * user would be switching their permission mode from the model picker.
 */
export function readConfigOptionModels(raw: unknown): AcpModelSurface | null {
  if (!Array.isArray(raw)) return null;
  const selects = raw.filter((entry): entry is Record<string, unknown> =>
    Boolean(entry) && typeof entry === "object" && (entry as Record<string, unknown>).type === "select");
  const option = selects.find((entry) => entry.category === "model")
    ?? selects.find((entry) => entry.id === "model");
  if (!option || typeof option.id !== "string" || typeof option.currentValue !== "string") return null;
  const options = readSelectOptions(option.options);
  if (options.length === 0) return null;
  return { configId: option.id, current: option.currentValue, options };
}

/** The older `models` field of a `session/new` / `session/load` response
 * (`SessionModelState`), whose entries key on `modelId` rather than `value`. */
export function readSessionModelState(raw: unknown): AcpModelSurface | null {
  if (!raw || typeof raw !== "object") return null;
  const state = raw as { availableModels?: unknown; currentModelId?: unknown };
  if (!Array.isArray(state.availableModels)) return null;
  const options = state.availableModels.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { modelId, name, description } = entry as Record<string, unknown>;
    if (typeof modelId !== "string" || !modelId) return [];
    return [{
      value: modelId,
      name: typeof name === "string" && name ? name : modelId,
      ...(typeof description === "string" && description ? { description } : {}),
    }];
  });
  if (options.length === 0) return null;
  const current = typeof state.currentModelId === "string" && state.currentModelId
    ? state.currentModelId
    : options[0].value;
  return { configId: null, current, options };
}

/**
 * An ACP session's MODES: the agent's own permission postures ("ask before
 * edits", "accept edits", "don't ask"), published on `session/new` as
 * `modes: {availableModes: [{id, name, description}], currentModeId}`, changed
 * with `session/set_mode {sessionId, modeId}` and announced back as a
 * `current_mode_update`. Both installed ACP agents that offer modes use this
 * one shape (measured against Codex's adapter).
 *
 * Modes are the ACP counterpart of omp's approval-mode setting, but they are
 * per SESSION and chosen by the agent, so they belong in the composer next to
 * the model picker rather than in Settings. An agent that publishes none gets
 * `null` here and no picker.
 */
export interface AcpModeSurface {
  current: string;
  options: Array<{ id: string; name: string; description?: string }>;
  /** Set when the modes came from a `mode` select in `configOptions` (see
   * AcpEngineSpec.modeConfigOption); null/absent for the `modes` field. */
  configId?: string | null;
}

/**
 * The mode select out of `configOptions` (`category` or id `mode`). Used only
 * for an engine that opts in, and only when the response has no `modes` field.
 */
export function readModeConfigSurface(raw: unknown): AcpModeSurface | null {
  if (!Array.isArray(raw)) return null;
  const option = raw.find((entry): entry is Record<string, unknown> =>
    Boolean(entry) && typeof entry === "object" && (entry as Record<string, unknown>).type === "select"
    && ((entry as Record<string, unknown>).category === "mode" || (entry as Record<string, unknown>).id === "mode"));
  if (!option || typeof option.id !== "string" || typeof option.currentValue !== "string") return null;
  const options = readSelectOptions(option.options).map(({ value, name, description }) => ({
    id: value,
    name,
    ...(description ? { description } : {}),
  }));
  if (options.length === 0) return null;
  return { current: option.currentValue, options, configId: option.id };
}

export function readModeSurface(response: unknown): AcpModeSurface | null {
  if (!response || typeof response !== "object") return null;
  const modes = (response as { modes?: unknown }).modes;
  if (!modes || typeof modes !== "object") return null;
  const state = modes as { availableModes?: unknown; currentModeId?: unknown };
  if (!Array.isArray(state.availableModes)) return null;
  const options = state.availableModes.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { id, name, description } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !id) return [];
    return [{
      id,
      name: typeof name === "string" && name ? name : id,
      ...(typeof description === "string" && description ? { description } : {}),
    }];
  });
  if (options.length === 0) return null;
  const current = typeof state.currentModeId === "string" && state.currentModeId ? state.currentModeId : options[0].id;
  return { current, options };
}

/**
 * The model selector out of a `session/new`, `session/load` or
 * `session/set_config_option` response — whichever shape the agent speaks.
 *
 * Config options win when both are present: that is the shape the current
 * spec defines, and an agent shipping both is mid-migration, with the older
 * field the one more likely to be stale.
 */
export function readModelSurface(response: unknown): AcpModelSurface | null {
  if (!response || typeof response !== "object") return null;
  const body = response as { configOptions?: unknown; models?: unknown };
  return readConfigOptionModels(body.configOptions) ?? readSessionModelState(body.models);
}

/**
 * The thought-level (thinking effort) selector out of `configOptions`: the
 * select whose category or id is `thought_level`. Null when the agent offers
 * none; never confused with the model or mode selectors.
 */
export function readThoughtSurface(raw: unknown): AcpModelSurface | null {
  if (!Array.isArray(raw)) return null;
  const option = raw.find((entry): entry is Record<string, unknown> =>
    Boolean(entry) && typeof entry === "object" && (entry as Record<string, unknown>).type === "select"
    && ((entry as Record<string, unknown>).category === "thought_level" || (entry as Record<string, unknown>).id === "thought_level"));
  if (!option || typeof option.id !== "string" || typeof option.currentValue !== "string") return null;
  const options = readSelectOptions(option.options);
  if (options.length === 0) return null;
  return { configId: option.id, current: option.currentValue, options };
}

/** Grace period between SIGTERM and SIGKILL when tearing a session down. */
const KILL_GRACE_MS = 3_000;
/** An agent whose output has ended is on its way out: how long its exit gets to be reported. */
const EXIT_REPORT_MS = 2_000;
/** After `session/load` answers, a replay that was still arriving is waited for until it has been quiet this long, and never longer than the cap. */
const REPLAY_QUIET_MS = 100;
const REPLAY_QUIET_CAP_MS = 2_000;
/** How much agent stderr is kept to explain a failed start. */
const STDERR_TAIL_LIMIT = 4_000;

type AcpPromptContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string; text: string } };

interface AcpMessage {
  role: string;
  content: unknown;
  [key: string]: unknown;
}

/** The steering extension's public response vocabulary. Both published
 * adapters return these values; unknown results are rejected rather than
 * guessed into a successful send. */
function readSteeringOutcome(raw: unknown): "injected" | "startedNewTurn" | "promptRequired" | "failed" | null {
  if (!raw || typeof raw !== "object") return null;
  const outcome = (raw as { outcome?: unknown }).outcome;
  return outcome === "injected" || outcome === "startedNewTurn" || outcome === "promptRequired" || outcome === "failed"
    ? outcome
    : null;
}

/** Node streams → the Web streams the SDK's ndJsonStream expects. */
function webStreams(child: ChildProcess): { input: ReadableStream<Uint8Array>; output: WritableStream<Uint8Array> } {
  const stdout = child.stdout;
  const stdin = child.stdin;
  if (!stdout || !stdin) throw new Error("ACP child process has no stdio pipes");
  return {
    input: Readable.toWeb(stdout) as ReadableStream<Uint8Array>,
    output: Writable.toWeb(stdin) as WritableStream<Uint8Array>,
  };
}

export { translateSessionUpdate, type AcpStreamState, type AcpTranslateOptions } from "./acp-translate";

/**
 * A turn's token usage, from the `PromptResponse.usage` the agent returns when
 * the turn ends. Null when the agent reports none, or reports only zeroes —
 * an empty frame would add nothing and still cost a render.
 *
 * This is the ONE place Cody's usage rule (lib/harness/types.ts: every frame
 * is a delta to ADD) meets ACP cleanly. `PromptResponse.usage` describes the
 * turn that just ended, so consecutive turns sum correctly with no
 * bookkeeping. The `usage_update` NOTIFICATIONS during a turn are cumulative
 * for the session and would double-count against this, which is why they are
 * deliberately not translated.
 *
 * Cost is not read here. ACP's cost shape is not stated to be per-turn, and a
 * cumulative figure added as a delta compounds into a number that is wrong and
 * looks authoritative. Tokens are exact; a missing cost line is honest.
 *
 * Cody's arithmetic is input + output + cacheRead + cacheWrite, and ACP already
 * reports cached reads and writes BESIDE a cache-free input count — verified
 * against a live turn whose four fields summed to its own `totalTokens` — so
 * the mapping needs no subtraction.
 *
 * Exported for the test: the arithmetic is the whole point of the function.
 */
export function readPromptUsage(raw: unknown): EngineUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  const usage: EngineUsage = {
    input: count(source.inputTokens),
    output: count(source.outputTokens),
    cacheRead: count(source.cachedReadTokens),
    cacheWrite: count(source.cachedWriteTokens),
  };
  const total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  return total > 0 ? usage : null;
}

/** Why a turn produced no assistant content, in the user's terms. Exported
 * for the test: the wording is the whole point of the function. */
export function emptyTurnMessage(engineName: string, stopReason: string, setupHint?: string): string {
  switch (stopReason) {
    case "refusal":
      return `${engineName} declined to answer this prompt.`;
    case "max_tokens":
      return `${engineName} hit its output limit before writing a reply.`;
    case "max_turn_requests":
      return `${engineName} reached its tool-call limit for this turn without replying.`;
    case "cancelled":
      return `${engineName} stopped before replying.`;
    default:
      // The overwhelmingly common cause of a clean, empty end_turn: no model
      // or credentials configured, so there was nothing to answer with.
      return `${engineName} ended the turn without a reply.`
        + (setupHint ? ` ${setupHint}` : " If this is a fresh install, it may have no model configured yet.");
  }
}

const ACP_DELIVERY_TTL_MS = 60 * 60 * 1000;
const ACP_DELIVERY_CAP = 500;
/** Updates the agent sends without having started on a prompt. */
const NON_TURN_UPDATES = new Set(["config_option_update", "current_model_update", "current_mode_update", "available_commands_update", "session_info_update"]);

/** How one send learns whether the agent took it: `accept` on the first sign of the turn or the request resolving, `reject` on an explicit error. */
interface AcpDelivery {
  accept(): void;
  reject(message: string): void;
}
const NO_DELIVERY: AcpDelivery = { accept() {}, reject() {} };

interface AcpDeliveryEntry {
  status: "pending" | "delivered" | "failed";
  error?: string;
  text: string;
  imageCount: number;
  behavior: string;
  acceptedAt: number;
  updatedAt: number;
  outcome: Promise<unknown>;
}

export class AcpEngineSession implements EngineSession {
  readonly cwd: string;
  readonly timeZone?: string;
  /** The chat's scratch dir: the agent's `TMPDIR` (lib/disk/scratch.ts). */
  readonly scratchDir: string | null;
  private spec: AcpEngineSpec;
  private _sessionId: string;
  /** The id the AGENT knows this session by (from session/new or session/load). */
  private acpSessionId: string | null = null;
  private child: ChildProcess | null = null;
  private connection: ClientConnection | null = null;
  private listeners: Array<(event: EngineEvent) => void> = [];
  /** Server-side observers (lib/notifications). A set of its own, never `listeners`: an observer is not a viewer. */
  private observers = new Set<(event: EngineEvent) => void>();
  /** Calls the agent made to Cody's browser window through the MCP bridge (open_url, notify, open_file). */
  private readonly browserCalls = new BrowserHostCalls({ hasViewer: () => this.listeners.length > 0, emit: (event) => this.emit(event), chat: () => this });
  private messages: AcpMessage[] = [];
  /** Collects the history a `session/load` replays; null outside a load. */
  private replay: AcpHistoryBuilder | null = null;
  private replayFrames = 0;
  private lastReplayFrameAt = 0;
  /** While set, `emit` says nothing: state absorbed from a replay is not news. */
  private muted = false;
  /** Tool calls in flight, so an update names its call and a result carries its tool. */
  private readonly tools = new Map<string, AcpToolInfo>();
  /** The agent's helper agents, when the engine's spec says where they are logged (helperSource). */
  private readonly subagents: AcpSubagents | null;
  /** Update kinds Cody did not render, counted so a missing feature shows up in one log line instead of as silence. */
  private readonly droppedKinds = new Map<string, number>();
  private droppedLogged = false;
  /** True once this turn produced text or a tool call (an answer, or at least work). */
  private turnVisible = false;
  private onDestroyCallback: (() => void) | null = null;
  private closeListeners = new Set<() => void>();
  private onIdentityChangeCallback: ((oldId: string, newId: string) => void) | null = null;
  private readyPromise: Promise<void> | null = null;
  /**
   * Settles when `initialize` completes — BEFORE `session/new`.
   *
   * The two are not the same question, and conflating them costs a release
   * gate. `initialize` needs no credentials: it proves the binary exists,
   * spawns, and speaks ACP at the version Cody drives. `session/new` is where
   * an agent reaches for the user's account — measured, the Claude adapter
   * HANGS there with none, and Codex answers "Authentication required". So
   * "the engine came up" is answerable in CI and "a session opened" is not.
   */
  private connected = Promise.withResolvers<void>();
  private childExit: Promise<void> | null = null;
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  private _alive = true;
  /** A turn is in flight. ACP's session/prompt resolves only at end of turn,
   * so it runs detached and this is what "busy" means. It opens BEFORE
   * `agent_start` and closes BEFORE `agent_end`: the sidebar's running set is
   * recomputed from isRunning() inside those two events, so a flag that moved
   * after them listed the chat as idle while it ran and as running once done. */
  private turnOpen = false;
  /** Permission requests the agent is blocked on, by request id. */
  private pendingPermissions = new Map<string, PendingPermission>();
  private nextPermissionId = 1;
  /** Questions (`elicitation/create`) waiting on a human, by the id of the card shown. */
  private pendingElicitations = new Map<string, PendingElicitation>();
  private nextElicitationId = 1;
  /** Assistant text of the turn in flight, accumulated for get_messages. */
  private stream: AcpStreamState = { open: false, text: "" };
  /** The agent's own model selector for THIS session, or null when it
   * published none. Captured at session open and kept current from the
   * agent's update notifications — see AcpModelSurface. */
  private models: AcpModelSurface | null = null;
  /** The session's modes, when the agent offers any (see readModeSurface). */
  private modes: AcpModeSurface | null = null;
  /** Capabilities advertised by this particular ACP server at initialize. */
  private promptCapabilities: AcpPromptCapabilities = { image: false, steering: false };
  /** The agent's `thought_level` select for the model in use, when it offers one: the chat's reasoning control. */
  private thought: AcpModelSurface | null = null;
  /** A level picked while a turn ran that the agent would not take then: applied when the turn ends. */
  private deferredThought: string | null = null;
  /** Todo phases from `plan` updates (spec.planUpdates). */
  private plan: TodoPhase[] = [];
  /** Context gauge from `usage_update` (spec.usageUpdates); null tokens: compacted, and not reported since. */
  private contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | null = null;
  /** The gauge as it stood when the compaction running now began. */
  private usageBeforeCompaction: AcpEngineSession["contextUsage"] = null;
  /** The commands the agent itself offers in its `/` menu (`available_commands_update`), as the composer reads them. */
  private availableCommands: RpcAvailableSlashCommand[] = [];
  /** `session/prompt` requests not yet answered: more than one while a steering prompt is out. */
  private promptsInFlight = 0;
  private deliveries = new Map<string, AcpDeliveryEntry>();
  private pendingDeliveries = new Set<AcpDelivery>();
  /** The turn's `session/prompt` deliveries, in the order the requests were written. */
  private turnPrompts: AcpDelivery[] = [];
  /** Resolves when the last in-flight prompt of the turn has answered. */
  private turnSettled: PromiseWithResolvers<void> | null = null;
  /** Recent agent stderr, reported only if the connection fails. */
  private stderrTail = "";
  destroyPromise: Promise<void> | null = null;

  constructor(spec: AcpEngineSpec, options: EngineSessionOptions) {
    this.spec = spec;
    this.cwd = options.cwd && existsSync(options.cwd) ? options.cwd : process.cwd();
    this._sessionId = options.sessionId || `${spec.id}-${randomUUID()}`;
    this.timeZone = normalizeTimeZone(options.timeZone) ?? undefined;
    this.scratchDir = options.scratchDir ?? null;
    const known = options.sessionId ? getEngineSession(options.sessionId) : null;
    if (known?.engineSessionId) this.acpSessionId = known.engineSessionId;
    // Rejected when the first start fails, whether or not anything was waiting on it.
    this.connected.promise.catch(() => {});
    this.subagents = spec.helperSource
      ? new AcpSubagents({
          source: spec.helperSource(() => this.acpSessionId),
          emit: (events) => {
            for (const event of events) this.emit(event);
          },
          turnOpen: () => this.turnOpen,
        })
      : null;
  }

  /** What a translated update needs to know about this session. */
  private translateOptions() {
    return { toolNameMetaPath: this.spec.toolNameMetaPath, provider: this.spec.id, model: this.models?.current, tools: this.tools };
  }

  /** Update kinds Cody had no rendering for, with counts. */
  droppedUpdateKinds(): Record<string, number> {
    return Object.fromEntries(this.droppedKinds);
  }

  liveSubagentFrames(): EngineEvent[] {
    return this.subagents?.liveFrames() ?? [];
  }

  get sessionId(): string {
    return this._sessionId;
  }

  /** The agent owns its transcript storage (often a database of its own), so Cody has
   * no file to read — the empty string is the established signal for that. */
  get sessionFile(): string {
    return "";
  }

  isAlive(): boolean {
    return this._alive;
  }

  /** A TURN is in flight — not merely "the agent process is up". An ACP
   * connection is long-lived, so reporting the process would light the
   * sidebar's running indicator on every idle session, forever. */
  isRunning(): boolean {
    return this._alive && this.turnOpen;
  }

  hasEndedRun(): boolean {
    return this.runEnded;
  }

  hasPendingInput(): boolean {
    return this.pendingPermissions.size > 0 || this.pendingElicitations.size > 0;
  }

  start(): void {
    void this.ensureReady();
  }

  waitUntilReady(): Promise<void> {
    return this.ensureReady();
  }

  onEvent(listener: (event: EngineEvent) => void): () => void {
    this.listeners.push(listener);
    // A page that attaches while a question is open (a reload, a second tab) is shown the card again, as omp does for its dialogs.
    for (const pending of this.pendingElicitations.values()) listener(pending.event);
    // A one-tap approval still waiting (lib/approvals) is shown again too.
    replayApprovals(this.scratchDir, listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index !== -1) this.listeners.splice(index, 1);
      // Nobody left to answer: a waiting call must not hold the agent's turn open.
      if (this.listeners.length === 0) this.browserCalls.rejectAll("The web UI disconnected while the agent was waiting for this host tool");
    };
  }

  observeEvents(observer: (event: EngineEvent) => void): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  announce(event: EngineEvent): void {
    this.emit(event);
  }

  /** The approval the agent is still blocked on under this id, or null once it was answered, cancelled or the turn ended. */
  getPendingPermission(requestId: string): { requestId: string; toolCall: unknown; options: unknown[] } | null {
    const pending = this.pendingPermissions.get(requestId);
    return pending ? { requestId: pending.requestId, toolCall: pending.toolCall, options: pending.options } : null;
  }

  onDestroy(cb: () => void): void {
    this.onDestroyCallback = cb;
  }

  onClose(listener: () => void): () => void {
    if (this.destroyPromise) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  /** Once, whichever way the session ended: destroy or the agent exiting. */
  private notifyClosed(): void {
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) {
      try { listener(); } catch { /* one stream's cleanup must not stop another's */ }
    }
  }

  onIdentityChange(cb: (oldId: string, newId: string) => void): void {
    this.onIdentityChangeCallback = cb;
  }

  async send(command: Record<string, unknown>): Promise<unknown> {
    const type = typeof command.type === "string" ? command.type : "";
    if (!this._alive) throw new EngineCommandError(type, "Session is no longer running", "session_dead");
    const subagentCommand = this.subagents !== null && (type === "get_subagents" || type === "get_subagent_messages");
    if (!SUPPORTED_COMMANDS.has(type) && !subagentCommand) {
      throw new EngineCommandError(
        type,
        `"${type}" is not supported by the ${this.spec.name} engine`,
        "unsupported",
      );
    }
    switch (type) {
      case "prompt":
        this.nameChatAfterFirstPrompt(command);
        return this.deliverOnce(command, (delivery) => this.prompt(command, delivery));
      case "steer":
        return this.deliverOnce(command, (delivery) => this.steer(command, delivery));
      case "abort":
        return this.abort();
      case "respond_permission":
        return this.respondPermission(command);
      case "extension_ui_response":
        return this.respondElicitation(command);
      case "host_tool_result":
        this.browserCalls.answer(command);
        return null;
      case "set_model":
        return this.setModel(command);
      case "set_mode":
        return this.setMode(command);
      case "set_thinking_level":
        return this.setThinkingLevel(command);
      case "cycle_thinking_level":
        return this.cycleThinkingLevel();
      case "get_state":
        return this.buildState();
      case "get_commands":
        return { commands: this.availableCommands.map((command) => ({ ...command })) };
      case "get_subagents":
        return { subagents: this.subagents?.snapshot() ?? [] };
      case "get_subagent_messages":
        return this.subagents?.page(String(command.subagentId ?? ""), Number(command.fromByte) || 0);
      default:
        return { messages: this.messages.map((message) => ({ ...message })) };
    }
  }

  /** A chat made with no first message (the composer creates it before the person sends) is listed by its first prompt, as every other chat is. */
  private nameChatAfterFirstPrompt(command: Record<string, unknown>): void {
    const title = engineSessionTitle(typeof command.message === "string" ? command.message : "");
    if (!title || getEngineSession(this._sessionId)?.title !== "") return;
    try {
      upsertEngineSession(this._sessionId, { engine: this.spec.id, title });
    } catch {
      // A sidecar write failure costs a sidebar label, never the message.
    }
  }

  /** The chat just had activity (a message sent, a turn ended). The session
   * list orders chats by it, for every ACP engine alike. A write failure costs
   * the ordering, never the turn. */
  private noteActivity(): void {
    try {
      touchEngineSession(this._sessionId);
    } catch {
      // The index is bookkeeping; a turn must not depend on it.
    }
  }

  /**
   * The delivery contract every Cody engine keeps: a message sent with a
   * `clientMessageId` reaches the agent at most once. The browser outbox
   * re-sends any message it has not seen acknowledged, so without this a
   * resend after the turn became a second user message and a second reply.
   * A repeat id rejoins the first attempt's outcome; an attempt that failed
   * is forgotten, so the retry reaches the agent for real. A message is
   * `delivered` once the agent has accepted it as a prompt or as steering.
   */
  private deliverOnce(command: Record<string, unknown>, run: (delivery: AcpDelivery) => Promise<unknown>): Promise<unknown> {
    const clientMessageId = typeof command.clientMessageId === "string" && command.clientMessageId ? command.clientMessageId : undefined;
    if (!clientMessageId) return run(NO_DELIVERY);
    const existing = this.deliveries.get(clientMessageId);
    if (existing) return existing.outcome;
    const now = Date.now();
    const entry: AcpDeliveryEntry = {
      status: "pending",
      text: typeof command.message === "string" ? command.message.trim() : "",
      imageCount: Array.isArray(command.images) ? command.images.length : 0,
      behavior: typeof command.type === "string" ? command.type : "prompt",
      acceptedAt: now,
      updatedAt: now,
      outcome: Promise.resolve(null),
    };
    const settle = (status: "delivered" | "failed", error?: string): void => {
      // Final once settled: an agent that streamed a reply did take the prompt,
      // whatever its request later says.
      if (entry.status !== "pending") return;
      entry.status = status;
      entry.updatedAt = Date.now();
      if (error) entry.error = error;
      this.pendingDeliveries.delete(delivery);
      this.emit({ type: "cody_delivery", clientMessageId, status, ...(error ? { error } : {}) });
    };
    const delivery: AcpDelivery = {
      accept: () => settle("delivered"),
      reject: (message) => settle("failed", message),
    };
    entry.outcome = run(delivery).catch((error: unknown) => {
      // Never reached the agent (not ready, bad attachment): forget it so the retry is a real send.
      this.pendingDeliveries.delete(delivery);
      if (this.deliveries.get(clientMessageId) === entry) this.deliveries.delete(clientMessageId);
      throw error;
    });
    this.deliveries.set(clientMessageId, entry);
    this.pruneDeliveries();
    return entry.outcome;
  }

  private pruneDeliveries(): void {
    const now = Date.now();
    for (const [id, entry] of this.deliveries) {
      if (entry.status !== "pending" && entry.updatedAt + ACP_DELIVERY_TTL_MS <= now) this.deliveries.delete(id);
    }
    for (const [id, entry] of this.deliveries) {
      if (this.deliveries.size <= ACP_DELIVERY_CAP) break;
      if (entry.status !== "pending") this.deliveries.delete(id);
    }
  }

  /** What a resuming browser asks (GET /api/agent/<id>?clientMessageId=).
   * `unknown`: this session never saw the id, so sending it is correct.
   * `pending`: sent to the agent, not yet accepted or refused: wait, do not
   * re-send (a re-send is deduped anyway). Then `delivered` or `failed`. */
  getDeliveryLedger(clientMessageIds: string[]): Array<{ clientMessageId: string; status: string; [key: string]: unknown }> {
    this.pruneDeliveries();
    return clientMessageIds.map((clientMessageId) => {
      const entry = this.deliveries.get(clientMessageId);
      if (!entry) return { clientMessageId, status: "unknown" };
      return {
        clientMessageId,
        status: entry.status,
        text: entry.text,
        imageCount: entry.imageCount,
        behavior: entry.behavior,
        acceptedAt: entry.acceptedAt,
        updatedAt: entry.updatedAt,
        ...(entry.error ? { error: entry.error } : {}),
      };
    });
  }

  /**
   * The agent asks Cody's browser window to do something only a page can (the
   * roster in lib/browser-host-tools.ts), through the MCP bridge. Refused at
   * once when no page is attached, except `notify`, which also pushes to the owner's phone. Not a prompt: it puts nothing into the chat.
   */
  callBrowserTool(name: string, args: unknown, signal?: AbortSignal): Promise<BrowserToolResult> {
    return this.browserCalls.request(name, args, signal);
  }

  destroy(): void {
    void this.destroyAndWait();
  }

  async destroyAndWait(): Promise<void> {
    if (this.destroyPromise) return this.destroyPromise;
    if (!this._alive) return;
    this._alive = false;
    this.subagents?.dispose();
    // Whatever was said since the last save goes into the shared memory now; the chat has no later turn to carry it.
    retainFinishedTurns({ chatId: this._sessionId, cwd: this.cwd, messages: this.messages, force: true });
    // Before the connection closes: settling these resolves the agent's own
    // blocked requests, and the UI listener is still attached to hear that
    // the cards are gone.
    this.cancelPendingPermissions();
    this.browserCalls.rejectAll("The chat closed while the agent was waiting for this host tool");
    const pending = this.childExit ?? Promise.resolve();
    this.destroyPromise = pending;
    try {
      this.connection?.close();
    } catch {
      // Closing a already-dead connection is not an error worth surfacing.
    }
    if (this.child) {
      this.child.kill("SIGTERM");
      this.killTimer = setTimeout(() => this.child?.kill("SIGKILL"), KILL_GRACE_MS);
    }
    this.onDestroyCallback?.();
    this.notifyClosed();
    await pending;
  }

  // --------------------------------------------------------------------------
  // Lifecycle

  /**
   * Resolves once the agent has answered `initialize` — it is running and
   * speaks the protocol — without waiting for a session to open.
   *
   * This is what a release gate can assert: `session/new` reaches for
   * credentials CI does not have, and waiting for it would either hang the
   * build or force the gate to carry secrets.
   */
  async waitUntilConnected(): Promise<void> {
    const ready = this.ensureReady();
    // Whichever settles first wins: connect resolving past initialize, or the
    // whole attempt failing. The catch keeps a later rejection from going
    // unhandled once `connected` has already won the race.
    ready.catch(() => {});
    await Promise.race([this.connected.promise, ready]);
  }

  /** Spawn, handshake and open a session — once per instance. */
  private ensureReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.connect().catch((error) => {
        // A failed handshake must not be cached as "ready"; the next attempt
        // re-runs it, and the session reports itself dead meanwhile.
        this.readyPromise = null;
        this._alive = false;
        // Nothing will talk to this agent again, and destroyAndWait() returns
        // early once the session is dead, so a process left running here
        // would outlive the chat.
        this.child?.kill("SIGTERM");
        this.connected.reject(error instanceof Error ? error : new Error(String(error)));
        // A fresh deferred, so a retry is not answered by the failed attempt.
        this.connected = Promise.withResolvers<void>();
        this.connected.promise.catch(() => {});
        // The agent's own stderr is usually the only thing that says WHY —
        // e.g. an ACP extra that was never installed — so it rides along.
        const detail = this.stderrTail.trim();
        const auth = this.authFailure(error);
        const message = auth
          ?? (detail
            ? `${this.spec.name} could not start its ACP server: ${String(error)}\n${detail}`
            : `${this.spec.name} could not start its ACP server: ${String(error)}`);
        this.emit({ type: "notice", level: "error", message });
        throw new Error(message);
      });
    }
    return this.readyPromise;
  }

  private async connect(): Promise<void> {
    const child = spawn(this.spec.binaryPath, [...this.spec.args], {
      cwd: this.cwd,
      // Provider keys saved in Settings ride along with the spec's own
      // variables (lib/harness/provider-keys.ts): the one credential path all
      // five engines share is their environment.
      env: engineChildEnv({ ...(this.scratchDir ? approvalEnv(this.scratchDir) : {}), ...this.spec.env }, { timeZone: this.timeZone, scratchDir: this.scratchDir, workspace: this.scratchDir ? this.cwd : null, sessionId: this._sessionId }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    const atStart = readCgroupCounters();
    this.childExit = new Promise<void>((resolve) => {
      child.once("exit", (code, signal) => { void this.handleExit({ code, signal }, atStart).then(resolve); });
    });
    // stderr is the agent's diagnostics channel, and agents are CHATTY on it:
    // An engine can log dozens of INFO lines per start. Surfacing each as a
    // notice buries the conversation, so it is buffered instead and reported
    // only when it explains a failure — which is precisely where it earns its
    // keep (a missing optional dependency announces itself here and nowhere
    // else).
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_LIMIT);
    });

    const app = new ClientApp();
    this.registerHandlers(app);
    const { input, output } = webStreams(child);
    const wire = ndJsonStream(output, input);
    const connection = app.connect({ writable: wire.writable, readable: wire.readable.pipeThrough(this.sessionUpdateTap()) });
    this.connection = connection;

    const initialized = connection.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      // Claim NOTHING that registerHandlers does not answer. An agent that
      // believes an advertised capability and calls it gets -32601 back;
      // An engine may ignore clientCapabilities and use its own file
      // tools, but this transport exists to carry engines that do not. fs and
      // terminals land here when phase 2 wires their handlers.
      // Questions are the one thing the card pipeline can answer; advertised only for an engine whose spec opts in.
      clientCapabilities: this.spec.elicitation ? { elicitation: { form: {} } } : {},
      ...(this.spec.clientName
        ? { clientInfo: { name: this.spec.clientName, title: this.spec.clientName, version: packageJson.version } }
        : {}),
    });
    const initializedResponse = await initialized;
    this.promptCapabilities = readPromptCapabilities(initializedResponse);
    // The agent is up and speaking ACP. Everything past this point can need
    // the user's account, so this is the last point a check can reach without
    // one.
    this.connected.resolve();

    // Built once and used for BOTH session/load and session/new: a resumed
    // session that lost its MCP servers is a session whose tools silently
    // stopped existing. A builder that throws (an unconfigured capability
    // issuer, say) costs the session its extra tools, never its chat.
    let mcpServers: readonly AcpMcpServer[] = [];
    try {
      const offered = this.spec.mcpServers?.(this._sessionId) ?? [];
      mcpServers = readMcpHttpCapability(initializedResponse) ? offered : offered.filter((server) => !("type" in server));
    } catch {
      mcpServers = [];
    }

    if (this.acpSessionId) {
      // A known session resumes; an agent without loadSession says so and the
      // catch falls through to a fresh session rather than failing the chat.
      const replay = this.spec.replaysHistory
        ? new AcpHistoryBuilder({ toolNameMetaPath: this.spec.toolNameMetaPath, provider: this.spec.id })
        : null;
      this.replay = replay;
      this.replayFrames = 0;
      try {
        const loaded = await connection.agent.request("session/load", { sessionId: this.acpSessionId, cwd: this.cwd, mcpServers });
        if (replay) await this.adoptReplay(replay);
        this.applyModelSurface(readModelSurface(loaded), { announce: false });
        this.openModeSurface(loaded);
        await this.applyPreferredMode();
        this.openThoughtSurface(loaded);
        return;
      } catch {
        this.acpSessionId = null;
        // A load that failed part-way left no conversation to carry on from.
        if (replay) this.messages = [];
      } finally {
        this.replay = null;
      }
    }

    const created = await connection.agent.request("session/new", { cwd: this.cwd, mcpServers });
    // Model selection is session state in ACP, so THIS is the only moment it
    // becomes knowable. Captured before anything can ask for it: get_state is
    // what the composer reads, and a picker that renders one turn late looks
    // like an engine with no models.
    this.applyModelSurface(readModelSurface(created), { announce: false });
    this.openModeSurface(created);
    this.openThoughtSurface(created);
    const newId = (created as { sessionId?: unknown }).sessionId;
    if (typeof newId === "string" && newId) {
      this.acpSessionId = newId;
      upsertEngineSession(this._sessionId, { engine: this.spec.id, engineSessionId: newId, cwd: this.cwd });
      await this.applyPreferredMode();
    }
  }

  /** Keep what the load replayed as the chat's history, once the replay has stopped arriving. */
  private async adoptReplay(replay: AcpHistoryBuilder): Promise<void> {
    // The updates normally come before the answer; one that trails it is still the replay.
    if (this.replayFrames > 0) {
      const started = Date.now();
      while (Date.now() - this.lastReplayFrameAt < REPLAY_QUIET_MS && Date.now() - started < REPLAY_QUIET_CAP_MS) {
        await new Promise((resolve) => setTimeout(resolve, REPLAY_QUIET_MS));
      }
    }
    this.replay = null;
    const history = replay.finish();
    if (history.length === 0) return;
    this.messages.unshift(...(history as AcpMessage[]));
    this.persistTranscript();
  }

  /** Cody's own copy of the transcript, for a chat opened before the agent is up. */
  private persistTranscript(): void {
    if (this.spec.replaysHistory) writeEngineTranscript(this._sessionId, this.messages);
  }

  /**
   * One update of a replay. Transcript kinds go to the history; the few
   * state kinds (plan, context gauge, title, the agent's command list) are
   * applied without a word, as they would be live; everything else (model and
   * mode changes) is left to the load response, which is the agent's current truth.
   */
  private absorbReplayUpdate(update: unknown, kind: string): void {
    this.replayFrames += 1;
    this.lastReplayFrameAt = Date.now();
    if (this.replay?.add(update)) return;
    if (kind !== "plan" && kind !== "plan_update" && kind !== "plan_removed" && kind !== "usage_update" && kind !== "session_info_update" && kind !== "available_commands_update") return;
    this.muted = true;
    try {
      this.handleExtendedUpdate(update);
    } finally {
      this.muted = false;
    }
  }

  /**
   * `session/update` never goes through the SDK. Its router parses every
   * update against a strict schema BEFORE any handler runs: a frame of a kind
   * the SDK does not list (or with a field shaped slightly differently) is
   * answered "Invalid params" and silently never reaches Cody, so an agent's
   * real output could vanish with nothing to count or trace. Reading it off the
   * wire here keeps every frame, in order, for the tolerant translator.
   */
  private sessionUpdateTap(): TransformStream<AnyMessage, AnyMessage> {
    return new TransformStream<AnyMessage, AnyMessage>({
      transform: (message, controller) => {
        const frame: unknown = message;
        if (frame !== null && typeof frame === "object" && !("id" in frame) && "method" in frame && frame.method === "session/update") {
          try {
            this.handleUpdate(frame);
          } catch (error) {
            console.debug(`[Cody] ${this.spec.name} session ${this._sessionId}: a session/update could not be handled:`, error);
          }
          return;
        }
        controller.enqueue(message);
      },
    });
  }

  /** Client-side ACP methods the agent may call on Cody. */
  private registerHandlers(app: ClientApp): void {
    app.onRequest("session/request_permission", (ctx: unknown) => this.requestPermission(ctx));
    if (this.spec.elicitation) app.onRequest("elicitation/create", (ctx: unknown) => this.requestElicitation(ctx));
  }

  /**
   * The agent wants permission for a tool call, and its JSON-RPC request stays
   * open until a human answers. That is the point: this is the only Cody
   * transport with a real approval channel, so the turn genuinely waits rather
   * than auto-approving and telling the user afterwards.
   *
   * There is deliberately NO timeout. An unanswered request is not an error —
   * the user may be reading the diff — and expiring it would either fabricate
   * a refusal the agent then reports as a failure, or worse, an approval.
   * Abort and destroy both settle whatever is outstanding, and the request is
   * carried in get_state so a browser that reloads still finds it.
   */
  private requestPermission(ctx: unknown): Promise<{ outcome: PermissionOutcome }> {
    const params = (ctx && typeof ctx === "object" ? (ctx as { params?: unknown }).params ?? ctx : {}) as Record<string, unknown>;
    const options = readPermissionOptions(params.options);
    const requestId = `perm-${this.nextPermissionId++}`;

    // An agent that offers no option Cody can render leaves nothing to click,
    // so refusing is the only honest answer — approving would grant something
    // the user was never shown.
    if (options.length === 0) {
      this.emit({
        type: "notice",
        level: "warning",
        message: `${this.spec.name} asked for permission but offered no options Cody could show, so it was declined.`,
      });
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }

    const { promise, resolve } = Promise.withResolvers<{ outcome: PermissionOutcome }>();
    const pending: PendingPermission = {
      requestId,
      toolCall: params.toolCall ?? null,
      options,
      settle: (outcome) => {
        if (!this.pendingPermissions.delete(requestId)) return;
        this.emit({ type: "permission_resolved", requestId, outcome: outcome.outcome });
        resolve({ outcome });
      },
    };
    this.pendingPermissions.set(requestId, pending);
    this.emit({ type: "permission_request", requestId, toolCall: pending.toolCall, options });
    return promise;
  }

  /**
   * The agent asks the person something (`elicitation/create`, form mode) and its
   * JSON-RPC request stays open until they answer: the question is shown as the
   * card an omp `ask` form gets (`extension_ui_request` `form`), and the answer
   * is the REPLY to this request, never a prompt. Like an approval it has no
   * timeout; the turn ending, a Stop or the chat closing settles it as
   * cancelled. A form that cannot be shown faithfully is declined with a notice
   * rather than shown with a field missing.
   */
  private requestElicitation(ctx: unknown): Promise<ElicitationReply> {
    const params = isRecord(ctx) && isRecord(ctx.params) ? ctx.params : isRecord(ctx) ? ctx : {};
    const signal = isRecord(ctx) && ctx.signal instanceof AbortSignal ? ctx.signal : null;
    const card = params.mode === "form" && typeof params.message === "string" ? elicitationCard(params.message, params.requestedSchema) : null;
    if (!card) {
      this.emit({
        type: "notice",
        level: "warning",
        message: `${this.spec.name} asked a question Cody cannot show as a form, so it was declined. Answer it in the chat if you can.`,
      });
      return Promise.resolve({ action: "decline" });
    }
    const id = `elicit-${this.nextElicitationId++}`;
    const { promise, resolve } = Promise.withResolvers<ElicitationReply>();
    const event: EngineEvent = { type: "extension_ui_request", id, method: "form", html: card.html };
    const pending: PendingElicitation = {
      id,
      card,
      event,
      settle: (reply) => {
        if (!this.pendingElicitations.delete(id)) return;
        // The page and the notification observer both take the card down on `cancel`, whoever answered.
        this.emit({ type: "extension_ui_request", id: `${id}-done`, method: "cancel", targetId: id });
        resolve(reply);
      },
    };
    this.pendingElicitations.set(id, pending);
    // The agent withdrew it (its step ended without an answer): nothing waits on the card any more.
    signal?.addEventListener("abort", () => pending.settle({ action: "cancel" }), { once: true });
    this.emit(event);
    return promise;
  }

  /** The card's answer: `data` accepts, `cancelled` declines. A stale or foreign id says so instead of throwing. */
  private respondElicitation(command: Record<string, unknown>): { answered: boolean } {
    const id = typeof command.id === "string" ? command.id : "";
    const pending = this.pendingElicitations.get(id);
    if (!pending) return { answered: false };
    if (command.cancelled === true) pending.settle({ action: "decline" });
    else if (isRecord(command.data)) pending.settle({ action: "accept", content: elicitationContent(pending.card, command.data) });
    else return { answered: false };
    return { answered: true };
  }

  /** The question still waiting on this card id, or null once it was answered or ended. */
  getPendingUiRequest(id: string): EngineEvent | null {
    return this.pendingElicitations.get(id)?.event ?? null;
  }

  /** Answer one outstanding request. An unknown id is a stale click — the
   * request was already cancelled or answered in another tab — and says so
   * rather than throwing the whole command. */
  private respondPermission(command: Record<string, unknown>): { answered: boolean } {
    const requestId = typeof command.requestId === "string" ? command.requestId : "";
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return { answered: false };
    const optionId = typeof command.optionId === "string" ? command.optionId : "";
    const chosen = pending.options.find((option) => option.optionId === optionId);
    // No recognised option means deny: an unrecognised id must never be
    // resolved into an approval.
    pending.settle(chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" });
    return { answered: true };
  }

  /**
   * Settle everything outstanding as cancelled. The protocol REQUIRES it on
   * cancellation — "a client [that cancels] MUST respond to all pending
   * session/request_permission requests with this Cancelled outcome" — and a
   * dying session must do it too, or the agent's request never settles.
   */
  private cancelPendingPermissions(): void {
    for (const pending of [...this.pendingPermissions.values()]) {
      pending.settle({ outcome: "cancelled" });
    }
    // A question dies with the turn or the session that asked it, the same way.
    for (const pending of [...this.pendingElicitations.values()]) pending.settle({ action: "cancel" });
  }

  /**
   * The SDK hands a notification CONTEXT to the handler — `{params, signal,
   * agent}` — not the raw params, which is what its own built-in handlers
   * assume (`(ctx) => implementation.cancel(ctx.params)`). Reading `.update`
   * off the context instead of off `ctx.params` silently discarded every
   * frame the agent sent: no streamed text, no thinking, no tool calls, and
   * every turn ending in the "no reply" notice.
   *
   * Both shapes are accepted so a future SDK that passes params directly
   * keeps working; unwrapping is decided by which object actually carries
   * `update`, never by shape-guessing.
   */
  /**
   * Keep the model selector current from the agent's own notifications, so a
   * switch made outside Cody — the user typing `/model` at the agent, or the
   * agent falling back after a rate limit — reaches the composer.
   *
   * Two notifications, one per wire shape: `config_option_update` republishes
   * the whole `configOptions` set, and `current_model_update` carries just the
   * new id for the older `models` shape. Anything else is left to
   * translateSessionUpdate.
   */
  private handleModelUpdate(update: unknown): void {
    if (!update || typeof update !== "object") return;
    const frame = update as { sessionUpdate?: unknown; configOptions?: unknown; modelId?: unknown };
    if (frame.sessionUpdate === "config_option_update") {
      // A republished set with no model selector in it means the agent
      // dropped one it used to offer; keeping the old list would leave a
      // picker whose entries no longer exist.
      this.applyModelSurface(readConfigOptionModels(frame.configOptions), { announce: true });
      const before = this.thought?.current;
      this.thought = readThoughtSurface(frame.configOptions);
      this.reportConfigOptions();
      if (this.thought && this.thought.current !== before) this.announceThought();
      if (this.modes?.configId) this.followModeConfig(readModeConfigSurface(frame.configOptions));
      return;
    }
    if (frame.sessionUpdate === "current_model_update" && typeof frame.modelId === "string" && this.models) {
      this.applyModelSurface({ ...this.models, current: frame.modelId }, { announce: true });
    }
    // The agent changed its own mode — the user typed a command at it, or it
    // escalated after a refusal. The composer's picker must follow.
    const modeFrame = frame as { currentModeId?: unknown; modeId?: unknown };
    const modeId = typeof modeFrame.currentModeId === "string" ? modeFrame.currentModeId : typeof modeFrame.modeId === "string" ? modeFrame.modeId : null;
    if (frame.sessionUpdate === "current_mode_update" && modeId && this.modes && this.modes.options.some((option) => option.id === modeId)) {
      this.modes = { ...this.modes, current: modeId };
      this.emit({ type: "mode_changed", modeId });
    }
  }

  /**
   * Switch the session's mode. `session/set_mode` answers with an empty
   * object; the agent may confirm with a `current_mode_update`, which the
   * handler above absorbs as a no-op when it names the mode just chosen.
   */
  private async setMode(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureReady();
    return this.switchMode(command);
  }

  /** setMode without waiting for readiness: the session open itself uses it. */
  private async switchMode(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.modes) {
      throw new EngineCommandError("set_mode", `${this.spec.name} did not offer modes for this session`, "unsupported");
    }
    const requested = typeof command.modeId === "string" ? command.modeId : "";
    const chosen = this.modes.options.find((option) => option.id === requested);
    if (!chosen) {
      throw new EngineCommandError("set_mode", `${this.spec.name} does not offer a mode called "${requested}" in this session`, "invalid_mode");
    }
    const connection = this.connection;
    if (!connection || !this.acpSessionId) {
      throw new EngineCommandError("set_mode", `${this.spec.name} session is not ready`, "session_dead");
    }
    if (this.modes.configId) {
      const result = await connection.agent.request("session/set_config_option", {
        sessionId: this.acpSessionId,
        configId: this.modes.configId,
        value: chosen.id,
      });
      const republished = readModeConfigSurface((result as { configOptions?: unknown } | null)?.configOptions);
      this.modes = this.named(republished && republished.options.some((option) => option.id === chosen.id)
        ? republished
        : { ...this.modes, current: chosen.id });
    } else {
      await connection.agent.request("session/set_mode", { sessionId: this.acpSessionId, modeId: chosen.id });
      this.modes = { ...this.modes, current: chosen.id };
    }
    this.emit({ type: "mode_changed", modeId: chosen.id });
    if (command.remember !== false) {
      try {
        this.spec.onModeChosen?.(chosen.id);
      } catch {
        // A remembered choice that cannot be saved must not undo the switch.
      }
    }
    return { modeId: chosen.id };
  }

  /** Adopt the modes of a session/new or session/load response. */
  private openModeSurface(response: unknown): void {
    const fromField = readModeSurface(response);
    const surface = fromField ?? (this.spec.modeConfigOption
      ? readModeConfigSurface((response as { configOptions?: unknown } | null)?.configOptions)
      : null);
    this.modes = surface ? this.named(surface) : null;
  }

  /** Apply the mode the person last chose, before the first prompt. */
  private async applyPreferredMode(): Promise<void> {
    let wanted: string | null = null;
    try {
      wanted = this.spec.preferredMode?.() ?? null;
    } catch {
      wanted = null;
    }
    if (!this.modes || !wanted || wanted === this.modes.current || !this.modes.options.some((option) => option.id === wanted)) return;
    // The agent keeps whatever it had if this fails; the composer then shows
    // the mode it reports, never the one that was only wished for.
    await this.switchMode({ modeId: wanted, remember: false }).catch(() => {});
  }

  /** A republished `configOptions` set whose mode changed outside Cody. */
  private followModeConfig(surface: AcpModeSurface | null): void {
    if (!surface || !this.modes) return;
    const next = this.named(surface);
    const changed = next.current !== this.modes.current;
    this.modes = next;
    if (changed) this.emit({ type: "mode_changed", modeId: next.current });
  }

  private named(surface: AcpModeSurface): AcpModeSurface {
    const names = this.spec.modeNames;
    if (!names) return surface;
    return { ...surface, options: surface.options.map((option) => (names[option.id] ? { ...option, name: names[option.id] } : option)) };
  }

  /**
   * Adopt a model selector and, when asked, tell the UI the resolved model
   * changed. `config_update` is the event Cody's session hook already treats
   * as authoritative for the running model, so an ACP switch lands through
   * the same path as omp's — no new client vocabulary for the same fact.
   *
   * Silent at session open (`announce: false`): the state is fetched right
   * after, and an event before any listener is attached is one nobody hears.
   */
  private applyModelSurface(surface: AcpModelSurface | null, options: { announce: boolean }): void {
    const previous = this.models?.current;
    this.models = surface;
    if (!options.announce) return;
    const resolved = this.resolvedModel();
    if (!resolved || resolved.id === previous) return;
    this.emit({ type: "config_update", model: resolved });
  }

  /** The running model as the rest of Cody names one: `{provider, id, name}`.
   * ACP has no provider dimension — one opaque value id is the whole
   * selection — so the ENGINE stands in as the provider, which is what it
   * actually is here. `spec.id` is data on the engine's own descriptor, so
   * this module still names no engine. */
  private resolvedModel(): { provider: string; id: string; name: string } | null {
    if (!this.models) return null;
    const current = this.models.current;
    const match = this.models.options.find((option) => option.value === current);
    return { provider: this.spec.id, id: current, name: match?.name ?? current };
  }

  /**
   * Switch the session's model.
   *
   * The composer's command is omp-shaped (`{provider, modelId}`); only the id
   * carries meaning here, and it is passed through verbatim because it is the
   * agent's own value id, not something Cody may reinterpret.
   *
   * An agent that published no selector answers "unsupported" — the same code
   * a command outside the vocabulary gets, and the one the UI hides on. That
   * is per SESSION, deliberately: whether models can be switched is a fact
   * about the agent and the account behind it, discovered at session/new, and
   * no static capability flag on the adapter could tell the truth about it.
   */
  private async setModel(command: Record<string, unknown>): Promise<{ provider: string; id: string; name: string }> {
    // The selector only exists once a session is open, and the composer can
    // pick a model on a session it has not prompted yet — so this waits for
    // the handshake rather than reporting "no models" on a session that
    // simply has not started.
    await this.ensureReady();
    const surface = this.models;
    if (!surface) {
      throw new EngineCommandError(
        "set_model",
        `${this.spec.name} did not offer a model selection for this session`,
        "unsupported",
      );
    }
    const requested = typeof command.modelId === "string" && command.modelId
      ? command.modelId
      : typeof command.model === "string" ? command.model : "";
    const chosen = surface.options.find((option) => option.value === requested);
    if (!chosen) {
      throw new EngineCommandError(
        "set_model",
        `${this.spec.name} does not offer a model called "${requested}" in this session`,
        "invalid_model",
      );
    }
    const connection = this.connection;
    if (!connection || !this.acpSessionId) {
      throw new EngineCommandError("set_model", `${this.spec.name} session is not ready`, "session_dead");
    }
    if (surface.configId !== null) {
      // The response republishes the whole set, so the agent's own view of
      // what is now selected wins over the value Cody asked for — an agent
      // may clamp or normalize it.
      const result = await connection.agent.request("session/set_config_option", {
        sessionId: this.acpSessionId,
        configId: surface.configId,
        value: chosen.value,
      });
      this.applyModelSurface(readConfigOptionModels((result as { configOptions?: unknown }).configOptions) ?? { ...surface, current: chosen.value }, { announce: true });
      // The response republishes every option the NEW model has: no thought
      // option there means this model has no thinking levels (Antigravity's
      // Orchestrator), so the old selector must go, or a later
      // set_thinking_level is sent to a model that refuses it.
      const republished = result && typeof result === "object" && "configOptions" in result ? result.configOptions : undefined;
      if (Array.isArray(republished)) this.thought = readThoughtSurface(republished);
      this.reportConfigOptions();
    } else {
      // `session/set_model` answers with an empty object; the agent confirms
      // by accepting, and a `current_model_update` may follow.
      await connection.agent.request("session/set_model", {
        sessionId: this.acpSessionId,
        modelId: chosen.value,
      });
      this.applyModelSurface({ ...surface, current: chosen.value }, { announce: true });
    }
    const resolved = this.resolvedModel();
    if (!resolved) throw new EngineCommandError("set_model", `${this.spec.name} reported no model after the switch`, "unsupported");
    return resolved;
  }

  /** Adopt the thought-level selector of a session/new or session/load response. */
  private openThoughtSurface(response: unknown): void {
    this.thought = readThoughtSurface((response as { configOptions?: unknown } | null)?.configOptions);
    this.reportConfigOptions();
  }

  private announceThought(): void {
    const level = this.thought?.current;
    if (level) this.emit({ type: "thinking_level_changed", thinkingLevel: level, configured: level });
  }

  private reportConfigOptions(): void {
    if (!this.spec.onConfigOptions) return;
    try {
      this.spec.onConfigOptions({ models: this.models, thought: this.thought });
    } catch {
      // A cache that cannot be written must not cost the session.
    }
  }

  /** The plain setup error for an agent that is not signed in, or null for any other failure. */
  private authFailure(error: unknown): string | null {
    if (!this.spec.authRequiredMessage) return null;
    const failure = error as { code?: unknown; message?: unknown } | null;
    const text = typeof failure?.message === "string" ? failure.message : String(error);
    return failure?.code === -32000 || /authentication required/i.test(text) ? this.spec.authRequiredMessage : null;
  }

  /** A change is sent to the agent at once, running or not. One it will not take during a turn is kept and sent when the turn ends. */
  private async setThinkingLevel(command: Record<string, unknown>): Promise<{ level: string; deferred?: boolean }> {
    await this.ensureReady();
    const surface = this.thought;
    if (!surface) {
      throw new EngineCommandError("set_thinking_level", `${this.spec.name} did not offer thinking levels for this session`, "unsupported");
    }
    const requested = typeof command.level === "string" ? command.level : "";
    const chosen = surface.options.find((option) => option.value === requested);
    if (!chosen) {
      throw new EngineCommandError("set_thinking_level", `${this.spec.name} does not offer the thinking level "${requested}" for this model`, "invalid_level");
    }
    const connection = this.connection;
    if (!connection || !this.acpSessionId) {
      throw new EngineCommandError("set_thinking_level", `${this.spec.name} session is not ready`, "session_dead");
    }
    // Picking the level in force again drops a pick that was still waiting.
    if (this.deferredThought && chosen.value === surface.current) {
      this.deferredThought = null;
      return { level: chosen.value };
    }
    let result: unknown;
    try {
      result = await connection.agent.request("session/set_config_option", {
        sessionId: this.acpSessionId,
        configId: surface.configId,
        value: chosen.value,
      });
    } catch (error) {
      if (!this.turnOpen) throw error;
      this.deferredThought = chosen.value;
      return { level: chosen.value, deferred: true };
    }
    const republished = result && typeof result === "object" && "configOptions" in result ? result.configOptions : undefined;
    this.deferredThought = null;
    this.thought = readThoughtSurface(republished) ?? { ...surface, current: chosen.value };
    if (republished) this.applyModelSurface(readConfigOptionModels(republished) ?? this.models, { announce: true });
    this.reportConfigOptions();
    this.announceThought();
    return { level: this.thought.current };
  }

  /** The next level the agent offers: the keyboard shortcut's command. */
  private async cycleThinkingLevel(): Promise<{ level: string; deferred?: boolean }> {
    await this.ensureReady();
    const options = this.thought?.options ?? [];
    const at = options.findIndex((option) => option.value === (this.deferredThought ?? this.thought?.current));
    return this.setThinkingLevel({ level: options[(at + 1) % options.length]?.value });
  }

  /** The level kept while a turn ran goes to the agent now; a refusal is said, and the control shows what is in force again. */
  private async applyDeferredThought(level: string): Promise<void> {
    try {
      await this.setThinkingLevel({ level });
    } catch (error) {
      // A newer pick replaced this one while it was on its way: that one decides.
      if (this.deferredThought !== level) return;
      this.deferredThought = null;
      this.emit({ type: "notice", level: "error", message: `${this.spec.name} could not change the reasoning level to "${level}": ${error instanceof Error ? error.message : String(error)}` });
      this.announceThought();
    }
  }

  /** `plan`, `usage_update` and `session_info_update`, each behind its spec flag. */
  private handleExtendedUpdate(update: unknown): void {
    if (!update || typeof update !== "object") return;
    const frame = update as Record<string, unknown>;
    const planEntries = frame.sessionUpdate === "plan"
      ? frame.entries
      : frame.sessionUpdate === "plan_update" && (frame.plan as { type?: unknown } | null | undefined)?.type === "items"
        ? (frame.plan as { entries?: unknown }).entries
        : undefined;
    if (this.spec.planUpdates && Array.isArray(planEntries)) {
      const tasks = planEntries.flatMap((entry): TodoPhase["tasks"] => {
        const item = entry as { content?: unknown; status?: unknown } | null;
        if (!item || typeof item.content !== "string" || !item.content) return [];
        const status = item.status === "completed" || item.status === "in_progress" ? item.status : "pending";
        return [{ content: item.content, status }];
      });
      this.plan = tasks.length > 0 ? [{ name: "Plan", tasks }] : [];
      this.emit({ type: "todo_auto_update" });
    } else if (frame.sessionUpdate === "plan_removed" && this.spec.planUpdates) {
      this.plan = [];
      this.emit({ type: "todo_auto_update" });
    } else if (frame.sessionUpdate === "compaction_update" && frame.status === "completed") {
      // The agent's own new figure may come before this frame or after it; only
      // the one from before the compaction is known to be wrong.
      if (this.usageBeforeCompaction && this.contextUsage === this.usageBeforeCompaction) {
        this.setContextUsage({ tokens: null, contextWindow: this.contextUsage.contextWindow, percent: null });
      }
      this.usageBeforeCompaction = null;
    } else if (frame.sessionUpdate === "compaction_update" && (frame.status === "in_progress" || frame.status === "failed")) {
      const failed = frame.status === "failed";
      this.usageBeforeCompaction = failed ? null : this.contextUsage;
      this.emit({
        type: "notice",
        level: failed ? "warning" : "info",
        message: failed ? `${this.spec.name} could not compact its conversation.` : `${this.spec.name} is compacting its conversation to free up context.`,
      });
    } else if (frame.sessionUpdate === "usage_update" && this.spec.usageUpdates) {
      const used = frame.used;
      const size = frame.size;
      if (typeof used === "number" && typeof size === "number" && Number.isFinite(used) && Number.isFinite(size) && size > 0 && used >= 0) {
        this.setContextUsage({ tokens: used, contextWindow: size, percent: (used / size) * 100 });
      }
    } else if (frame.sessionUpdate === "session_info_update" && this.spec.titleUpdates) {
      const title = typeof frame.title === "string" ? engineSessionTitle(frame.title) : "";
      if (title && getEngineSession(this._sessionId)) upsertEngineSession(this._sessionId, { engine: this.spec.id, title });
    } else if (frame.sessionUpdate === "available_commands_update") {
      this.availableCommands = readAvailableCommands(frame.availableCommands);
      this.emit({ type: "available_commands_update", commands: this.availableCommands.map((command) => ({ ...command })) });
    }
  }

  private setContextUsage(usage: NonNullable<AcpEngineSession["contextUsage"]>): void {
    this.contextUsage = usage;
    this.emit({ type: "context_usage", contextUsage: usage });
  }

  private handleUpdate(payload: unknown): void {
    if (!payload || typeof payload !== "object") return;
    const direct = payload as { update?: unknown; params?: { update?: unknown } };
    const update = direct.update ?? direct.params?.update;
    if (update === undefined) return;
    const frame = update !== null && typeof update === "object" && !Array.isArray(update) ? (update as Record<string, unknown>) : null;
    const kind = typeof frame?.sessionUpdate === "string" ? frame.sessionUpdate : "";
    if (this.replay) {
      this.absorbReplayUpdate(update, kind);
      return;
    }
    recordAcpFrame(this._sessionId, kind || "unknown", update, this.spec.traceByDefault === true);
    // Turn activity is the agent's first visible sign it took the prompt.
    if (this.pendingDeliveries.size > 0 && !NON_TURN_UPDATES.has(kind)) {
      for (const delivery of [...this.pendingDeliveries]) delivery.accept();
    }
    this.handleModelUpdate(update);
    this.handleExtendedUpdate(update);
    const options = this.translateOptions();
    // A helper tool call stays a tool row in the chat; a helper's own work is followed from its log.
    const events = translateSessionUpdate(frame && this.subagents ? this.subagents.observe(frame) : update, this.stream, options);
    if (events.length === 0 && frame) this.countDropped(kind, frame);
    for (const event of events) this.emitTranslated(event);
  }

  /** An update that produced nothing: unknown kinds, and message chunks whose content is a type Cody cannot draw. */
  private countDropped(kind: string, frame: Record<string, unknown>): void {
    let label = "";
    if (!ACP_UPDATE_KINDS.has(kind)) label = kind || "unknown";
    else if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = frame.content as { type?: unknown } | null | undefined;
      const type = typeof content?.type === "string" ? content.type : "none";
      if (type !== "text") label = `${kind}:${type}`;
    } else if (kind === "plan_update" && (frame.plan as { type?: unknown } | undefined)?.type !== "items") label = "plan_update:not_items";
    if (label) this.droppedKinds.set(label, (this.droppedKinds.get(label) ?? 0) + 1);
  }

  /** Emit one translated event, banking finished messages for get_messages. */
  private emitTranslated(event: EngineEvent): void {
    if (event.type === "message_end" && event.message && typeof event.message === "object") {
      this.messages.push(event.message as AcpMessage);
    } else if (event.type === "tool_execution_start") {
      this.turnVisible = true;
    } else if (event.type === "message_update" && Array.isArray(event.content) && event.content.length > 0) {
      this.turnVisible = true;
    }
    this.emit(event);
  }

  /**
   * Put the person's message in the transcript. omp announces every message
   * it reads as a `message_end` for role `user`, and the browser draws a steer
   * from that frame alone; an ACP agent announces none (agy sends no live
   * `user_message_chunk`, Claude Code and Codex send one only while replaying
   * on load). A message sent during a run therefore settled as delivered and
   * showed nowhere until a reload. The assistant text so far is closed first,
   * so the message lands where it was sent and the reply that follows is a new
   * bubble. Every message the agent takes goes through here, the one that
   * starts a turn included: the browser pairs this frame with the bubble it
   * drew when the person pressed Enter.
   */
  private echoUserMessage(content: AcpPromptContent[]): void {
    for (const event of closeMessage(this.stream, this.translateOptions())) this.emitTranslated(event);
    const shown = content.filter((block) => block.type !== "resource" || block.resource.uri !== EMBED_CONTEXT_URI);
    this.emitTranslated({ type: "message_end", message: { role: "user", content: shown, timestamp: Date.now() } });
  }

  // --------------------------------------------------------------------------
  // Commands

  /**
   * Launch a turn and ACKNOWLEDGE it — the turn itself runs detached and
   * reports through events.
   *
   * ACP's `session/prompt` request resolves only when the whole turn ends,
   * but Cody's prompt POST is an acknowledgement that the browser aborts
   * after 30 seconds. Awaiting the turn here made every turn longer
   * than that surface as a FAILED send: the user's message rolled back out
   * of the transcript and into the composer, under a banner promising the
   * prompt never started, while the agent carried on working. The turn

   * engines return as soon as the turn is launched; this now matches them.
   */
  private async prompt(command: Record<string, unknown>, delivery: AcpDelivery): Promise<unknown> {
    await this.ensureReady();
    const connection = this.connection;
    if (!connection || !this.acpSessionId) {
      throw new EngineCommandError("prompt", `${this.spec.name} session is not ready`, "session_dead");
    }
    if (this.turnOpen) {
      // A message sent during a run steers it, by whichever wire the agent offers. A follow-up is not a steer: it waits for the next turn, which these engines cannot queue.
      if ((this.spec.promptSteers || this.promptCapabilities.steering) && command.streamingBehavior !== "followUp") return this.steer(command, delivery);
      throw new EngineCommandError(
        "prompt",
        `The ${this.spec.name} engine runs one turn at a time. Wait for the current turn to finish`,
        "session_busy",
      );
    }
    const prompt = this.promptContent(command, "prompt");
    // Only the prompt that opens the turn is accepted by the turn's activity.
    // A steer is accepted by its own answer: activity from the original
    // prompt says nothing about whether the agent took the steer.
    this.pendingDeliveries.add(delivery);
    this.promptsInFlight = 1;
    this.turnVisible = false;
    this.turnSettled = Promise.withResolvers<void>();
    this.turnOpen = true;
    this.turnPrompts = [];
    this.subagents?.turnChanged();
    // Stamped before the event: the list refetch it triggers must already see it.
    this.noteActivity();
    this.emit({ type: "agent_start" });
    this.emit({ type: "turn_start" });
    this.echoUserMessage(prompt);
    void this.runTurn(connection, prompt, delivery);
    return null;
  }

  /** The agent steers a turn when it receives another `session/prompt` during it.
   * The extra request answers like any prompt; the turn ends when all have. It
   * is never cancelled to make room: the agent forwards the message into the
   * turn that is running. */
  private async steerByPrompt(command: Record<string, unknown>, delivery: AcpDelivery): Promise<{ outcome: string }> {
    const connection = this.connection;
    if (!connection || !this.acpSessionId) {
      throw new EngineCommandError("steer", `${this.spec.name} session is not ready`, "session_dead");
    }
    if (!this.turnOpen) {
      throw new EngineCommandError("steer", `${this.spec.name} has no active turn to steer`, "session_idle");
    }
    const prompt = this.promptContent(command, "steer");
    this.echoUserMessage(prompt);
    this.promptsInFlight += 1;
    void this.runTurn(connection, prompt, delivery);
    return { outcome: "injected" };
  }
  /** Build the exact ACP content array sent on a prompt or steering request.
   * Image bytes are never converted to text or dropped: an agent that did not
   * advertise image input is told the command is unsupported instead. */
  private promptContent(command: Record<string, unknown>, commandType: "prompt" | "steer"): AcpPromptContent[] {
    const imageError = validateAgentImages(command.images);
    if (imageError) throw new EngineCommandError(commandType, imageError, "invalid_images");
    const images = Array.isArray(command.images)
      ? command.images as Extract<AcpPromptContent, { type: "image" }>[]
      : [];
    if (images.length > 0 && !this.promptCapabilities.image) {
      throw new EngineCommandError(commandType, this.spec.name + " did not advertise image prompt support", "unsupported");
    }
    const text = typeof command.message === "string" ? command.message : "";
    // Attached files (a handoff's transcript) travel as embedded resources.
    const resources = Array.isArray(command.resources)
      ? command.resources.flatMap((entry): AcpPromptContent[] => {
        const item = entry as { uri?: unknown; mimeType?: unknown; text?: unknown } | null;
        if (!item || typeof item.uri !== "string" || !item.uri || typeof item.text !== "string") return [];
        return [{
          type: "resource",
          resource: { uri: item.uri, ...(typeof item.mimeType === "string" && item.mimeType ? { mimeType: item.mimeType } : {}), text: item.text },
        }];
      })
      : [];
    return [{ type: "text", text }, ...images.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType })), ...resources];
  }

  /** Inject content into the active ACP turn. This intentionally neither
   * replaces nor settles the turn: the original session/prompt owns its
   * terminal events, including a pre-empted agent cycle. */
  private async steer(command: Record<string, unknown>, delivery: AcpDelivery): Promise<unknown> {
    await this.ensureReady();
    if (this.spec.promptSteers) return this.steerByPrompt(command, delivery);
    if (!this.promptCapabilities.steering) {
      throw new EngineCommandError("steer", this.spec.name + " did not advertise steering support", "unsupported");
    }
    if (!this.turnOpen) {
      throw new EngineCommandError("steer", this.spec.name + " has no active turn to steer", "session_idle");
    }
    const connection = this.connection;
    if (!connection || !this.acpSessionId) {
      throw new EngineCommandError("steer", this.spec.name + " session is not ready", "session_dead");
    }
    const content = this.promptContent(command, "steer");
    const result = await connection.agent.request("_session/steering", {
      sessionId: this.acpSessionId,
      prompt: content,
      // Agents that implement the extension's idle opt-in return
      // promptRequired instead of quietly starting an unowned turn.
      _meta: { steering: { idleBehavior: "promptRequired" } },
    });
    const outcome = readSteeringOutcome(result);
    if (outcome === "injected") {
      this.echoUserMessage(content);
      delivery.accept();
      return result;
    }
    if (outcome === "startedNewTurn") {
      // A server ignored the idle opt-in and raced the original prompt's
      // completion. It has begun a turn Cody cannot own a prompt response
      // for, so stop it rather than leave the UI permanently running.
      await connection.agent.notify("session/cancel", { sessionId: this.acpSessionId }).catch(() => {});
      throw new EngineCommandError("steer", this.spec.name + " started an untracked turn while steering", "session_idle");
    }
    if (outcome === "promptRequired") {
      throw new EngineCommandError("steer", this.spec.name + " no longer has an active turn to steer", "session_idle");
    }
    throw new EngineCommandError("steer", this.spec.name + " did not accept the steering request", "steering_failed");
  }


  /** The detached body of one turn. Never rejects: a failure is reported to
   * the session as events, because by now nobody is awaiting a promise. */
  private async runTurn(connection: ClientConnection, prompt: AcpPromptContent[], delivery: AcpDelivery): Promise<void> {
    const order = this.turnPrompts.push(delivery) - 1;
    let counted = false;
    /** True when this answer is the last one outstanding (always, without steering). */
    const settle = (): boolean => {
      if (!counted) {
        counted = true;
        this.promptsInFlight -= 1;
      }
      return this.promptsInFlight <= 0;
    };
    try {
      const result = await connection.agent.request("session/prompt", {
        sessionId: this.acpSessionId,
        prompt,
      });
      // An answer proves the agent has every prompt written after this one. An agent that steers by another prompt (agy) answers the running request the moment it takes the new one, and answers the new one only when the whole turn ends, so the later messages are settled here rather than then. One it refused has already failed, and a settled delivery never changes.
      for (const taken of this.turnPrompts.slice(order)) taken.accept();
      const usage = readPromptUsage((result as { usage?: unknown }).usage);
      if (!settle()) {
        if (usage) this.accountUsage(usage);
        await this.turnSettled?.promise;
        return;
      }
      const answered = this.turnVisible;
      const stopReason = (result as { stopReason?: unknown }).stopReason;
      const reason = typeof stopReason === "string" ? stopReason : "end_turn";
      this.finishTurn();
      if (usage) this.accountUsage(usage);
      // A turn that ends having said NOTHING leaves the user staring at their
      // own message wondering if anything happened. It is the normal shape of
      // an agent that has no model configured yet — the ACP layer sees a clean
      // end_turn with no content — so the silence gets explained rather than
      // rendered as a void.
      if (!answered) this.emit({ type: "notice", level: "warning", message: emptyTurnMessage(this.spec.name, reason, this.spec.setupHint) });
      this.emit({ type: "turn_end" });
      this.emit({ type: "agent_end", stopReason: reason });
      this.turnSettled?.resolve();
    } catch (error) {
      const last = settle();
      const auth = this.authFailure(error);
      const message = auth ?? `${this.spec.name}: ${String(error)}`;
      // An explicit refusal: the message never ran, so the client may retry it.
      delivery.reject(message);
      if (!(await this.agentDied())) this.emit({ type: "notice", level: "error", message });
      if (!last) {
        // Only the last outstanding request releases the turn.
        await this.turnSettled?.promise;
        return;
      }
      this.finishTurn();
      this.emit({ type: "turn_end" });
      this.emit({ type: "agent_end", stopReason: "error" });
      this.turnSettled?.resolve();
    }
  }

  /** The agent's process is gone. In the middle of a turn that is an engine that died: said before the close, while run recovery still listens and can start the chat again. One that leaves between turns is no trouble, the next message starts it. */
  private async handleExit(exit: { code: number | null; signal: string | null }, atStart: CgroupCounters): Promise<void> {
    if (this.killTimer) clearTimeout(this.killTimer);
    this.killTimer = null;
    const inTurn = this.isRunning();
    this._alive = false;
    if (inTurn) {
      try {
        // Loaded here because run recovery reaches back to the engines.
        const { reportEngineExit } = await import("../engine-exit");
        this.emit({ ...reportEngineExit(this, { ...exit, stderrTail: this.stderrTail }, { atStart, title: getEngineSession(this._sessionId)?.title || null }) });
      } catch (error) {
        console.warn(`[engine] could not report why the ${this.spec.name} process of chat ${this._sessionId} ended: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.notifyClosed();
  }

  /**
   * Did this turn fail because the agent's process died? Its pipes close a
   * moment before the exit arrives, so an ended output waits for it, and for
   * the report, which has told everybody by the time this answers.
   */
  private async agentDied(): Promise<boolean> {
    const { child } = this;
    if (!child || this.destroyPromise) return false;
    const gone = () => child.exitCode !== null || child.signalCode !== null;
    if (!gone() && !child.stdout?.readableEnded && !child.stdout?.destroyed) return false;
    await Promise.race([this.childExit, new Promise((resolve) => { setTimeout(resolve, EXIT_REPORT_MS).unref(); })]);
    return gone();
  }

  /** Close the open assistant message and bank it for get_messages. Any
   * permission still outstanding dies with the turn that raised it: nothing
   * will act on the answer now, and leaving the card on screen invites a
   * click that does nothing. */
  private finishTurn(): void {
    this.cancelPendingPermissions();
    for (const event of closeMessage(this.stream, this.translateOptions())) this.emitTranslated(event);
    this.persistTranscript();
    // Saved into the shared long-term memory by Cody, on the server; nothing is sent to the engine, and a failure never reaches the turn.
    retainFinishedTurns({ chatId: this._sessionId, cwd: this.cwd, messages: this.messages });
    this.subagents?.turnChanged();
    this.tools.clear();
    if (this.droppedKinds.size > 0 && !this.droppedLogged) {
      this.droppedLogged = true;
      console.debug(`[Cody] ${this.spec.name} session ${this._sessionId}: dropped session/update kinds ${JSON.stringify(this.droppedUpdateKinds())} (CODY_ACP_TRACE=1 records their shapes; 0 switches an on-by-default trace off)`);
    }
    // Closed before the caller's `agent_end`, and stamped before it so the list refetch that event triggers sees the new order.
    this.turnOpen = false;
    this.noteActivity();
    if (this.deferredThought) void this.applyDeferredThought(this.deferredThought);
  }

  /** session/cancel is a notification: the in-flight prompt still resolves
   * (with stopReason "cancelled") and emits the terminal events, so this must
   * not emit its own or the UI would see the turn end twice. */
  private async abort(): Promise<null> {
    // Ordered before the notification, not after: the protocol says a client
    // that cancels MUST answer every outstanding permission request with
    // `cancelled`, and an agent that is blocked on one cannot act on the
    // cancellation until it is unblocked.
    this.cancelPendingPermissions();
    const connection = this.connection;
    if (connection && this.acpSessionId) {
      try {
        await connection.agent.notify("session/cancel", { sessionId: this.acpSessionId });
      } catch {
        // The prompt's own rejection path reports the failure.
      }
    }
    return null;
  }

  /**
   * The browser reconciles every 15 seconds by asking whether the turn is
   * still live, and `isStreaming || isPromptRunning || isCompacting` is the
   * ONLY evidence it accepts. Hard-coding isStreaming:false told it every
   * turn past 15 seconds had finished: it ended the run, unlocked the
   * composer under a still-working agent, and dropped the turn's real
   * terminal events. These now follow the live turn, as the turn engines' do.
   */
  private buildState(): Record<string, unknown> {
    const running = this.turnOpen;
    return {
      sessionId: this._sessionId,
      model: this.resolvedModel(),
      // The engine's OWN models, for the composer's picker. They live here
      // rather than in /api/models because in ACP they ARE session state:
      // there is no sessionless catalog to fetch, and the list an agent
      // publishes depends on the account it opened the session with. An
      // agent that offered no selector reports an empty list and
      // `modelSelectable: false`, which is the honest way to hide the picker
      // — as opposed to what this used to do, which was report no model at
      // all and let /api/models answer with omp's catalog instead.
      availableModels: this.models
        ? this.models.options.map((option) => ({
          provider: this.spec.id,
          id: option.value,
          name: option.name,
          ...(option.description ? { description: option.description } : {}),
        }))
        : [],
      modelSelectable: this.models !== null,
      imageSupported: this.promptCapabilities.image,
      steeringSupported: this.promptCapabilities.steering || this.spec.promptSteers === true,
      ...(this.thought
        ? {
          thinkingLevel: this.thought.current,
          configuredThinkingLevel: this.thought.current,
          thinkingLevels: this.thought.options.map((option) => option.value),
          ...(this.deferredThought ? { pendingThinkingLevel: this.deferredThought } : {}),
        }
        : {}),
      ...(this.spec.planUpdates ? { todoPhases: this.plan } : {}),
      ...(this.spec.usageUpdates ? { contextUsage: this.contextUsage } : {}),
      // The agent's own permission postures, for a composer control that
      // exists only when the agent offers one — nothing here is invented.
      availableModes: this.modes ? this.modes.options.map((option) => ({ ...option })) : [],
      currentModeId: this.modes?.current ?? null,
      isStreaming: running,
      isPromptRunning: running,
      isCompacting: false,
      messageCount: this.messages.length,
      queuedMessageCount: 0,
      sessionFile: "",
      cwd: this.cwd,
      // Carried in state, not only in the event stream: a reload drops the
      // events it already missed, and a turn blocked on an approval nobody
      // can see any more is a session that looks hung.
      pendingPermissions: [...this.pendingPermissions.values()].map((entry) => ({
        requestId: entry.requestId,
        toolCall: entry.toolCall,
        options: entry.options,
      })),
      // The same for a question: the card's event is replayed to a stream that attaches later, but a page that
      // loads its state first (a new chat, a reload) must be able to find the open question here too.
      pendingUiRequests: [...this.pendingElicitations.values()].map((entry) => entry.event),
    };
  }

  /**
   * A finished turn's tokens: shown to the open page, and written to Cody's own
   * usage log (lib/statistics/engine-usage) so Statistics counts the chat. The
   * engine's transcript is in its own format, so this is the only record.
   */
  private accountUsage(usage: EngineUsage): void {
    this.emit({ type: "usage_event", usage });
    recordEngineChatUsage(
      { chat: this._sessionId, provider: statisticsProviderFor(this.spec.id), model: this.resolvedModel()?.id ?? "", cwd: this.cwd },
      usage,
    );
  }

  private runEnded = false;

  private emit(event: EngineEvent): void {
    if (this.muted) return;
    if (event.type === "agent_end") this.runEnded = true;
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // One bad subscriber must not stop the rest of the stream.
      }
    }
    for (const observer of this.observers) {
      try {
        observer(event);
      } catch {
        // An observer is a side channel; it must never reach into the session.
      }
    }
  }
}
