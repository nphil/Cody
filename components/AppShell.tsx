"use client";

import { useState, useCallback, useMemo, useRef, useEffect } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { SessionSidebar } from "./SessionSidebar";
import { ToastProvider } from "./ui/toast";
import { toast } from "./ui/toast";
import { ChatWindow, type SessionModelUsage } from "./ChatWindow";
import { MINIMAP_WIDTH } from "./ChatMinimap";
import { TabBar, type Tab } from "./TabBar";
import { BranchNavigator } from "./BranchNavigator";
import { ThemePicker } from "./ThemePicker";
import { TitleBar } from "./TitleBar";
import { useDesktopShell } from "@/hooks/useDesktopShell";
import { AppWindow, Box, ChartColumn, Check, Copy, ExternalLink, Files, GitBranch, History, Image as ImageIcon, Info, LayoutGrid, ListTodo, Map as MapIcon, Menu, MessageCircle, Music, PanelLeft, ScrollText, Settings, Terminal, TriangleAlert, Usb } from "lucide-react";
import { formatApiCost, formatCompactNumber, formatPercent, usageToneColor } from "@/lib/format";
import { translate, useI18n } from "@/lib/i18n";
import { formatApiError } from "@/lib/i18n/api-error";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useStoredFlag } from "@/hooks/useStoredPref";
import { useSetupStatus } from "@/hooks/useSetupStatus";
import { usePageWake } from "@/hooks/usePageWake";
import { useVisualViewportHeight } from "@/hooks/useVisualViewportHeight";
import { useDeviceTimeZone } from "@/hooks/useDeviceTimeZone";
import { useDailyLimitTracker } from "@/hooks/useDailyLimit";
import { useIsCoarsePointer } from "@/hooks/useIsCoarsePointer";
import { useDisplayRequests } from "@/hooks/useDisplayRequests";
import { useNotificationPresence } from "@/hooks/useNotificationPresence";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { copyText } from "@/lib/clipboard";
import { getFileName } from "@/lib/file-paths";
import { buildAtMentionText, buildFileAtMentionsText, buildFileLineMentionText } from "@/lib/file-fuzzy";
import { getInitialNavigation, getInitialSettingsTab } from "@/lib/initial-navigation";
import { comparableProjectPath } from "@/lib/comparable-path";
import { showCompletionNotification } from "@/lib/browser-notifications";
import type { GitStatusResponse } from "@/lib/git-types";
import type { ActivityDisplayMode, SessionInfo, SessionTreeNode } from "@/lib/types";
import type { ChatInputHandle } from "./ChatInput";
import { ProviderIcon } from "./ProviderIcon";
import { MachineMeters } from "./machines/MachineMeters";
import { SnapshotBanner } from "./SnapshotBanner";
import { MachinesPanel } from "./machines/MachinesPanel";
import { providerBrand } from "@/lib/provider-brand";
import { setDraft } from "@/lib/draft-store";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { START_CHAT_EVENT, type StartChatRequest } from "@/lib/start-chat";
import { formatEditRejections } from "@/lib/session-usage";
import { ALL_CAPABILITIES, normalizeCapabilities, type ActiveEngineInfo, type EngineCapabilities, type SettingsTab } from "./SettingsTabs";
import type { SettingsRequest } from "./SettingsConfig";
import { SettingsOpenerContext, type SettingsOpenOptions } from "./settings/shell-context";
import { loadEngineInfo } from "@/lib/engine-capabilities";
import { forkChatWithFeedback, useForkAvailable } from "@/hooks/useForkChat";
import { createSideQuestionsBridge, NO_SIDE_QUESTIONS_REQUEST, type SideQuestionsRequest } from "@/hooks/useSideQuestionsBridge";
import type { EnginesPayload } from "./settings/EngineRoster";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { AppPanel, type AppPanelTarget } from "./AppPanel";
import { APP_PANELS_ROUTE, type AppPanelIcon, type AppPanelsPayload } from "@/lib/app-panels";
import { createAppPanelAutoOpener, findAppPanelUrl, type ViewerResult } from "@/lib/app-panel-autoopen";
import { createChatPanels, isChatPanelTab } from "@/lib/panel-focus";
import { useSettingsRoute } from "@/hooks/useSettingsData";
import { useTheme } from "@/hooks/useTheme";
import { createPreviewAutoOpener, type PreviewAutoOpener } from "@/lib/preview-autoopen";
import { normalizePreviewUrl, probeLoopbackUrl } from "@/lib/preview-url";
import type { DisplayRequestV1 } from "@/lib/display/types";
import { clearCachedSessionData } from "@/lib/session-transcript-cache";

// Loaded on demand: the config modals open on click and the file viewer only
// renders once a file tab exists, so none of them belong in the first-load chunk.
const FileViewer = dynamic(() => import("./FileViewer").then((m) => m.FileViewer), {
  ssr: false,
  loading: () => <PanelLoadingFallback />,
});
const SidebarChatPanel = dynamic(() => import("./SidebarChatPanel").then((m) => m.SidebarChatPanel), {
  ssr: false,
  loading: () => <PanelLoadingFallback />,
});
const TerminalPanel = dynamic(() => import("./TerminalPanel").then((module) => module.TerminalPanel), {
  ssr: false,
  loading: () => <PanelLoadingFallback />,
});
const GitPanel = dynamic(() => import("./GitPanel").then((module) => module.GitPanel), {
  ssr: false,
  loading: () => <PanelLoadingFallback />,
});
const TodoPanel = dynamic(() => import("./todo/TodoPanel"), {
  ssr: false,
  loading: () => <PanelLoadingFallback />,
});
const InfoPanel = dynamic(() => import("./InfoPanel").then((module) => module.InfoPanel), {
  ssr: false,
  loading: () => <PanelLoadingFallback />,
});
const PreviewPanel = dynamic(() => import("./PreviewPanel").then((module) => module.PreviewPanel), {
  ssr: false,
  loading: () => <PanelLoadingFallback />,
});
const DevicePanel = dynamic(() => import("./DevicePanel").then((module) => module.DevicePanel), {
  ssr: false,
  loading: () => <PanelLoadingFallback />,
});

/** The tools of the right workspace panel, in tab order (pi-web parity:
 * Files | Git | Terminal | Tasks | Info). Update status lives in Settings ›
 * System, not in a panel. */
type WorkspacePanelId = "chat" | "file" | "git" | "terminal" | "preview" | "tasks" | "info" | "devices" | `app:${string}`;
const WORKSPACE_PANEL_IDS: readonly string[] = ["chat", "file", "git", "terminal", "preview", "tasks", "info", "devices"];

/** A built-in tool, or a registered app's tab: whether that app still exists is
 * known only once the list has loaded. */
function isWorkspacePanelId(value: string | null): value is WorkspacePanelId {
  return value !== null && (WORKSPACE_PANEL_IDS.includes(value) || value.startsWith("app:"));
}

const APP_PANEL_TAB_ICONS: Record<AppPanelIcon, typeof Box> = { box: Box, chart: ChartColumn, map: MapIcon, music: Music, image: ImageIcon, app: LayoutGrid };

/** Body of the "update available" toasts: the version delta plus a deep link
 * into Settings › System, which owns every update action. */
function UpdateNoticeBody({ current, next, onOpen }: { current: string | null; next: string; onOpen: () => void }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
      <div style={{ fontFamily: "var(--font-mono)" }}>v{current ?? "?"} -&gt; v{next}</div>
      <div>
        <button
          type="button"
          onClick={onOpen}
          style={{ padding: "3px 7px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", fontSize: 11 }}
        >
          {translate("updates.openSystemSettings")}
        </button>
      </div>
    </div>
  );
}

// Resizable desktop sidebar: the width is stored on the container as the
// --sidebar-width CSS variable (globals.css) and persisted between sessions.
const SIDEBAR_WIDTH_STORAGE_KEY = STORAGE_KEYS.sidebarWidth;
const ACTIVITY_DISPLAY_MODE_STORAGE_KEY = STORAGE_KEYS.activityDisplayMode;
const TOOL_CALLS_COLLAPSED_STORAGE_KEY = STORAGE_KEYS.toolCallsCollapsed;
const THINKING_EXPANDED_STORAGE_KEY = STORAGE_KEYS.thinkingExpanded;
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 520;
const SIDEBAR_DEFAULT_WIDTH = 260;

function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}

function loadSidebarWidth(): number {
  if (typeof window === "undefined") return SIDEBAR_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    const width = raw ? Number(raw) : NaN;
    return Number.isFinite(width) ? clampSidebarWidth(width) : SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}
const SettingsConfig = dynamic(() => import("./SettingsConfig").then((m) => m.SettingsConfig), {
  ssr: false,
  loading: () => <ModalLoadingFallback />,
});
const CommandPalette = dynamic(() => import("./CommandPalette").then((m) => m.CommandPalette), {
  ssr: false,
});
// Onboarding-only: the flow ships in its own chunk so the shell never pays
// for a screen that renders once per instance. The resume bar is tiny but
// lives beside it for the same reason — it only renders while setup is
// genuinely incomplete.
const SetupWizard = dynamic(() => import("./SetupWizard").then((m) => m.SetupWizard), {
  ssr: false,
});
const SetupResumeBar = dynamic(() => import("./SetupResumeBar").then((m) => m.SetupResumeBar), {
  ssr: false,
});

function PanelLoadingFallback() {
  const { t } = useI18n();
  return (
    <div role="status" style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)", fontSize: 12 }}>
      {t("appShell.loading")}
    </div>
  );
}

// Mirrors the config modals' backdrop so the click feels instant while the chunk loads.
function ModalLoadingFallback() {
  const { t } = useI18n();
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 1000, background: "var(--overlay-backdrop)", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)", fontSize: 12 }}>
      {t("appShell.loading")}
    </div>
  );
}

/** Shared frame for the top-bar dropdown panels: a clear title row above the
 *  content and a short plain-language explanation pinned below it, so every
 *  panel states what it is showing. */
function TopPanelSection({ title, help, action, children }: { title: string; help: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div style={{ background: "var(--bg-panel)", borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 16px", borderBottom: "1px solid var(--border)" }}>
        <span className="display-serif" style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {title}
        </span>
        {action}
      </div>
      {children}
      <div style={{ padding: "7px 16px", borderTop: "1px solid var(--border)", background: "var(--bg-subtle)", fontSize: 11, lineHeight: 1.5, color: "var(--text-muted)" }}>
        {help}
      </div>
    </div>
  );
}

type SessionCopyField = "file" | "id";

export function AppShell() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [initialNavigation] = useState(() => getInitialNavigation(searchParams));
  // `/?settings=providers` (a push notification's link) opens that Settings hub
  // once, on load.
  const [initialSettingsTab] = useState(() => getInitialSettingsTab(searchParams));
  const { t, tn, locale } = useI18n();
  const isMobile = useIsMobile();
  const isCoarsePointer = useIsCoarsePointer();
  // Phones only: keep the top bar and the docked composer on screen while the
  // soft keyboard is up (see the hook for why 100dvh alone cannot).
  useVisualViewportHeight(isMobile);
  // Tell the server which time zone this device is in, and again when it
  // changes. AppShell only mounts past the login screen (/login is its own page).
  useDeviceTimeZone();
  // The daily time limit: loads today's state and, only while it is on, counts
  // this page's ACTIVE time (visible, focused, real input within 60 s).
  useDailyLimitTracker();
  const { isDesktop } = useDesktopShell();
  const [selectedSession, setSelectedSession] = useState<SessionInfo | null>(null);
  // When user clicks +, we only store the cwd — no fake session id
  const [newSessionCwd, setNewSessionCwd] = useState<string | null>(null);
  const [initialCwdStatus, setInitialCwdStatus] = useState<"idle" | "validating" | "ready" | "error">(
    () => initialNavigation.requestedCwd ? "validating" : "idle",
  );
  const [initialCwdError, setInitialCwdError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [sessionKey, setSessionKey] = useState(0);
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);
  // Settings is opened through ONE function (also provided to the whole tree
  // via SettingsOpenerContext): a hub or legacy id, or nothing for the
  // last-open hub. The seq makes a repeat target re-apply while it is open.
  const [settingsRequest, setSettingsRequest] = useState<SettingsRequest | null>(null);
  const openSettings = useCallback((tab?: SettingsTab, opts?: SettingsOpenOptions) => {
    setSettingsRequest((current) => ({ section: tab ?? null, sub: opts?.sub, highlight: opts?.highlight, seq: (current?.seq ?? 0) + 1 }));
  }, []);
  const closeSettings = useCallback(() => setSettingsRequest(null), []);
  useEffect(() => {
    if (initialSettingsTab) openSettings(initialSettingsTab);
  }, [initialSettingsTab, openSettings]);
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  // The open session's model catalog under a session-scoped (ACP) engine,
  // lifted out of ChatWindow so Settings › Models can list it.
  const [sessionModels, setSessionModels] = useState<{ provider: string; id: string; name: string }[] | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  // Desktop only: whether the docked sidebar is open is this browser's choice
  // and outlives a reload. Only the toolbar toggle writes it — the automatic
  // closes (a window too narrow for sidebar and right panel) are not choices.
  // The phone drawer is never stored; it always starts closed.
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useStoredFlag(STORAGE_KEYS.sidebarOpen, true);
  // The stored state lands after hydration; the width transition stays off
  // until it has, so a sidebar kept closed does not visibly slide shut on
  // every page load.
  const [sidebarSettled, setSidebarSettled] = useState(false);
  const [hasAwaitingInput, setHasAwaitingInput] = useState(false);
  const [mobileSidebarReady, setMobileSidebarReady] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(SIDEBAR_DEFAULT_WIDTH);
  const [activityDisplayMode, setActivityDisplayMode] = useState<ActivityDisplayMode>("compact");
  const [thinkingDefaultExpanded, setThinkingDefaultExpanded] = useState(false);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  // Active drag handlers so an unmount mid-drag can detach them.
  const sidebarResizeHandlersRef = useRef<{ onMove: (ev: PointerEvent) => void; onUp: () => void } | null>(null);
  // DOM element + live width during a drag (see handleSidebarResizeStart).
  const sidebarContainerRef = useRef<HTMLDivElement>(null);
  const pendingSidebarWidthRef = useRef<number>(SIDEBAR_DEFAULT_WIDTH);
  useEffect(() => {
    setSidebarWidth(loadSidebarWidth());
    try {
      const storedMode = window.localStorage.getItem(ACTIVITY_DISPLAY_MODE_STORAGE_KEY);
      if (storedMode === "compact" || storedMode === "full" || storedMode === "hidden") setActivityDisplayMode(storedMode);
      else setActivityDisplayMode(window.localStorage.getItem(TOOL_CALLS_COLLAPSED_STORAGE_KEY) === "false" ? "full" : "compact");
      setThinkingDefaultExpanded(window.localStorage.getItem(THINKING_EXPANDED_STORAGE_KEY) === "true");
    } catch {
      // Keep the compact default when storage is unavailable.
    }
  }, []);
  const handleActivityDisplayModeChange = useCallback((mode: ActivityDisplayMode) => {
    setActivityDisplayMode(mode);
    try {
      window.localStorage.setItem(ACTIVITY_DISPLAY_MODE_STORAGE_KEY, mode);
      window.localStorage.setItem(TOOL_CALLS_COLLAPSED_STORAGE_KEY, String(mode !== "full"));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleThinkingDefaultExpandedChange = useCallback((expanded: boolean) => {
    setThinkingDefaultExpanded(expanded);
    try {
      window.localStorage.setItem(THINKING_EXPANDED_STORAGE_KEY, String(expanded));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  // Persist the committed width (after each change; skipped mid-drag, then
  // written once the drag ends). The first run is skipped so the mount-time
  // default cannot overwrite the stored width before it is loaded.
  const sidebarWidthMountedRef = useRef(false);
  useEffect(() => {
    if (!sidebarWidthMountedRef.current) {
      sidebarWidthMountedRef.current = true;
      return;
    }
    if (sidebarResizing) return;
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth));
    } catch {
      // ignore storage quota / privacy-mode errors
    }
  }, [sidebarWidth, sidebarResizing]);
  const [appUpdateAvailable, setAppUpdateAvailable] = useState(false);
  const [ompUpdateAvailable, setOmpUpdateAvailable] = useState(false);
  // What the active engine can serve, and who it is. Everything defaults to
  // enabled: a server that does not report capabilities (or reports a partial
  // set) keeps the full omp-era UI, and gating only bites on an explicit false.
  const [capabilities, setCapabilities] = useState<EngineCapabilities>(ALL_CAPABILITIES);
  const [activeEngine, setActiveEngine] = useState<ActiveEngineInfo | null>(null);
  const [capabilitiesLoaded, setCapabilitiesLoaded] = useState(false);
  const forkAvailable = useForkAvailable(activeEngine?.id);
  // Onboarding is ONE flow driven by readiness (lib/setup-status.ts), not a
  // picker overlay followed by an unrelated dialog. `setupDone` only stops
  // Cody opening it unprompted; whether the instance actually works is
  // derived from facts, so a skipped setup still surfaces a resume offer.
  const [engineRoster, setEngineRoster] = useState<EnginesPayload | null>(null);
  const [setupWizardOpen, setSetupWizardOpen] = useState(false);
  const { readiness: setupReadiness, refresh: refreshSetupStatus, engines: setupEngines } = useSetupStatus();
  useEffect(() => {
    let cancelled = false;
    // One memoized /api/info read for the whole page (lib/engine-capabilities):
    // what the engine can serve and who it is, threaded down as props from
    // here. An unreachable /api/info yields no flags at all, which
    // normalizeCapabilities turns back into the permissive omp-era defaults —
    // gating must never bite on a failed request.
    void loadEngineInfo().then(({ capabilities: flags, engine }) => {
      if (cancelled) return;
      setCapabilities(normalizeCapabilities(flags));
      if (engine) setActiveEngine(engine);
      setCapabilitiesLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    // The roster the wizard's engine step reuses. `useSetupStatus` already
    // read it; this mirrors it into shell state so the existing consumers
    // (Settings, the update notice) keep the shape they expect. 401 on an open
    // or signed-out instance just means no onboarding runs.
    if (setupEngines) setEngineRoster(setupEngines as EnginesPayload);
  }, [setupEngines]);
  // Open the flow unprompted only for an admin who has not finished it. Once
  // dismissed it stays closed for this page load; the resume offer below is
  // how it comes back, so a dismissal never hides a broken instance.
  const setupWizardDismissedRef = useRef(false);
  useEffect(() => {
    if (!engineRoster || setupWizardDismissedRef.current) return;
    if (engineRoster.canManage && !(engineRoster.onboarded && engineRoster.setupDone)) {
      setSetupWizardOpen(true);
    }
  }, [engineRoster]);
  const handleSetupWizardDone = useCallback(() => {
    setSetupWizardOpen(false);
    setEngineRoster((current) => (current ? { ...current, onboarded: true, setupDone: true } : current));
    // Skipping does not make the instance ready: re-read so the resume offer
    // tells the truth about what is still missing.
    refreshSetupStatus();
  }, [refreshSetupStatus]);
  const handleSetupWizardDismiss = useCallback(() => {
    setupWizardDismissedRef.current = true;
    setSetupWizardOpen(false);
  }, []);
  // On mobile the sidebar is an overlay drawer; hide it by default so the chat
  // is visible on load. Runs once the breakpoint resolves after hydration.
  useEffect(() => {
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);
  useEffect(() => {
    setMobileSidebarReady(true);
  }, []);
  useEffect(() => {
    if (!isMobile) setSidebarOpen(desktopSidebarOpen);
  }, [isMobile, desktopSidebarOpen]);
  useEffect(() => {
    const timer = window.setTimeout(() => setSidebarSettled(true), 150);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    // The runtime-update probe is omp's; wait until the engine is known so a
    // Claude/Codex instance never opens with an "OMP update available" toast.
    if (!capabilitiesLoaded || !capabilities.updates) return;
    const controller = new AbortController();
    void fetch("/api/omp-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "check" }),
      signal: controller.signal,
    })
      .then((response) => response.ok ? response.json() : null)
      .then((data: { currentVersion?: string | null; availableVersion?: string | null; updateAvailable?: boolean } | null) => {
        setOmpUpdateAvailable(Boolean(data?.updateAvailable));
        if (!data?.updateAvailable || !data.availableVersion) return;
        toast.info(
          translate("updates.notice.engineTitle", { name: activeEngine?.shortName ?? "OMP" }),
          <UpdateNoticeBody current={data.currentVersion ?? null} next={data.availableVersion} onOpen={() => openSettings("system")} />
        );
      })
      .catch(() => {});
    return () => controller.abort();
  }, [capabilitiesLoaded, capabilities.updates, activeEngine, openSettings]);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/app-update", { signal: controller.signal })
      .then((response) => response.ok ? response.json() : null)
      .then((data: { currentVersion?: string; availableVersion?: string | null; updateAvailable?: boolean } | null) => {
        setAppUpdateAvailable(Boolean(data?.updateAvailable));
        if (!data?.updateAvailable || !data.availableVersion) return;
        toast.info(
          translate("updates.notice.appTitle"),
          <UpdateNoticeBody current={data.currentVersion ?? null} next={data.availableVersion} onOpen={() => openSettings("system")} />
        );
      })
      .catch(() => {});
    return () => controller.abort();
  }, [openSettings]);
  const settingsCallbacks = useMemo(() => ({
    onModelsSaved: () => setModelsRefreshKey((k) => k + 1),
    onPluginsReloaded: () => setSessionKey((k) => k + 1),
    onOmpUpdateAvailabilityChange: setOmpUpdateAvailable,
    onClose: closeSettings,
  }), [closeSettings]);
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const topBarRef = useRef<HTMLDivElement>(null);

  // Branch navigator state — populated by ChatWindow via onBranchDataChange
  const [branchTree, setBranchTree] = useState<SessionTreeNode[]>([]);
  const [branchActiveLeafId, setBranchActiveLeafId] = useState<string | null>(null);
  const branchLeafChangeFnRef = useRef<((leafId: string | null) => void) | null>(null);

  const handleBranchDataChange = useCallback((tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => {
    setBranchTree(tree);
    setBranchActiveLeafId(activeLeafId);
    branchLeafChangeFnRef.current = onLeafChange;
  }, []);

  const handleBranchLeafChange = useCallback((leafId: string | null) => {
    branchLeafChangeFnRef.current?.(leafId);
  }, []);

  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const systemBtnRef = useRef<HTMLButtonElement>(null);
  const historyBtnRef = useRef<HTMLButtonElement>(null);
  const sessionStatsBtnRef = useRef<HTMLButtonElement>(null);
  const machinesBtnRef = useRef<HTMLButtonElement>(null);

  const handleSystemPromptChange = useCallback((prompt: string | null) => {
    setSystemPrompt(prompt);
  }, []);

  // Session stats (tokens + cost) — populated by ChatWindow, displayed in top bar
  const [sessionStats, setSessionStats] = useState<SessionStatsInfo | null>(null);
  const handleSessionStatsChange = useCallback((stats: SessionStatsInfo | null) => {
    setSessionStats(stats);
  }, []);
  const [copiedSessionField, setCopiedSessionField] = useState<SessionCopyField | null>(null);
  const sessionCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleCopySessionField = useCallback((field: SessionCopyField, value: string) => {
    void copyText(value).then(() => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      setCopiedSessionField(field);
      sessionCopyTimerRef.current = setTimeout(() => setCopiedSessionField(null), 1400);
    });
  }, []);
  const { copied: systemPromptCopied, copy: copySystemPrompt } = useCopyFeedback();

  useEffect(() => {
    return () => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
    };
  }, []);

  // Context usage — populated by ChatWindow, displayed in top bar
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const handleContextUsageChange = useCallback((usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => {
    setContextUsage(usage);
  }, []);

  // Per-model token usage — populated by ChatWindow, shown in the session
  // popover next to the token totals it complements.
  const [modelUsage, setModelUsage] = useState<SessionModelUsage[] | null>(null);
  const handleModelUsageChange = useCallback((usage: SessionModelUsage[] | null) => {
    setModelUsage(usage);
  }, []);

  // Single active panel — only one dropdown open at a time
  const [activeTopPanel, setActiveTopPanel] = useState<"history" | "branches" | "system" | "session" | "machines" | null>(null);
  const [topPanelPos, setTopPanelPos] = useState<{ top: number; left: number; width: number } | null>(null);

  const toggleTopPanel = useCallback((panel: "history" | "branches" | "system" | "session" | "machines") => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel((cur) => cur === panel ? null : panel);
  }, [isMobile]);

  const openSessionStatsPanel = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel("session");
  }, [isMobile]);

  const handleSidebarToggle = useCallback(() => {
    if (isMobile) setActiveTopPanel(null);
    const next = !sidebarOpen;
    setSidebarOpen(next);
    // On desktop this click is the choice that outlives a reload.
    if (!isMobile) setDesktopSidebarOpen(next);
  }, [isMobile, sidebarOpen, setDesktopSidebarOpen]);

  const resetSidebarWidth = useCallback(() => {
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  }, []);

  const changeSidebarWidth = useCallback((delta: number) => {
    setSidebarWidth((prev) => clampSidebarWidth(prev + delta));
  }, []);

  const handleSidebarResizeKey = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      changeSidebarWidth(-10);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      changeSidebarWidth(10);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      resetSidebarWidth();
    }
  }, [changeSidebarWidth, resetSidebarWidth]);

  const handleSidebarResizeStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (isMobile) return;
    e.preventDefault();
    // Pointer events (with capture) cover mouse, pen and touch alike — a
    // finger on a tablet drags the seam the same as a mouse does.
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    setSidebarResizing(true);
    const onMove = (ev: PointerEvent) => {
      const next = clampSidebarWidth(startWidth + (ev.clientX - startX));
      // Write the CSS variable straight to the DOM: the flex row follows the
      // pointer without re-rendering the whole AppShell on every move.
      sidebarContainerRef.current?.style.setProperty("--sidebar-width", `${next}px`);
      pendingSidebarWidthRef.current = next;
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      sidebarResizeHandlersRef.current = null;
      setSidebarResizing(false);
      // Commit the final width so state and the persisted value agree with
      // what the user actually dragged to.
      setSidebarWidth(pendingSidebarWidthRef.current);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    pendingSidebarWidthRef.current = startWidth;
    sidebarResizeHandlersRef.current = { onMove, onUp };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, [isMobile, sidebarWidth]);

  // If the app unmounts mid-drag, remove the window listeners and restore the
  // body cursor; otherwise the handlers leak and body stays cursor:col-resize.
  useEffect(() => () => {
    const handlers = sidebarResizeHandlersRef.current;
    if (!handlers) return;
    window.removeEventListener("pointermove", handlers.onMove);
    window.removeEventListener("pointerup", handlers.onUp);
    window.removeEventListener("pointercancel", handlers.onUp);
    sidebarResizeHandlersRef.current = null;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, []);

  useEffect(() => {
    if (!activeTopPanel || !topBarRef.current) return;
    const update = () => {
      const rect = topBarRef.current!.getBoundingClientRect();
      setTopPanelPos({ top: rect.bottom, left: rect.left, width: rect.width });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(topBarRef.current);
    return () => ro.disconnect();
  }, [activeTopPanel]);

  // Dismiss the history/system/session dropdowns on outside click or Escape. The
  // Escape handler stops propagation so the global Esc (abort agent) does not
  // fire while a panel is open; clicks on the trigger buttons themselves are
  // ignored here — their onClick toggles the panel.
  useEffect(() => {
    // The branch panel manages its own outside-click and Escape dismissal.
    if (!activeTopPanel || activeTopPanel === "branches") return;
    const onPointerDown = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-top-panel]")) return;
      if (systemBtnRef.current?.contains(event.target as Node)) return;
      if (historyBtnRef.current?.contains(event.target as Node)) return;
      if (sessionStatsBtnRef.current?.contains(event.target as Node)) return;
      if (machinesBtnRef.current?.contains(event.target as Node)) return;
      setActiveTopPanel(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setActiveTopPanel(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [activeTopPanel]);

  // Right panel — every workspace tool stays mounted once first shown, so
  // switching tabs never loses terminal buffers, diff selections or scroll.
  const [fileTabs, setFileTabs] = useState<Tab[]>([]);
  const [activeFileTabId, setActiveFileTabId] = useState<string | null>(null);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [rightPanelMode, setRightPanelModeState] = useState<WorkspacePanelId>("file");
  // file + terminal always mount (pre-existing behavior); the rest join on first activation.
  const [mountedPanels, setMountedPanels] = useState<ReadonlySet<WorkspacePanelId>>(() => new Set(["file", "terminal", "devices"]));
  const rightPanelModeRef = useRef<WorkspacePanelId>("file");
  const showRightPanelTab = useCallback((mode: WorkspacePanelId) => {
    rightPanelModeRef.current = mode;
    setRightPanelModeState(mode);
    setMountedPanels((prev) => (prev.has(mode) ? prev : new Set([...prev, mode])));
  }, []);
  // Preview and the registered apps belong to a chat: each keeps the one it showed last.
  const [chatPanels] = useState(() => createChatPanels({
    read: () => localStorage.getItem(STORAGE_KEYS.chatPanels),
    write: (value) => localStorage.setItem(STORAGE_KEYS.chatPanels, value),
  }));
  const selectedSessionIdRef = useRef<string | null>(null);
  selectedSessionIdRef.current = selectedSession?.id ?? null;
  const setRightPanelMode = useCallback((mode: WorkspacePanelId) => {
    showRightPanelTab(mode);
    try { localStorage.setItem(STORAGE_KEYS.workspacePanel, mode); } catch { /* storage may be unavailable */ }
    if (selectedSessionIdRef.current && isChatPanelTab(mode)) chatPanels.note(selectedSessionIdRef.current, mode);
  }, [chatPanels, showRightPanelTab]);
  // Side questions (`/btw`) are asked about the main chat and shown in the Side
  // Bar tab. The chat publishes its state on this bridge and the Side Bar reads
  // it there, so a streaming answer never re-renders AppShell. A `/btw` typed in
  // the composer asks for the tab through the request token.
  const [sideQuestionsBridge] = useState(createSideQuestionsBridge);
  const [sideQuestionsRequest, setSideQuestionsRequest] = useState<SideQuestionsRequest>(NO_SIDE_QUESTIONS_REQUEST);
  const handleOpenSideQuestions = useCallback((focus: boolean) => {
    setSideQuestionsRequest((previous) => ({ token: previous.token + 1, focus }));
    setRightPanelMode("chat");
    setRightPanelOpen(true);
    // On mobile the workspace panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, setRightPanelMode]);
  const handleDisplayRequest = useCallback((request: DisplayRequestV1, live: boolean) => {
    const chat = selectedSessionIdRef.current ?? request.sessionId;
    // A phone that slept through the request, or a page that showed another
    // chat, learns of it on connecting. It then selects the tab, once: the panel
    // would otherwise open on whatever was used last. It opens nothing.
    if (!live && !chatPanels.isMissed(chat, request.requestedAt)) return;
    chatPanels.note(chat, "preview", request.requestedAt);
    // The request marks its (session, url) pair handled so follow-up prose
    // mentions of the same URL do not re-open a panel the user closed.
    if (request.source.kind === "web") {
      previewAutoOpenerRef.current?.markHandled(normalizePreviewUrl(request.source.url) ?? request.source.url, request.sessionId);
    }
    setRightPanelMode("preview");
    if (!live) return;
    setRightPanelOpen(true);
    // On mobile the workspace panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
  }, [chatPanels, isMobile, setRightPanelMode]);
  const displayRequest = useDisplayRequests(selectedSession?.id ?? null, handleDisplayRequest);
  useNotificationPresence(selectedSession?.id ?? null);
  // Restore the last-used tool after mount (localStorage is unavailable during SSR).
  useEffect(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEYS.workspacePanel);
      if (isWorkspacePanelId(stored) && stored !== "file") showRightPanelTab(stored);
    } catch { /* storage may be unavailable */ }
  }, [showRightPanelTab]);
  // Another chat: its own Preview or app instead of the previous chat's. A tool
  // that belongs to the person (Files, Git, Terminal, …) stays.
  const selectedChatId = selectedSession?.id ?? null;
  useEffect(() => {
    if (!selectedChatId || !isChatPanelTab(rightPanelModeRef.current)) return;
    const own = chatPanels.tabFor(selectedChatId);
    if (own && own !== rightPanelModeRef.current) showRightPanelTab(own);
  }, [chatPanels, selectedChatId, showRightPanelTab]);

  // Tab badges + workspace git identity (branch/repo root for the Info panel).
  const [gitBadgeCount, setGitBadgeCount] = useState<number | null>(null);
  const [gitMeta, setGitMeta] = useState<{ branch: string | null; repoRoot: string | null }>({ branch: null, repoRoot: null });
  const [openCommandsRequest, setOpenCommandsRequest] = useState(0);
  // One-shot: the token makes each dispatch distinct, so a stale request is
  // never replayed by later cwd changes (TerminalPanel tracks consumed tokens).
  const [focusTerminalRequest, setFocusTerminalRequest] = useState<{ id: string; token: number } | null>(null);
  const focusTerminalTokenRef = useRef(0);

  // Right panel width — user-adjustable via the seam handle; null keeps the
  // CSS default (42%). Written straight to the container's CSS var during a
  // drag so the flex row tracks the pointer without AppShell re-rendering.
  const rightPanelRef = useRef<HTMLDivElement | null>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState<number | null>(null);
  useEffect(() => {
    try {
      const stored = Number.parseInt(localStorage.getItem(STORAGE_KEYS.workspaceWidth) ?? "", 10);
      if (Number.isFinite(stored) && stored > 0) setWorkspaceWidth(stored);
    } catch { /* storage may be unavailable */ }
  }, []);
  // pi-web's constraint math: the panel may grow only until the OTHER panel
  // plus a usable chat column still fit. Reserving the live sidebar width
  // (not a constant) is what keeps the chat from being crushed when both
  // side panels are wide.
  const CHAT_MIN_WIDTH = 320;
  const clampWorkspaceWidth = useCallback((value: number): number => {
    const sidebarSpace = !isMobile && sidebarOpen ? sidebarWidth : 0;
    // Never exceed the container's own CSS ceiling (max-width: 78vw), or the
    // element would stop at that width while its children — sized from the
    // same custom property — kept growing and overflowed.
    const cssCap = window.innerWidth * 0.78;
    const max = Math.min(cssCap, Math.max(300, window.innerWidth - sidebarSpace - CHAT_MIN_WIDTH));
    return Math.round(Math.min(Math.max(value, 300), Math.max(300, max)));
  }, [isMobile, sidebarOpen, sidebarWidth]);
  // Re-clamp whenever the constraint inputs move: a sidebar drag or a window
  // resize can invalidate a width that was legal when it was chosen. The
  // stored preference is left untouched so a bigger window gets it back.
  useEffect(() => {
    if (isMobile) return;
    const reclamp = () => {
      setWorkspaceWidth((current) => {
        // A null width means the CSS default (42%), which has no JS clamp
        // protecting the chat column. Materialize it before clamping so the
        // CHAT_MIN_WIDTH guarantee holds in the default configuration too.
        const effective = current ?? Math.round(window.innerWidth * 0.42);
        const next = clampWorkspaceWidth(effective);
        if (current === null && next >= effective) return current;
        return next === current ? current : next;
      });
    };
    reclamp();
    window.addEventListener("resize", reclamp);
    return () => window.removeEventListener("resize", reclamp);
  }, [clampWorkspaceWidth, isMobile]);
  // Portrait-tablet relief: the workspace panel's CSS floor is 300px, and the
  // clamp above lets that floor win over CHAT_MIN_WIDTH — at ~768px with the
  // sidebar open the chat column ends up under 200px. When opening the panel
  // cannot leave the chat its minimum, collapse the sidebar instead of
  // crushing the chat. Fires on the opening transition only; reopening the
  // sidebar afterwards is the user's call and sticks.
  const prevRightPanelOpenForRelief = useRef(false);
  useEffect(() => {
    const justOpened = rightPanelOpen && !prevRightPanelOpenForRelief.current;
    prevRightPanelOpenForRelief.current = rightPanelOpen;
    if (!justOpened || isMobile) return;
    if (sidebarOpen && window.innerWidth - sidebarWidth - 300 < CHAT_MIN_WIDTH) {
      setSidebarOpen(false);
    }
  }, [rightPanelOpen, isMobile, sidebarOpen, sidebarWidth]);
  const commitWorkspaceWidth = useCallback((value: number | null) => {
    setWorkspaceWidth(value);
    try {
      if (value === null) localStorage.removeItem(STORAGE_KEYS.workspaceWidth);
      else localStorage.setItem(STORAGE_KEYS.workspaceWidth, String(value));
    } catch { /* storage may be unavailable */ }
  }, []);
  const handleWorkspaceResizeStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (isMobile) return;
    e.preventDefault();
    const seam = e.currentTarget;
    // A drag sets its own width.
    setAppPanelWide(false);
    // Pointer capture covers mouse, pen and touch alike, so a finger on a
    // tablet drags the seam the same as a mouse does.
    try { seam.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
    const startX = e.clientX;
    const startWidth = rightPanelRef.current?.getBoundingClientRect().width ?? workspaceWidth ?? window.innerWidth * 0.42;
    seam.classList.add("panel-resizing");
    rightPanelRef.current?.classList.add("panel-resizing-target");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    let pending = workspaceWidth;
    const onMove = (ev: PointerEvent) => {
      // The seam sits left of the panel: dragging left grows the panel.
      const next = clampWorkspaceWidth(startWidth + (startX - ev.clientX));
      rightPanelRef.current?.style.setProperty("--workspace-width", `${next}px`);
      pending = next;
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      seam.classList.remove("panel-resizing");
      rightPanelRef.current?.classList.remove("panel-resizing-target");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      if (pending !== null) commitWorkspaceWidth(pending);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, [clampWorkspaceWidth, commitWorkspaceWidth, isMobile, workspaceWidth]);
  const handleWorkspaceResizeKey = useCallback((e: React.KeyboardEvent) => {
    const current = rightPanelRef.current?.getBoundingClientRect().width ?? workspaceWidth ?? window.innerWidth * 0.42;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      commitWorkspaceWidth(clampWorkspaceWidth(current + 10));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      commitWorkspaceWidth(clampWorkspaceWidth(current - 10));
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      commitWorkspaceWidth(null);
    }
  }, [clampWorkspaceWidth, commitWorkspaceWidth, workspaceWidth]);

  const handleGitCountChange = useCallback((count: number | null) => setGitBadgeCount(count), []);
  const handleGitMetaChange = useCallback((meta: { branch: string | null; repoRoot: string | null } | null) => {
    setGitMeta(meta ?? { branch: null, repoRoot: null });
  }, []);
  const handleOpenCommands = useCallback(() => {
    setRightPanelMode("tasks");
    setRightPanelOpen(true);
    setOpenCommandsRequest((request) => request + 1);
    // On mobile the workspace panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, setRightPanelMode]);

  // Same @mention format as the chat input's @ autocomplete, so the agent's
  // read tool resolves it the same way (it strips the @ prefix).
  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    chatInputRef.current?.insertText(buildAtMentionText(relativePath, isDir));
  }, []);

  const handleAtMentions = useCallback((relativePaths: string[]) => {
    const mentions = buildFileAtMentionsText(relativePaths);
    if (mentions) chatInputRef.current?.insertText(mentions);
  }, []);

  const handleFileLineMention = useCallback((relativePath: string, startLine: number, endLine: number) => {
    chatInputRef.current?.insertText(buildFileLineMentionText(relativePath, startLine, endLine));
  }, []);

  const initialSessionId = initialNavigation.sessionId;
  const [activeCwd, setActiveCwd] = useState<string | null>(null);

  // Lightweight git summary for the Git tab badge and the Info panel —
  // refreshed when the workspace changes and after every agent turn. Once the
  // Git panel has mounted it owns this data (it fetches on the same triggers
  // and reports back through onCountChange/onMetaChange), so skip the
  // duplicate request.
  useEffect(() => {
    if (!activeCwd) {
      setGitBadgeCount(null);
      setGitMeta({ branch: null, repoRoot: null });
      return;
    }
    if (mountedPanels.has("git")) return;
    const controller = new AbortController();
    void fetch(`/api/git/status?cwd=${encodeURIComponent(activeCwd)}`, { signal: controller.signal })
      .then((response) => (response.ok ? (response.json() as Promise<GitStatusResponse>) : null))
      .then((data) => {
        if (!data || controller.signal.aborted) return;
        setGitBadgeCount(data.isGitRepository ? data.files.length : null);
        setGitMeta({ branch: data.branchInfo?.branch ?? null, repoRoot: data.repositoryRoot });
      })
      .catch(() => { /* aborted or offline — keep the last known badge */ });
    return () => controller.abort();
  }, [activeCwd, explorerRefreshKey, mountedPanels]);
  // True once the initial ?session= URL param has been resolved (or confirmed absent)
  const [initialSessionRestored, setInitialSessionRestored] = useState<boolean>(() => !initialSessionId);
  // Suppresses sessionKey bump in handleCwdChange during the initial URL restore
  const suppressCwdBumpRef = useRef(false);

  useEffect(() => {
    const requestedCwd = initialNavigation.requestedCwd;
    if (!requestedCwd) return;

    const controller = new AbortController();
    setInitialCwdStatus("validating");
    setInitialCwdError(null);

    void fetch("/api/cwd/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: requestedCwd }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string; code?: string };
        if (!response.ok || !data.cwd) {
          throw new Error(data.error || data.code ? formatApiError(data) : `HTTP ${response.status}`);
        }

        // The sidebar will notify us when it adopts this cwd. Avoid remounting
        // the just-created empty chat during that initial synchronization.
        suppressCwdBumpRef.current = true;
        setNewSessionCwd(data.cwd);
        setInitialCwdStatus("ready");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setInitialCwdError(error instanceof Error ? error.message : String(error));
        setInitialCwdStatus("error");
      });

    return () => controller.abort();
  }, [initialNavigation]);

  const handleCwdChange = useCallback((cwd: string | null, projectRoot?: string | null) => {
    setActiveCwd(cwd);
    // Skip if cwd is null (initial mount) or during the initial URL restore.
    if (!cwd) return;
    if (suppressCwdBumpRef.current) {
      suppressCwdBumpRef.current = false;
      return;
    }
    // Worktrees of one repo share a project root. Moving the effective cwd
    // within the same project (e.g. switching worktree, or clicking a session
    // that lives in another worktree) must not close the open session.
    // Compare case-folded: the same folder can be spelled with different
    // casing (Windows/NTFS) between the session's projectRoot and the
    // sidebar's resolved project root.
    const newProject = projectRoot ?? cwd;
    const sessionProject = selectedSession ? (selectedSession.projectRoot ?? selectedSession.cwd) : null;
    if (sessionProject && comparableProjectPath(sessionProject) === comparableProjectPath(newProject)) {
      return;
    }
    // Close any session that belongs to a different project — it no longer
    // matches the selected project directory.
    setSelectedSession(null);
    setNewSessionCwd((prev) => {
      if (prev && prev !== cwd) return null;
      return prev;
    });
    setSessionKey((k) => k + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setSystemPrompt(null);
    setActiveTopPanel(null);
    router.replace("/", { scroll: false });
  }, [router, selectedSession]);

  const handleSelectSession = useCallback((session: SessionInfo, isRestore = false) => {
    setNewSessionCwd(null);
    setSelectedSession(session);
    setSessionKey((k) => k + 1);
    setSystemPrompt(null);
    setInitialSessionRestored(true);
    // On mobile, collapse the overlay drawer so the chat is revealed after pick.
    if (isMobile && !isRestore) setSidebarOpen(false);
    if (isRestore) {
      // Suppress the redundant sessionKey bump that would come from the
      // onCwdChange effect firing after setSelectedCwd in the sidebar
      suppressCwdBumpRef.current = true;
    }
    // Skip router.replace when restoring from URL — the param is already correct
    // and calling replace in production Next.js triggers a Suspense remount loop
    if (!isRestore) {
      router.replace(`?session=${encodeURIComponent(session.id)}`, { scroll: false });
    }
  }, [router, isMobile]);

  const handleNewSession = useCallback((_sessionId: string, cwd: string) => {
    setSelectedSession(null);
    setNewSessionCwd(cwd);
    setSessionKey((k) => k + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setSystemPrompt(null);
    setActiveTopPanel(null);
    if (isMobile) setSidebarOpen(false);
    router.replace("/", { scroll: false });
  }, [router, isMobile]);

  // A chat with its first message already typed (lib/start-chat.ts): the new-chat page reads the draft of its folder.
  useEffect(() => {
    const onStart = (event: Event) => {
      const { cwd, text } = (event as CustomEvent<StartChatRequest>).detail;
      setDraft(`new:${cwd}`, { value: text, images: [], files: [] });
      handleNewSession("", cwd);
    };
    window.addEventListener(START_CHAT_EVENT, onStart);
    return () => window.removeEventListener(START_CHAT_EVENT, onStart);
  }, [handleNewSession]);

  // Global keyboard shortcuts (handles Esc, Ctrl+Alt+N etc.)
  useGlobalKeyboardShortcuts({
    onNewSession: (cwd: string) => handleNewSession(`kb-${Date.now()}`, cwd),
    activeCwd,
  });

  // Client-built transient SessionInfo (new session / fork) lacks the
  // server-computed projectRoot, which the same-project check in
  // handleCwdChange relies on. Hydrate it from the session list so switching
  // worktrees right after creating a session doesn't close the chat.
  const hydrateSelectedSession = useCallback((sessionId: string) => {
    void fetch("/api/sessions")
      .then((r) => (r.ok ? (r.json() as Promise<{ sessions: SessionInfo[] }>) : null))
      .then((d) => {
        const full = d?.sessions.find((s) => s.id === sessionId);
        if (!full) return;
        setSelectedSession((prev) => (prev && prev.id === sessionId && !prev.projectRoot ? full : prev));
      })
      .catch(() => {});
  }, []);

  // Called by ChatWindow when a new session gets its real id from pi
  const handleSessionCreated = useCallback((session: SessionInfo) => {
    setNewSessionCwd(null);
    setSelectedSession(session);
    setRefreshKey((k) => k + 1);
    hydrateSelectedSession(session.id);
    router.replace(`?session=${encodeURIComponent(session.id)}`, { scroll: false });
  }, [router, hydrateSelectedSession]);

  // Files and git may have changed while this page was away (another chat, another device, a terminal).
  usePageWake(() => setExplorerRefreshKey((k) => k + 1));

  const handleAgentEnd = useCallback(() => {
    setRefreshKey((k) => k + 1);
    setExplorerRefreshKey((k) => k + 1);
    if (document.visibilityState !== "hidden" || !("Notification" in window)) return;

    const targetSession = selectedSession;
    const notify = () => {
      showCompletionNotification(
        targetSession?.name ?? translate("appShell.sessionComplete"),
        translate("appShell.taskFinished"),
        () => {
          window.focus();
          if (targetSession) handleSelectSession(targetSession);
        },
      );
    };
    if (Notification.permission === "granted") notify();
    else if (Notification.permission === "default") {
      void Notification.requestPermission().then((permission) => { if (permission === "granted") notify(); });
    }
  }, [handleSelectSession, selectedSession]);

  // The auto-namer gave a nameless session a real name: only the sidebar's
  // session list has to re-read it, so this is deliberately not handleAgentEnd
  // (which also fires the completion sound and notification).
  const handleSessionNamed = useCallback(() => {
    setRefreshKey((k) => k + 1);
  }, []);

  const handleSessionForked = useCallback((newSessionId: string, from?: SessionInfo) => {
    setRefreshKey((k) => k + 1);
    setSessionKey((k) => k + 1);
    setNewSessionCwd(null);
    // `from`: a copy made from the sidebar or the palette, which may not be the open chat.
    setSelectedSession((prev) => ({
      ...(from ?? prev ?? { path: "", cwd: "", created: "", modified: "", messageCount: 0, firstMessage: "" }),
      id: newSessionId,
    }));
    hydrateSelectedSession(newSessionId);
    router.replace(`?session=${encodeURIComponent(newSessionId)}`, { scroll: false });
  }, [router, hydrateSelectedSession]);

  // "Duplicate chat" (a sidebar row's menu, the command palette): omp copies the
  // chat into a new one, listed under the original, and this page moves onto it.
  const handleDuplicateSession = useCallback(async (session: SessionInfo) => {
    const copyId = await forkChatWithFeedback(session.id, undefined, "duplicate");
    if (copyId) handleSessionForked(copyId, session);
  }, [handleSessionForked]);

  const handleInitialRestoreDone = useCallback(() => {
    setInitialSessionRestored(true);
  }, []);

  const handleSessionDeleted = useCallback((sessionId: string) => {
    // A deleted session must never resolve from the client cache either — it
    // mirrors lib/session-reader.ts's own rule for its server-side path
    // cache ("A deleted session must never resolve").
    clearCachedSessionData(sessionId);
    setRefreshKey((k) => k + 1);
    if (selectedSession?.id === sessionId) {
      const cwd = selectedSession.cwd;
      setSelectedSession(null);
      setNewSessionCwd(cwd ?? null);
      setSessionKey((k) => k + 1);
      setBranchTree([]);
      setBranchActiveLeafId(null);
      setSystemPrompt(null);
      setActiveTopPanel(null);
      router.replace("/", { scroll: false });
    }
  }, [selectedSession, router]);

  const handleOpenFile = useCallback((filePath: string, fileName: string, sourceSessionId?: string | null) => {
    const tabId = `file:${filePath}`;
    setFileTabs((prev) => {
      const existing = prev.find((t) => t.id === tabId);
      if (!existing) return [...prev, { id: tabId, label: fileName, filePath, sourceSessionId }];
      if (!sourceSessionId || existing.sourceSessionId === sourceSessionId) return prev;
      return prev.map((t) => t.id === tabId ? { ...t, sourceSessionId } : t);
    });
    setActiveFileTabId(tabId);
    setRightPanelMode("file");
    setRightPanelOpen(true);
    // On mobile the file panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, setRightPanelMode]);

  const handleOpenLinkedFile = useCallback((filePath: string) => {
    handleOpenFile(filePath, getFileName(filePath), selectedSession?.id ?? null);
  }, [handleOpenFile, selectedSession?.id]);

  // --- App panels ---------------------------------------------------------
  // Web apps an admin registered (lib/app-panels), one tab each after Preview.
  const appPanelsRoute = useSettingsRoute<AppPanelsPayload>(APP_PANELS_ROUTE);
  const appPanels = appPanelsRoute.data?.panels;
  const reloadAppPanels = appPanelsRoute.reload;
  usePageWake(() => void reloadAppPanels());
  const { theme } = useTheme();
  // A stored tab whose app is gone falls back once the list is known.
  useEffect(() => {
    if (appPanels && rightPanelMode.startsWith("app:") && !appPanels.some((panel) => `app:${panel.id}` === rightPanelMode)) {
      setRightPanelMode("file");
    }
  }, [appPanels, rightPanelMode, setRightPanelMode]);
  const [appPanelTargets, setAppPanelTargets] = useState<Record<string, AppPanelTarget>>({});
  const appPanelTokenRef = useRef(0);
  const openAppPanel = useCallback((panelId: string, url: string, result: ViewerResult) => {
    const token = ++appPanelTokenRef.current;
    setAppPanelTargets((previous) => ({ ...previous, [panelId]: { url, token } }));
    const tab = `app:${panelId}` as const;
    if (selectedSessionIdRef.current) chatPanels.note(selectedSessionIdRef.current, tab, result.at);
    setRightPanelMode(tab);
    // Missed while this page slept: the tab is ready, and the chat stays in view.
    if (!result.live) return;
    setRightPanelOpen(true);
    if (isMobile) setSidebarOpen(false);
  }, [chatPanels, isMobile, setRightPanelMode]);
  const openAppPanelRef = useRef(openAppPanel);
  openAppPanelRef.current = openAppPanel;
  const appPanelsRef = useRef(appPanels);
  appPanelsRef.current = appPanels;
  const [appPanelAutoOpener] = useState(() => createAppPanelAutoOpener((panelId, url, result) => openAppPanelRef.current(panelId, url, result)));
  // A page that has just loaded reads the transcript before it knows the apps.
  const earlyResultsRef = useRef<[ViewerResult, string | null][]>([]);
  const handleToolResult = useCallback((result: ViewerResult, sessionId: string | null) => {
    const panels = appPanelsRef.current;
    if (!panels) {
      earlyResultsRef.current = [...earlyResultsRef.current, [result, sessionId] as [ViewerResult, string | null]].slice(-8);
      return;
    }
    if (!findAppPanelUrl(result.text, panels)) return;
    const chat = selectedSessionIdRef.current;
    if (!result.live && (sessionId !== chat || !chat || !chatPanels.isMissed(chat, result.at))) return;
    if (chat) chatPanels.seen(chat, result.at);
    appPanelAutoOpener.offer(result, panels, sessionId);
  }, [appPanelAutoOpener, chatPanels]);
  useEffect(() => {
    if (!appPanels) return;
    for (const [result, sessionId] of earlyResultsRef.current.splice(0)) handleToolResult(result, sessionId);
  }, [appPanels, handleToolResult]);

  /** A pick made in an app: into the message box, never sent. */
  const handleAppCompose = useCallback((text: string, files: File[]) => {
    const input = chatInputRef.current;
    if (!input) return false;
    // On a phone the panel covers the chat: give way to it.
    if (isMobile) setRightPanelOpen(false);
    if (text) input.insertText(text);
    if (files.length > 0) input.addFiles(files);
    if (!text) input.focus();
    return true;
  }, [isMobile]);

  // Wide: the app takes most of the window and the chat stays beside it, which
  // needs the sidebar's room; it comes back when wide ends.
  const [appPanelWide, setAppPanelWide] = useState(false);
  const wideActive = appPanelWide && !isMobile && rightPanelOpen && rightPanelMode.startsWith("app:");
  const sidebarBeforeWideRef = useRef(false);
  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;
  useEffect(() => {
    if (!wideActive) return;
    sidebarBeforeWideRef.current = sidebarOpenRef.current;
    setSidebarOpen(false);
    return () => {
      if (sidebarBeforeWideRef.current) setSidebarOpen(true);
    };
  }, [wideActive]);

  // --- Preview auto-open --------------------------------------------------
  // Two ways the agent reaches the Preview panel: the open_preview host tool
  // (server-settled — it publishes on the display bus and arrives back here
  // via the display SSE) and loopback URLs mentioned in live assistant
  // replies (auto-open once the URL actually answers — policy in
  // lib/preview-autoopen). Both funnel through the same display-request bus
  // so every trigger renders through the same transport-aware panel.
  const openPreviewPanel = useCallback((url: string, sessionId?: string | null) => {
    setRightPanelMode("preview");
    setRightPanelOpen(true);
    // On mobile the workspace panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
    const sid = sessionId ?? selectedSessionIdRef.current;
    if (!sid) return;
    void fetch(`/api/agent/${encodeURIComponent(sid)}/display`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url, mode: "auto" }),
    }).catch(() => { /* the panel's manual URL bar remains usable */ });
  }, [isMobile, setRightPanelMode]);

  // Latest-value refs: the auto-opener lives for the whole app and settles
  // probes asynchronously, so it must never close over a stale render.
  const openPreviewPanelRef = useRef(openPreviewPanel);
  openPreviewPanelRef.current = openPreviewPanel;

  const previewAutoOpenerRef = useRef<PreviewAutoOpener | null>(null);
  if (previewAutoOpenerRef.current === null) {
    previewAutoOpenerRef.current = createPreviewAutoOpener({
      probe: (url) => probeLoopbackUrl(url),
      open: (url) => openPreviewPanelRef.current(url),
      // Only a definite mismatch blocks an open: while a first prompt is
      // creating its session, the shell's selected id briefly lags the id
      // the chat hook already reports.
      isSessionActive: (sessionId) =>
        sessionId === null || selectedSessionIdRef.current === null || selectedSessionIdRef.current === sessionId,
    });
  }

  /** open_preview (and loopback open_url) host tools: open now, and remember
   * the pair so follow-up prose mentions do not re-open a closed panel. */
  const handleAgentOpenPreview = useCallback((url: string, sessionId?: string) => {
    const normalized = normalizePreviewUrl(url);
    if (!normalized) return;
    previewAutoOpenerRef.current?.markHandled(normalized, sessionId ?? null);
    openPreviewPanel(normalized, sessionId ?? null);
  }, [openPreviewPanel]);

  const handlePreviewUrlsSeen = useCallback((urls: string[], sessionId?: string) => {
    previewAutoOpenerRef.current?.offer(urls, sessionId ?? null);
  }, []);

  /** Preview panel capture button → composer attachment, so the screenshot
   * rides the existing image-attach path into whichever engine is active. */
  const handleCaptureToChat = useCallback((image: { data: string; mimeType: string }) => {
    try {
      const bytes = Uint8Array.from(atob(image.data), (c) => c.charCodeAt(0));
      // The server picks the format (PNG normally, WebP when the page is too
      // heavy for PNG to fit — see lib/preview-screenshot.ts), so the file must
      // carry the mime type it actually came back as, not an assumed PNG.
      const subtype = image.mimeType.split("/")[1]?.toLowerCase() ?? "";
      const ext = subtype === "jpeg" ? "jpg" : (subtype || "png");
      const file = new File([bytes], `preview-screenshot-${Date.now()}.${ext}`, { type: image.mimeType });
      chatInputRef.current?.addFiles([file]);
    } catch {
      // A malformed payload only costs the attachment, never the panel.
    }
  }, []);

  const handleCloseFileTab = useCallback((tabId: string) => {
    // Compute everything from the current list outside the updaters: no side
    // effect inside a state updater, and no stale-closure read (the callback
    // is recreated whenever fileTabs changes, but a batched double-close
    // would still have read the pre-close list from the closure).
    const next = fileTabs.filter((t) => t.id !== tabId);
    setFileTabs(next);
    setActiveFileTabId((cur) => {
      if (cur !== tabId) return cur;
      return next.length > 0 ? next[next.length - 1].id : null;
    });
  }, [fileTabs]);

  const handleViewFullHistory = useCallback(() => {
    if (!selectedSession) return;
    window.open(
      `/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1`,
      "_blank",
      "noopener,noreferrer",
    );
  }, [selectedSession]);

  // Show chat area if a session is selected, or if we have a cwd to start a new session in
  const effectiveNewSessionCwd = newSessionCwd ?? (selectedSession === null && activeCwd ? activeCwd : null);
  const showChat = selectedSession !== null || effectiveNewSessionCwd !== null;
  // While restoring initial session from URL, don't show the placeholder
  const showPlaceholder = initialSessionRestored && !showChat;

  const activeFileTab = fileTabs.find((t) => t.id === activeFileTabId) ?? null;
  const activeCwdName = activeCwd ? getFileName(activeCwd) || activeCwd : null;
  const windowTitle = activeCwdName ? `${activeCwdName} - Cody` : "Cody";

  useEffect(() => {
    const syncWindowTitle = () => {
      if (document.title !== windowTitle) document.title = windowTitle;
    };

    syncWindowTitle();
    const observer = new MutationObserver(syncWindowTitle);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [windowTitle]);

  const sidebarContent = (
    <>
      <CommandPalette
        onSelectSession={handleSelectSession}
        onNewSession={() => handleNewSession(`palette-${Date.now()}`, activeCwd ?? "")}
        currentModel={null}
        onDuplicateSession={forkAvailable && selectedSession?.path && !selectedSession.engine ? () => { void handleDuplicateSession(selectedSession); } : undefined}
        onOpenStatistics={() => router.push("/statistics")}
      />
      <SessionSidebar
        selectedSessionId={selectedSession?.id ?? null}
        optimisticSession={selectedSession?.path === "" ? selectedSession : null}
        onSelectSession={handleSelectSession}
        onAwaitingInputChange={setHasAwaitingInput}
        onDuplicateSession={handleDuplicateSession}
        onNewSession={handleNewSession}
        initialSessionId={initialSessionId}
        skipInitialProjectSelection={initialNavigation.requestedCwd !== null}
        onInitialRestoreDone={handleInitialRestoreDone}
        refreshKey={refreshKey}
        onSessionDeleted={handleSessionDeleted}
        selectedCwd={selectedSession?.cwd ?? newSessionCwd ?? null}
        onCwdChange={handleCwdChange}
        onOpenFile={handleOpenFile}
        explorerRefreshKey={explorerRefreshKey}
        onAtMention={handleAtMention}
        onAtMentions={handleAtMentions}
        engine={activeEngine}
      />
    </>
  );

  return (
    <>
    <SettingsOpenerContext.Provider value={openSettings}>
    <ToastProvider>
    <style>{`
      @keyframes session-info-pop {
        0% {
          opacity: 0;
          transform: translateY(-24px);
        }
        100% {
          opacity: 1;
          transform: translateY(0);
        }
      }
      @keyframes session-info-light-wash {
        0% {
          opacity: 0;
          transform: translateX(-110%) skewX(-16deg);
        }
        24% {
          opacity: 0.42;
        }
        100% {
          opacity: 0;
          transform: translateX(115%) skewX(-16deg);
        }
      }
      .session-info-popover {
        position: relative;
        overflow: hidden;
        transform-origin: top right;
        animation: session-info-pop var(--dur-slow) var(--ease-out-warm) both;
        will-change: transform, opacity;
      }
      .session-info-popover::after {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        width: 44%;
        pointer-events: none;
        background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 24%, transparent), transparent);
        animation: session-info-light-wash var(--dur-slow) var(--ease-out-warm) both;
      }
      @media (prefers-reduced-motion: reduce) {
        .session-info-popover,
        .session-info-popover::after {
          animation: none;
        }
      }
      @media (max-width: 640px) {
        .sidebar-overlay-backdrop.sidebar-mobile-pending {
          opacity: 0 !important;
          pointer-events: none !important;
        }
        .sidebar-container.sidebar-mobile-pending.sidebar-open {
          transform: translateX(-100%);
          box-shadow: none;
        }
      }
    `}</style>
    <div style={{ display: "flex", flexDirection: "column", height: "var(--app-height, 100dvh)" }}>
    <TitleBar workspaceName={activeCwdName} />
    <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden", background: "var(--bg)" }}>
      {/* Mobile overlay backdrop */}
      <div
        className={`sidebar-overlay-backdrop${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
        onClick={() => setSidebarOpen(false)}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 199,
          background: "color-mix(in srgb, var(--text) 28%, transparent)",
          opacity: sidebarOpen ? 1 : 0,
          pointerEvents: sidebarOpen ? "auto" : "none",
          transition: "opacity var(--dur-slow) var(--ease-out-warm)",
        }}
      />

      {/* Left sidebar */}
      <div
        ref={sidebarContainerRef}
        className={`sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}${sidebarResizing || !sidebarSettled ? " sidebar-resizing" : ""}`}
        aria-hidden={mobileSidebarReady && !sidebarOpen ? true : undefined}
        inert={mobileSidebarReady && !sidebarOpen ? true : undefined}
        style={{
          background: "var(--bg-panel)",
          borderRight: "1px solid var(--border)",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          zIndex: 200,
          // Desktop-only: the width is user-adjustable via the resize handle.
          ...(!isMobile ? { "--sidebar-width": `${sidebarWidth}px` } : {}),
        }}
      >
        {sidebarContent}
      </div>

      {/* Resize handle — desktop only, hidden while the sidebar is closed */}
      {!isMobile && sidebarOpen && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("appShell.resizeSidebar")}
          tabIndex={0}
          onPointerDown={handleSidebarResizeStart}
          onDoubleClick={resetSidebarWidth}
          onKeyDown={handleSidebarResizeKey}
          title={t("appShell.resizeSidebarTitle")}
          className={`panel-resize-seam seam-line-end ui-focus-ring${sidebarResizing ? " panel-resizing" : ""}`}
          style={{
            width: 12,
            flexShrink: 0,
            marginLeft: -12,
            cursor: "col-resize",
            background: "transparent",
            zIndex: 205,
            outline: "none",
          }}
        />
      )}

      {/* Center: chat */}
      <main style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0 }}>
        {/* Top bar: compact icon-led control bar. Touch gets a 44px bar for
            40px targets; fine pointers get a slim 32px bar for 28px buttons. */}
        <div ref={topBarRef} className="shell-topbar" style={{ display: "flex", alignItems: "center", flexShrink: 0, borderBottom: "1px solid var(--border)", height: isMobile || isCoarsePointer ? 44 : 32 }}>
        {/* Utility group: sidebar, theme, language */}
        <div style={{ display: "flex", alignItems: "center", gap: 4, height: "100%", paddingLeft: isMobile ? 4 : 8 }}>
          <button
            onClick={handleSidebarToggle}
            title={`${sidebarOpen ? t("appShell.hideSidebar") : t("appShell.showSidebar")}${hasAwaitingInput ? ` — ${t("sessionSidebar.needsYou")}` : ""}`}
            aria-label={`${sidebarOpen ? t("appShell.hideSidebar") : t("appShell.showSidebar")}${hasAwaitingInput ? ` — ${t("sessionSidebar.needsYou")}` : ""}`}
            className="shell-toolbar-btn ui-focus-ring"
          >
            <span style={{ position: "relative", display: "inline-flex" }}>
              {sidebarOpen ? <PanelLeft size={14} strokeWidth={1.8} aria-hidden="true" /> : <Menu size={14} strokeWidth={1.8} aria-hidden="true" />}
              {hasAwaitingInput && <span aria-hidden="true" style={{ position: "absolute", top: -2, right: -3, width: 7, height: 7, borderRadius: "50%", background: "var(--status-warning)", boxShadow: "0 0 0 2px var(--bg-panel)", pointerEvents: "none" }} />}
            </span>
          </button>
          <ThemePicker />
        </div>
        {showChat && (
          <>
            <div className="shell-toolbar-divider" aria-hidden="true" />
            {/* Session controls: history, generate title, branches, system */}
            <div style={{ display: "flex", alignItems: "center", gap: 4, height: "100%" }}>
              {/* Full history: omp renders its transcript as HTML; a chat on another engine is Markdown from Cody's saved copy (the same export route). */}
              <button
                ref={historyBtnRef}
                onClick={() => toggleTopPanel("history")}
                disabled={!selectedSession}
                title={selectedSession ? t("appShell.fullHistory") : t("appShell.fullHistoryUnavailable")}
                aria-label={t("appShell.fullHistory")}
                aria-pressed={activeTopPanel === "history"}
                className="shell-toolbar-btn ui-focus-ring"
              >
                <History size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
              {/* Branch/fork navigation is an omp-protocol affordance. */}
              {capabilities.chatExtras && (
                <BranchNavigator
                  tree={branchTree}
                  activeLeafId={branchActiveLeafId}
                  onLeafChange={handleBranchLeafChange}
                  containerRef={topBarRef}
                  open={activeTopPanel === "branches"}
                  onToggle={() => toggleTopPanel("branches")}
                  hasSession
                />
              )}
              {/* The system prompt arrives on the rpc-dialect get_state; ACP's
                  buildState carries no such field, so on those engines this
                  panel could only ever open empty. Gated with its neighbours. */}
              {capabilities.chatExtras && (
                <button
                  ref={systemBtnRef}
                  onClick={() => toggleTopPanel("system")}
                  title={t("appShell.system")}
                  aria-label={t("appShell.system")}
                  aria-pressed={activeTopPanel === "system"}
                  className="shell-toolbar-btn ui-focus-ring"
                >
                  <ScrollText size={14} strokeWidth={1.8} aria-hidden="true" style={{ color: systemPrompt ? "var(--accent)" : undefined }} />
                </button>
              )}
            </div>
          </>
        )}
        {/* Settings — deliberately the last icon in the top bar. */}
        <div className="shell-toolbar-divider" aria-hidden="true" />
        <button
          onClick={() => openSettings()}
          title={t("appShell.settingsButton")}
          aria-label={t("appShell.settingsButton")}
          className="shell-toolbar-btn ui-focus-ring"
          style={{ position: "relative" }}
        >
          <Settings size={14} strokeWidth={1.8} aria-hidden="true" />
          {(appUpdateAvailable || ompUpdateAvailable) && (
            <span
              role="status"
              aria-label={t("appShell.updateAvailable")}
              style={{ position: "absolute", top: 4, right: 4, width: 6, height: 6, borderRadius: "50%", background: "var(--accent)", border: "1px solid var(--bg-panel)" }}
            />
          )}
        </button>
          {/* Live CPU and memory of every machine Cody uses. It owns all the
              room left between the controls above and the session figures
              below (and measures it), so the session button simply sits at its
              right end. */}
          <MachineMeters
            ref={machinesBtnRef}
            isMobile={isMobile}
            active={activeTopPanel === "machines"}
            onToggle={() => toggleTopPanel("machines")}
            followedByStats={showChat && !!(sessionStats || contextUsage)}
            cornerPad={isMobile ? (rightPanelOpen ? 0 : 44) : rightPanelOpen ? 12 : 48}
          />
          {/* Session stats — right-aligned in top bar */}
          {showChat && (sessionStats || contextUsage) && (() => {
            const tok = sessionStats?.tokens;
            const c = sessionStats?.cost ?? 0;
            const unpricedModels = sessionStats?.unpricedModels ?? [];
            // Only a truly idle session (no token usage at all) hides the
            // readout entirely. Any usage gets a readout — but a zero sum is
            // reported as "not priced" rather than as money, because an
            // uncatalogued model prices at zero, which means "unknown".
            const hasUsage = !!tok && tok.total > 0;
            // Real tokens summing to exactly zero is not a free session, it is
            // an unpriced one: nothing in it carried a published price. There
            // is no figure to print, so none is printed — "$0.00+" would put a
            // number where the honest answer is "unknown".
            const costUnpriced = hasUsage && c <= 0;
            // A nonzero sum the aggregator flagged as missing specific models
            // is a genuine lower bound: shown, and marked as one.
            const costPartial = hasUsage && c > 0 && unpricedModels.length > 0;
            const costStr = !hasUsage
              ? null
              : costUnpriced
                ? t("usage.notPriced")
                : `${formatApiCost(c, 2)}${costPartial ? "+" : ""}`;

            // Muted until there is a percentage to colour; from there the
            // composer's shipped thresholds decide, so the same 90.0% cannot be
            // an error in the ring and a warning here (it was: `>= 90` there
            // against `> 90` in this chip).
            let ctxColor = "var(--text-muted)";
            let ctxStr: string | null = null;
            if (contextUsage?.contextWindow) {
              const pct = contextUsage.percent;
              if (pct !== null) ctxColor = usageToneColor(pct);
              // A phone's top bar has room for a percentage, not a percentage
              // AND a window size: `31.2% / 1.0M` ran into the workspace toggle
              // and ellipsised mid-number, so what was left read as neither.
              // The window, the cost and the precise figure are one tap away in
              // the session popover (and in this button's own tooltip).
              ctxStr = pct === null
                ? (isMobile ? "?" : `? / ${formatCompactNumber(contextUsage.contextWindow)}`)
                : isMobile
                  ? `${Math.round(pct)}%`
                  : `${formatPercent(pct)} / ${formatCompactNumber(contextUsage.contextWindow)}`;
            }

            const tooltipParts: string[] = [];
            if (tok) {
              tooltipParts.push(t("appShell.tooltipInput", { value: tok.input.toLocaleString(locale) }));
              tooltipParts.push(t("appShell.tooltipOutput", { value: tok.output.toLocaleString(locale) }));
              tooltipParts.push(t("appShell.tooltipCacheRead", { value: tok.cacheRead.toLocaleString(locale) }));
              tooltipParts.push(t("appShell.tooltipCacheWrite", { value: tok.cacheWrite.toLocaleString(locale) }));
              if (hasUsage) {
                const preciseCost = costUnpriced
                  ? t("usage.notPriced")
                  : `${formatApiCost(c, 4)}${costPartial ? "+" : ""}`;
                tooltipParts.push(`${t("usage.apiEquivalent")}: ${preciseCost}`);
                if (costUnpriced) tooltipParts.push(t("usage.notPricedNote"));
                else if (costPartial) tooltipParts.push(t("usage.partial"));
              }
            }
            if (contextUsage?.contextWindow) {
              const pct = contextUsage.percent;
              tooltipParts.push(t("appShell.tooltipContext", {
                percent: pct !== null ? pct.toFixed(1) + "%" : t("appShell.unknown"),
                tokens: contextUsage.contextWindow.toLocaleString(locale),
              }));
            }
            const tooltip = tooltipParts.join("  |  ");

            return (
              <button
                ref={sessionStatsBtnRef}
                type="button"
                onClick={() => toggleTopPanel("session")}
                title={tooltip || t("appShell.sessionInfo")}
                aria-label={t("appShell.sessionInfo")}
                aria-pressed={activeTopPanel === "session"}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center", gap: 10,
                  paddingLeft: isMobile ? 0 : 12,
                  // Reserve the corner for the always-visible file-panel
                  // toggle: on mobile it is 44px wide and would otherwise
                  // cover the session-stats button entirely.
                  paddingRight: isMobile ? (rightPanelOpen ? 0 : 44) : rightPanelOpen ? 12 : 48,
                  height: "100%",
                  // Shrink, never spill: without this the readout is sized by
                  // its text and the bar simply runs off the right edge. Every
                  // child truncates on its own, so the last figure to survive
                  // ellipsises instead of being cut mid-glyph. The mobile floor
                  // is the tap target, well below any width the text needs.
                  flex: "0 1 auto",
                  minWidth: isMobile ? 44 : 0,
                  overflow: "hidden",
                  background: activeTopPanel === "session" ? "var(--bg-selected)" : "none",
                  border: "none",
                  fontSize: 11, color: "var(--text-muted)",
                  whiteSpace: "nowrap", cursor: "pointer",
                  fontVariantNumeric: "tabular-nums",
                  transition: "color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
                }}
                onMouseEnter={(e) => {
                  if (activeTopPanel !== "session") e.currentTarget.style.background = "var(--bg-hover)";
                  e.currentTarget.style.color = "var(--text)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = activeTopPanel === "session" ? "var(--bg-selected)" : "none";
                  e.currentTarget.style.color = activeTopPanel === "session" ? "var(--text)" : "var(--text-muted)";
                }}
              >
                {/* A phone's bar is tight: the machine indicator needs those
                    pixels, and a button that already carries the context
                    figure does not need an info icon to say it is a button. */}
                {isMobile && !ctxStr && (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" />
                  </svg>
                )}
                {/* The last two figures are the ones that meet the right edge,
                    so each carries its own ellipsis. `text-overflow` needs a
                    text block to act on: on the flex row itself the label is an
                    anonymous item and gets hard-clipped mid-glyph instead. */}
                {!isMobile && costStr && (
                  <span style={{ display: "flex", alignItems: "center", minWidth: 0, overflow: "hidden", color: costPartial || costUnpriced ? "var(--text-muted)" : "var(--text)", fontWeight: 500 }}>
                    <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{costStr}</span>
                  </span>
                )}
                {ctxStr && (
                  <span style={{ display: "flex", alignItems: "center", gap: 4, color: ctxColor, minWidth: 0, overflow: "hidden", whiteSpace: "nowrap" }}>
                    <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                      <path d="M1 9 L1 5 Q1 1 5 1 Q9 1 9 5 L9 9" /><line x1="1" y1="9" x2="9" y2="9" />
                    </svg>
                    <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{ctxStr}</span>
                  </span>
                )}
              </button>
            );
          })()}
          {/* Top panel dropdown — shared, only one active at a time. The
              branch panel renders inside BranchNavigator itself; never mount
              an empty fixed layer for it (it would sit over the top-bar
              region and swallow clicks). */}
          {(activeTopPanel === "history" || activeTopPanel === "system" || activeTopPanel === "session" || activeTopPanel === "machines") && topPanelPos && (
            <div data-top-panel className="dropdown-surface" style={{
              position: "fixed",
              top: topPanelPos.top,
              left: topPanelPos.left,
              width: topPanelPos.width,
              // `top` already follows the top bar down past the status-bar
              // inset (the bar is measured, not assumed); the bottom inset has
              // to come off the height so the last row is not under the home
              // indicator on a standalone install.
              maxHeight: `calc(100dvh - ${topPanelPos.top}px - var(--safe-bottom))`,
              // Scroll (not clip) when the window is too narrow for the stat
              // columns — usage/cost must never be cut off.
              overflow: "auto",
              zIndex: 500,
            }}>
              {activeTopPanel === "history" && selectedSession && (
                <TopPanelSection
                  title={t("appShell.fullHistory")}
                  help={t("appShell.fullHistoryHelp")}
                  action={
                    <button
                      onClick={handleViewFullHistory}
                      title={t("appShell.openInNewTab")}
                      aria-label={t("appShell.openInNewTab")}
                      className="shell-toolbar-btn ui-focus-ring"
                    >
                      <ExternalLink size={13} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  }
                >
                  <iframe
                    src={`/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1`}
                    title={t("appShell.fullHistory")}
                    style={{ display: "block", width: "100%", height: "min(600px, 70vh)", border: 0, background: "var(--bg)" }}
                  />
                </TopPanelSection>
              )}
              {activeTopPanel === "system" && (
                <TopPanelSection
                  title={t("appShell.systemPrompt")}
                  help={t("appShell.systemPromptHelp")}
                  action={systemPrompt ? (
                    <button
                      type="button"
                      onClick={() => copySystemPrompt(systemPrompt)}
                      title={systemPromptCopied ? t("appShell.copied") : t("appShell.copySystemPrompt")}
                      aria-label={systemPromptCopied ? t("appShell.copied") : t("appShell.copySystemPrompt")}
                      className="shell-toolbar-btn ui-focus-ring"
                      style={{ color: systemPromptCopied ? "var(--accent)" : undefined }}
                    >
                      {systemPromptCopied
                        ? <Check size={13} strokeWidth={1.8} aria-hidden="true" />
                        : <Copy size={13} strokeWidth={1.8} aria-hidden="true" />}
                    </button>
                  ) : undefined}
                >
                  {systemPrompt ? (
                    <div style={{
                      maxHeight: "min(600px, 70vh)",
                      overflowY: "auto",
                      padding: "12px 16px",
                      color: "var(--text-muted)",
                      fontSize: 12,
                      lineHeight: 1.6,
                      whiteSpace: "pre-wrap",
                      fontFamily: "var(--font-mono)",
                    }}>
                      {systemPrompt}
                    </div>
                  ) : systemPrompt === "" ? (
                    <div style={{ padding: "10px 16px", fontSize: 12, color: "var(--text-muted)", fontStyle: "italic" }}>
                      {t("appShell.systemPromptEmpty")}
                    </div>
                  ) : (
                    <div style={{ padding: "10px 16px", fontSize: 12, color: "var(--text-muted)", fontStyle: "italic" }}>
                      {t("appShell.systemPromptLoadHint")}
                    </div>
                  )}
                </TopPanelSection>
              )}
              {activeTopPanel === "machines" && (
                <MachinesPanel
                  isMobile={isMobile}
                  onManage={() => {
                    setActiveTopPanel(null);
                    openSettings("system", { highlight: "machines" });
                  }}
                />
              )}
              {activeTopPanel === "session" && (
                <div className="session-info-popover" style={{
                  background: "var(--bg-panel)",
                  borderBottom: "1px solid var(--border)",
                  boxShadow: "var(--shadow-pop)",
                  padding: "12px 16px",
                }}>
                  {sessionStats ? (() => {
                    const sessionRows = [
                      ...(sessionStats.sessionName ? [{ label: t("appShell.statName"), value: sessionStats.sessionName, copyField: null }] : []),
                      { label: t("appShell.statFile"), value: sessionStats.sessionFile ?? t("appShell.inMemory"), copyField: "file" as const },
                      { label: t("appShell.statId"), value: sessionStats.sessionId, copyField: "id" as const },
                    ];
                    const editRejectionsLine = formatEditRejections(sessionStats.editRejections);
                    const messageRows = [
                      [t("appShell.statUser"), sessionStats.userMessages.toLocaleString(locale)],
                      [t("appShell.statAssistant"), sessionStats.assistantMessages.toLocaleString(locale)],
                      [t("appShell.statToolCalls"), sessionStats.toolCalls.toLocaleString(locale)],
                      [t("appShell.statToolResults"), sessionStats.toolResults.toLocaleString(locale)],
                      // omp >= 18.13 only; an older transcript has no reason on its failed edits.
                      ...(editRejectionsLine ? [[t("appShell.statEditRejections"), editRejectionsLine]] : []),
                      [t("appShell.statTotal"), sessionStats.totalMessages.toLocaleString(locale)],
                    ];
                    const tokenRows = [
                      [t("appShell.statInput"), sessionStats.tokens.input.toLocaleString(locale)],
                      [t("appShell.statOutput"), sessionStats.tokens.output.toLocaleString(locale)],
                      ...(sessionStats.tokens.cacheRead > 0 ? [[t("appShell.statCacheRead"), sessionStats.tokens.cacheRead.toLocaleString(locale)]] : []),
                      ...(sessionStats.tokens.cacheWrite > 0 ? [[t("appShell.statCacheWrite"), sessionStats.tokens.cacheWrite.toLocaleString(locale)]] : []),
                      [t("appShell.statTotal"), sessionStats.tokens.total.toLocaleString(locale)],
                    ];
                    const ctx = contextUsage ?? sessionStats.contextUsage;
                    // Mirrors the chip's own partial/undercount detection
                    // (see the stats-chip IIFE above) — kept local to this
                    // popover closure rather than shared state, same as
                    // every other row here.
                    const rawCost = sessionStats.cost ?? 0;
                    const unpricedModels = sessionStats.unpricedModels ?? [];
                    const hasTokenUsage = sessionStats.tokens.total > 0;
                    // Same reading as the chip above: a zero sum against real
                    // tokens means nothing here was priced, so no dollar
                    // figure is rendered at all.
                    const costUnpriced = hasTokenUsage && rawCost <= 0;
                    const costIsPartial = hasTokenUsage && rawCost > 0 && unpricedModels.length > 0;
                    const costDisplay = hasTokenUsage && !costUnpriced
                      ? `${formatApiCost(rawCost, 4)}${costIsPartial ? "+" : ""}`
                      : null;
                    const costRowValue = costUnpriced ? t("usage.notPriced") : costDisplay;
                    const extraTokenRows = [
                      ...(costRowValue ? [[t("usage.apiEquivalent"), costRowValue]] : []),
                      ...(ctx?.contextWindow ? [[t("appShell.statContext"), `${ctx.percent !== null ? formatPercent(ctx.percent) : "?"} / ${formatCompactNumber(ctx.contextWindow)}`]] : []),
                    ];
                    const section = (
                      title: string,
                      sectionRows: string[][],
                      valueAlign: "left" | "right" = "left",
                      compact = false,
                    ) => (
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 6 }}>{title}</div>
                          <div style={{
                            display: "grid",
                            gridTemplateColumns: compact ? "max-content max-content" : "auto minmax(0, 1fr)",
                            columnGap: compact ? 14 : 12,
                            rowGap: 4,
                            justifyContent: compact ? "start" : undefined,
                          }}>
                            {sectionRows.map(([label, value]) => (
                              <div key={`${title}:${label}`} style={{ display: "contents" }}>
                                <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{label}</div>
                                <div style={{
                                  color: "var(--text-muted)",
                                  minWidth: 0,
                                  overflowWrap: compact ? "normal" : "anywhere",
                                  textAlign: valueAlign,
                                  whiteSpace: valueAlign === "right" ? "nowrap" : "normal",
                                }}>{value}</div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    const copyButton = (field: SessionCopyField, value: string) => {
                      const copied = copiedSessionField === field;
                      return (
                        <button
                          type="button"
                          title={copied ? t("appShell.copied") : field === "file" ? t("appShell.copyFilePath") : t("appShell.copySessionId")}
                          onClick={() => handleCopySessionField(field, value)}
                          style={{
                            alignSelf: "start",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            width: 22,
                            height: 22,
                            marginTop: -2,
                            color: copied ? "var(--accent)" : "var(--text-dim)",
                            background: "transparent",
                            border: "1px solid var(--border)",
                            borderRadius: 4,
                            cursor: "pointer",
                            flex: "0 0 auto",
                            transition: "color var(--dur-fast) var(--ease-out-warm), border-color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.color = "var(--accent)";
                            e.currentTarget.style.borderColor = "var(--accent)";
                            e.currentTarget.style.background = "var(--bg-hover)";
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.color = copied ? "var(--accent)" : "var(--text-dim)";
                            e.currentTarget.style.borderColor = "var(--border)";
                            e.currentTarget.style.background = "transparent";
                          }}
                        >
                          {copied ? (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          ) : (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                          )}
                        </button>
                      );
                    };
                    const sessionInfoSection = (
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 6 }}>{t("appShell.sectionSessionInfo")}</div>
                        <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) auto", columnGap: 12, rowGap: 8, alignItems: "start" }}>
                          {sessionRows.map((row) => (
                            <div key={`session-info:${row.label}`} style={{ display: "contents" }}>
                              <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{row.label}</div>
                              <div style={{
                                color: "var(--text-muted)",
                                minWidth: 0,
                                overflowWrap: "anywhere",
                                wordBreak: "break-word",
                                whiteSpace: "normal",
                              }}>{row.value}</div>
                              <div>{row.copyField ? copyButton(row.copyField, row.value) : null}</div>
                            </div>
                          ))}
                        </div>
                      </div>
                    );

                    return (
                      <>
                        <div style={{
                          display: "grid",
                          gridTemplateColumns: isMobile
                            ? "1fr"
                            : "minmax(300px, 1.7fr) minmax(120px, 0.55fr) minmax(160px, 0.75fr)",
                          gap: isMobile ? 16 : 24,
                          fontSize: 12,
                          lineHeight: 1.5,
                          fontFamily: "var(--font-mono)",
                        }}>
                          {sessionInfoSection}
                          {section(t("appShell.sectionMessages"), messageRows)}
                          {section(t("appShell.sectionTokens"), [...tokenRows, ...extraTokenRows], "right", true)}
                        </div>
                        {/* Per-model breakdown of the totals above — moved
                            here from the quota popover, which now speaks
                            only about plan quota. */}
                        {modelUsage && modelUsage.length > 0 && (
                          <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
                            <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 8 }}>
                              {t("appShell.sectionModels")}
                            </div>
                            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                              {modelUsage.map((entry) => {
                                const tokenTotal = entry.input + entry.output + entry.cacheRead + entry.cacheWrite;
                                return (
                                  <div key={`${entry.provider}:${entry.modelId}`} style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, fontSize: 12 }}>
                                    <ProviderIcon provider={entry.provider} size={14} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                      <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 600, color: "var(--text)" }}>
                                        {entry.name}
                                      </div>
                                      <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 10, color: "var(--text-dim)" }}>
                                        {providerBrand(entry.provider)?.name ?? entry.provider}
                                      </div>
                                    </div>
                                    <div style={{ flexShrink: 0, textAlign: "right", fontSize: 10, lineHeight: 1.4, color: "var(--text-muted)", fontVariantNumeric: "tabular-nums" }}>
                                      <div>{tn("appShell.modelTurns", entry.turns)}</div>
                                      <div style={{ color: "var(--text-dim)" }}>
                                        {t("appShell.modelTokens", { tokens: formatCompactNumber(tokenTotal) })}
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                        {/* API-equivalent spend framing: this is what the
                            session would have cost on pay-as-you-go pricing,
                            never money actually charged on a plan. Only
                            shown alongside a rendered cost row above. */}
                        {costRowValue && (
                          <div style={{
                            marginTop: 12,
                            paddingTop: 11,
                            borderTop: "1px solid var(--border)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 8,
                            fontSize: 11,
                            lineHeight: 1.5,
                            color: "var(--text-muted)",
                          }}>
                            {costUnpriced ? (
                              /* No published price for anything this session
                                 ran, so there is no figure to caveat — say
                                 that, rather than dressing a zero up as one. */
                              <div>{t("usage.notPricedNote")}</div>
                            ) : (
                              <>
                                <div>{t("usage.apiEquivalentHint")}</div>
                                {/* The engine prices an uncatalogued model at
                                    zero rather than flagging it, and Cody has
                                    no per-model breakdown to check it against,
                                    so the figure is stated as a floor. */}
                                <div>{t("usage.apiEquivalentUnpriced")}</div>
                              </>
                            )}
                            {/* Itemized only when the engine actually named the
                                unpriced models — an empty warning box would be
                                a claim with nothing behind it. */}
                            {costIsPartial && unpricedModels.length > 0 && (
                              <div style={{
                                display: "flex",
                                gap: 8,
                                alignItems: "flex-start",
                                padding: "9px 10px",
                                borderRadius: "var(--radius-control)",
                                border: "1px solid var(--status-warning)",
                              }}>
                                <TriangleAlert size={13} strokeWidth={2.2} style={{ flexShrink: 0, marginTop: 1, color: "var(--status-warning)" }} aria-hidden="true" />
                                <div style={{ minWidth: 0 }}>
                                  <div>{t("usage.partial")}</div>
                                  <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 2, fontFamily: "var(--font-mono)" }}>
                                    {unpricedModels.map((model) => (
                                      <div key={model} style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
                                        <span style={{ overflowWrap: "anywhere" }}>{model}</span>
                                        <span style={{ whiteSpace: "nowrap" }}>{t("usage.noPrice")}</span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                        {/* The numbers above are this one chat. The whole
                            history (every chat, provider and day) has its own
                            page, offered even before any cost shows here. */}
                        <Link
                          href="/statistics"
                          className="ui-focus-ring"
                          style={{
                            marginTop: 12,
                            paddingTop: 11,
                            borderTop: "1px solid var(--border)",
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            fontSize: 12,
                            fontWeight: 600,
                            color: "var(--accent)",
                            textDecoration: "none",
                          }}
                        >
                          <ChartColumn size={13} aria-hidden="true" />
                          {t("statistics.open")}
                        </Link>
                      </>
                    );
                  })() : (
                    <div style={{ fontSize: 12, color: "var(--text-muted)", fontStyle: "italic" }}>
                      {t("appShell.sessionInfoLoadHint")}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

        </div>

        {/* One quiet strip for administrators when the server's snapshots are missing, unreadable or old. */}
        <SnapshotBanner onOpenDetails={() => openSettings("system", { highlight: "backups" })} />

        {/* Chat content */}
        <div style={{ flex: 1, overflow: "hidden", position: "relative" }}>
          {showChat ? (
            <ChatWindow
              key={sessionKey}
              session={selectedSession}
              newSessionCwd={effectiveNewSessionCwd}
              onAgentEnd={handleAgentEnd}
              onSessionNamed={handleSessionNamed}
              onSessionCreated={handleSessionCreated}
              onSessionForked={handleSessionForked}
              modelsRefreshKey={modelsRefreshKey}
              chatInputRef={chatInputRef}
              onBranchDataChange={handleBranchDataChange}
              onSystemPromptChange={handleSystemPromptChange}
              onSessionStatsChange={handleSessionStatsChange}
              onSessionStatsPanelOpen={openSessionStatsPanel}
              onContextUsageChange={handleContextUsageChange}
              onModelUsageChange={handleModelUsageChange}
              onSessionModelsChange={setSessionModels}
              onOpenFile={handleOpenLinkedFile}
              onOpenPreview={handleAgentOpenPreview}
              onPreviewUrlsSeen={handlePreviewUrlsSeen}
              onToolResult={handleToolResult}
              capabilities={capabilities}
              engine={activeEngine}
              activityDisplayMode={activityDisplayMode}
              thinkingDefaultExpanded={thinkingDefaultExpanded}
              sideQuestionsBridge={sideQuestionsBridge}
              onOpenSideQuestions={handleOpenSideQuestions}
            />
          ) : initialCwdStatus === "validating" ? (
            <div
              role="status"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
              <div style={{ fontSize: 14, color: "var(--text)" }}>{t("appShell.openingWorkspace")}</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
            </div>
          ) : initialCwdStatus === "error" ? (
            <div
              role="alert"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
              <div style={{ fontSize: 14, color: "var(--status-error)" }}>{t("appShell.unableToOpenWorkspace")}</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
              <div style={{ maxWidth: 720, fontSize: 12 }}>{initialCwdError}</div>
            </div>
          ) : !showPlaceholder ? (
            <PanelLoadingFallback />
          ) : (
            activeCwd ? (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 16 }}>
                <span className="display-serif">{t("appShell.selectSessionHint")}</span>
              </div>
            ) : (
              <div style={{ position: "absolute", top: 12, left: 12, display: "flex", alignItems: "flex-start", gap: 8, userSelect: "none", pointerEvents: "none" }}>
                <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.7, flexShrink: 0 }}>
                  <line x1="20" y1="12" x2="4" y2="12" /><polyline points="10 6 4 12 10 18" />
                </svg>
                <div>
                  <div className="display-serif" style={{ fontSize: 20, color: "var(--text)", marginBottom: 8 }}>{t("appShell.getStarted")}</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.8 }}>
                    <span style={{ color: "var(--text-dim)", marginRight: 6 }}>1.</span>{t("appShell.getStartedStep1")}<br />
                    <span style={{ color: "var(--text-dim)", marginRight: 6 }}>2.</span>
                    {(() => {
                      // One translatable sentence; the {settings} slot is rendered
                      // as the emphasized button name so word order stays free.
                      const [before, after] = t("appShell.getStartedStep2").split("{settings}");
                      return (
                        <>
                          {before}
                          <strong style={{ color: "var(--text)" }}>{t("appShell.settingsButton")}</strong>
                          {after}
                        </>
                      );
                    })()}
                  </div>
                </div>
              </div>
            )
          )}
        </div>
      </main>

      {/* Workspace panel resize seam — desktop only, hidden while closed. */}
      {!isMobile && rightPanelOpen && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("appShell.resizeWorkspacePanel")}
          tabIndex={0}
          className="panel-resize-seam seam-line-start ui-focus-ring"
          onPointerDown={handleWorkspaceResizeStart}
          onDoubleClick={() => commitWorkspaceWidth(null)}
          onKeyDown={handleWorkspaceResizeKey}
          title={t("appShell.resizeWorkspacePanelTitle")}
          style={{
            width: 12,
            marginRight: -12,
            flexShrink: 0,
            cursor: "col-resize",
            background: "transparent",
            zIndex: 205,
            outline: "none",
          }}
        />
      )}
      {/* Right workspace panel — file viewer and terminal stay mounted between mode changes. */}
      <div
        ref={rightPanelRef}
        className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}`}
        style={{
          display: "flex",
          flexDirection: "column",
          borderLeft: "1px solid var(--border)",
          background: "var(--bg)",
          ...(wideActive
            ? { "--workspace-width": "min(78vw, calc(100vw - 360px))" }
            : !isMobile && workspaceWidth !== null ? { "--workspace-width": `${workspaceWidth}px` } : {}),
        }}
      >
        <div
          role="tablist"
          aria-label={t("workspace.tools")}
          className="workspace-tab-strip"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            flexShrink: 0,
            height: isMobile || isCoarsePointer ? 44 : 32,
            padding: "0 4px",
            boxSizing: "border-box",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-panel)",
            overflowX: "auto",
          }}
        >
          {(() => {
            const panels: Array<{ id: WorkspacePanelId; icon: React.ReactNode; label: string; badge?: string | null }> = [
              { id: "chat", icon: <MessageCircle size={15} aria-hidden="true" />, label: t("workspace.chat") },
              { id: "file", icon: <Files size={15} aria-hidden="true" />, label: t("workspace.files") },
              {
                id: "git",
                icon: <GitBranch size={15} aria-hidden="true" />,
                label: t("workspace.git"),
                badge: gitBadgeCount !== null && gitBadgeCount > 0 ? String(gitBadgeCount) : null,
              },
              { id: "terminal", icon: <Terminal size={15} aria-hidden="true" />, label: t("workspace.terminal") },
              { id: "preview", icon: <AppWindow size={15} aria-hidden="true" />, label: t("workspace.preview") },
              ...(appPanels ?? []).map((panel) => {
                const Icon = APP_PANEL_TAB_ICONS[panel.icon];
                return { id: `app:${panel.id}` as const, icon: <Icon size={15} aria-hidden="true" />, label: panel.name };
              }),
              { id: "tasks", icon: <ListTodo size={15} aria-hidden="true" />, label: t("workspace.tasks") },
              { id: "info", icon: <Info size={15} aria-hidden="true" />, label: t("workspace.info") },
              { id: "devices", icon: <Usb size={15} aria-hidden="true" />, label: t("workspace.devices") },
            ];
            const selectPanelAt = (index: number) => {
              const panel = panels[(index + panels.length) % panels.length];
              setRightPanelMode(panel.id);
              document.getElementById(`workspace-${panel.id}-tab`)?.focus();
            };
            return panels.map((panel, index) => (
              <button
                key={panel.id}
                id={`workspace-${panel.id}-tab`}
                type="button"
                role="tab"
                aria-selected={rightPanelMode === panel.id}
                aria-controls={`workspace-${panel.id}-tool`}
                tabIndex={rightPanelMode === panel.id ? 0 : -1}
                className="shell-toolbar-btn ui-focus-ring"
                onClick={() => { setRightPanelMode(panel.id); setRightPanelOpen(true); }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowRight") { event.preventDefault(); selectPanelAt(index + 1); }
                  else if (event.key === "ArrowLeft") { event.preventDefault(); selectPanelAt(index - 1); }
                  else if (event.key === "Home") { event.preventDefault(); selectPanelAt(0); }
                  else if (event.key === "End") { event.preventDefault(); selectPanelAt(panels.length - 1); }
                }}
                title={panel.label}
                aria-label={panel.badge ? `${panel.label} (${panel.badge})` : panel.label}
                style={{
                  background: rightPanelMode === panel.id ? "var(--bg-selected)" : undefined,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  flexShrink: 0,
                  whiteSpace: "nowrap",
                  // .shell-toolbar-btn is a fixed square for icon-only
                  // buttons; these tabs carry a label and a badge. minWidth
                  // keeps the mobile tap target at toolbar size (40px).
                  width: "auto",
                  minWidth: isMobile ? 40 : undefined,
                  padding: "0 8px",
                }}
              >
                {panel.icon}
                {!isMobile && <span style={{ fontSize: 11.5 }}>{panel.label}</span>}
                {panel.badge && (
                  <span
                    aria-hidden="true"
                    style={{
                      minWidth: 15,
                      padding: "0 4px",
                      borderRadius: 8,
                      background: panel.badge === "!" ? "var(--status-error)" : "var(--accent)",
                      color: "var(--bg)",
                      fontSize: 10,
                      fontWeight: 700,
                      lineHeight: "15px",
                      textAlign: "center",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {panel.badge}
                  </span>
                )}
              </button>
            ));
          })()}
          {/* Scrollable spacer: the panel toggle is position:fixed above the
              strip, so the last tab needs in-flow room to scroll clear of it. */}
          <div aria-hidden="true" style={{ flexShrink: 0, width: isMobile || isCoarsePointer ? 44 : 32 }} />
        </div>
        <div
          id="workspace-chat-tool"
          role="tabpanel"
          aria-labelledby="workspace-chat-tab"
          style={{ flex: 1, minHeight: 0, overflow: "hidden", display: rightPanelMode === "chat" ? "flex" : "none", flexDirection: "column" }}
        >
          {/* The sidebar reads context on demand, so it needs to know which
              main chat "this session" means: its picker follows this id until
              the user points it somewhere else. */}
          {mountedPanels.has("chat") && (
            <SidebarChatPanel
              cwd={activeCwd || "."}
              active={rightPanelMode === "chat"}
              mainSessionId={selectedSession?.id ?? null}
              sideQuestionsBridge={sideQuestionsBridge}
              sideQuestionsRequest={sideQuestionsRequest}
            />
          )}
        </div>

        <div
          id="workspace-file-tool"
          role="tabpanel"
          aria-labelledby="workspace-file-tab"
          style={{ flex: 1, minHeight: 0, overflow: "hidden", display: rightPanelMode === "file" ? "flex" : "none", flexDirection: "column" }}
        >
          <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
            {activeFileTab?.filePath ? (
              <FileViewer
                filePath={activeFileTab.filePath}
                cwd={activeCwd ?? undefined}
                sourceSessionId={activeFileTab.sourceSessionId}
                gitRefreshKey={explorerRefreshKey}
                onMentionLines={rightPanelOpen ? handleFileLineMention : undefined}
                onOpenFile={(filePath) => handleOpenFile(filePath, getFileName(filePath), activeFileTab.sourceSessionId)}
              />
            ) : (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)", fontSize: 12 }}>
                {t("appShell.noFileOpen")}
              </div>
            )}
          </div>
          {fileTabs.length > 0 && (
            <TabBar
              tabs={fileTabs}
              activeTabId={activeFileTabId ?? ""}
              onSelectTab={setActiveFileTabId}
              onCloseTab={handleCloseFileTab}
            />
          )}
        </div>
        <div
          id="workspace-git-tool"
          role="tabpanel"
          aria-labelledby="workspace-git-tab"
          style={{ flex: 1, minHeight: 0, overflow: "hidden", display: rightPanelMode === "git" ? "flex" : "none", flexDirection: "column" }}
        >
          {mountedPanels.has("git") && (
            <GitPanel
              cwd={activeCwd}
              active={rightPanelMode === "git" && rightPanelOpen}
              refreshKey={explorerRefreshKey}
              onOpenFile={(filePath) => {
                handleOpenFile(filePath, getFileName(filePath), selectedSession?.id ?? null);
              }}
              onCountChange={handleGitCountChange}
              onMetaChange={handleGitMetaChange}
            />
          )}
        </div>
        <div
          id="workspace-terminal-tool"
          role="tabpanel"
          aria-labelledby="workspace-terminal-tab"
          style={{ flex: 1, minHeight: 0, overflow: "hidden", display: rightPanelMode === "terminal" ? "flex" : "none" }}
        >
          <TerminalPanel cwd={activeCwd} sessionId={selectedSession?.id ?? null} focusRequest={focusTerminalRequest} onOpen={() => { setRightPanelMode("terminal"); setRightPanelOpen(true); }} />
        </div>
        <div
          id="workspace-preview-tool"
          role="tabpanel"
          aria-labelledby="workspace-preview-tab"
          style={{ flex: 1, minHeight: 0, overflow: "hidden", display: rightPanelMode === "preview" ? "flex" : "none", flexDirection: "column" }}
        >
          {mountedPanels.has("preview") && (
            <PreviewPanel
              cwd={activeCwd}
              sessionId={selectedSession?.id ?? null}
              request={displayRequest}
              active={rightPanelMode === "preview" && rightPanelOpen}
              onOpenCommands={handleOpenCommands}
              onCaptureToChat={handleCaptureToChat}
            />
          )}
        </div>
        {(appPanels ?? []).map((panel) => {
          const id = `app:${panel.id}` as const;
          const selected = rightPanelMode === id;
          return (
            <div
              key={panel.id}
              id={`workspace-${id}-tool`}
              role="tabpanel"
              aria-labelledby={`workspace-${id}-tab`}
              style={{ flex: 1, minHeight: 0, overflow: "hidden", display: selected ? "flex" : "none", flexDirection: "column" }}
            >
              <AppPanel
                panel={panel}
                active={selected && rightPanelOpen}
                target={appPanelTargets[panel.id] ?? null}
                themeMode={theme.mode}
                wide={appPanelWide}
                onToggleWide={isMobile ? undefined : () => setAppPanelWide((value) => !value)}
                onCompose={handleAppCompose}
              />
            </div>
          );
        })}
        <div
          id="workspace-tasks-tool"
          role="tabpanel"
          aria-labelledby="workspace-tasks-tab"
          style={{ flex: 1, minHeight: 0, overflow: "hidden", display: rightPanelMode === "tasks" ? "flex" : "none", flexDirection: "column" }}
        >
          {mountedPanels.has("tasks") && (
            <TodoPanel
              cwd={activeCwd}
              active={rightPanelMode === "tasks" && rightPanelOpen}
              openCommandsRequest={openCommandsRequest}
              onOpenTerminalTask={(terminalId) => {
                if (terminalId) setFocusTerminalRequest({ id: terminalId, token: ++focusTerminalTokenRef.current });
                setRightPanelMode("terminal");
                setRightPanelOpen(true);
              }}
            />
          )}
        </div>
        <div
          id="workspace-info-tool"
          role="tabpanel"
          aria-labelledby="workspace-info-tab"
          style={{ flex: 1, minHeight: 0, overflow: "hidden", display: rightPanelMode === "info" ? "flex" : "none", flexDirection: "column" }}
        >
          {mountedPanels.has("info") && (
            <InfoPanel
              cwd={activeCwd}
              active={rightPanelMode === "info" && rightPanelOpen}
              gitBranch={gitMeta.branch}
              gitRepoRoot={gitMeta.repoRoot}
            />
          )}
        </div>
        <div
          id="workspace-devices-tool"
          role="tabpanel"
          aria-labelledby="workspace-devices-tab"
          style={{ flex: 1, minHeight: 0, overflow: "hidden", display: rightPanelMode === "devices" ? "flex" : "none", flexDirection: "column" }}
        >
          {mountedPanels.has("devices") && <DevicePanel sessionId={selectedSession?.id ?? null} />}
        </div>

    </div>
    </div>
    </div>
    {/* Workspace panel toggle — always visible at top-right */}
    <button
      onClick={() => setRightPanelOpen((v) => !v)}
      title={rightPanelOpen ? t("appShell.hideWorkspacePanel") : t("appShell.showWorkspacePanel")}
      aria-label={rightPanelOpen ? t("appShell.hideWorkspacePanel") : t("appShell.showWorkspacePanel")}
      style={{
        // Safe-area insets keep the toggle tappable on notched/rounded
        // tablets in landscape (viewportFit: cover exposes those corners).
        // In the desktop shell the viewport starts under the 36px titlebar.
        position: "fixed", top: isDesktop ? "calc(var(--safe-top) + 36px)" : "var(--safe-top)", right: "var(--safe-right)", zIndex: 300,
        display: "flex", alignItems: "center", justifyContent: "center",
        // Closed, with a minimap below (non-mobile): match the minimap's 36px
        // width so this button's left border continues the minimap's own
        // separator line instead of sitting a few pixels off it.
        width: rightPanelOpen || isMobile ? (isMobile || isCoarsePointer ? 44 : 32) : MINIMAP_WIDTH,
        height: isMobile || isCoarsePointer ? 44 : 32, padding: 0,
        background: "var(--bg-panel)", border: "none", borderLeft: "1px solid var(--border)", borderBottom: "1px solid var(--border)",
        color: rightPanelOpen ? "var(--text)" : "var(--text-muted)",
        cursor: "pointer", transition: "color var(--dur-fast) var(--ease-out-warm)",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.color = rightPanelOpen ? "var(--text)" : "var(--text-muted)"; }}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
      </svg>
    </button>
    {settingsRequest && (
      <SettingsConfig
        request={settingsRequest}
        cwd={activeCwd ?? selectedSession?.cwd ?? newSessionCwd}
        sessionId={selectedSession?.id ?? null}
        capabilities={capabilities}
        engine={activeEngine}
        sessionModels={sessionModels}
        prefs={{ activityDisplayMode, setActivityDisplayMode: handleActivityDisplayModeChange, thinkingDefaultExpanded, setThinkingDefaultExpanded: handleThinkingDefaultExpandedChange }}
        callbacks={settingsCallbacks}
      />
    )}
    {setupWizardOpen && (
      <SetupWizard
        engine={engineRoster?.engines.find((item) => item.id === engineRoster.active) ?? null}
        hasModelsUi={capabilities.models}
        readiness={setupReadiness}
        engines={engineRoster}
        onReadinessChange={refreshSetupStatus}
        onDone={handleSetupWizardDone}
        onDismiss={handleSetupWizardDismiss}
      />
    )}
    {!setupWizardOpen && engineRoster?.canManage === true && (
      <SetupResumeBar
        readiness={setupReadiness}
        onResume={() => { setupWizardDismissedRef.current = false; setSetupWizardOpen(true); }}
      />
    )}
    </ToastProvider>
    </SettingsOpenerContext.Provider>
    </>
  );
}
