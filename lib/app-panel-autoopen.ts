// When a tool result points at a registered app, its panel opens on that page.
// Pure and browser-safe. The caller feeds it LIVE tool results of the open chat
// only, never history or a reconnect replay.
import { appPanelOrigin, type AppPanel } from "./app-panels";

const URL_PATTERN = /https?:\/\/[^\s<>"'`\\|]+/g;
/** A result's tail is what names the page (a "Viewer: …" last line); a huge one is not scanned whole. */
const MAX_SCAN = 100_000;
const MAX_REMEMBERED = 256;

/** The last address in `text` that belongs to a registered app. */
export function findAppPanelUrl(text: string, panels: readonly AppPanel[]): { panelId: string; url: string } | null {
  if (panels.length === 0 || !text.includes("://")) return null;
  const byOrigin = new Map(panels.map((panel) => [appPanelOrigin(panel.url), panel.id]));
  const matches = text.slice(-MAX_SCAN).match(URL_PATTERN) ?? [];
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const raw = matches[index].replace(/[.,;:!?)\]}*_]+$/, "");
    const origin = appPanelOrigin(raw);
    const panelId = origin === null ? undefined : byOrigin.get(origin);
    if (panelId !== undefined) return { panelId, url: new URL(raw).href };
  }
  return null;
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
