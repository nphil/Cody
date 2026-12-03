/**
 * Engines that run beside omp, one chat at a time (Antigravity): the pure
 * parts of their Settings rows. The server lists them at
 * `GET /api/engines/per-chat` (a bare array; empty when per-chat engines are
 * switched off) and acts through `POST /api/engines/per-chat`.
 */
import type { SearchEntry } from "./search-index";

export const PER_CHAT_ROUTE = "/api/engines/per-chat";

/** One row of GET /api/engines/per-chat (lib/harness/per-chat.ts). */
export interface PerChatEngineRow {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  signedIn: boolean;
  account: string | null;
  interactiveOnly: boolean;
  /** One line describing the engine, shown on its card. */
  tagline: string;
  /** False when Remove would not act on anything of Cody's (a copy Cody did not install). */
  removable: boolean;
  /** The provider id its sign-in card starts a login for. */
  loginProviderId: string;
  models: ReadonlyArray<{ id: string; name: string }>;
}

export type PerChatAction = "install" | "update" | "refresh_models" | "remove";

export interface PerChatActions {
  install: boolean;
  update: boolean;
  remove: boolean;
}

/** Which buttons a row offers. Only an admin changes what is installed. */
export function perChatActions(row: Pick<PerChatEngineRow, "installed" | "removable">, canManage: boolean): PerChatActions {
  return { install: canManage && !row.installed, update: canManage && row.installed, remove: canManage && row.installed && row.removable };
}

/** What one NDJSON line of a POST answer means. */
export type PerChatEvent =
  | { type: "progress"; line: string }
  | { type: "result"; version?: string; models?: number; removed?: boolean; detail?: string }
  | { type: "error"; error: string };

export function parsePerChatLine(line: string): PerChatEvent | null {
  const text = line.trim();
  if (!text) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.type === "progress" && typeof record.line === "string") return { type: "progress", line: record.line };
  if (record.type === "error") return { type: "error", error: typeof record.error === "string" ? record.error : "Failed" };
  if (record.type === "result") {
    return {
      type: "result",
      ...(typeof record.version === "string" ? { version: record.version } : {}),
      ...(typeof record.models === "number" ? { models: record.models } : {}),
      ...(typeof record.removed === "boolean" ? { removed: record.removed } : {}),
      ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
    };
  }
  return null;
}

/** Run one action and stream its progress lines. Resolves with the result event; throws the server's words on failure. */
export async function runPerChatAction(id: string, action: PerChatAction, onProgress: (line: string) => void): Promise<Extract<PerChatEvent, { type: "result" }>> {
  const response = await fetch(PER_CHAT_ROUTE, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
    body: JSON.stringify({ id, action }),
  });
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok || !contentType.includes("ndjson") || !response.body) {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof body?.error === "string" && body.error ? body.error : `HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: Extract<PerChatEvent, { type: "result" }> | null = null;
  const handle = (line: string) => {
    const event = parsePerChatLine(line);
    if (!event) return;
    if (event.type === "progress") onProgress(event.line);
    else if (event.type === "error") throw new Error(event.error);
    else result = event;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      handle(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  handle(buffer + decoder.decode());
  if (!result) throw new Error("The server stopped before it finished");
  return result;
}

const SYSTEM_TRAIL: readonly string[] = ["Cody", "System", "Runs beside omp"];

/**
 * Search rows for the cached list. Nothing at all when the list is empty
 * (switched off); the install row when an engine is not installed; its
 * sign-in row under Providers only once it is installed.
 */
export function perChatSearchEntries(rows: readonly PerChatEngineRow[] | null | undefined): SearchEntry[] {
  const entries: SearchEntry[] = [];
  for (const row of rows ?? []) {
    entries.push({
      id: `per-chat-${row.id}`,
      tab: "system",
      label: row.name,
      description: row.installed ? (row.version ? `v${row.version} · Runs beside omp` : "Runs beside omp") : "Not installed · Runs beside omp, one chat at a time",
      keywords: [row.id, "install", "update", "remove", "per chat", "beside omp"],
      breadcrumb: SYSTEM_TRAIL,
      action: "jump",
    });
    if (row.installed) {
      entries.push({
        id: `per-chat-sign-in-${row.id}`,
        tab: "providers",
        label: `${row.name} sign-in`,
        description: row.signedIn ? (row.account ? `Signed in as ${row.account}` : "Signed in") : `Sign in to ${row.name}.`,
        keywords: [row.id, "sign in", "login", "refresh models"],
        breadcrumb: ["Providers"],
        action: "jump",
      });
    }
  }
  return entries;
}
