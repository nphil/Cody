// Which right-panel tab a chat shows. Preview and the registered apps show what
// ONE chat is working on, so each chat has its own; Files, Git, Terminal and the
// rest are the person's and stay put when they move between chats.
// Browser-safe; the storage is injected.

export type ChatPanelTab = "preview" | `app:${string}`;

export function isChatPanelTab(tab: string): tab is ChatPanelTab {
  return tab === "preview" || tab.startsWith("app:");
}

/** [chat, the tab it showed last, the last display request shown on this device] */
type Row = [chat: string, tab: ChatPanelTab, request: string | null];

const MAX_CHATS = 64;

function isRow(value: unknown): value is Row {
  return Array.isArray(value) && typeof value[0] === "string" && typeof value[1] === "string" && isChatPanelTab(value[1])
    && (value[2] === null || typeof value[2] === "string");
}

export function createChatPanels(storage: { read: () => string | null; write: (value: string) => void }) {
  // Storage is read every time: another Cody tab writes the same key.
  const rows = (): Row[] => {
    try {
      const parsed: unknown = JSON.parse(storage.read() ?? "[]");
      return Array.isArray(parsed) ? parsed.filter(isRow) : [];
    } catch {
      return [];
    }
  };
  return {
    tabFor(chat: string): ChatPanelTab | null {
      return rows().find((row) => row[0] === chat)?.[1] ?? null;
    },
    /** True for a display request this device has not shown: it slept, or another chat was open. */
    isMissed(chat: string, request: string): boolean {
      return rows().find((row) => row[0] === chat)?.[2] !== request;
    },
    /** The chat shows `tab` now, because of `request` when there is one. */
    note(chat: string, tab: ChatPanelTab, request?: string): void {
      const all = rows();
      const known = all.find((row) => row[0] === chat);
      const next: Row = [chat, tab, request ?? known?.[2] ?? null];
      if (known && known[1] === next[1] && known[2] === next[2]) return;
      try {
        storage.write(JSON.stringify([...all.filter((row) => row !== known), next].slice(-MAX_CHATS)));
      } catch { /* storage may be unavailable or full */ }
    },
  };
}
