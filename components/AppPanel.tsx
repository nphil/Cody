"use client";

/**
 * One registered web app (lib/app-panels) as a right-panel tab: the app in a
 * sandboxed iframe with a slim toolbar, and the message bridge into the message
 * box (lib/app-panel-bridge). The iframe is created the first time the tab is
 * shown and stays, so switching tabs never loses the app's state.
 */
import { ExternalLink, Maximize2, Minimize2, RotateCw } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { BRIDGE_VERSION, HOST_SOURCE, readPanelMessage, type ComposeImage } from "@/lib/app-panel-bridge";
import { appPanelOrigin, APP_PANELS_ROUTE, type AppPanel as AppPanelEntry } from "@/lib/app-panels";
import { useI18n } from "@/lib/i18n";

/** How long a frame may take to load before the panel says the app did not answer. */
const LOAD_TIMEOUT_MS = 15_000;

/** A page to show; a new token asks again, a same-address one leaves the frame as it is. */
export interface AppPanelTarget {
  url: string;
  token: number;
}

function toFile({ name, mime, base64 }: ComposeImage): File {
  return new File([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], name, { type: mime });
}

const buttonStyle: CSSProperties = { display: "inline-flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", flexShrink: 0 };
const noticeStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "8px 10px", fontSize: 12, color: "var(--text)", background: "var(--bg-panel)", borderBottom: "1px solid var(--border)" };
const noticeButtonStyle: CSSProperties = { padding: "4px 10px", fontSize: 12, border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg)", color: "var(--text)", cursor: "pointer" };

export function AppPanel({ panel, active, target, themeMode, wide, onToggleWide, onCompose }: {
  panel: AppPanelEntry;
  /** The tab is the one on screen: the panel is open and this app is selected. */
  active: boolean;
  target: AppPanelTarget | null;
  themeMode: "dark" | "light";
  wide: boolean;
  /** Absent where the panel already has the whole window (a phone). */
  onToggleWide?: () => void;
  /** Put the person's pick in the message box; false when there is none to put it in. */
  onCompose: (text: string, files: File[]) => boolean;
}) {
  const { t } = useI18n();
  const origin = appPanelOrigin(panel.url)!;
  const [mounted, setMounted] = useState(active);
  const [page, setPage] = useState(() => ({ url: target?.url ?? panel.url, reload: 0 }));
  const frameKey = `${page.reload} ${page.url}`;
  // Each of these names the frame it is about, so a new frame starts clean.
  const [loaded, setLoaded] = useState("");
  const [heard, setHeard] = useState("");
  const [slow, setSlow] = useState("");
  const [unanswered, setUnanswered] = useState("");
  const [blocked, setBlocked] = useState(false);
  const [title, setTitle] = useState("");
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const latest = useRef({ themeMode, onCompose, frameKey });
  latest.current = { themeMode, onCompose, frameKey };
  const greeted = useRef("");

  useEffect(() => {
    if (active) setMounted(true);
  }, [active]);

  useEffect(() => {
    if (target) setPage((current) => (current.url === target.url ? current : { ...current, url: target.url }));
  }, [target]);

  const registered = useRef(panel.url);
  useEffect(() => {
    if (registered.current === panel.url) return;
    registered.current = panel.url;
    setBlocked(false);
    setPage((current) => ({ ...current, url: panel.url }));
  }, [panel.url]);

  // The page's CSP names the apps registered when it was loaded: one added
  // since is refused until Cody is reloaded.
  useEffect(() => {
    const onViolation = (event: SecurityPolicyViolationEvent) => {
      if (event.effectiveDirective === "frame-src" && (event.blockedURI === origin || event.blockedURI.startsWith(`${origin}/`))) setBlocked(true);
    };
    document.addEventListener("securitypolicyviolation", onViolation);
    return () => document.removeEventListener("securitypolicyviolation", onViolation);
  }, [origin]);

  const post = useRef<(message: Record<string, unknown>) => void>(() => {});
  post.current = (message) => {
    frameRef.current?.contentWindow?.postMessage({ source: HOST_SOURCE, v: BRIDGE_VERSION, ...message }, origin);
  };

  useEffect(() => {
    if (!mounted) return;
    const onMessage = (event: MessageEvent) => {
      const message = readPanelMessage(event, { frame: frameRef.current?.contentWindow, origin });
      if (!message) return;
      if (message.type === "ready") {
        greeted.current = latest.current.frameKey;
        setHeard(latest.current.frameKey);
        post.current({ type: "hello", theme: latest.current.themeMode });
      } else if (message.type === "title") {
        setTitle(message.title);
      } else {
        const ok = message.type === "compose" && latest.current.onCompose(message.text, message.images.map(toFile));
        post.current({ type: "composed", id: message.id, ok });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [mounted, origin]);

  useEffect(() => {
    if (greeted.current === latest.current.frameKey) post.current({ type: "theme", theme: themeMode });
  }, [themeMode]);

  // A refused connection loads like any page inside a frame, so the server is
  // asked too; an app that has spoken over the bridge has answered either way.
  useEffect(() => {
    if (!mounted) return;
    setTitle("");
    let stale = false;
    const timer = setTimeout(() => setSlow(frameKey), LOAD_TIMEOUT_MS);
    void fetch(`${APP_PANELS_ROUTE}?check=${encodeURIComponent(panel.id)}`, { cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<{ answered: boolean }>) : null))
      .then((body) => { if (!stale && body && !body.answered) setUnanswered(frameKey); })
      .catch(() => {});
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [mounted, frameKey, panel.id]);

  const reload = () => {
    setSlow("");
    setUnanswered("");
    setLoaded("");
    setPage((current) => ({ ...current, reload: current.reload + 1 }));
  };
  const spoken = heard === frameKey;
  const noAnswer = !spoken && (unanswered === frameKey || (slow === frameKey && loaded !== frameKey));
  const loading = loaded !== frameKey && !spoken && !noAnswer && !blocked;
  const insecure = typeof window !== "undefined" && window.location.protocol === "https:" && origin.startsWith("http:");

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 2, padding: "0 4px 0 10px", minHeight: 32, borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title || panel.name}</span>
        <button type="button" className="shell-toolbar-btn ui-focus-ring" onClick={reload} title={t("appPanel.reload")} aria-label={t("appPanel.reload")} style={buttonStyle}>
          <RotateCw size={14} aria-hidden="true" />
        </button>
        {onToggleWide && (
          <button type="button" className="shell-toolbar-btn ui-focus-ring" onClick={onToggleWide} aria-pressed={wide} title={wide ? t("appPanel.narrow") : t("appPanel.wide")} aria-label={wide ? t("appPanel.narrow") : t("appPanel.wide")} style={buttonStyle}>
            {wide ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
          </button>
        )}
        <a className="shell-toolbar-btn ui-focus-ring" href={page.url} target="_blank" rel="noopener noreferrer" title={t("appPanel.openInTab")} aria-label={t("appPanel.openInTab")} style={buttonStyle}>
          <ExternalLink size={14} aria-hidden="true" />
        </a>
      </div>

      {blocked ? (
        <div role="alert" style={noticeStyle}>
          <span style={{ flex: 1, minWidth: 180 }}>{t("appPanel.blocked")}</span>
          <button type="button" className="ui-focus-ring" style={noticeButtonStyle} onClick={() => window.location.reload()}>{t("appPanel.reloadCody")}</button>
        </div>
      ) : noAnswer && (
        <div role="alert" style={noticeStyle}>
          <span style={{ flex: 1, minWidth: 180 }}>{t("appPanel.noAnswer", { name: panel.name })}{insecure ? ` ${t("appPanel.insecure")}` : ""}</span>
          <button type="button" className="ui-focus-ring" style={noticeButtonStyle} onClick={reload}>{t("appPanel.retry")}</button>
        </div>
      )}

      <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
        {mounted && !blocked && (
          <iframe
            key={frameKey}
            ref={frameRef}
            src={page.url}
            title={panel.name}
            sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups"
            referrerPolicy="origin"
            allow="fullscreen; clipboard-write"
            onLoad={() => setLoaded(frameKey)}
            style={{ display: "block", width: "100%", height: "100%", border: 0 }}
          />
        )}
        {loading && (
          <div role="status" style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none", fontSize: 12, color: "var(--text-muted)" }}>
            {t("appPanel.loading", { name: panel.name })}
          </div>
        )}
      </div>
    </div>
  );
}
