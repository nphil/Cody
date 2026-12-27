// When a tool result shows a page of a registered app, its panel opens there.
// Pure and browser-safe. The caller feeds it LIVE tool results of the open chat
// only, never history or a reconnect replay.
import { appPanelOrigin, type AppPanel } from "./app-panels";

/**
 * The app says so itself, on a line of its own: `Viewer: <address>`. An address
 * that merely occurs in a result (a file that was read, a list of services)
 * opened the app over the person's Preview.
 */
const VIEWER_LINE = /^[ \t]*Viewer:[ \t]+(https?:\/\/[^\s<>"'`\\|]+)[ \t\r]*$/gm;
/** The line stands at the end of an answer; a huge result is not scanned whole. */
const MAX_SCAN = 100_000;
const MAX_REMEMBERED = 256;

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
export function createAppPanelAutoOpener(open: (panelId: string, url: string) => void) {
  const opened = new Map<string, string>();
  return {
    offer(text: string, panels: readonly AppPanel[], sessionId: string | null): void {
      const found = findAppPanelUrl(text, panels);
      if (!found) return;
      const key = `${sessionId ?? "new"}\u0000${found.panelId}`;
      if (opened.get(key) === found.url) return;
      opened.delete(key);
      opened.set(key, found.url);
      if (opened.size > MAX_REMEMBERED) opened.delete(opened.keys().next().value as string);
      open(found.panelId, found.url);
    },
  };
}
