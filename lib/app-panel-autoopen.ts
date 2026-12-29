// When a tool result shows a page of a registered app, its panel opens there.
// A result that finished while this page was cut off is caught up on later: its
// tab is selected, nothing opens over the chat. Pure and browser-safe.
import { appPanelOrigin, type AppPanel } from "./app-panels";
import type { AgentMessage } from "./types";

/**
 * The app says so itself, on a line of its own: `Viewer: <address>`. An address
 * that merely occurs in a result (a file that was read, a list of services)
 * opened the app over the person's Preview.
 */
const VIEWER_LINE = /^[ \t]*Viewer:[ \t]+(https?:\/\/[^\s<>"'`\\|]+)[ \t\r]*$/gm;
/** The line stands at the end of an answer; a huge result is not scanned whole. */
const MAX_SCAN = 100_000;
const MAX_REMEMBERED = 256;

/** A tool result with a `Viewer:` line. */
export interface ViewerResult {
  text: string;
  /** When it finished, by the server's clock: orders it against display requests. */
  at: number;
  /** It arrived as it finished. False: read from the transcript or replayed on a reconnect. */
  live: boolean;
}

export function viewerResult(message: AgentMessage | undefined, live: boolean): ViewerResult | null {
  if (message?.role !== "toolResult" || message.isError) return null;
  const at = message.timestamp ?? (live ? Date.now() : null);
  if (at === null) return null;
  const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  return text.includes("Viewer:") ? { text, at, live } : null;
}

/** What a page that was away has to catch up on: the results of the newest turn only, so that opening an old chat changes nothing it has moved on from. */
export function viewerResultsOfLastTurn(messages: readonly AgentMessage[]): ViewerResult[] {
  const results: ViewerResult[] = [];
  for (let index = messages.length - 1; index >= 0 && messages[index].role !== "user"; index -= 1) {
    const result = viewerResult(messages[index], false);
    if (result) results.unshift(result);
  }
  return results;
}

/** The page the last `Viewer:` line of a registered app names. */
export function findAppPanelUrl(text: string, panels: readonly AppPanel[]): { panelId: string; url: string } | null {
  if (panels.length === 0 || !text.includes("Viewer:")) return null;
  const byOrigin = new Map(panels.map((panel) => [appPanelOrigin(panel.url), panel.id]));
  let found: { panelId: string; url: string } | null = null;
  for (const [, raw] of text.slice(-MAX_SCAN).matchAll(VIEWER_LINE)) {
    const origin = appPanelOrigin(raw);
    const panelId = origin === null ? undefined : byOrigin.get(origin);
    if (panelId !== undefined) found = { panelId, url: new URL(raw).href };
  }
  return found;
}

/**
 * Remembers, per chat and panel, the page it last opened: the same address
 * again opens nothing, so a person who closed the panel is not overruled.
 */
export function createAppPanelAutoOpener(open: (panelId: string, url: string, result: ViewerResult) => void) {
  const opened = new Map<string, string>();
  return {
    offer(result: ViewerResult, panels: readonly AppPanel[], sessionId: string | null): void {
      const found = findAppPanelUrl(result.text, panels);
      if (!found) return;
      const key = `${sessionId ?? "new"}\u0000${found.panelId}`;
      if (opened.get(key) === found.url) return;
      opened.delete(key);
      opened.set(key, found.url);
      if (opened.size > MAX_REMEMBERED) opened.delete(opened.keys().next().value as string);
      open(found.panelId, found.url, result);
    },
  };
}
