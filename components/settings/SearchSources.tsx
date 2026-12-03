"use client";

/**
 * The dialog-wide search's DYNAMIC static-shaped sources: entries a hub
 * derives from a cached route rather than from a table — one `engine-<id>`
 * per roster engine (System), one `mcp-<name>` per inventory server
 * (Extensions), and the Models hub's Distill row, which exists only when
 * `/api/distill/config` says this engine can distill. Each hub exports its
 * hook; this component is the one place that calls them, renders nothing,
 * and hands the union up to the shell.
 *
 * Loaded through `next/dynamic` by the shell so the hub modules these hooks
 * live in stay out of the shell's own chunk (the shell already loads every
 * hub module lazily for its `SEARCH_ENTRIES` tables).
 */
import { useEffect, useMemo, useState } from "react";
import { loadEngineInfo, subscribeEngineInfo } from "@/lib/engine-capabilities";
import { useSettingsRoute } from "@/hooks/useSettingsData";
import { useExtensionsSearchEntries } from "./panels/ExtensionsPanel";
import { useModelsSearchEntries } from "./panels/ModelsPanel";
import { useSystemSearchEntries } from "./panels/SystemPanel";
import { PER_CHAT_ROUTE, perChatSearchEntries, type PerChatEngineRow } from "./per-chat-engines";
import type { SearchEntry } from "./search-index";
import { useSettingsShell } from "./shell-context";

/**
 * Whether any per-chat engine is installed here, read off the page's one
 * `/api/info` answer: with none (the usual case, and the feature switched off)
 * search asks the server for nothing.
 */
function usePerChatEnginesPresent(): boolean {
  const [present, setPresent] = useState(false);
  useEffect(() => {
    let alive = true;
    const read = () => { void loadEngineInfo().then((snapshot) => { if (alive) setPresent(snapshot.secondaryEngines.length > 0); }); };
    read();
    const unsubscribe = subscribeEngineInfo(read);
    return () => { alive = false; unsubscribe(); };
  }, []);
  return present;
}

export function SearchSources({ onChange }: { onChange: (entries: readonly SearchEntry[]) => void }) {
  const { cwd, capabilities } = useSettingsShell();
  const system = useSystemSearchEntries();
  const extensions = useExtensionsSearchEntries(cwd, capabilities.mcp);
  const models = useModelsSearchEntries();
  const perChatPresent = usePerChatEnginesPresent();
  const perChat = useSettingsRoute<PerChatEngineRow[]>(PER_CHAT_ROUTE, { enabled: perChatPresent });
  const perChatEntries = useMemo(() => perChatSearchEntries(Array.isArray(perChat.data) ? perChat.data : null), [perChat.data]);
  const entries = useMemo(() => [...system, ...extensions, ...models, ...perChatEntries], [system, extensions, models, perChatEntries]);
  useEffect(() => onChange(entries), [entries, onChange]);
  return null;
}

export default SearchSources;
