"use client";

// The embedded chat (app/embed/chat): Cody's own ChatWindow filling a frame in
// another app of the owner's, with a slim header. The host says which of its
// things is open (lib/embed-chat-bridge); each thing has its own chats, which
// are ordinary Cody chats. What needs the whole app (files, settings, side
// questions) opens Cody in a new tab.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown, ExternalLink, Plus } from "lucide-react";
import { ChatWindow } from "@/components/ChatWindow";
import type { ChatInputHandle } from "@/components/ChatInput";
import { SettingsOpenerContext, type OpenSettings } from "@/components/settings/shell-context";
import { toast, ToastProvider } from "@/components/ui/toast";
import { useChatDisplayPrefs } from "@/hooks/useChatDisplayPrefs";
import { useDailyLimitTracker } from "@/hooks/useDailyLimit";
import { useDeviceTimeZone } from "@/hooks/useDeviceTimeZone";
import { useEngineInfo } from "@/hooks/useEngineInfo";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { useNotificationPresence } from "@/hooks/useNotificationPresence";
import { usePageWake } from "@/hooks/usePageWake";
import { applyThemeForThisPage } from "@/hooks/useTheme";
import { useVisualViewportHeight } from "@/hooks/useVisualViewportHeight";
import { composeImageFile, type ComposeMessage } from "@/lib/app-panel-bridge";
import { frameMessage, readHostMessage, resolveLook, type EmbedFrameMessage, type HostLook, type ThemeColors } from "@/lib/embed-chat-bridge";
import { EMBED_CHATS_ROUTE, MAX_EMBED_TITLE, type EmbedChatsPayload, type EmbedThing } from "@/lib/embed-chats";
import { useI18n } from "@/lib/i18n";
import { getAlternateTheme, getTheme, isThemeId } from "@/lib/theme-catalog";
import type { SessionInfo } from "@/lib/types";
import { embedSignedIn } from "./EmbedGate";

/** A host that says nothing this long after `ready` gets the chat about the app as a whole. */
const HOST_SILENCE_MS = 1_500;
/** How long a compose waits for the message box of a chat that is still loading. */
const COMPOSER_WAIT_MS = 5_000;
const WHOLE_APP: EmbedThing = { key: "", title: "", note: "" };
const IDLE = { running: false, waiting: false };

const headerButton = { display: "inline-flex", alignItems: "center", gap: 6, height: 36, background: "none", border: "none", borderRadius: "var(--radius-control)", color: "var(--text)", cursor: "pointer" } as const;

interface EmbedChatProps {
  /** The app panel's id. */
  app: string;
  /** Its name, shown to screen readers. */
  name: string;
  /** The only origin that is listened to and written to. */
  origin: string;
}

export function EmbedChat(props: EmbedChatProps) {
  return (
    <ToastProvider>
      <EmbeddedChat {...props} />
    </ToastProvider>
  );
}

function chatLabel(chat: SessionInfo): string {
  return (chat.name || chat.firstMessage).slice(0, MAX_EMBED_TITLE);
}

function openInCody(path: string): void {
  window.open(path, "_blank", "noopener");
}

function EmbeddedChat({ app, name, origin }: EmbedChatProps) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const { capabilities, activeEngine } = useEngineInfo();
  const { activityDisplayMode, thinkingDefaultExpanded } = useChatDisplayPrefs();
  useVisualViewportHeight(isMobile);
  useDeviceTimeZone();
  useDailyLimitTracker();

  const [thing, setThing] = useState<EmbedThing | null>(null);
  /** The chat on screen; null while the thing's chats load. `epoch` remounts the chat on a switch. */
  const [view, setView] = useState<{ epoch: number; session: SessionInfo | null; draftKey: string } | null>(null);
  const [chats, setChats] = useState<SessionInfo[]>([]);
  const [cwd, setCwd] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [activity, setActivity] = useState(IDLE);

  const thingRef = useRef<EmbedThing | null>(null);
  const epochRef = useRef(0);
  /** The chat on screen as `view` holds it, readable before React has committed. */
  const onScreenRef = useRef<{ session: SessionInfo | null } | null>(null);
  /** The epoch React has committed, so a compose never lands in the chat being replaced. */
  const shownEpochRef = useRef(0);
  const loadRef = useRef<Promise<void>>(Promise.resolve());
  const chatInputRef = useRef<ChatInputHandle | null>(null);

  useEffect(() => {
    shownEpochRef.current = view?.epoch ?? shownEpochRef.current;
  }, [view]);

  const post = useCallback((message: EmbedFrameMessage) => {
    if (window.parent !== window) window.parent.postMessage(frameMessage(message), origin);
  }, [origin]);

  /** Tell the server about the thing, and with `sessionId` that this chat is one of its own. */
  const remember = useCallback(async (about: EmbedThing, sessionId?: string) => {
    await fetch(EMBED_CHATS_ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app, ...about, ...(sessionId ? { sessionId } : {}) }),
    });
  }, [app]);

  /** Put a chat on screen. Telling the server marks the thing open now as the one the chat is about. */
  const show = useCallback((session: SessionInfo | null) => {
    setActivity(IDLE);
    onScreenRef.current = { session };
    const about = thingRef.current;
    setView({ epoch: ++epochRef.current, session, draftKey: about?.key ?? "" });
    if (session && about) void remember(about, session.id).catch(() => {});
  }, [remember]);

  const fetchChats = useCallback(async (key: string): Promise<EmbedChatsPayload> => {
    const response = await fetch(`${EMBED_CHATS_ROUTE}?${new URLSearchParams({ app, key })}`, { cache: "no-store" });
    // Signed out meanwhile: the reloaded page shows the sign-in button.
    if (response.status === 401) window.location.reload();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as EmbedChatsPayload;
  }, [app]);

  const load = useCallback(async (next: EmbedThing) => {
    setFailed(false);
    onScreenRef.current = null;
    setView(null);
    try {
      await remember(next);
      const data = await fetchChats(next.key);
      // A later `open` for another thing has taken over.
      if (thingRef.current?.key !== next.key) return;
      setCwd(data.cwd);
      setChats(data.chats);
      show(data.chats[0] ?? null);
    } catch {
      if (thingRef.current?.key === next.key) setFailed(true);
    }
  }, [fetchChats, remember, show]);

  /** The conversation on screen goes on about another thing: file it there too, and list that thing's chats. */
  const carry = useCallback(async (next: EmbedThing, sessionId: string | undefined) => {
    // The other thing's chats are not this one's; the chat on screen stays listed, with its title.
    setChats((current) => current.filter((chat) => chat.id === sessionId));
    try {
      await remember(next, sessionId);
      const data = await fetchChats(next.key);
      if (thingRef.current?.key === next.key) setChats(data.chats);
    } catch {
      // The chat goes on; the title menu asks again when it is opened.
    }
  }, [fetchChats, remember]);

  const open = useCallback((next: EmbedThing, same = false) => {
    const current = thingRef.current;
    thingRef.current = next;
    setThing(next);
    if (current?.key === next.key) {
      if (current.title !== next.title || current.note !== next.note) void remember(next).catch(() => {});
    } else if (same && onScreenRef.current) {
      loadRef.current = carry(next, onScreenRef.current.session?.id);
    } else {
      loadRef.current = load(next);
    }
  }, [carry, load, remember]);

  const refresh = useCallback(() => {
    const about = thingRef.current;
    if (!about) return;
    void fetchChats(about.key).then((data) => {
      if (thingRef.current?.key === about.key) setChats(data.chats);
    }).catch(() => {});
  }, [fetchChats]);

  const adopt = useCallback((sessionId: string) => {
    const about = thingRef.current;
    if (about) void remember(about, sessionId).then(refresh).catch(() => {});
  }, [refresh, remember]);

  const handleSessionCreated = useCallback((session: SessionInfo) => {
    onScreenRef.current = { session };
    setView((current) => (current ? { ...current, session } : current));
    adopt(session.id);
  }, [adopt]);

  // A fork, or the chat moving to another file or engine: the same conversation under a new id.
  const handleSessionForked = useCallback((sessionId: string) => {
    setActivity(IDLE);
    const epoch = ++epochRef.current;
    const session = { ...(onScreenRef.current?.session ?? { path: "", cwd: cwd ?? "", created: "", modified: "", messageCount: 0, firstMessage: "" }), id: sessionId };
    onScreenRef.current = { session };
    setView((current) => ({ epoch, session, draftKey: current?.draftKey ?? "" }));
    adopt(sessionId);
  }, [adopt, cwd]);

  const newChat = useCallback(() => {
    if (thingRef.current && cwd) show(null);
  }, [cwd, show]);
  useGlobalKeyboardShortcuts({ onNewSession: newChat, activeCwd: cwd });

  const compose = useCallback(async (message: ComposeMessage) => {
    let ok = false;
    if (message.type === "compose") {
      await loadRef.current;
      for (let waited = 0; waited < COMPOSER_WAIT_MS && !(chatInputRef.current && shownEpochRef.current === epochRef.current); waited += 50) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 50);
        await promise;
      }
      const input = shownEpochRef.current === epochRef.current ? chatInputRef.current : null;
      if (input) {
        if (message.text) input.insertText(message.text);
        if (message.images.length > 0) input.addFiles(message.images.map(composeImageFile));
        input.focus();
        ok = true;
      }
    }
    post({ type: "composed", id: message.id, ok });
  }, [post]);

  // The host's colours, on this page only.
  const lookVariablesRef = useRef<string[]>([]);
  const applyLook = useCallback((look: HostLook) => {
    const root = document.documentElement;
    const themeId = root.dataset.theme ?? null;
    if (isThemeId(themeId) && getTheme(themeId).mode !== look.mode) applyThemeForThisPage(getAlternateTheme(themeId).id);
    for (const variable of lookVariablesRef.current) root.style.removeProperty(variable);
    const styles = getComputedStyle(root);
    const value = (variable: string) => styles.getPropertyValue(variable).trim();
    const theme: ThemeColors = {
      page: value("--bg"),
      panel: value("--bg-panel"),
      text: value("--text"),
      textMuted: value("--text-muted"),
      border: value("--border"),
      accent: value("--accent"),
      accentText: value("--on-accent"),
    };
    const { variables, background } = resolveLook(look.colors, theme);
    for (const [variable, color] of Object.entries(variables)) root.style.setProperty(variable, color);
    lookVariablesRef.current = Object.keys(variables);
    root.style.colorScheme = look.mode;
    // A see-through page lets the host's own surface show behind the chat.
    root.style.background = background ? "transparent" : "";
    document.body.style.background = background ?? "";
  }, []);

  useEffect(() => {
    if (window.parent === window) {
      open(WHOLE_APP);
      return;
    }
    const onMessage = (event: MessageEvent) => {
      const message = readHostMessage(event, { frame: window.parent, origin });
      if (message?.type === "open") open({ key: message.key, title: message.title, note: message.note }, message.same);
      else if (message?.type === "look") applyLook(message);
      else if (message) void compose(message);
    };
    window.addEventListener("message", onMessage);
    post({ type: "ready" });
    const silence = setTimeout(() => {
      if (!thingRef.current) open(WHOLE_APP);
    }, HOST_SILENCE_MS);
    return () => {
      window.removeEventListener("message", onMessage);
      clearTimeout(silence);
    };
  }, [applyLook, compose, open, origin, post]);

  usePageWake(() => {
    void embedSignedIn().then((signedIn) => {
      if (signedIn === false) window.location.reload();
      else refresh();
    });
  });

  const session = view?.session ?? null;
  const sessionId = session?.id ?? null;
  const listed = chats.find((chat) => chat.id === sessionId);
  // A chat listed before its transcript exists has no label yet; the one it was created with does.
  const title = (listed && chatLabel(listed)) || (session ? chatLabel(session) : "");
  useNotificationPresence(sessionId);

  useEffect(() => {
    post({ type: "state", running: activity.running, waiting: activity.waiting, title });
  }, [activity, post, title]);
  const shown = view !== null;
  const key = thing?.key;
  useEffect(() => {
    if (shown && key !== undefined) post({ type: "opened", key, chat: sessionId });
  }, [shown, key, sessionId, post]);

  const handleActivity = useCallback((next: typeof IDLE) => setActivity((current) => (current.running === next.running && current.waiting === next.waiting ? current : next)), []);

  const openSettings = useCallback<OpenSettings>((tab) => openInCody(tab ? `/?settings=${encodeURIComponent(tab)}` : "/?settings"), []);
  const chatPath = sessionId ? `/?session=${encodeURIComponent(sessionId)}` : cwd ? `/?cwd=${encodeURIComponent(cwd)}` : "/";
  const openFile = useCallback(() => openInCody(chatPath), [chatPath]);
  const openSideQuestions = useCallback(() => {
    toast.info(t("embed.sideQuestions"), undefined, { action: { label: t("embed.openInCody"), onClick: () => openInCody(chatPath) } });
  }, [chatPath, t]);

  const spawnExtra = useMemo(() => (thing ? { embed: { app, key: thing.key, title: thing.title, note: thing.note } } : undefined), [app, thing]);

  return (
    <SettingsOpenerContext.Provider value={openSettings}>
      <header data-embed-frame style={{ display: "flex", alignItems: "center", gap: 4, padding: "var(--safe-top) 4px 0", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
        <Menu.Root onOpenChange={(isOpen) => { if (isOpen) refresh(); }}>
          <Menu.Trigger className="ui-focus-ring" disabled={!shown} aria-label={t("embed.chats", { name })} style={{ ...headerButton, minWidth: 0, padding: "0 8px", fontSize: 13, fontWeight: 600 }}>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title || t("embed.newChat")}</span>
            <ChevronDown size={14} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-muted)" }} />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner sideOffset={4} align="start" collisionPadding={8} style={{ zIndex: 1200 }}>
              <Menu.Popup className="dropdown-surface" style={{ width: "min(320px, calc(100vw - 16px))", maxHeight: "min(60vh, var(--available-height))", overflowY: "auto", padding: 4 }}>
                <Menu.Item className="dropdown-item" onClick={newChat} style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 40, padding: "0 10px" }}>
                  <Plus size={14} strokeWidth={2} aria-hidden="true" />
                  {t("embed.newChat")}
                </Menu.Item>
                {chats.map((chat) => (
                  <Menu.Item key={chat.id} className="dropdown-item" data-selected={chat.id === sessionId ? "" : undefined} onClick={() => { if (chat.id !== sessionId) show(chat); }} style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 40, padding: "0 10px" }}>
                    <Check size={14} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, visibility: chat.id === sessionId ? "visible" : "hidden" }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{chatLabel(chat) || t("embed.newChat")}</span>
                  </Menu.Item>
                ))}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
        <a className="ui-focus-ring" href={chatPath} target="_blank" rel="noopener" title={t("embed.openInCody")} aria-label={t("embed.openInCody")} style={{ ...headerButton, marginLeft: "auto", width: 36, flexShrink: 0, justifyContent: "center", color: "var(--text-muted)" }}>
          <ExternalLink size={16} strokeWidth={1.8} aria-hidden="true" />
        </a>
      </header>
      <div style={{ flex: 1, minHeight: 0, overflow: "hidden", position: "relative" }}>
        {view && cwd ? (
          <ChatWindow
            key={view.epoch}
            session={view.session}
            newSessionCwd={view.session ? null : cwd}
            capabilities={capabilities}
            engine={activeEngine}
            activityDisplayMode={activityDisplayMode}
            thinkingDefaultExpanded={thinkingDefaultExpanded}
            onAgentEnd={refresh}
            onSessionNamed={refresh}
            onSessionCreated={handleSessionCreated}
            onSessionForked={handleSessionForked}
            chatInputRef={chatInputRef}
            onOpenFile={openFile}
            onOpenSideQuestions={openSideQuestions}
            onActivityChange={handleActivity}
            newSessionSpawnExtra={spawnExtra}
            draftScope={`${app}/${view.draftKey}`}
          />
        ) : (
          <div role="status" style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, padding: 20, textAlign: "center", color: "var(--text-muted)", fontSize: 13 }}>
            {failed ? (
              <>
                <span>{t("embed.loadFailed")}</span>
                <button type="button" className="ui-focus-ring" onClick={() => { if (thingRef.current) loadRef.current = load(thingRef.current); }} style={{ ...headerButton, padding: "0 14px", border: "1px solid var(--border)", background: "var(--bg-panel)" }}>
                  {t("embed.retry")}
                </button>
              </>
            ) : (
              <span>{t("embed.loading")}</span>
            )}
          </div>
        )}
      </div>
    </SettingsOpenerContext.Provider>
  );
}
