import type { HostToolDefinition } from "./pi-types";
import { ForgeError } from "./forge/client";
import { FORGE_HOST_TOOL, runForgeTool } from "./forge/tool";
import { RECALL_TOOL, RETAIN_TOOL } from "./memory/definition";
import { runRecall, runRetain } from "./memory/tools";
import { RESTORE_FROM_SNAPSHOT_TOOL, runRestoreFromSnapshot } from "./snapshots/tool";
import { APP_LOG_SHADOW_NOTE, DEFAULT_LIMIT, MAX_LIMIT, appLogNotice, formatAppLogDigest, markAppLogsRead, parseSince, readAppLogs } from "./logs/ring";
import { APP_LOG_LEVELS, type AppLogQuery } from "./logs/types";
import { captureLoopbackScreenshot, ScreenshotError } from "./preview-screenshot";
import { isRecord } from "./type-guards";

/**
 * The host tools Cody's SERVER settles for a chat: one definition each, one
 * handler each. omp registers the definitions as host tools (lib/rpc-manager.ts)
 * and answers them here; the ACP bridge (bin/cody-display-mcp.js, route
 * /api/internal/server-tools) offers the same definitions to every ACP engine and
 * answers them here too, so an engine cannot drift from what omp is told.
 * They live on the server because the tokens (forge), the headless Chromium
 * (preview_screenshot) and the app-log ring (read_app_logs) are in this process.
 */

export type ServerToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface ServerToolResult {
  content: ServerToolContent[];
  isError?: boolean;
}

export interface ServerToolContext {
  sessionId: string;
  /** The chat's working directory; forge uses it to find the origin remote. */
  cwd: string;
  /** IANA zone of the message being answered (dates in results are written in it). */
  timeZone?: string;
}

export const PREVIEW_SCREENSHOT_TOOL: HostToolDefinition = {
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
};

export const READ_APP_LOGS_TOOL: HostToolDefinition = {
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
};

const text = (value: string, isError = false): ServerToolResult => ({ content: [{ type: "text", text: value }], ...(isError ? { isError } : {}) });

async function runPreviewScreenshot(args: unknown, context: ServerToolContext): Promise<ServerToolResult> {
  const input = isRecord(args) ? args : {};
  const url = typeof input.url === "string" ? input.url : "";
  try {
    const shot = await captureLoopbackScreenshot(url, {
      width: typeof input.width === "number" ? input.width : undefined,
      height: typeof input.height === "number" ? input.height : undefined,
    });
    const notice = appLogNotice(context.sessionId);
    // A non-PNG result means the ladder had to trade fidelity for a payload
    // that fits one engine message — say so, so the model reads the image for
    // what it is (and knows a smaller viewport is the way to get crisp text).
    const traded = shot.mimeType === "image/png"
      ? ""
      : " Re-encoded as WebP at this size so it fits one message to the engine.";
    return {
      content: [
        { type: "image", data: shot.data, mimeType: shot.mimeType },
        { type: "text", text: `Screenshot of ${shot.url} at ${shot.width}x${shot.height}.${traded}${notice ? ` ${notice}` : ""}` },
      ],
    };
  } catch (error) {
    const message = error instanceof ScreenshotError
      ? `${error.message}${error.hint ? ` ${error.hint}` : ""}`
      : `Screenshot failed: ${error instanceof Error ? error.message : String(error)}`;
    return text(message, true);
  }
}

async function runReadAppLogs(args: unknown, context: ServerToolContext): Promise<ServerToolResult> {
  const input = isRecord(args) ? args : {};
  const requested = typeof input.level === "string" ? input.level : "";
  const query: AppLogQuery = {
    level: APP_LOG_LEVELS.find((candidate) => candidate === requested),
    since: parseSince(input.since, Date.now(), context.timeZone) ?? undefined,
    grep: typeof input.grep === "string" && input.grep !== "" ? input.grep : undefined,
    limit: typeof input.limit === "number" ? input.limit : undefined,
  };
  const digest = readAppLogs(context.sessionId, query);
  // Reading is what clears the notice, and only the model's read does: a
  // UI panel on the same ring must not silence it (see markAppLogsRead).
  markAppLogsRead(context.sessionId);
  return text(formatAppLogDigest(digest, query, context.timeZone));
}

async function runForge(args: unknown, context: ServerToolContext): Promise<ServerToolResult> {
  try {
    return text(await runForgeTool(args, { cwd: context.cwd, timeZone: context.timeZone }));
  } catch (error) {
    // A ForgeError already reads as an instruction ("pass repo as
    // owner/name", "HTTP 404"); anything else is a bug and says so.
    const message = error instanceof ForgeError
      ? error.message
      : `Code host request failed: ${error instanceof Error ? error.message : String(error)}`;
    return text(message, true);
  }
}

async function runRestore(args: unknown, context: ServerToolContext): Promise<ServerToolResult> {
  const outcome = await runRestoreFromSnapshot(args, context);
  return text(outcome.text, outcome.isError);
}

export interface ServerTool {
  definition: HostToolDefinition;
  run(args: unknown, context: ServerToolContext): Promise<ServerToolResult>;
}

export const SERVER_TOOLS: readonly ServerTool[] = [
  { definition: PREVIEW_SCREENSHOT_TOOL, run: runPreviewScreenshot },
  { definition: READ_APP_LOGS_TOOL, run: runReadAppLogs },
  { definition: FORGE_HOST_TOOL, run: runForge },
  { definition: RESTORE_FROM_SNAPSHOT_TOOL, run: runRestore },
  // Shared long-term memory for the engines omp does not run (lib/memory). Offered to an engine only while omp's memory is on
  // (lib/display/engine-tools.ts); omp chats never register them and keep their own recall and retain.
  { definition: RECALL_TOOL, run: runRecall },
  { definition: RETAIN_TOOL, run: runRetain },
];

export function findServerTool(name: string): ServerTool | undefined {
  return SERVER_TOOLS.find((tool) => tool.definition.name === name);
}
