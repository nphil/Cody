// Which right-panel tab a chat shows. Preview and the registered apps show what
// ONE chat is working on, so each chat has its own; Files, Git, Terminal and the
// rest are the person's and stay put when they move between chats.
// Browser-safe; the storage is injected.

export type ChatPanelTab = "preview" | `app:${string}`;

export function isChatPanelTab(tab: string): tab is ChatPanelTab {
  return tab === "preview" || tab.startsWith("app:");
}

/**
 * [chat, the tab it showed last, when the newest thing its agent showed on this
 * device was made]. "Shown" is a display request or an app's page, both stamped
 * by the server, so whichever is newer wins whatever order they arrive in.
 */
type Row = [chat: string, tab: ChatPanelTab, shownAt: number];

const MAX_CHATS = 64;

function readRow(value: unknown): Row[] {
  if (!Array.isArray(value) || typeof value[0] !== "string" || typeof value[1] !== "string" || !isChatPanelTab(value[1])) return [];
  // A row from an older Cody has the id of a display request there.
  return [[value[0], value[1], typeof value[2] === "number" ? value[2] : 0]];
}

export function createChatPanels(storage: { read: () => string | null; write: (value: string) => void }) {
  // Storage is read every time: another Cody tab writes the same key.
  const rows = (): Row[] => {
    try {
      const parsed: unknown = JSON.parse(storage.read() ?? "[]");
      return Array.isArray(parsed) ? parsed.flatMap(readRow) : [];
    } catch {
      return [];
    }
  };
  const rowOf = (chat: string) => rows().find((row) => row[0] === chat);
  /** The chat shows `tab` now, because of something its agent made at `shownAt` when that is given. */
  const note = (chat: string, tab: ChatPanelTab, shownAt = 0): void => {
    const all = rows();
    const known = all.find((row) => row[0] === chat);
    const next: Row = [chat, tab, Math.max(shownAt, known?.[2] ?? 0)];
    if (known && known[1] === next[1] && known[2] === next[2]) return;
    try {
      storage.write(JSON.stringify([...all.filter((row) => row !== known), next].slice(-MAX_CHATS)));
    } catch { /* storage may be unavailable or full */ }
  };
  return {
    tabFor(chat: string): ChatPanelTab | null {
      return rowOf(chat)?.[1] ?? null;
    },
    /** True for something this device has not shown: it slept, or another chat was open. */
    isMissed(chat: string, shownAt: number): boolean {
      return shownAt > (rowOf(chat)?.[2] ?? 0);
    },
    note,
    /** It was seen, and the chat keeps the tab the person has chosen. */
    seen(chat: string, shownAt: number): void {
      const known = rowOf(chat);
      if (known) note(chat, known[1], shownAt);
    },
  };
}
