"use client";

import { createContext, memo, useContext, useEffect, useLayoutEffect, useState, useCallback, useRef, useMemo, type CSSProperties, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import type { ManagedProject, SessionInfo } from "@/lib/types";
import { translate, useI18n } from "@/lib/i18n";
import { formatRelativeTime } from "@/lib/format";
import { formatApiError } from "@/lib/i18n/api-error";
import { DirectoryPicker } from "./DirectoryPicker";
import { FileExplorer, type FileExplorerHandle } from "./FileExplorer";
import { Tooltip } from "./ui/primitives";
import { showEngineCrashToast } from "./engine-crash-toast";
import { toast } from "./ui/toast";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useForkAvailable } from "@/hooks/useForkChat";
import { useListedEngineName } from "@/hooks/useSessionEngine";
import { useSwitchInFlight } from "@/hooks/useThreadSwitch";
import { usePageWake } from "@/hooks/usePageWake";
import { useStoredFlag, useStoredIdSet } from "@/hooks/useStoredPref";
import { clearLastOpenSession, setLastOpenSession, workspaceKeyOf } from "@/lib/workspace-memory";
import { compareByLastActive, DEFAULT_SIDEBAR_VIEW, groupSessionsByProject, lastActiveMs, parseSidebarView, projectActivityCounts, reportedSessionIds, retainPendingSessions, sortManagedProjects, sortRecentSessions, type SidebarView } from "@/lib/project-ordering";
import { comparableProjectPath } from "@/lib/comparable-path";
import { Check, ChevronDown, ChevronRight, CircleHelp, FilePlus, FileUp, Folder, FolderPlus, GitBranch, MoreHorizontal, Plus, RefreshCw, Search, SlidersHorizontal, Trash2, Upload } from "lucide-react";
import { engineScopedKey, STORAGE_KEYS } from "@/lib/storage-keys";
import { EMPTY_ID_SET } from "@/lib/sidebar-prefs";
import { openLiveStream, type LiveStream } from "@/lib/live-stream";
import { SHOW_IN_FILES_EVENT } from "@/lib/show-in-files";
import { publishRunningSessions } from "@/lib/session-run-watch";
import { ReadOrder } from "@/lib/read-order";
import { OMP_ENGINE_ID, type ActiveEngineInfo } from "./SettingsTabs";

declare global {
  interface Window {
    piDesktop?: {
      selectDirectory: () => Promise<string | null>;
    };
  }
}

/**
 * The active engine, for the rows deep inside the tree.
 *
 * Context rather than props: a session row sits under two memoized layers
 * with hand-written comparators, and a value that is constant for the whole
 * page load has no business being threaded through either of them. Null until
 * `/api/info` answers, which reads as "not omp" — the safe side, since the
 * only thing gated on it is a control whose route omp alone can serve.
 */
const ActiveEngineContext = createContext<ActiveEngineInfo | null>(null);

/**
 * "Duplicate chat" for the same rows. The handler lives in AppShell — it moves
 * the page onto the copy — and reaches a row through context for the same
 * reason as the engine above. Null: no handler, no menu item.
 */
const DuplicateSessionContext = createContext<((session: SessionInfo) => void) | null>(null);

/**
 * Which fork branches are collapsed and which project lists are open past the
 * first few rows. Both are view preferences, so they live in stored state
 * (lib/sidebar-prefs) and a reload restores them; they reach the rows through
 * context for the same reason as the engine above.
 */
interface SidebarViewPrefs {
  collapsedForkIds: ReadonlySet<string>;
  setForkCollapsed: (sessionId: string, collapsed: boolean) => void;
  fullProjectLists: ReadonlySet<string>;
  setProjectListFull: (projectPath: string, full: boolean) => void;
}
const SidebarViewPrefsContext = createContext<SidebarViewPrefs>({
  collapsedForkIds: EMPTY_ID_SET,
  setForkCollapsed: () => {},
  fullProjectLists: EMPTY_ID_SET,
  setProjectListFull: () => {},
});

interface Props {
  selectedSessionId: string | null;
  /** The active session can exist in memory before its JSONL file is flushed. */
  optimisticSession?: SessionInfo | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  onNewSession?: (sessionId: string, cwd: string) => void;
  initialSessionId?: string | null;
  skipInitialProjectSelection?: boolean;
  onInitialRestoreDone?: () => void;
  refreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot?: string | null) => void;
  onOpenFile?: (filePath: string, fileName: string) => void;
  explorerRefreshKey?: number;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  onAtMentions?: (relativePaths: string[]) => void;
  /** The active engine, from AppShell's one /api/info read. Session ids are
   * the engine's own, so the sidebar's per-session browser state is scoped by
   * it; and Import/Archive are omp-only routes, so their controls follow the
   * engine's identity rather than being offered everywhere. Null until
   * /api/info answers. */
  engine?: ActiveEngineInfo | null;
  onAwaitingInputChange?: (awaiting: boolean) => void;
  /** Copy a chat into a new one and switch to it ("Duplicate chat" in a row's menu). */
  onDuplicateSession?: (session: SessionInfo) => void;
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  isMain: boolean;
}

interface WorktreeState {
  /** The cwd this data was fetched for — guards against stale responses */
  forCwd: string;
  projectRoot: string;
  isGit: boolean;
  /** False when forCwd is a repo subdirectory — the switcher is hidden there
   *  because subdir sessions keep their own project identity */
  isTopLevel: boolean;
  worktrees: WorktreeEntry[];
}

/** Normalize a repository/project path for use as a Git-state map key. The
 *  same physical repo may be reached via different path spellings (forward /
 *  back slashes, drive-letter casing); folding them makes distinct spellings
 *  resolve to one shared Git context, while genuinely different repos stay
 *  separate. */
function normalizeProjectKey(value: string): string {
  // Clip trailing separators and unify separators. Fold case when the path is
  // Windows-style (drive-letter rooted or backslash-y) so Drive:\ vs C:\ and
  // path casing variants map to the same repository, while preserving
  // case-sensitivity for POSIX paths (client has no process.platform).
  const isWindowsPath = /^[a-zA-Z]:/.test(value) || value.includes("\\");
  const normalized = value.replace(/[\/]+$/, "").replace(/\\/g, "/");
  return isWindowsPath ? normalized.toLowerCase() : normalized;
}

// Bounded retry window for restoring a brand-new session from its URL before
// omp flushes the JSONL (typically appears within a second or two of the
// first prompt, so 8 × 1s covers it without hanging a dead link forever).
const INITIAL_RESTORE_RETRY_MS = 1000;
const INITIAL_RESTORE_MAX_ATTEMPTS = 8;

/** The running-sessions stream carries a data frame (`heartbeat`) every 30 s
 * (app/api/agent/running/events/route.ts), so two missed beats plus slack
 * means the connection is dead even if the browser still reads it as open. */
const RUNNING_STREAM_SILENCE_MS = 75_000;

/** Unread badges are keyed by SESSION id, and session ids belong to the
 * engine that minted them — after a switch the stored set is a list of ids
 * that no longer exist. Scoped per engine (lib/storage-keys); an unknown
 * engine reads as "nothing unread" rather than as another engine's ids. */
function loadUnreadSessionIds(engineId: string | null): Set<string> {
  if (typeof window === "undefined") return new Set();
  const storageKey = engineScopedKey(STORAGE_KEYS.unreadSessions, engineId);
  if (!storageKey) return new Set();
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return new Set(parsed.filter((id): id is string => typeof id === "string"));
    return new Set();
  } catch {
    return new Set();
  }
}

function saveUnreadSessionIds(engineId: string | null, ids: Set<string>): void {
  if (typeof window === "undefined") return;
  const storageKey = engineScopedKey(STORAGE_KEYS.unreadSessions, engineId);
  if (!storageKey) return;
  try {
    if (ids.size === 0) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, JSON.stringify([...ids]));
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

const EXPANDED_PROJECTS_STORAGE_KEY = STORAGE_KEYS.expandedProjects;

/** Shared empty set for the no-stored-expansion default (never mutated). */
const EMPTY_PROJECT_SET: ReadonlySet<string> = new Set();

/** Shared empty list so the "no pending sessions" case keeps a stable
 *  identity and never busts the memos derived from it (never mutated). */
const NO_SESSIONS: readonly SessionInfo[] = [];

/** Persisted expanded-project paths. Returns null when nothing was stored —
 *  the sidebar then defaults to expanding only the active project. */
function loadExpandedProjects(): Set<string> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(EXPANDED_PROJECTS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((path): path is string => typeof path === "string" && path.length > 0));
    }
    return null;
  } catch {
    return null;
  }
}

function saveExpandedProjects(paths: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify([...paths]));
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

/** Persisted list view; Recent until the user picks Projects. */
function loadSidebarView(): SidebarView {
  if (typeof window === "undefined") return DEFAULT_SIDEBAR_VIEW;
  try {
    return parseSidebarView(window.localStorage.getItem(STORAGE_KEYS.sidebarView));
  } catch {
    return DEFAULT_SIDEBAR_VIEW;
  }
}

function saveSidebarView(view: SidebarView): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEYS.sidebarView, view);
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

/** Substitute the home dir prefix with ~ (no path truncation — see PathLabel) */
function displayCwd(cwd: string, homeDir?: string): string {
  return (homeDir && cwd.startsWith(homeDir)) ? "~" + cwd.slice(homeDir.length) : cwd;
}

/** Final folder name of a project path, portable across / and \ separators. */
function projectLabel(projectPath: string): string {
  const trimmed = projectPath.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/**
 * Path label that ellipsizes on the LEFT, keeping the (most relevant) trailing
 * segments visible: "…orkspace/pi-web". Shows as much of the path as fits
 * instead of a fixed number of segments. The rtl container moves the ellipsis
 * to the left edge; the inner plaintext bidi isolation keeps the path itself
 * rendered strictly left-to-right (no punctuation reordering).
 */
function PathLabel({ text, style }: { text: string; style?: CSSProperties }) {
  return (
    <span
      style={{
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        display: "block",
        minWidth: 0,
        lineHeight: 1.35,
        direction: "rtl",
        textAlign: "left",
        ...style,
      }}
    >
      <span style={{ unicodeBidi: "plaintext" }}>{text}</span>
    </span>
  );
}

const SIDEBAR_BUTTON_TRANSITION = "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm), border-color var(--dur-fast) var(--ease-out-warm)";

/** Quiet square icon button used across the sidebar chrome (header, section
 *  headers, footer). Stays visually subdued; the accent appears on hover and
 *  when active (e.g. an applied filter). */
function SidebarIconButton({
  label,
  title,
  onClick,
  active = false,
  disabled = false,
  children,
}: {
  label: string;
  title?: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center",
        width: 28, height: 28, padding: 0, flexShrink: 0, lineHeight: 0,
        background: active || hovered ? "var(--bg-hover)" : "none",
        border: "none",
        borderRadius: "var(--radius-control)",
        color: active ? "var(--accent)" : hovered ? "var(--accent)" : "var(--text-dim)",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.5 : 1,
        transition: SIDEBAR_BUTTON_TRANSITION,
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {children}
    </button>
  );
}

const MENU_MARGIN = 5;
const MENU_VIEWPORT_PAD = 8;

/**
 * Overflow menu rendered through a portal to document.body so it always
 * floats above every sidebar row: it is never clipped by the workspace list's
 * overflow and never covered by sibling stacking contexts (each workspace
 * section isolates its own context). Positioned from the anchor button's
 * viewport rect, flips to the other side of the anchor when there is no room,
 * follows the anchor while the sidebar scrolls, and closes on outside press
 * or Escape.
 */
function SidebarPortalMenu({
  anchor,
  open,
  onClose,
  placement = "below",
  align = "end",
  minWidth = 136,
  style,
  children,
}: {
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  placement?: "below" | "above";
  /** "end" right-aligns to the anchor, "start" left-aligns to it. */
  align?: "start" | "end";
  minWidth?: number;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // Refs are passed as arguments so the callback stays dependency-clean
  // (no ref.current access inside) for the React Compiler.
  const computePos = useCallback((el: HTMLElement | null, menu: HTMLDivElement | null) => {
    if (!el || !menu) return;
    const r = el.getBoundingClientRect();
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    let top: number;
    if (placement === "above") {
      top = r.top - height - MENU_MARGIN;
      if (top < MENU_VIEWPORT_PAD) {
        top = Math.min(r.bottom + MENU_MARGIN, window.innerHeight - height - MENU_VIEWPORT_PAD);
      }
    } else {
      top = r.bottom + MENU_MARGIN;
      if (top + height > window.innerHeight - MENU_VIEWPORT_PAD) {
        top = r.top - height - MENU_MARGIN;
      }
    }
    if (top < MENU_VIEWPORT_PAD) top = MENU_VIEWPORT_PAD;
    const left = align === "start"
      ? Math.max(MENU_VIEWPORT_PAD, Math.min(r.left, window.innerWidth - width - MENU_VIEWPORT_PAD))
      : Math.max(MENU_VIEWPORT_PAD, Math.min(r.right - width, window.innerWidth - width - MENU_VIEWPORT_PAD));
    setPos({ top, left });
  }, [placement, align]);

  // Measure on open: the portal is mounted during commit, so the menu's own
  // size is available synchronously in the layout effect.
  useLayoutEffect(() => {
    if (!open) return;
    computePos(anchor.current, menuRef.current);
  }, [open, computePos, anchor]);

  // Reposition while open — the sidebar is resizable and the list scrolls.
  useEffect(() => {
    if (!open) return;
    const update = () => computePos(anchor.current, menuRef.current);
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open, computePos, anchor]);

  // Close on outside press / Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      if (anchor.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose, anchor]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      style={{
        position: "fixed",
        top: pos ? pos.top : -9999,
        left: pos ? pos.left : -9999,
        visibility: pos ? "visible" : "hidden",
        zIndex: 1000,
        minWidth,
        padding: 4,
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-control)",
        background: "var(--bg-panel)",
        boxShadow: "var(--shadow-pop)",
        ...style,
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

interface SessionTreeNode {
  session: SessionInfo;
  children: SessionTreeNode[];
}

function buildSessionTree(sessions: SessionInfo[]): SessionTreeNode[] {
  const byId = new Map<string, SessionTreeNode>();
  for (const s of sessions) {
    byId.set(s.id, { session: s, children: [] });
  }

  // Build a map of parentSessionId chains so we can resolve missing ancestors
  const parentOf = new Map<string, string>();
  for (const s of sessions) {
    if (s.parentSessionId) parentOf.set(s.id, s.parentSessionId);
  }

  // Walk up the parentSessionId chain to find the nearest ancestor that exists in byId
  function resolveAncestor(id: string): string | null {
    let cur = parentOf.get(id);
    const visited = new Set<string>();
    while (cur) {
      if (visited.has(cur)) return null; // cycle guard
      visited.add(cur);
      if (byId.has(cur)) return cur;
      cur = parentOf.get(cur);
    }
    return null;
  }

  const roots: SessionTreeNode[] = [];
  for (const node of byId.values()) {
    const ancestor = resolveAncestor(node.session.id);
    if (ancestor) {
      byId.get(ancestor)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  // Sort each level by last activity (newest message), newest first
  const sort = (nodes: SessionTreeNode[]) => {
    nodes.sort((a, b) => compareByLastActive(a.session, b.session));
    nodes.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
}

const SCRAMBLE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*";

function useScramble(target: string, running: boolean, reducedMotion: boolean): string {
  const [display, setDisplay] = useState(target);
  const frameRef = useRef<number | null>(null);
  const iterRef = useRef(0);

  useEffect(() => {
    if (!running || reducedMotion) {
      setDisplay(target);
      return;
    }
    iterRef.current = 0;
    const totalFrames = target.length * 4;

    const step = () => {
      iterRef.current += 1;
      const progress = iterRef.current / totalFrames;
      const resolved = Math.floor(progress * target.length);

      setDisplay(
        target
          .split("")
          .map((char, i) => {
            if (char === " ") return " ";
            if (i < resolved) return char;
            return SCRAMBLE_CHARS[Math.floor(Math.random() * SCRAMBLE_CHARS.length)];
          })
          .join("")
      );

      if (iterRef.current < totalFrames) {
        frameRef.current = requestAnimationFrame(step);
      } else {
        setDisplay(target);
      }
    };

    frameRef.current = requestAnimationFrame(step);
    return () => { if (frameRef.current) cancelAnimationFrame(frameRef.current); };
  }, [target, running, reducedMotion]);

  return display;
}

function CodyTitle() {
  const [showVersion, setShowVersion] = useState(false);
  const [scrambling, setScrambling] = useState(false);
  const revertTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrambleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reducedMotion = usePrefersReducedMotion();

  const target = showVersion ? `v${process.env.NEXT_PUBLIC_CODY_VERSION ?? "0.0.0"}` : "cody";
  const display = useScramble(target, scrambling, reducedMotion);

  const triggerScramble = useCallback((toVersion: boolean) => {
    setShowVersion(toVersion);
    if (scrambleTimerRef.current) clearTimeout(scrambleTimerRef.current);
    if (reducedMotion) return;
    setScrambling(true);
    scrambleTimerRef.current = setTimeout(() => setScrambling(false), (toVersion ? 6 : 8) * 4 * (1000 / 60) + 100);
  }, [reducedMotion]);

  const handleClick = useCallback(() => {
    if (revertTimerRef.current) clearTimeout(revertTimerRef.current);

    const next = !showVersion;
    triggerScramble(next);

    if (next) {
      revertTimerRef.current = setTimeout(() => triggerScramble(false), 3000);
    }
  }, [showVersion, triggerScramble]);

  useEffect(() => () => {
    if (revertTimerRef.current) clearTimeout(revertTimerRef.current);
    if (scrambleTimerRef.current) clearTimeout(scrambleTimerRef.current);
  }, []);

  return (
    <button
      onClick={handleClick}
      style={{
        background: "none", border: "none", padding: 0, cursor: "pointer",
        fontWeight: 700, fontSize: 20, letterSpacing: "-0.01em",
        fontFamily: "var(--font-mono)",
        minWidth: "6ch",
        lineHeight: 1,
      }}
      title={showVersion ? "Show Cody name" : "Show Cody version"}
    >
      {!scrambling && !showVersion ? (
        <>
          <span style={{ color: "var(--accent)" }}>co</span>
          <span style={{ color: "var(--text)" }}>dy</span>
        </>
      ) : (
        <span style={{ color: showVersion ? "var(--accent)" : "var(--text)" }}>{display}</span>
      )}
      <span className="login-caret" aria-hidden />
    </button>
  );
}
export function SessionSidebar({ selectedSessionId, optimisticSession, onSelectSession, onNewSession, initialSessionId, skipInitialProjectSelection, onInitialRestoreDone, refreshKey, onSessionDeleted, selectedCwd: selectedCwdProp, onCwdChange, onOpenFile, explorerRefreshKey, onAtMention, onAtMentions, onAwaitingInputChange, onDuplicateSession, engine = null }: Props) {
  const engineId = engine?.id ?? null;
  // Import writes an omp .jsonl into omp's sessions layout and Archive moves
  // one with omp's gc layout; both routes answer 400 "unsupported" under any
  // other engine (lib/engine-guard requireEngine). A capability flag hides a
  // surface, it never renders a broken one, so the controls follow the route.
  const ompSessionFiles = engineId === OMP_ENGINE_ID;
  const { t } = useI18n();
  const [allSessions, setAllSessions] = useState<SessionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const [homeDir, setHomeDir] = useState<string>("");
  // Managed + session-discovered projects (server-merged, hidden excluded).
  const [projects, setProjects] = useState<ManagedProject[]>([]);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  // Add-project picker state.
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectBusy, setAddProjectBusy] = useState(false);
  const [addProjectError, setAddProjectError] = useState<string | null>(null);
  // Per-project expansion, persisted to localStorage (null = nothing stored).
  const [expandedProjects, setExpandedProjects] = useState<Set<string> | null>(() => loadExpandedProjects());
  // Project currently being removed (hide) — serializes remove requests.
  const [removeProjectPath, setRemoveProjectPath] = useState<string | null>(null);
  // Worktree/branch/Git state is scoped per repository. It is cached in a
  // map keyed by the normalized repository root so switching workspaces never
  // leaks one project's branch/worktree data into another's UI (each project
  // keeps its own loaded Git state; a late async response for a previous repo
  // only updates that repo's entry, never the active one).
  const [worktreeStateByProject, setWorktreeStateByProject] = useState<Record<string, WorktreeState>>({});
  const [wtDropdownOpen, setWtDropdownOpen] = useState(false);
  const [wtNewOpen, setWtNewOpen] = useState(false);
  const [wtNewBranch, setWtNewBranch] = useState("");
  const [wtError, setWtError] = useState<string | null>(null);
  const [wtBusy, setWtBusy] = useState(false);
  const [wtConfirmRemove, setWtConfirmRemove] = useState<string | null>(null);
  const wtToggleRef = useRef<HTMLButtonElement>(null);
  const wtNewInputRef = useRef<HTMLInputElement>(null);
  // The Explorer section under the list: open or folded away is a layout
  // preference of this browser, so it is stored (lib/sidebar-prefs).
  const [explorerOpen, setExplorerOpen] = useStoredFlag(STORAGE_KEYS.sidebarExplorerOpen, true);
  const [explorerKey, setExplorerKey] = useState(0);
  const [explorerUploadBusy, setExplorerUploadBusy] = useState(false);
  const [sessionRefreshDone, setSessionRefreshDone] = useState(false);
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  const [awaitingInputSessionIds, setAwaitingInputSessionIds] = useState<Set<string>>(() => new Set());
  // Starts empty and hydrates once the engine identity arrives: the stored set
  // is addressed per engine, so before /api/info answers there is no honest
  // key to read. Hydration MERGES rather than replaces — a session that
  // finished during those few milliseconds must keep its badge.
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => new Set());
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  // Relative session times must age while the sidebar stays open; one shared
  // minute clock avoids a timer per session row.
  const [relativeTimeNow, setRelativeTimeNow] = useState(() => Date.now());
  // Client-side workspace/session filtering (Workspaces header controls). The
  // search text is transient — it is what you are looking for right now, and
  // restoring it would hide sessions behind a box that starts closed. The
  // running-only filter is a view preference and is stored.
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [runningOnly, setRunningOnly] = useStoredFlag(STORAGE_KEYS.sidebarRunningOnly, false);
  // Recent (one list across projects) or Projects. Starts at the default and
  // takes the stored choice after mount so the first client render matches the
  // server's; the list is still loading then, so nothing visibly switches.
  const [sidebarView, setSidebarView] = useState<SidebarView>(DEFAULT_SIDEBAR_VIEW);
  const [showAllRecent, setShowAllRecent] = useStoredFlag(STORAGE_KEYS.sidebarShowAllRecent, false);
  // Collapsed fork branches (session ids, so scoped by engine; memory-only
  // until the engine is known) and project lists opened past the first few.
  const [collapsedForkIds, setForkCollapsed] = useStoredIdSet(engineScopedKey(STORAGE_KEYS.sidebarCollapsedForks, engineId));
  const [fullProjectLists, setProjectListFull] = useStoredIdSet(STORAGE_KEYS.sidebarFullProjectLists);
  const viewPrefs = useMemo<SidebarViewPrefs>(
    () => ({ collapsedForkIds, setForkCollapsed, fullProjectLists, setProjectListFull }),
    [collapsedForkIds, setForkCollapsed, fullProjectLists, setProjectListFull],
  );
  useEffect(() => { setSidebarView(loadSidebarView()); }, []);
  const chooseSidebarView = useCallback((view: SidebarView) => {
    setSidebarView(view);
    saveSidebarView(view);
  }, []);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Once the SSE stream has delivered a frame it is the source of truth for
  // running state; late /api/sessions responses must not overwrite it.
  const sseAuthoritativeRef = useRef(false);
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileExplorerRef = useRef<FileExplorerHandle>(null);

  // Several reads can be out at once (a turn starting and ending, a wake): an older answer never lands on a newer one.
  const [sessionListOrder] = useState(() => new ReadOrder());
  const [projectListOrder] = useState(() => new ReadOrder());

  const loadSessions = useCallback(async (showLoading = false) => {
    const ticket = sessionListOrder.ask();
    try {
      if (showLoading) setLoading(true);
      const res = await fetch("/api/sessions");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { sessions: SessionInfo[]; runningSessionIds?: string[] };
      if (!sessionListOrder.accept(ticket)) return;
      setAllSessions(data.sessions);
      // Treat the fetched running set as an initial fallback only. Once SSE is
      // live it owns this state, so a slow fetch can't revive a stale snapshot.
      if (!sseAuthoritativeRef.current) {
        setRunningSessionIds(new Set(data.runningSessionIds ?? []));
      }
      // Drop unread markers for sessions that no longer exist (e.g. deleted).
      const existingIds = new Set(data.sessions.map((s) => s.id));
      setUnreadSessionIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set([...prev].filter((id) => existingIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
      setError(null);
      if (!showLoading) {
        setSessionRefreshDone(true);
        clearTimeout(sessionRefreshTimerRef.current ?? undefined);
        sessionRefreshTimerRef.current = setTimeout(() => setSessionRefreshDone(false), 2000);
      }
    } catch (e) {
      setError(translate("sessionSidebar.loadFailed", { detail: e instanceof Error ? e.message : String(e) }));
    } finally {
      if (showLoading) setLoading(false);
    }
  }, [sessionListOrder]);

  const initialLoadDone = useRef(false);
  useEffect(() => {
    const isFirst = !initialLoadDone.current;
    initialLoadDone.current = true;
    loadSessions(isFirst);
  }, [loadSessions, refreshKey]);

  const loadProjects = useCallback(async () => {
    const ticket = projectListOrder.ask();
    try {
      const res = await fetch("/api/projects");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { projects?: ManagedProject[] };
      if (!projectListOrder.accept(ticket)) return;
      setProjects(data.projects ?? []);
      setProjectsError(null);
      projectsLoadedRef.current = true;
    } catch (e) {
      setProjectsError(translate("projects.loadFailed", { detail: e instanceof Error ? e.message : String(e) }));
    }
  }, [projectListOrder]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects, refreshKey]);

  useEffect(() => {
    const interval = setInterval(() => setRelativeTimeNow(Date.now()), 60_000);
    return () => clearInterval(interval);
  }, []);

  // Persist expansion state; null means nothing was stored yet.
  useEffect(() => {
    if (expandedProjects === null) return;
    saveExpandedProjects(expandedProjects);
  }, [expandedProjects]);

  useEffect(() => {
    if (!engineId) return;
    const stored = loadUnreadSessionIds(engineId);
    if (stored.size === 0) return;
    setUnreadSessionIds((current) => {
      if ([...stored].every((id) => current.has(id))) return current;
      return new Set([...current, ...stored]);
    });
  }, [engineId]);

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadSessionIds(engineId, unreadSessionIds);
  }, [engineId, unreadSessionIds]);

  const crashToastRef = useRef<{ sessions: SessionInfo[]; open: (session: SessionInfo) => void }>({ sessions: [], open: () => {} });

  // The stream is kept in a ref so a page that has woken up can replace its
  // connection: after a sleep the socket may still read as open while nothing
  // will ever arrive on it.
  const runningStreamRef = useRef<LiveStream | null>(null);

  useEffect(() => {
    // Live running status and session-list invalidations arrive via SSE; the
    // sidebar never has to poll while an agent is working. openLiveStream also
    // opens the stream again after a refusal (a proxy 502 while the server
    // restarts closes a bare EventSource for good) and when the server's 30 s
    // heartbeat stops arriving.
    const handleMessage = (e: MessageEvent<string>) => {
      try {
        const data = JSON.parse(e.data) as {
          type?: string;
          engine?: string | null;
          runningSessionIds?: string[];
          runningSessions?: Array<{ id: string; awaitingInput: boolean }>;
          refreshSessionList?: boolean;
          sessionId?: string;
        };
        // An engine switch is instance-wide, but only the browser that clicked
        // Switch reloads. Every other surface — a tablet, a phone over
        // Tailscale, a second tab — keeps rendering the PREVIOUS engine's
        // model roles, settings tabs and chat affordances, because
        // capabilities are read once per page load and never re-read. Its
        // sidebar meanwhile swaps to the new engine's sessions, so the two
        // halves of the page disagree.
        //
        // Both ids must be present before acting: a frame with no engine (the
        // server could not read the selection) or a page that booted without
        // one says nothing, and treating either as a mismatch would reload in
        // a loop.
        if (data.engine && engineId && data.engine !== engineId) {
          // assign("/") rather than reload(): `?session=<id>` names a session
          // of the engine this page was showing, which the new one will not
          // have.
          window.location.assign("/");
          return;
        }
        if (data.type === "engine_crashed") {
          // An engine stopped on its own: this page says so whichever chat it is showing, and a click opens that chat.
          const { sessions, open } = crashToastRef.current;
          const chat = sessions.find((session) => session.id === data.sessionId);
          const chatTitle = chat ? (chat.name?.trim() || chat.firstMessage.trim()).slice(0, 80) : undefined;
          showEngineCrashToast(data, chatTitle, chat ? () => open(chat) : null);
          return;
        }
        if (data.type === "running") {
          sseAuthoritativeRef.current = true;
          setRunningSessionIds(new Set(data.runningSessionIds ?? []));
          setAwaitingInputSessionIds(new Set((data.runningSessions ?? []).filter((session) => session.awaitingInput).map((session) => session.id)));
          publishRunningSessions(data.runningSessionIds ?? []);
          if (data.refreshSessionList) {
            void loadSessions(false);
            void loadProjects();
          }
        }
      } catch {
        // ignore malformed frames
      }
    };

    const stream = openLiveStream({
      url: "/api/agent/running/events",
      silenceLimitMs: RUNNING_STREAM_SILENCE_MS,
      onMessage: handleMessage,
    });
    runningStreamRef.current = stream;
    return () => {
      stream.close();
      if (runningStreamRef.current === stream) runningStreamRef.current = null;
    };
  }, [loadSessions, loadProjects, engineId]);

  useEffect(() => {
    onAwaitingInputChange?.(awaitingInputSessionIds.size > 0);
  }, [onAwaitingInputChange, awaitingInputSessionIds]);

  useEffect(() => {
    const previous = previousRunningSessionIdsRef.current;
    const completedInBackground = [...previous].filter((id) => !runningSessionIds.has(id) && id !== selectedSessionId);
    const newlyRunning = [...runningSessionIds];

    if (completedInBackground.length > 0 || newlyRunning.length > 0) {
      setUnreadSessionIds((prev) => {
        const next = new Set(prev);
        newlyRunning.forEach((id) => next.delete(id));
        completedInBackground.forEach((id) => next.add(id));
        return next;
      });
    }
    if (completedInBackground.length > 0) {
      loadSessions(false);
    }

    previousRunningSessionIdsRef.current = runningSessionIds;
  }, [runningSessionIds, selectedSessionId, loadSessions]);

  useEffect(() => {
    if (!selectedSessionId) return;
    setUnreadSessionIds((prev) => {
      if (!prev.has(selectedSessionId)) return prev;
      const next = new Set(prev);
      next.delete(selectedSessionId);
      return next;
    });
  }, [selectedSessionId]);

  useEffect(() => {
    if (explorerRefreshKey !== undefined) setExplorerKey((k) => k + 1);
  }, [explorerRefreshKey]);

  useEffect(() => {
    fetch("/api/home").then((r) => r.json()).then((d: { home?: string }) => {
      if (d.home) setHomeDir(d.home);
    }).catch(() => {});
  }, []);

  const restoredRef = useRef(false);
  /** Set once the first /api/projects fetch succeeds; guards the expansion
   *  prune against running on an empty (still-loading) project list. */
  const projectsLoadedRef = useRef(false);

  /** Resolve the project root for a cwd from the freshest data available.
   *  The worktree/branch cache is keyed per repository, so this lookup is
   *  scoped: a worktree belongs to the repository whose cached GitState lists
   *  it — never to a different repository's state. */
  const projectRootFor = useCallback((cwd: string | null): string | null => {
    if (!cwd) return null;
    // Any path in a cached repo's worktree list belongs to that repo — covers
    // worktrees without sessions, so switching to them keeps the row mounted.
    for (const state of Object.values(worktreeStateByProject)) {
      if (state.worktrees.some((w) => normalizeProjectKey(w.path) === normalizeProjectKey(cwd))) {
        return state.projectRoot;
      }
    }
    // A registered project path is its own canonical root. The lookup goes
    // through the case-folded comparable form (Windows/NTFS is
    // case-insensitive, so a session's cwd/projectRoot can spell the same
    // folder with different casing), and the registered path itself is
    // returned so the caller gets a canonical value.
    const registered = projects.find((p) => comparableProjectPath(p.path) === comparableProjectPath(cwd));
    if (registered) return registered.path;
    const foldedCwd = comparableProjectPath(cwd);
    const match = allSessions.find((s) => comparableProjectPath(s.cwd) === foldedCwd);
    return match?.projectRoot ?? cwd;
  }, [worktreeStateByProject, allSessions, projects]);

  // ---- Expansion (used by the sync/notify effects below, so declared first) --
  const expandProject = useCallback((path: string) => {
    setExpandedProjects((prev) => {
      if (prev?.has(path)) return prev;
      const next = new Set(prev ?? []);
      next.add(path);
      return next;
    });
  }, []);

  const collapseProject = useCallback((path: string) => {
    setExpandedProjects((prev) => {
      if (!prev?.has(path)) return prev;
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
  }, []);

  const toggleProjectExpanded = useCallback((path: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev ?? []);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  /** Activate a project (effective cwd = its root) and expand it, without
   *  opening a session. */
  const activateProject = useCallback((path: string) => {
    provisionalSelectionRef.current = false;
    setSelectedCwd(path);
    expandProject(path);
  }, [expandProject]);

  // Settings › Disk space asks to see a folder: select it as the project and open the explorer under the list.
  useEffect(() => {
    const onShow = (event: Event) => {
      const path = (event as CustomEvent<{ path?: unknown }>).detail?.path;
      if (typeof path !== "string" || path === "") return;
      activateProject(path);
      setExplorerOpen(true);
    };
    window.addEventListener(SHOW_IN_FILES_EVENT, onShow);
    return () => window.removeEventListener(SHOW_IN_FILES_EVENT, onShow);
  }, [activateProject, setExplorerOpen]);

  // Notify parent only when the effective cwd actually changes (not when
  // projectRootFor identity changes due to session/worktree refreshes).
  const lastNotifiedCwdRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastNotifiedCwdRef.current === selectedCwd) return;
    lastNotifiedCwdRef.current = selectedCwd;
    onCwdChange?.(selectedCwd, projectRootFor(selectedCwd));
  }, [selectedCwd, onCwdChange, projectRootFor]);

  // Sync the worktree switcher to the selected session's cwd. Sessions of all
  // worktrees in a project share one list, so clicking a session from another
  // worktree should move the effective cwd there. Only fires when the prop
  // value changes, so a manual switcher change is not snapped back. Sessions
  // picked outside the sidebar (URL restore, command palette) also expand
  // their containing project.
  const lastSyncedCwdPropRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedCwdProp && selectedCwdProp !== lastSyncedCwdPropRef.current) {
      lastSyncedCwdPropRef.current = selectedCwdProp;
      setSelectedCwd(selectedCwdProp);
      const project = projectRootFor(selectedCwdProp);
      if (project) expandProject(project);
    }
  }, [selectedCwdProp, projectRootFor, expandProject]);

  // Load worktrees/branch data for the repository containing the current
  // effective cwd. Results are cached in worktreeStateByProject keyed by the
  // normalized repository root, so each workspace keeps its own Git context:
  //  • switching to another repo leaves this repo's cached state intact, and
  //  • a late response for the previously-selected repo writes only that
  //    repo's entry (never the active repo's, so it can't overwrite the UI).
  const [wtRefreshKey, setWtRefreshKey] = useState(0);
  useLayoutEffect(() => {
    if (!selectedCwd) return;
    let cancelled = false;
    const requestedCwd = selectedCwd;
    fetch(`/api/worktrees?cwd=${encodeURIComponent(requestedCwd)}`)
      .then((r) => r.json())
      .then((d: { projectRoot?: string; isGit?: boolean; isTopLevel?: boolean; worktrees?: WorktreeEntry[]; error?: string }) => {
        if (cancelled) return;
        if (d.error || !d.projectRoot) {
          // This cwd is not a Git repo (or the lookup failed) — the selected
          // workspace should show no branch/worktrees. Other repos' cached
          // state is left intact: a non-Git workspace never inherits another
          // repo's branch, and we never discard previously-visited repos' Git
          // state.
          return;
        }
        const projectRoot = d.projectRoot;
        const entry: WorktreeState = {
          forCwd: requestedCwd,
          projectRoot,
          isGit: d.isGit ?? false,
          isTopLevel: d.isTopLevel ?? false,
          worktrees: d.worktrees ?? [],
        };
        setWorktreeStateByProject((prev) => {
          const key = normalizeProjectKey(projectRoot);
          const existing = prev[key];
          if (existing && normalizeProjectKey(existing.projectRoot) !== key) {
            const next = { ...prev };
            delete next[normalizeProjectKey(existing.projectRoot)];
            next[key] = entry;
            return next;
          }
          return { ...prev, [key]: entry };
        });
      })
      .catch(() => { /* leave any cached state; refetch on demand */ });
    return () => { cancelled = true; };
  }, [selectedCwd, wtRefreshKey, refreshKey]);

  // The page woke up — the tab came back, the device slept, the network
  // returned. Everything above is a snapshot as old as the sleep: ask the
  // running stream for a fresh one (a new connection is greeted with it), and
  // read the session list, project list and worktrees again. One round per
  // wake: usePageWake already folds a burst of signals into a single call.
  usePageWake(() => {
    runningStreamRef.current?.reopen();
    void loadSessions(false);
    void loadProjects();
    setWtRefreshKey((k) => k + 1);
  });

  // Keep every just-created session and its project visible while the engine
  // is still flushing its JSONL file. The server list stays authoritative:
  // an entry is dropped as soon as the list reports the same id. See
  // retainPendingSessions for why these accumulate instead of tracking only
  // the selected session.
  const [pendingSessions, setPendingSessions] = useState<readonly SessionInfo[]>(NO_SESSIONS);
  useEffect(() => {
    setPendingSessions((prev) => retainPendingSessions(prev, optimisticSession, allSessions));
  }, [allSessions, optimisticSession]);

  // Filtered against allSessions at render time, not just in the effect above:
  // state settles one render later, and a duplicate id would collide keys.
  const extraSessions = useMemo(() => {
    if (pendingSessions.length === 0) return NO_SESSIONS;
    const known = reportedSessionIds(allSessions);
    const extra = pendingSessions
      .filter((session) => !known.has(session.id))
      .map((session) => ({
        ...session,
        projectRoot: session.projectRoot ?? projectRootFor(session.cwd) ?? session.cwd,
      }));
    return extra.length === 0 ? NO_SESSIONS : extra;
  }, [allSessions, pendingSessions, projectRootFor]);
  const visibleSessions = useMemo(
    () => (extraSessions.length === 0 ? allSessions : [...allSessions, ...extraSessions]),
    [allSessions, extraSessions],
  );
  const visibleProjects = useMemo(() => {
    if (extraSessions.length === 0) return projects;
    const roots = [...new Set(extraSessions.map((session) => session.projectRoot).filter((root): root is string => !!root))]
      .filter((root) => !projects.some((project) => project.path === root));
    return roots.length === 0 ? projects : [...projects, ...roots.map((path) => ({ path }))];
  }, [extraSessions, projects]);

  // ---- Derived project list ---------------------------------------------------
  const selectedProject = useMemo(() => projectRootFor(selectedCwd), [projectRootFor, selectedCwd]);
  // Stable order: most-recently-added first, then session-discovered by path.
  // Deliberately does NOT depend on session activity — re-sorting on every
  // session refresh made project rows jump around while working.
  const sortedProjects = useMemo(() => sortManagedProjects(visibleProjects), [visibleProjects]);
  const sessionsByProject = useMemo(
    () => groupSessionsByProject(sortedProjects, visibleSessions),
    [sortedProjects, visibleSessions],
  );
  const projectActivity = useMemo(
    () => projectActivityCounts(visibleSessions, runningSessionIds, unreadSessionIds, awaitingInputSessionIds),
    [visibleSessions, runningSessionIds, unreadSessionIds, awaitingInputSessionIds],
  );

  // Client-side filtering (Workspaces header: search + "running only").
  // While a filter is active, workspaces with no matching sessions are hidden
  // so the list reads as a genuine result set; at rest every workspace stays.
  const filtersActive = searchOpen || runningOnly || searchQuery.trim().length > 0;
  // A restored running-only filter can leave the list empty on load; say why.
  const noMatchesMessage = runningOnly && searchQuery.trim().length === 0 ? t("sessionSidebar.noRunning") : t("sessionSidebar.noMatches");
  // Recent view: every chat of every visible project in one list. Ordered
  // from sessionsByProject / extraSessions only, so it re-sorts when the
  // session list refreshes — never on running/unread/clock ticks — and a chat
  // the user is looking at stays put between refreshes. Chats the server does
  // not list yet (just created) stay on top.
  const recentSessions = useMemo(() => {
    const all: SessionInfo[] = [];
    for (const list of sessionsByProject.values()) all.push(...list);
    const allIds = new Set(all.map((session) => session.id));
    const pendingIds = new Set(extraSessions.map((session) => session.id));
    return sortRecentSessions(
      all.filter((session) => !pendingIds.has(session.id)),
      extraSessions.filter((session) => allIds.has(session.id)),
    );
  }, [sessionsByProject, extraSessions]);
  const visibleRecentSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!runningOnly && !q) return recentSessions;
    return recentSessions.filter((session) => {
      if (runningOnly && !runningSessionIds.has(session.id)) return false;
      if (!q) return true;
      return (session.name ?? "").toLowerCase().includes(q)
        || session.firstMessage.toLowerCase().includes(q)
        || projectLabel(session.projectRoot ?? session.cwd).toLowerCase().includes(q);
    });
  }, [recentSessions, runningOnly, searchQuery, runningSessionIds]);
  const recentNodes = useMemo<SessionTreeNode[]>(() => {
    const limit = filtersActive || showAllRecent ? visibleRecentSessions.length : MAX_RECENT_SESSIONS;
    return visibleRecentSessions.slice(0, limit).map((session) => ({ session, children: [] }));
  }, [visibleRecentSessions, filtersActive, showAllRecent]);
  const recentHiddenCount = filtersActive ? 0 : Math.max(0, visibleRecentSessions.length - MAX_RECENT_SESSIONS);

  const visibleProjectEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const entries: { project: ManagedProject; sessions: SessionInfo[] }[] = [];
    for (const project of sortedProjects) {
      let list = sessionsByProject.get(project.path) ?? [];
      if (runningOnly) {
        list = list.filter((s) => runningSessionIds.has(s.id));
      }
      if (q) {
        const label = projectLabel(project.path).toLowerCase();
        list = list.filter(
          (s) => (s.name ?? "").toLowerCase().includes(q) || s.firstMessage.toLowerCase().includes(q),
        );
        if (list.length === 0 && !label.includes(q)) continue;
      }
      if (list.length === 0 && (runningOnly || q)) continue;
      entries.push({ project, sessions: list });
    }
    return entries;
  }, [sortedProjects, sessionsByProject, runningOnly, searchQuery, runningSessionIds]);

  // Drop persisted expansion keys whose project no longer exists (removed or
  // vanished), so the storage stays bounded to real projects. Only runs after
  // the first project fetch — an empty list mid-load must never wipe storage.
  useEffect(() => {
    if (expandedProjects === null || !projectsLoadedRef.current) return;
    const known = new Set(sortedProjects.map((p) => p.path));
    const stale = [...expandedProjects].filter((path) => !known.has(path));
    if (stale.length === 0) return;
    setExpandedProjects((prev) => {
      if (!prev) return prev;
      const next = new Set(prev);
      stale.forEach((path) => next.delete(path));
      return next;
    });
  }, [expandedProjects, sortedProjects]);

  // True while the auto-selected project was chosen before projects loaded
  // (ordering incomplete); cleared by any manual activation.
  const provisionalSelectionRef = useRef(false);

  // A just-started session's JSONL is not flushed until its first turn makes
  // progress, so a URL reopened in that window has no list entry yet. Retry
  // the list a few times before declaring the restore failed.
  const restoreRetryRef = useRef(0);
  const restoreRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (restoreRetryTimerRef.current) {
      clearTimeout(restoreRetryTimerRef.current);
      restoreRetryTimerRef.current = null;
    }
  }, []);

  // The open chat went on to another engine (another device sent the switch): follow its one row.
  // Not while this page's own send is out: it adopts the new session from that answer.
  const switchInFlight = useSwitchInFlight(selectedSessionId);
  useEffect(() => {
    if (!selectedSessionId || switchInFlight || (initialSessionId && !restoredRef.current)) return;
    if (allSessions.some((s) => s.id === selectedSessionId)) return;
    const row = allSessions.find((s) => s.standsInFor?.includes(selectedSessionId));
    if (row) onSelectSession(row, false);
  }, [allSessions, selectedSessionId, switchInFlight, initialSessionId, onSelectSession]);

  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    if (skipInitialProjectSelection) return;

    // If restoring a session, set cwd to match that session
    if (initialSessionId && !restoredRef.current) {
      if (allSessions.length === 0) return; // wait for sessions to load
      // A link to an earlier segment of a chat that went on to another engine opens the chat, and the address follows it.
      const target = allSessions.find((s) => s.id === initialSessionId || s.standsInFor?.includes(initialSessionId));
      if (target) {
        restoreRetryRef.current = 0;
        restoredRef.current = true;
        setSelectedCwd(target.cwd);
        expandProject(workspaceKeyOf(target));
        onSelectSession(target, target.id === initialSessionId);
        return;
      }
      if (restoreRetryRef.current < INITIAL_RESTORE_MAX_ATTEMPTS) {
        restoreRetryRef.current += 1;
        if (restoreRetryTimerRef.current) {
          clearTimeout(restoreRetryTimerRef.current);
          restoreRetryTimerRef.current = null;
        }
        restoreRetryTimerRef.current = setTimeout(() => {
          restoreRetryTimerRef.current = null;
          void loadSessions(false);
        }, INITIAL_RESTORE_RETRY_MS);
        return;
      }
      restoreRetryRef.current = 0;
      restoredRef.current = true;
      // Session not found — notify parent so it can show the placeholder
      onInitialRestoreDone?.();
    }
    // No restore target: activate the top project (most recently added) so New
    // Session and Explorer have a context. When projects have not loaded yet
    // the ordering is provisional — re-pick once they arrive, unless the user
    // already activated a project by hand.
    if (selectedCwd !== null && !provisionalSelectionRef.current) return;
    const top = sortedProjects[0];
    if (!top) return;
    setSelectedCwd(top.path);
    expandProject(top.path);
    provisionalSelectionRef.current = allSessions.length === 0;
  }, [allSessions, selectedCwd, initialSessionId, skipInitialProjectSelection, onSelectSession, onInitialRestoreDone, sortedProjects, expandProject, loadSessions]);

  // Default expansion: when the user has never stored an expansion choice,
  // expand only the active project.
  const defaultExpandedRef = useRef(false);
  useEffect(() => {
    if (defaultExpandedRef.current) return;
    const project = selectedProject;
    if (!project) return;
    defaultExpandedRef.current = true;
    if (expandedProjects === null) expandProject(project);
  }, [selectedProject, expandedProjects, expandProject]);

  const commitAddProject = useCallback(async (candidate?: string) => {
    const path = (candidate ?? "").trim();
    if (!path || addProjectBusy) return;

    setAddProjectBusy(true);
    setAddProjectError(null);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: path }),
      });
      const data = await res.json().catch(() => ({})) as { project?: ManagedProject; error?: string; code?: string };
      if (!res.ok || data.error || !data.project) {
        setAddProjectError(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
        return;
      }
      await loadProjects();
      // Activate + expand the newly added project and close the picker.
      setSelectedCwd(data.project.path);
      expandProject(data.project.path);
      setAddProjectOpen(false);
    } catch (e) {
      setAddProjectError(e instanceof Error ? e.message : String(e));
    } finally {
      setAddProjectBusy(false);
    }
  }, [addProjectBusy, loadProjects, expandProject]);

  const handleRemoveProject = useCallback(async (projectPath: string) => {
    if (removeProjectPath) return;
    setRemoveProjectPath(projectPath);
    try {
      const res = await fetch("/api/projects", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: projectPath }),
      });
      const data = await res.json().catch(() => ({})) as { success?: boolean; error?: string; code?: string };
      if (!res.ok || !data.success) {
        toast.error(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
        return;
      }
      // Hiding the active project leaves nothing selected; activate the next
      // most-relevant project so New Session and Explorer stay usable.
      // Compare case-folded — the selected cwd can spell the project path
      // with different casing than this row (Windows/NTFS).
      if (selectedProject !== null && comparableProjectPath(selectedProject) === comparableProjectPath(projectPath)) {
        const next = sortedProjects.find((p) => p.path !== projectPath);
        setSelectedCwd(next ? next.path : null);
      }
      collapseProject(projectPath);
      await loadProjects();
    } finally {
      setRemoveProjectPath(null);
    }
  }, [removeProjectPath, selectedProject, sortedProjects, collapseProject, loadProjects]);

  const handleCreateWorktree = useCallback(async () => {
    const branch = wtNewBranch.trim();
    // Operate against the active repo's own cached Git state — never a
    // globally stored path, so the branch is created in the correct repo.
    const activeState = selectedProject ? worktreeStateByProject[normalizeProjectKey(selectedProject)] : undefined;
    if (!branch || wtBusy || !activeState) return;
    const root = activeState.projectRoot;
    setWtBusy(true);
    setWtError(null);
    try {
      const res = await fetch("/api/worktrees", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: root, branch }),
      });
      const data = await res.json().catch(() => ({})) as { path?: string; error?: string; code?: string };
      if (!res.ok || data.error || !data.path) {
        setWtError(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
        return;
      }
      const newWorktreePath: string = data.path;
      setWtNewOpen(false);
      setWtNewBranch("");
      setWtDropdownOpen(false);
      // Optimistically register the new worktree against THIS repo's cached
      // entry so projectRootFor() resolves it to the main repo before the
      // refetch lands (keeps AppShell from treating the new cwd as a different
      // project). Other repos' cached state is untouched.
      setWorktreeStateByProject((prev) => {
        const key = normalizeProjectKey(root);
        const existing = prev[key];
        if (!existing) return prev;
        const newWt: WorktreeEntry = { path: newWorktreePath, branch, isMain: false };
        return { ...prev, [key]: { ...existing, forCwd: newWorktreePath, worktrees: [...existing.worktrees, newWt] } };
      });
      setSelectedCwd(newWorktreePath);
      setWtRefreshKey((k) => k + 1);
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setWtBusy(false);
    }
  }, [wtNewBranch, wtBusy, selectedProject, worktreeStateByProject]);

  const handleRemoveWorktree = useCallback(async (path: string, force: boolean) => {
    // Remove only from the active repo's own cached Git state.
    const activeState = selectedProject ? worktreeStateByProject[normalizeProjectKey(selectedProject)] : undefined;
    if (!activeState || wtBusy) return;
    const root = activeState.projectRoot;
    setWtBusy(true);
    setWtError(null);
    try {
      const res = await fetch("/api/worktrees", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: root, path, force }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; dirty?: boolean; code?: string };
      if (!res.ok) {
        if (data.dirty && !force) {
          // Dirty worktree — ask the user to confirm a force removal
          setWtConfirmRemove(path);
          return;
        }
        setWtError(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
        return;
      }
      setWtConfirmRemove(null);
      if (selectedCwd !== null && comparableProjectPath(selectedCwd) === comparableProjectPath(path)) setSelectedCwd(root);
      setWtRefreshKey((k) => k + 1);
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setWtBusy(false);
    }
  }, [selectedProject, worktreeStateByProject, wtBusy, selectedCwd]);

  // Reset the worktree dropdown's transient state (used by the portaled
  // dropdown's outside-press/Escape close and by the branch toggle).
  const closeWorktreeDropdown = useCallback(() => {
    setWtDropdownOpen(false);
    setWtNewOpen(false);
    setWtNewBranch("");
    setWtError(null);
    setWtConfirmRemove(null);
  }, []);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees. Selecting a session also
  // activates and expands its containing project.
  const handleSelectSessionFromList = useCallback((s: SessionInfo) => {
    provisionalSelectionRef.current = false;
    if (s.cwd) setSelectedCwd(s.cwd);
    expandProject(workspaceKeyOf(s));
    onSelectSession(s);
  }, [onSelectSession, expandProject]);

  // What the crash pop-up (an SSE frame, read in an effect that must not resubscribe on every change) needs to find a chat and open it.
  useEffect(() => {
    crashToastRef.current = { sessions: allSessions, open: handleSelectSessionFromList };
  }, [allSessions, handleSelectSessionFromList]);

  const handleNewSession = useCallback(() => {
    if (!selectedCwd) return;
    // Generate a temporary UUID client-side — no backend call needed.
    // Pi will be spawned lazily when the user sends the first message.
    const tempId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    onNewSession?.(tempId, selectedCwd);
  }, [selectedCwd, onNewSession]);

  const [importing, setImporting] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);

  const handleImportSession = useCallback(async (file: File | null) => {
    if (!file || importing) return;
    setImporting(true);
    try {
      const content = await file.text();
      const res = await fetch("/api/sessions/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: file.name, content }),
      });
      const data = await res.json().catch(() => ({})) as { success?: boolean; error?: string; code?: string };
      if (!res.ok || !data.success) {
        toast.error(data.error ?? `HTTP ${res.status}`);
        return;
      }
      toast.success(t("sessionSidebar.imported"));
      loadSessions(false);
      void loadProjects();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  }, [importing, loadSessions, loadProjects, t]);

  // Sessions of every worktree in the selected project are shown together
  const expandedProjectPaths = expandedProjects ?? EMPTY_PROJECT_SET;

  // The active repo's own cached Git state, selected by repository root — never
  // a single sidebar-wide variable, so it is always the state belonging to the
  // repo the user currently has active.
  const activeGitState = selectedProject
    ? worktreeStateByProject[normalizeProjectKey(selectedProject)]
    : undefined;

  /** Inline branch label ("cody · main") from a project's OWN cached Git
   *  state. Returns null when the project has no Git state or is not a git
   *  repo, so a non-Git / not-yet-loaded project never shows another repo's
   *  branch. */
  const worktreeBranchForProject = useCallback((projectPath: string): string | null => {
    const state = worktreeStateByProject[normalizeProjectKey(projectPath)];
    if (!state || !state.isGit || !state.isTopLevel) return null;
    const current = state.worktrees.find((w) => normalizeProjectKey(w.path) === normalizeProjectKey(selectedCwd ?? ""))
      ?? state.worktrees.find((w) => w.isMain);
    if (!current) return null;
    return current.branch ?? displayCwd(current.path, homeDir);
  }, [worktreeStateByProject, selectedCwd, homeDir]);

  const showWorktreeSwitcher = Boolean(
    activeGitState?.isGit
    && activeGitState.isTopLevel
    && selectedCwd
    && selectedProject !== null
    // Case-folded: the active project may be spelled differently than the
    // server-resolved git root (Windows/NTFS), yet still be the same repo.
    && comparableProjectPath(selectedProject) === comparableProjectPath(activeGitState.projectRoot),
  );
  const toggleWorktrees = useCallback(() => {
    setWtDropdownOpen((v) => !v);
  }, []);

  // Stable callbacks for the session list so memoized children don't re-render
  // on every parent state change.
  const handleSessionDeleted = useCallback((id: string) => {
    const deleted = allSessions.find((session) => session.id === id);
    if (deleted) clearLastOpenSession(engineId, workspaceKeyOf(deleted));
    onSessionDeleted?.(id);
    loadSessions();
  }, [allSessions, onSessionDeleted, loadSessions, engineId]);

  useEffect(() => {
    const selected = allSessions.find((session) => session.id === selectedSessionId);
    if (selected) setLastOpenSession(engineId, workspaceKeyOf(selected), selected.id);
  }, [allSessions, selectedSessionId, engineId]);

  // row. Non-Git projects intentionally render no Git affordance at all. The
  // switcher shows the ACTIVE repo's own worktrees/branches only.
  const activeProjectSwitcher = showWorktreeSwitcher && activeGitState ? (
    <ProjectWorktreeSwitcher
      worktreeState={activeGitState}
      selectedCwd={selectedCwd}
      homeDir={homeDir}
      wtDropdownOpen={wtDropdownOpen}
      wtNewOpen={wtNewOpen}
      setWtNewOpen={setWtNewOpen}
      wtNewBranch={wtNewBranch}
      setWtNewBranch={setWtNewBranch}
      wtError={wtError}
      setWtError={setWtError}
      wtBusy={wtBusy}
      wtConfirmRemove={wtConfirmRemove}
      setWtConfirmRemove={setWtConfirmRemove}
      onSelectWorktree={(path) => {
        setSelectedCwd(path);
        setWtDropdownOpen(false);
        setWtError(null);
      }}
      onCreateWorktree={handleCreateWorktree}
      onRemoveWorktree={(path, force) => void handleRemoveWorktree(path, force)}
      anchorRef={wtToggleRef}
      newInputRef={wtNewInputRef}
      onClose={closeWorktreeDropdown}
    />
  ) : null;

  return (
    <ActiveEngineContext.Provider value={engine}>
    <DuplicateSessionContext.Provider value={onDuplicateSession ?? null}>
    <SidebarViewPrefsContext.Provider value={viewPrefs}>
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {addProjectOpen && (
        <DirectoryPicker
          busy={addProjectBusy}
          error={addProjectError}
          onCancel={() => {
            setAddProjectOpen(false);
            setAddProjectError(null);
          }}
          onSelect={(path) => void commitAddProject(path)}
        />
      )}
      {/* Header: branding + quiet utilities + New Session */}
      <div
        style={{
          padding: "10px 10px 8px",
          borderBottom: "1px solid var(--border)",
          flexShrink: 0,
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <CodyTitle />
          <div style={{ display: "flex", gap: 2 }}>
            {/* Import writes an omp .jsonl into omp's sessions layout; the
                route refuses under any other engine. Offered only where it
                lands somewhere the sidebar will read back. */}
            {ompSessionFiles && (
              <Tooltip content={t("sessionSidebar.importTitle")} side="bottom">
                <SidebarIconButton
                  label={t("sessionSidebar.import")}
                  onClick={() => importInputRef.current?.click()}
                  disabled={importing}
                >
                  <FileUp size={14} strokeWidth={1.9} aria-hidden="true" />
                </SidebarIconButton>
              </Tooltip>
            )}
            <Tooltip content={t("sessionSidebar.refresh")} side="bottom">
              <SidebarIconButton
                label={t("sessionSidebar.refresh")}
                active={sessionRefreshDone}
                onClick={() => {
                  void Promise.all([loadSessions(false), loadProjects()]).then(() => {
                    toast.success(t("sessionSidebar.refreshed"), t("sessionSidebar.refreshedDetail"));
                  });
                }}
              >
                {sessionRefreshDone ? (
                  <Check size={14} strokeWidth={2.2} aria-hidden="true" />
                ) : (
                  <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
                )}
              </SidebarIconButton>
            </Tooltip>
          </div>
        </div>
        {ompSessionFiles && (
          <input
            ref={importInputRef}
            type="file"
            accept=".jsonl,.json,application/json,application/jsonl"
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0] ?? null;
              e.target.value = "";
              void handleImportSession(file);
            }}
          />
        )}
        <button
          onClick={handleNewSession}
          disabled={!selectedCwd}
          className="sidebar-new-session"
          title={selectedCwd ? t("sessionSidebar.newSessionIn", { cwd: selectedCwd }) : t("sessionSidebar.selectProjectFirst")}
          style={{
            width: "100%",
            height: 38,
            boxSizing: "border-box",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 7,
            background: "var(--bg-hover)",
            border: "1px solid var(--border)",
            borderRadius: 9,
            color: selectedCwd ? "var(--text)" : "var(--text-dim)",
            cursor: selectedCwd ? "pointer" : "not-allowed",
            fontSize: 12.5,
            fontWeight: 600,
            letterSpacing: "-0.01em",
            opacity: selectedCwd ? 1 : 0.65,
            transition: SIDEBAR_BUTTON_TRANSITION,
          }}
          onMouseEnter={(e) => {
            if (!selectedCwd) return;
            e.currentTarget.style.background = "var(--bg-selected)";
            e.currentTarget.style.borderColor = "color-mix(in srgb, var(--accent) 30%, transparent)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = "var(--bg-hover)";
            e.currentTarget.style.borderColor = "var(--border)";
          }}
        >
          <Plus size={15} strokeWidth={2.2} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />
          <span>{t("sessionSidebar.new")}</span>
        </button>
      </div>

      {/* Workspaces section header: label + search / filter / add */}
      <div style={{ flexShrink: 0, padding: "4px 10px 2px", display: "flex", alignItems: "center", gap: 2 }}>
        <span
          style={{
            flex: 1,
            color: "var(--text-muted)",
            fontSize: 11,
            fontWeight: 600,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
          }}
        >
          {t("projects.heading")}
        </span>
        <SidebarIconButton
          label={t("sessionSidebar.search")}
          title={t("sessionSidebar.searchTitle")}
          active={searchOpen}
          onClick={() => {
            const nextOpen = !searchOpen;
            setSearchOpen(nextOpen);
            if (nextOpen) setTimeout(() => searchInputRef.current?.focus(), 0);
            else setSearchQuery("");
          }}
        >
          <Search size={15} strokeWidth={1.9} aria-hidden="true" />
        </SidebarIconButton>
        <SidebarIconButton
          label={t("sessionSidebar.filterRunning")}
          title={t("sessionSidebar.filterRunningTitle")}
          active={runningOnly}
          onClick={() => setRunningOnly((v) => !v)}
        >
          <SlidersHorizontal size={15} strokeWidth={1.9} aria-hidden="true" />
        </SidebarIconButton>
        <SidebarIconButton
          label={t("projects.add")}
          title={t("projects.addTitle")}
          onClick={() => {
            setAddProjectOpen(true);
            setAddProjectError(null);
          }}
        >
          <Plus size={15} strokeWidth={1.9} aria-hidden="true" />
        </SidebarIconButton>
      </div>
      <div
        role="group"
        aria-label={t("sessionSidebar.viewLabel")}
        style={{ flexShrink: 0, padding: "2px 10px 6px", display: "flex", gap: 2 }}
      >
        {(["recent", "projects"] as const).map((view) => {
          const active = sidebarView === view;
          return (
            <button
              key={view}
              type="button"
              aria-pressed={active}
              title={t(view === "recent" ? "sessionSidebar.viewRecentTitle" : "sessionSidebar.viewProjectsTitle")}
              onClick={() => chooseSidebarView(view)}
              style={{
                flex: 1,
                height: 24,
                padding: "0 8px",
                border: "1px solid " + (active ? "color-mix(in srgb, var(--accent) 30%, transparent)" : "var(--border)"),
                borderRadius: "var(--radius-control)",
                background: active ? "var(--bg-selected)" : "transparent",
                color: active ? "var(--text)" : "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11,
                fontWeight: 600,
                transition: SIDEBAR_BUTTON_TRANSITION,
              }}
            >
              {t(view === "recent" ? "sessionSidebar.viewRecent" : "sessionSidebar.viewProjects")}
            </button>
          );
        })}
      </div>
      {searchOpen && (
        <div style={{ padding: "0 10px 6px", flexShrink: 0 }}>
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setSearchOpen(false);
                setSearchQuery("");
              }
            }}
            placeholder={t("sessionSidebar.searchPlaceholder")}
            aria-label={t("sessionSidebar.search")}
            style={{
              width: "100%",
              height: 27,
              boxSizing: "border-box",
              padding: "0 9px",
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-control)",
              outline: "none",
              color: "var(--text)",
              fontSize: 12,
            }}
            onFocus={(e) => { e.currentTarget.style.borderColor = "var(--accent)"; }}
            onBlur={(e) => { e.currentTarget.style.borderColor = "var(--border)"; }}
          />
        </div>
      )}

      {/* Workspaces */}
        <div
          style={{
            flex: explorerOpen && (selectedCwdProp || selectedCwd) ? "1 1 0" : "1 1 auto",
            overflowY: "auto",
            padding: "2px 10px 10px",
            minHeight: 80,
          }}
        >
          {loading && (
            <div style={{ padding: "10px 4px", color: "var(--text-muted)", fontSize: 12 }}>
              {t("sessionSidebar.loading")}
            </div>
          )}
          {projectsError && (
            <div style={{ padding: "10px 4px", color: "var(--accent)", fontSize: 12 }}>{projectsError}</div>
          )}
          {error && (
            <div style={{ padding: "10px 4px", color: "var(--accent)", fontSize: 12 }}>{error}</div>
          )}
          {!loading && !projectsError && !error && sortedProjects.length === 0 && (
            <div style={{ padding: "10px 4px", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 }}>
              {t("projects.noProjects")}
            </div>
          )}
          {sidebarView === "recent" && !loading && !projectsError && !error && sortedProjects.length > 0 && (
            visibleRecentSessions.length === 0 ? (
              <div style={{ padding: "14px 4px", color: "var(--text-dim)", fontSize: 11.5, lineHeight: 1.5 }}>
                {filtersActive ? noMatchesMessage : t("sessionSidebar.recentEmpty")}
              </div>
            ) : (
              <div className="sidebar-recent-sessions">
                {recentNodes.map((node) => (
                  <SessionTreeItem
                    key={node.session.id}
                    node={node}
                    selectedSessionId={selectedSessionId}
                    runningSessionIds={runningSessionIds}
                    unreadSessionIds={unreadSessionIds}
                    awaitingInputTreeIds={awaitingInputSessionIds}
                    relativeTimeNow={relativeTimeNow}
                    onSelectSession={handleSelectSessionFromList}
                    onRenamed={loadSessions}
                    onSessionDeleted={handleSessionDeleted}
                    depth={0}
                    showProject
                  />
                ))}
                {recentHiddenCount > 0 && (
                  <button
                    onClick={() => setShowAllRecent((v) => !v)}
                    aria-expanded={showAllRecent}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 5,
                      width: "100%",
                      margin: "2px 0 0",
                      padding: "5px 8px 5px 12px",
                      background: "none",
                      border: "none",
                      color: "var(--text-dim)",
                      cursor: "pointer",
                      textAlign: "left",
                      fontSize: 11,
                      fontWeight: 600,
                      borderRadius: "var(--radius-control)",
                      transition: SIDEBAR_BUTTON_TRANSITION,
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
                  >
                    <ChevronDown size={11} strokeWidth={1.8} style={{ flexShrink: 0, transform: showAllRecent ? "rotate(180deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} aria-hidden="true" />
                    {showAllRecent
                      ? t("projects.showLess")
                      : t("projects.showMoreSessions", { count: recentHiddenCount })}
                  </button>
                )}
              </div>
            )
          )}
          {sidebarView === "projects" && !loading && !projectsError && !error && sortedProjects.length > 0 && visibleProjectEntries.length === 0 && (
            <div style={{ padding: "14px 4px", color: "var(--text-dim)", fontSize: 11.5, lineHeight: 1.5 }}>
              {noMatchesMessage}
            </div>
          )}

          {sidebarView === "projects" && visibleProjectEntries.map(({ project, sessions }) => {
            const tree = buildSessionTree(sessions);
            // Sessions group under a project through the case-folded comparable
            // form (see groupSessionsByProject), so the active highlight must
            // use the same comparison: a session whose cwd/projectRoot spells
            // the project folder with different casing (Windows/NTFS) lands in
            // this row — the row must light up for it too.
            const isActive = selectedProject !== null && comparableProjectPath(selectedProject) === comparableProjectPath(project.path);
            // Each project's own branch comes from its own cached Git state —
            // a project never inherits another repo's branch. Only the active
            // repo's row owns the single switcher anchor so the dropdown opens
            // against the correct row.
            const projectBranch = worktreeBranchForProject(project.path);
            return (
              <ProjectRow
                key={project.path}
                project={project}
                isActive={isActive}
                isExpanded={expandedProjectPaths.has(project.path)}
                activity={projectActivity.get(comparableProjectPath(project.path))}
                tree={tree}
                hiddenCount={filtersActive ? 0 : Math.max(0, tree.length - MAX_PROJECT_SESSIONS)}
                selectedSessionId={selectedSessionId}
                runningSessionIds={runningSessionIds}
                unreadSessionIds={unreadSessionIds}
                awaitingInputSessionIds={awaitingInputSessionIds}
                relativeTimeNow={relativeTimeNow}
                onActivate={activateProject}
                onToggleExpand={toggleProjectExpanded}
                onRemoveProject={handleRemoveProject}
                removeBusy={removeProjectPath === project.path}
                onSelectSession={handleSelectSessionFromList}
                onRenamed={loadSessions}
                onSessionDeleted={handleSessionDeleted}
                activeWorktreeSwitcher={isActive ? activeProjectSwitcher : null}
                worktreeBranch={projectBranch}
                worktreeToggleRef={isActive && projectBranch ? wtToggleRef : undefined}
                worktreeOpen={isActive ? wtDropdownOpen : false}
                onToggleWorktrees={isActive ? toggleWorktrees : undefined}
                homeDir={homeDir}
              />
            );
          })}
        </div>

      {/* File Explorer section */}
      {(selectedCwdProp || selectedCwd) && (
        <div
          style={{
            borderTop: "1px solid var(--border)",
            display: "flex",
            flexDirection: "column",
            flex: explorerOpen ? "1 1 0" : "0 0 auto",
            minHeight: 0,
            overflow: "hidden",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
            <button
              onClick={() => setExplorerOpen((v) => !v)}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                flex: 1,
                padding: "6px 10px",
                background: "none",
                border: "none",
                color: "var(--text-muted)",
                cursor: "pointer",
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.05em",
                textTransform: "uppercase",
                textAlign: "left",
              }}
            >
              <ChevronRight size={12} strokeWidth={1.8} style={{ transform: explorerOpen ? "rotate(90deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)", flexShrink: 0 }} aria-hidden="true" />
              {t("sessionSidebar.explorer")}
            </button>
            {explorerOpen && (
              <div style={{ display: "flex", alignItems: "center", marginRight: 6 }}>
                <SidebarIconButton
                  label={t("fileExplorer.newFile")}
                  onClick={() => fileExplorerRef.current?.createFile()}
                >
                  <FilePlus size={13} strokeWidth={1.9} aria-hidden="true" />
                </SidebarIconButton>
                <SidebarIconButton
                  label={t("fileExplorer.newFolder")}
                  onClick={() => fileExplorerRef.current?.createFolder()}
                >
                  <FolderPlus size={13} strokeWidth={1.9} aria-hidden="true" />
                </SidebarIconButton>
                <SidebarIconButton
                  label={t("sessionSidebar.uploadFiles")}
                  title={t("sessionSidebar.uploadFilesTitle")}
                  disabled={explorerUploadBusy}
                  onClick={() => fileExplorerRef.current?.openUploadPicker()}
                >
                  <Upload size={13} strokeWidth={2} aria-hidden="true" />
                </SidebarIconButton>
              </div>
            )}
          </div>
          {explorerOpen && (
            <div style={{ flex: 1, overflowY: "auto", overflowX: "hidden" }}>
              <FileExplorer
                ref={fileExplorerRef}
                cwd={selectedCwd ?? selectedCwdProp!}
                onOpenFile={onOpenFile ?? (() => {})}
                refreshKey={explorerKey}
                onAtMention={onAtMention}
                onAtMentions={onAtMentions}
                onUploadBusyChange={setExplorerUploadBusy}
              />
            </div>
          )}
        </div>
      )}

    </div>
    </SidebarViewPrefsContext.Provider>
    </DuplicateSessionContext.Provider>
    </ActiveEngineContext.Provider>
  );
}

const MAX_PROJECT_SESSIONS = 5;
/** Rows shown in the Recent view before "Show more" (all while filtering). */
const MAX_RECENT_SESSIONS = 40;

interface ProjectRowProps {
  project: ManagedProject;
  isActive: boolean;
  isExpanded: boolean;
  activity: { running: number; unread: number; awaitingInput: number } | undefined;
  tree: SessionTreeNode[];
  /** Sessions beyond the cap (0 when a filter is active — show all matches). */
  hiddenCount: number;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  unreadSessionIds: Set<string>;
  awaitingInputSessionIds: Set<string>;
  relativeTimeNow: number;
  onActivate: (path: string) => void;
  onToggleExpand: (path: string) => void;
  onRemoveProject: (path: string) => void;
  removeBusy: boolean;
  onSelectSession: (s: SessionInfo) => void;
  onRenamed?: () => void;
  onSessionDeleted?: (id: string) => void;
  activeWorktreeSwitcher?: ReactNode;
  /** Active worktree/branch label shown inline beside the workspace name. */
  worktreeBranch?: string | null;
  worktreeToggleRef?: RefObject<HTMLButtonElement | null>;
  worktreeOpen?: boolean;
  onToggleWorktrees?: () => void;
  homeDir: string;
}

/** One project in the sidebar: a card row matching the session items' visual
 *  language, with the active project's worktree selector directly below and
 *  the project's session tree (capped at MAX_PROJECT_SESSIONS roots, with a
 *  show-more toggle) nested under it when expanded. */
function ProjectRow({
  project,
  isActive,
  isExpanded,
  activity,
  tree,
  hiddenCount,
  selectedSessionId,
  runningSessionIds,
  unreadSessionIds,
  awaitingInputSessionIds,
  relativeTimeNow,
  onActivate,
  onToggleExpand,
  onRemoveProject,
  removeBusy,
  onSelectSession,
  onRenamed,
  onSessionDeleted,
  activeWorktreeSwitcher,
  worktreeBranch,
  worktreeToggleRef,
  worktreeOpen,
  onToggleWorktrees,
}: ProjectRowProps) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  // Whether this project lists every session instead of the newest few is a
  // view preference; it is stored by project path.
  const { fullProjectLists, setProjectListFull } = useContext(SidebarViewPrefsContext);
  const showAllSessions = fullProjectLists.has(project.path);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const actionButtonRef = useRef<HTMLButtonElement>(null);
  const label = projectLabel(project.path);
  const hasActivity = Boolean(activity && (activity.running > 0 || activity.unread > 0 || activity.awaitingInput > 0));
  const visibleRoots = hiddenCount > 0 && !showAllSessions
    ? tree.slice(0, MAX_PROJECT_SESSIONS)
    : tree;
  const awaitingInputTreeIds = useMemo(() => {
    const ids = new Set<string>();
    const visit = (node: SessionTreeNode): boolean => {
      let hasAwaitingInput = awaitingInputSessionIds.has(node.session.id);
      for (const child of node.children) hasAwaitingInput = visit(child) || hasAwaitingInput;
      if (hasAwaitingInput) ids.add(node.session.id);
      return hasAwaitingInput;
    };
    tree.forEach(visit);
    return ids;
  }, [tree, awaitingInputSessionIds]);
  const showActions = hovered || focusWithin || actionMenuOpen;

  return (
    <section className="sidebar-project" data-active={isActive ? "true" : "false"} style={{ marginBottom: 12 }}>
      <div
        className="sidebar-project-header"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocusWithin(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusWithin(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && actionMenuOpen) {
            event.stopPropagation();
            setActionMenuOpen(false);
          }
        }}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 2,
          height: 30,
          margin: 0,
          padding: "0 6px 0 0",
          borderRadius: "var(--radius-control)",
          background: hovered ? "var(--bg-hover)" : "transparent",
          transition: SIDEBAR_BUTTON_TRANSITION,
        }}
      >
        <button
          className="sidebar-project-identity"
          onClick={() => onActivate(project.path)}
          aria-current={isActive ? "true" : undefined}
          title={project.path}
          style={{
            flex: "0 1 auto",
            minWidth: 0,
            alignSelf: "stretch",
            display: "flex",
            alignItems: "center",
            gap: 7,
            padding: "0 4px 0 10px",
            background: "none", border: "none",
            color: hovered ? "var(--text)" : "var(--text-muted)",
            cursor: "pointer",
            textAlign: "left",
          }}
        >
          <Folder
            size={15}
            strokeWidth={1.8}
            style={{ flexShrink: 0, color: isActive ? "var(--accent)" : hovered ? "var(--text-muted)" : "var(--text-dim)", transition: "color var(--dur-fast) var(--ease-out-warm)" }}
            aria-hidden="true"
          />
          <span
            style={{
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontFamily: "var(--font-mono)",
              fontSize: 12,
              fontWeight: 600,
              letterSpacing: "-0.01em",
              lineHeight: 1.25,
            }}
          >
            {label}
          </span>
        </button>
        {worktreeBranch && worktreeToggleRef && (
          <button
            type="button"
            ref={worktreeToggleRef}
            onClick={onToggleWorktrees}
            aria-expanded={worktreeOpen}
            aria-haspopup="menu"
            title={t("sessionSidebar.switchWorktreeTo", { path: worktreeBranch })}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              flexShrink: 0,
              minWidth: 0,
              maxWidth: 104,
              height: 24,
              padding: "0 6px",
              border: "none",
              borderRadius: "var(--radius-control)",
              background: worktreeOpen ? "var(--bg-selected)" : "none",
              color: worktreeOpen ? "var(--accent)" : hovered ? "var(--text-muted)" : "var(--text-dim)",
              cursor: "pointer",
              fontFamily: "var(--font-mono)",
              fontSize: 10.5,
              lineHeight: 1,
              transition: "color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
            }}
          >
            <span aria-hidden="true" style={{ flexShrink: 0, opacity: 0.7 }}>·</span>
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{worktreeBranch}</span>
          </button>
        )}
        <div style={{ flex: 1 }} />
        {hasActivity && (
          <span
            aria-label={activity?.awaitingInput ? t("sessionSidebar.needsYou") : t("projects.activity", { running: activity?.running ?? 0, unread: activity?.unread ?? 0 })}
            title={activity?.awaitingInput ? t("sessionSidebar.needsYou") : t("projects.activity", { running: activity?.running ?? 0, unread: activity?.unread ?? 0 })}
            className="sidebar-project-activity"
            role="status"
            aria-live="polite"
            style={{ display: "flex", alignItems: "center", margin: "0 2px 0 0", flexShrink: 0, lineHeight: 0 }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                background: activity?.awaitingInput ? "var(--status-warning)" : "var(--accent)",
                boxShadow: activity?.awaitingInput ? "0 0 0 3px color-mix(in srgb, var(--status-warning) 18%, transparent)" : (activity?.running ?? 0) > 0 ? "0 0 0 3px color-mix(in srgb, var(--accent) 13%, transparent)" : "none",
              }}
            />
          </span>
        )}
        <div
          style={{
            flexShrink: 0,
            visibility: showActions ? "visible" : "hidden",
          }}
        >
          <button
            type="button"
            ref={actionButtonRef}
            className="sidebar-project-action"
            onClick={() => setActionMenuOpen((open) => !open)}
            disabled={removeBusy}
            aria-label={t("commandPalette.actions")}
            title={t("commandPalette.actions")}
            aria-expanded={actionMenuOpen}
            aria-haspopup="menu"
            style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, border: "none", borderRadius: "var(--radius-control)", background: actionMenuOpen ? "var(--bg-selected)" : "transparent", color: "var(--text-dim)", cursor: removeBusy ? "default" : "pointer", opacity: removeBusy ? 0.5 : 1, lineHeight: 0, transition: SIDEBAR_BUTTON_TRANSITION }}
          >
            <MoreHorizontal size={13} strokeWidth={2} aria-hidden="true" />
          </button>
          <SidebarPortalMenu
            anchor={actionButtonRef}
            open={actionMenuOpen}
            onClose={() => setActionMenuOpen(false)}
            placement="below"
            minWidth={136}
          >
            <button type="button" role="menuitem" className="sidebar-menu-item" disabled={removeBusy} onClick={() => { setActionMenuOpen(false); onRemoveProject(project.path); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--status-error)", cursor: removeBusy ? "default" : "pointer", textAlign: "left", fontSize: 11 }}>
              {t("projects.remove", { name: label })}
            </button>
          </SidebarPortalMenu>
        </div>
        <button
          className="sidebar-project-toggle"
          onClick={() => onToggleExpand(project.path)}
          aria-label={isExpanded ? t("projects.collapseProject", { name: label }) : t("projects.expandProject", { name: label })}
          aria-expanded={isExpanded}
          title={isExpanded ? t("projects.collapseProjectTitle", { path: project.path }) : t("projects.expandProjectTitle", { path: project.path })}
          style={{
            display: "flex", alignItems: "center", justifyContent: "center",
            width: 22, height: 26, padding: 0, flexShrink: 0,
            background: "none", border: "none",
            color: "var(--text-dim)", cursor: "pointer", lineHeight: 0,
            borderRadius: "var(--radius-control)",
            transition: "color var(--dur-fast) var(--ease-out-warm)",
          }}
        >
          <ChevronRight
            size={13}
            strokeWidth={1.8}
            style={{ transform: isExpanded ? "rotate(90deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }}
            aria-hidden="true"
          />
        </button>
      </div>

      {isActive && activeWorktreeSwitcher}

      {isExpanded && (
        <div className="sidebar-project-sessions" style={{ margin: "2px 0 0" }}>
          {visibleRoots.length === 0 ? (
            <div style={{ padding: "6px 12px 8px 34px", color: "var(--text-dim)", fontSize: 11 }}>
              {t("projects.emptyProject")}
            </div>
          ) : (
            <>
              {visibleRoots.map((node) => (
                <SessionTreeItem
                  key={node.session.id}
                  node={node}
                  selectedSessionId={selectedSessionId}
                  runningSessionIds={runningSessionIds}
                  unreadSessionIds={unreadSessionIds}
                  awaitingInputTreeIds={awaitingInputTreeIds}
                  relativeTimeNow={relativeTimeNow}
                  onSelectSession={onSelectSession}
                  onRenamed={onRenamed}
                  onSessionDeleted={onSessionDeleted}
                  depth={0}
                />
              ))}
              {hiddenCount > 0 && (
                <button
                  onClick={() => setProjectListFull(project.path, !showAllSessions)}
                  aria-expanded={showAllSessions}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    width: "100%",
                    margin: "2px 0 0",
                    padding: "5px 8px 5px 34px",
                    background: "none",
                    border: "none",
                    color: "var(--text-dim)",
                    cursor: "pointer",
                    textAlign: "left",
                    fontSize: 11,
                    fontWeight: 600,
                    borderRadius: "var(--radius-control)",
                    transition: SIDEBAR_BUTTON_TRANSITION,
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
                >
                  <ChevronDown size={11} strokeWidth={1.8} style={{ flexShrink: 0, transform: showAllSessions ? "rotate(180deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} aria-hidden="true" />
                  {showAllSessions
                    ? t("projects.showLess")
                    : t("projects.showMoreSessions", { count: hiddenCount })}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

interface ProjectWorktreeSwitcherProps {
  worktreeState: WorktreeState;
  selectedCwd: string | null;
  homeDir: string;
  wtDropdownOpen: boolean;
  wtNewOpen: boolean;
  setWtNewOpen: Dispatch<SetStateAction<boolean>>;
  wtNewBranch: string;
  setWtNewBranch: Dispatch<SetStateAction<string>>;
  wtError: string | null;
  setWtError: Dispatch<SetStateAction<string | null>>;
  wtBusy: boolean;
  wtConfirmRemove: string | null;
  setWtConfirmRemove: Dispatch<SetStateAction<string | null>>;
  onSelectWorktree: (path: string) => void;
  onCreateWorktree: () => void;
  onRemoveWorktree: (path: string, force: boolean) => void;
  /** Anchor button — the inline branch label in the workspace row. */
  anchorRef: RefObject<HTMLButtonElement | null>;
  newInputRef: RefObject<HTMLInputElement | null>;
  /** Closes the dropdown and resets its transient state. */
  onClose: () => void;
}

/** Worktree dropdown for the active project; opening it exposes all checkouts.
 *  Rendered through the portal menu so it floats above every sidebar row. */
function ProjectWorktreeSwitcher({
  worktreeState,
  selectedCwd,
  homeDir,
  wtDropdownOpen,
  wtNewOpen,
  setWtNewOpen,
  wtNewBranch,
  setWtNewBranch,
  wtError,
  setWtError,
  wtBusy,
  wtConfirmRemove,
  setWtConfirmRemove,
  onSelectWorktree,
  onCreateWorktree,
  onRemoveWorktree,
  anchorRef,
  newInputRef,
  onClose,
}: ProjectWorktreeSwitcherProps) {
  const { t } = useI18n();

  return (
    <SidebarPortalMenu
      anchor={anchorRef}
      open={wtDropdownOpen}
      onClose={onClose}
      placement="below"
      align="start"
      minWidth={240}
      style={{ overflow: "hidden" }}
    >
          <div style={{ maxHeight: "min(40vh, 300px)", overflowY: "auto" }}>
            {worktreeState.worktrees.map((wt) => {
              const isCurrent = wt.path === selectedCwd || (wt.isMain && !worktreeState.worktrees.some((w) => w.path === selectedCwd));
              if (wtConfirmRemove === wt.path) {
                return (
                  <div key={wt.path} style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", borderBottom: "1px solid var(--border)", background: "color-mix(in srgb, var(--accent) 6%, transparent)" }}>
                    <span style={{ flex: 1, fontSize: 11, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {t("sessionSidebar.uncommittedForceRemove")}
                    </span>
                    <button
                      onClick={() => onRemoveWorktree(wt.path, true)}
                      disabled={wtBusy}
                      style={{ padding: "3px 9px", background: "var(--accent-strong)", border: "none", borderRadius: "var(--radius-control)", color: "var(--on-accent)", fontSize: 11, fontWeight: 600, cursor: "pointer", flexShrink: 0 }}
                    >
                      {t("sessionSidebar.force")}
                    </button>
                    <button
                      onClick={() => setWtConfirmRemove(null)}
                      style={{ padding: "3px 9px", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", color: "var(--text-muted)", fontSize: 11, cursor: "pointer", flexShrink: 0 }}
                    >
                      {t("sessionSidebar.cancel")}
                    </button>
                  </div>
                );
              }
              return (
                <div
                  key={wt.path}
                  className="wt-row"
                  style={{ display: "flex", alignItems: "center", borderBottom: "1px solid var(--border)" }}
                >
                  <button
                    onClick={() => onSelectWorktree(wt.path)}
                    aria-pressed={isCurrent}
                    title={wt.path}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      padding: "8px 10px",
                      background: "var(--bg)",
                      border: "none",
                      color: isCurrent ? "var(--text)" : "var(--text-muted)",
                      cursor: "pointer",
                      textAlign: "left",
                      fontSize: 11,
                      fontFamily: "var(--font-mono)",
                    }}
                  >
                    {isCurrent ? (
                      <Check size={10} strokeWidth={2} style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true" />
                    ) : (
                      <span style={{ width: 10, flexShrink: 0 }} />
                    )}
                    <PathLabel text={wt.branch ?? displayCwd(wt.path, homeDir)} style={{ flex: 1 }} />
                    {wt.isMain && <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>{t("sessionSidebar.mainBadge")}</span>}
                  </button>
                  {!wt.isMain && (
                    <button
                      onClick={() => onRemoveWorktree(wt.path, false)}
                      disabled={wtBusy}
                      title={t("sessionSidebar.removeWorktreeTitle", { path: wt.path })}
                      style={{
                        display: "flex", alignItems: "center", justifyContent: "center",
                        width: 34, height: 28, padding: 0, marginRight: 4,
                        background: "none", border: "none",
                        color: "var(--text-dim)", cursor: "pointer",
                        borderRadius: "var(--radius-control)", flexShrink: 0,
                        transition: "color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; e.currentTarget.style.background = "color-mix(in srgb, var(--accent) 8%, transparent)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
                    >
                      <Trash2 size={12} strokeWidth={2} aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {!wtNewOpen ? (
            <button
              onClick={(e) => {
                e.stopPropagation();
                setWtNewOpen(true);
                setWtError(null);
                setTimeout(() => newInputRef.current?.focus(), 0);
              }}
              title={t("sessionSidebar.newWorktreeTitle")}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 7,
                width: "100%",
                padding: "8px 10px",
                background: "none",
                border: "none",
                color: "var(--text-muted)",
                cursor: "pointer",
                textAlign: "left",
                fontSize: 11,
              }}
            >
              <Plus size={12} strokeWidth={1.8} style={{ flexShrink: 0 }} aria-hidden="true" />
              <span>{t("sessionSidebar.newWorktree")}</span>
            </button>
          ) : (
            <div style={{ padding: "6px 8px" }}>
              <input
                ref={newInputRef}
                value={wtNewBranch}
                onChange={(e) => {
                  setWtNewBranch(e.target.value);
                  setWtError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onCreateWorktree();
                  }
                  if (e.key === "Escape") {
                    setWtNewOpen(false);
                    setWtNewBranch("");
                    setWtError(null);
                  }
                }}
                placeholder={t("sessionSidebar.branchNamePlaceholder")}
                style={{
                  width: "100%",
                  fontSize: 11,
                  fontFamily: "var(--font-mono)",
                  padding: "5px 8px",
                  border: "1px solid var(--accent)",
                  borderRadius: "var(--radius-control)",
                  outline: "none",
                  background: "var(--bg)",
                  color: "var(--text)",
                  boxSizing: "border-box",
                }}
              />
              <div style={{ display: "flex", gap: 5, marginTop: 5 }}>
                <button
                  onClick={onCreateWorktree}
                  disabled={wtBusy || !wtNewBranch.trim()}
                  style={{
                    flex: 1,
                    padding: "4px 0",
                    background: "var(--accent-strong)",
                    border: "none",
                    borderRadius: "var(--radius-control)",
                    color: "var(--on-accent)",
                    fontSize: 11,
                    fontWeight: 600,
                    cursor: wtBusy || !wtNewBranch.trim() ? "not-allowed" : "pointer",
                    opacity: wtBusy || !wtNewBranch.trim() ? 0.65 : 1,
                  }}
                >
                  {wtBusy ? t("sessionSidebar.creating") : t("sessionSidebar.create")}
                </button>
                <button
                  onClick={() => { setWtNewOpen(false); setWtNewBranch(""); setWtError(null); }}
                  style={{
                    flex: 1,
                    padding: "4px 0",
                    background: "var(--bg-hover)",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-control)",
                    color: "var(--text-muted)",
                    fontSize: 11,
                    cursor: "pointer",
                  }}
                >
                  {t("sessionSidebar.cancel")}
                </button>
              </div>
            </div>
          )}
          {wtError && (
            <div style={{
              padding: "5px 10px 8px",
              color: "var(--accent)",
              fontSize: 11,
              lineHeight: 1.35,
              overflowWrap: "anywhere",
            }}>
              {wtError}
            </div>
          )}
    </SidebarPortalMenu>
  );
}

const SessionTreeItem = memo(function SessionTreeItem({
  node,
  selectedSessionId,
  runningSessionIds,
  unreadSessionIds,
  awaitingInputTreeIds,
  relativeTimeNow,
  onSelectSession,
  onRenamed,
  onSessionDeleted,
  depth,
  showProject = false,
}: {
  node: SessionTreeNode;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  unreadSessionIds: Set<string>;
  awaitingInputTreeIds: Set<string>;
  relativeTimeNow: number;
  onSelectSession: (s: SessionInfo) => void;
  onRenamed?: () => void;
  onSessionDeleted?: (id: string) => void;
  depth: number;
  /** Recent view: label the row with its project's name. */
  showProject?: boolean;
}) {
  // Collapsed fork branches are a view preference: stored, not row state.
  const { collapsedForkIds, setForkCollapsed } = useContext(SidebarViewPrefsContext);
  const hasChildren = node.children.length > 0;
  const sessionId = node.session.id;
  const collapsed = collapsedForkIds.has(sessionId);

  // Pre-compute the booleans so SessionItem only sees primitives — its memo
  // check then never re-renders unless this row's flags actually changed.
  const isSelected = sessionId === selectedSessionId;
  const isRunning = runningSessionIds.has(sessionId);
  const isUnread = unreadSessionIds.has(sessionId);
  const isAwaitingInput = awaitingInputTreeIds.has(sessionId);
  // Stable callbacks: depend only on primitives / stable parent callbacks so
  // SessionItem's React.memo stays effective across re-renders.
  const handleClick = useCallback(() => {
    onSelectSession(node.session);
  }, [onSelectSession, node.session]);
  const handleDeleted = useCallback((id: string) => {
    onSessionDeleted?.(id);
  }, [onSessionDeleted]);
  const handleToggleCollapse = useCallback(() => {
    setForkCollapsed(sessionId, !collapsed);
  }, [setForkCollapsed, sessionId, collapsed]);

  return (
    <div>
      <div style={{ position: "relative" }}>
        {/* Indent line for child sessions */}
        {depth > 0 && (
          <div style={{
            position: "absolute",
            left: depth * 14 + 22,
            top: 0, bottom: 0,
            width: 1,
            background: "var(--border)",
            pointerEvents: "none",
          }} />
        )}
        <SessionItem
          session={node.session}
          isSelected={isSelected}
          isRunning={isRunning}
          isUnread={isUnread}
          isAwaitingInput={isAwaitingInput}
          relativeTimeNow={relativeTimeNow}
          onClick={handleClick}
          onRenamed={onRenamed}
          onDeleted={handleDeleted}
          depth={depth}
          projectName={showProject ? projectLabel(node.session.projectRoot ?? node.session.cwd) : undefined}
          hasChildren={hasChildren}
          collapsed={collapsed}
          onToggleCollapse={handleToggleCollapse}
        />
      </div>
      {hasChildren && !collapsed && (
        <div>
          {node.children.map((child) => (
            <SessionTreeItem
              key={child.session.id}
              node={child}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              unreadSessionIds={unreadSessionIds}
              awaitingInputTreeIds={awaitingInputTreeIds}
              relativeTimeNow={relativeTimeNow}
              onSelectSession={onSelectSession}
              onRenamed={onRenamed}
              onSessionDeleted={onSessionDeleted}
              depth={depth + 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}, (prev, next) => {
  // Deep-changed inputs warrant a re-render; otherwise skip.
  if (prev.node !== next.node) return false;
  if (prev.selectedSessionId !== next.selectedSessionId) {
    // Only re-render if THIS node's selection state flipped.
    const id = prev.node.session.id;
    if ((id === prev.selectedSessionId) !== (id === next.selectedSessionId)) return false;
  }
  if (prev.runningSessionIds !== next.runningSessionIds) {
    const id = prev.node.session.id;
    if (prev.runningSessionIds.has(id) !== next.runningSessionIds.has(id)) return false;
  }
  if (prev.unreadSessionIds !== next.unreadSessionIds) {
    const id = prev.node.session.id;
    if (prev.unreadSessionIds.has(id) !== next.unreadSessionIds.has(id)) return false;
  }
  if (prev.awaitingInputTreeIds !== next.awaitingInputTreeIds) {
    const id = prev.node.session.id;
    if (prev.awaitingInputTreeIds.has(id) !== next.awaitingInputTreeIds.has(id)) return false;
  }
  if (prev.relativeTimeNow !== next.relativeTimeNow) return false;
  if (prev.showProject !== next.showProject) return false;
  if (prev.onSelectSession !== next.onSelectSession
    || prev.onRenamed !== next.onRenamed
    || prev.onSessionDeleted !== next.onSessionDeleted) return false;
  return true;
});

function RunningSessionIndicator({ size = 14 }: { size?: number }) {
  const { t } = useI18n();
  const reducedMotion = usePrefersReducedMotion();
  return (
    <span
      title={t("sessionSidebar.agentRunning")}
      aria-label={t("sessionSidebar.agentRunningAria")}
      style={{
        width: size,
        height: size,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--accent)",
      }}
    >
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ display: "block" }}>
        <g>
          <path
            d="M21 12a9 9 0 1 1-3.8-7.4"
            stroke="currentColor"
            strokeWidth="2.8"
            strokeLinecap="round"
          />
          {!reducedMotion && (
            <animateTransform
              attributeName="transform"
              type="rotate"
              from="0 12 12"
              to="360 12 12"
              dur="0.9s"
              repeatCount="indefinite"
            />
          )}
        </g>
      </svg>
    </span>
  );
}
function NeedsYouSessionIndicator({ size = 13 }: { size?: number }) {
  const { t } = useI18n();
  return (
    <span
      title={t("sessionSidebar.needsYou")}
      aria-label={t("sessionSidebar.needsYou")}
      style={{ width: size, height: size, display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "var(--status-warning)" }}
    >
      <CircleHelp size={size} strokeWidth={2.2} aria-hidden="true" />
    </span>
  );
}

function UnreadSessionIndicator({ size = 14 }: { size?: number }) {
  const { t } = useI18n();
  const reducedMotion = usePrefersReducedMotion();
  return (
    <span
      title={t("sessionSidebar.newActivity")}
      aria-label={t("sessionSidebar.newSessionActivity")}
      style={{
        width: size,
        height: size,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--accent)",
      }}
    >
      <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true" style={{ display: "block" }}>
        <circle cx="7" cy="7" r="2.5" fill="currentColor" />
        {!reducedMotion && (
          <circle cx="7" cy="7" r="3" stroke="currentColor" strokeWidth="1.4" opacity="0.32">
            <animate attributeName="r" values="3;6;3" dur="1.6s" repeatCount="indefinite" />
            <animate attributeName="opacity" values="0.32;0;0.32" dur="1.6s" repeatCount="indefinite" />
          </circle>
        )}
      </svg>
    </span>
  );
}

const SessionItem = memo(function SessionItem({
  session,
  isSelected,
  isRunning,
  isUnread,
  isAwaitingInput,
  onClick,
  onRenamed,
  onDeleted,
  depth = 0,
  projectName,
  hasChildren = false,
  collapsed = false,
  relativeTimeNow,
  onToggleCollapse,
}: {
  session: SessionInfo;
  isSelected: boolean;
  isRunning?: boolean;
  isUnread?: boolean;
  isAwaitingInput?: boolean;
  onClick: () => void;
  onRenamed?: () => void;
  onDeleted?: (id: string) => void;
  depth?: number;
  /** Small project label under the title (Recent view only). */
  projectName?: string;
  hasChildren?: boolean;
  relativeTimeNow: number;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}) {
  const { t, locale } = useI18n();
  // Archive moves an omp .jsonl and its sibling artifacts with omp's own gc
  // layout; the route refuses under any other engine while Delete, one item
  // below it in the same menu, dispatches per engine and keeps working.
  // A chat on a per-chat engine (Antigravity) is none of omp's files: no archive, no copy.
  const listedEngineName = useListedEngineName(session.engine);
  const canArchive = useContext(ActiveEngineContext)?.id === OMP_ENGINE_ID && listedEngineName === null;
  const duplicateSession = useContext(DuplicateSessionContext);
  const canDuplicate = useForkAvailable(useContext(ActiveEngineContext)?.id) && listedEngineName === null && duplicateSession !== null;
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const renameCancelRef = useRef(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const contentButtonRef = useRef<HTMLButtonElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const title = session.name || session.firstMessage.slice(0, 50) || session.id.slice(0, 12);
  // Last activity (newest message), not the file's mtime: a rename or other
  // bookkeeping write must not make an idle chat read as "just now".
  const lastActiveMsValue = lastActiveMs(session);
  const lastActive = lastActiveMsValue ? new Date(lastActiveMsValue).toISOString() : session.modified;
  const relativeTime = formatRelativeTime(lastActive, locale, relativeTimeNow);
  const confirming = confirmArchive || confirmDelete;
  // Active session: an extremely subtle warm-gray wash — the selection is
  // carried by the orange indicator and timestamp, not a card-like fill.
  const rowBackground = confirming
    ? "color-mix(in srgb, var(--accent) 6%, transparent)"
    : isSelected
      ? "color-mix(in srgb, var(--bg-selected) 70%, transparent)"
      : hovered ? "var(--bg-hover)" : "transparent";

  const startRename = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    setRenameValue(session.name ?? "");
    setRenaming(true);
    setTimeout(() => inputRef.current?.select(), 0);
  }, [session.name]);
  const commitRename = useCallback(async () => {
    if (renameCancelRef.current) {
      renameCancelRef.current = false;
      return;
    }
    const name = renameValue.trim();
    setRenaming(false);
    if (name === (session.name ?? "")) return;
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) throw new Error("Session rename failed");
      onRenamed?.();
    } catch {
      // The next refresh remains authoritative if the rename fails.
    }
  }, [renameValue, session.id, session.name, onRenamed]);
  const handleArchive = useCallback(async () => {
    setConfirmArchive(false);
    setDeleting(true);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/archive`, { method: "POST" });
      if (!response.ok) throw new Error("Session archive failed");
      onDeleted?.(session.id);
    } catch {
      setDeleting(false);
      toast.error(translate("sessionSidebar.archiveFailed"));
    }
  }, [session.id, onDeleted]);
  const handleDelete = useCallback(async () => {
    setConfirmDelete(false);
    setDeleting(true);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Session deletion failed");
      onDeleted?.(session.id);
    } catch {
      setDeleting(false);
      toast.error(translate("sessionSidebar.deleteFailed"));
    }
  }, [session.id, onDeleted]);
  const closeConfirmation = useCallback(() => {
    setConfirmArchive(false);
    setConfirmDelete(false);
    setActionMenuOpen(false);
    requestAnimationFrame(() => contentButtonRef.current?.focus());
  }, []);

  return (
    <div
      onClick={confirmArchive || confirmDelete || renaming ? undefined : onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocusWithin(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusWithin(false);
      }}
      onKeyDown={(event) => {
        if ((confirmArchive || confirmDelete || actionMenuOpen) && event.key === "Escape") {
          event.stopPropagation();
          closeConfirmation();
        }
      }}
      style={{
        height: confirming ? 34 : projectName ? 38 : 30,
        display: "flex",
        alignItems: "center",
        gap: 6,
        width: "100%",
        margin: "1px 0",
        padding: `0 8px 0 ${30 + depth * 14}px`,
        position: "relative",
        overflow: "hidden",
        background: rowBackground,
        opacity: deleting ? 0.5 : 1,
        cursor: confirming || renaming ? "default" : "pointer",
        transition: "background var(--dur-fast) var(--ease-out-warm), opacity var(--dur-fast) var(--ease-out-warm)",
      }}
    >
      {/* Thin orange indicator at the session's indent column — not a border
          around the row, so the active state never reads as a card. */}
      {(isSelected || confirming) && (
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            left: 20 + depth * 14,
            top: 0,
            bottom: 0,
            width: 2,
            borderRadius: 1,
            background: "var(--accent)",
            pointerEvents: "none",
          }}
        />
      )}
      {confirming ? (
        <>
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12, color: "var(--text)" }}>
            {confirmArchive
              ? t("sessionSidebar.archiveConfirm", { title: title.length > 22 ? `${title.slice(0, 22)}…` : title })
              : t("sessionSidebar.deleteConfirm", { title: title.length > 22 ? `${title.slice(0, 22)}…` : title })}
          </span>
          <button onClick={(event) => { event.stopPropagation(); if (confirmArchive) handleArchive(); else handleDelete(); }} style={{ height: 26, padding: "0 9px", border: "none", borderRadius: "var(--radius-control)", background: "var(--accent-strong)", color: "var(--on-accent)", cursor: "pointer", fontSize: 11, fontWeight: 600 }}>
            {confirmArchive ? t("sessionSidebar.archive") : t("sessionSidebar.delete")}
          </button>
          <button onClick={(event) => { event.stopPropagation(); closeConfirmation(); }} autoFocus style={{ height: 26, padding: "0 9px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg)", color: "var(--text-muted)", cursor: "pointer", fontSize: 11 }}>
            {t("sessionSidebar.cancel")}
          </button>
        </>
      ) : renaming ? (
        <input ref={inputRef} autoFocus value={renameValue} onChange={(event) => setRenameValue(event.target.value)} onBlur={commitRename} onKeyDown={(event) => { if (event.key === "Enter") void commitRename(); if (event.key === "Escape") { event.preventDefault(); renameCancelRef.current = true; setRenaming(false); } }} style={{ flex: 1, height: 25, padding: "3px 7px", border: "1px solid var(--accent)", borderRadius: "var(--radius-control)", outline: "none", background: "var(--bg)", color: "var(--text)", fontSize: 12 }} />
      ) : (
        <>
          {depth > 0 && <GitBranch size={11} strokeWidth={2} style={{ flexShrink: 0, color: "var(--text-dim)" }} aria-hidden="true" />}
          {/* Flexible title — always ellipsized; the fixed-width right rail
              (timestamp + menu) can never be pushed off-screen. */}
          <button ref={contentButtonRef} type="button" className="session-item-button" aria-current={isSelected ? "true" : undefined} onKeyDown={(event) => { if (event.key === "Delete") { event.preventDefault(); setConfirmDelete(true); } }} style={{ display: "flex", alignItems: "center", flex: 1, minWidth: 0 }}>
            <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", minWidth: 0, flex: 1 }}>
              <span title={title} style={{ maxWidth: "100%", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)", fontSize: 12.5, fontWeight: isSelected ? 600 : 500, lineHeight: 1.35, letterSpacing: "-0.005em" }}>
                {title}
              </span>
              {projectName && (
                <span title={session.projectRoot ?? session.cwd} style={{ maxWidth: "100%", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 10, lineHeight: 1.3 }}>
                  {projectName}
                </span>
              )}
            </span>
          </button>
          {listedEngineName !== null && <span data-testid="session-engine-badge" style={{ flexShrink: 0, padding: "0 5px", borderRadius: 999, border: "1px solid var(--border)", color: "var(--text-dim)", fontSize: 9.5, fontWeight: 600, lineHeight: "15px" }}>{listedEngineName}</span>}
          {session.worktreeBranch && <span title={t("sessionSidebar.worktreeTitle", { path: session.cwd })} style={{ display: "flex", alignItems: "center", gap: 3, maxWidth: 56, minWidth: 0, overflow: "hidden", color: "var(--text-dim)", fontSize: 10, flexShrink: 1 }}><GitBranch size={10} strokeWidth={2.4} aria-hidden="true" /><span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{session.worktreeBranch}</span></span>}
          {isAwaitingInput && <NeedsYouSessionIndicator size={13} />}
          {!isAwaitingInput && isRunning && <RunningSessionIndicator size={12} />}
          {!isAwaitingInput && !isRunning && isUnread && <UnreadSessionIndicator size={11} />}
          {relativeTime && <span title={new Date(lastActive).toLocaleString(locale)} style={{ flexShrink: 0, minWidth: 30, textAlign: "right", color: isSelected ? "var(--accent)" : "var(--text-dim)", fontSize: 10, fontVariantNumeric: "tabular-nums" }}>{relativeTime}</span>}
          {hasChildren && <button className="session-item-icon-button" onClick={(event) => { event.stopPropagation(); onToggleCollapse?.(); }} title={collapsed ? t("sessionSidebar.expandForks") : t("sessionSidebar.collapseForks")} aria-label={collapsed ? t("sessionSidebar.expandForks") : t("sessionSidebar.collapseForks")} aria-expanded={!collapsed} style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 20, height: 20, padding: 0, flexShrink: 0, border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", transform: collapsed ? "rotate(-90deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }}><ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" /></button>}
          {/* Reserved overflow-menu slot: invisible (but space-preserving) until
              hover/focus, so rows never reflow and titles never shift. */}
          <div
            className="touch-reveal"
            style={{
              position: "relative",
              flexShrink: 0,
              visibility: hovered || focusWithin || actionMenuOpen ? "visible" : "hidden",
            }}
          >
            <button
              type="button"
              ref={menuButtonRef}
              className="session-item-icon-button"
              onClick={(event) => { event.stopPropagation(); setActionMenuOpen((open) => !open); }}
              title="Session actions"
              aria-label="Session actions"
              aria-expanded={actionMenuOpen}
              style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, lineHeight: 0, border: "none", borderRadius: "var(--radius-control)", background: actionMenuOpen ? "var(--bg-selected)" : "transparent", color: actionMenuOpen ? "var(--text)" : "var(--text-dim)", cursor: "pointer" }}
            >
              <MoreHorizontal size={14} strokeWidth={2} aria-hidden="true" />
            </button>
            <SidebarPortalMenu
              anchor={menuButtonRef}
              open={actionMenuOpen}
              onClose={() => setActionMenuOpen(false)}
              placement="above"
              minWidth={128}
            >
              {canArchive && <button type="button" role="menuitem" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); setConfirmArchive(true); }} disabled={hasChildren} title={hasChildren ? t("sessionSidebar.archiveLeafOnly") : t("sessionSidebar.archive")} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: hasChildren ? "var(--text-dim)" : "var(--text-muted)", cursor: hasChildren ? "not-allowed" : "pointer", textAlign: "left", fontSize: 11, opacity: hasChildren ? 0.55 : 1 }}>{t("sessionSidebar.archive")}</button>}
              {canDuplicate && <button type="button" role="menuitem" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); duplicateSession?.(session); }} disabled={isRunning} title={isRunning ? t("fork.busy") : t("fork.duplicate")} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: isRunning ? "var(--text-dim)" : "var(--text-muted)", cursor: isRunning ? "not-allowed" : "pointer", textAlign: "left", fontSize: 11, opacity: isRunning ? 0.55 : 1 }}>{t("fork.duplicate")}</button>}
              <button type="button" role="menuitem" className="sidebar-menu-item" onClick={(event) => { startRename(event); setActionMenuOpen(false); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: 11 }}>{t("sessionSidebar.rename")}</button>
              <button type="button" role="menuitem" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); setConfirmDelete(true); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--status-error)", cursor: "pointer", textAlign: "left", fontSize: 11 }}>{t("sessionSidebar.delete")}</button>
            </SidebarPortalMenu>
          </div>
        </>
      )}
    </div>
  );
});
