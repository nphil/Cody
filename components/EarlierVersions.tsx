"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, History, Loader2 } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { formatBytes } from "@/lib/format-bytes";
import type { RestoreMode, RestoreResult, VersionList } from "@/lib/snapshots";
import { toast } from "./ui/toast";
import { Dialog, DialogContent, DialogTitle, Tooltip } from "./ui/primitives";

type Versions = VersionList & { readable: boolean };

async function readError(response: Response): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: string } | null;
  return body?.error ?? `HTTP ${response.status}`;
}

const buttonBase = {
  padding: "6px 14px",
  minHeight: 32,
  borderRadius: "var(--radius-control)",
  fontSize: 13,
  touchAction: "manipulation",
} as const;

/**
 * "Earlier versions" of a file or folder, from the server's disk snapshots: a list (newest first, time in this
 * device's zone, size) and two ways back: next to the current copy (the default, nothing is lost) or replacing it
 * (the current copy goes to Recently deleted). Nothing is restored until a button is pressed.
 */
export function EarlierVersionsDialog({ path, open, onOpenChange, onRestored }: {
  path: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after a restore landed, so a file tree can reload. */
  onRestored?: () => void;
}) {
  const { t, tn, locale } = useI18n();
  const name = path.split("/").filter(Boolean).pop() ?? path;
  const [data, setData] = useState<Versions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<RestoreMode | null>(null);
  const [done, setDone] = useState<RestoreResult | null>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setData(null);
    setError(null);
    setDone(null);
    setBusy(null);
    void (async () => {
      try {
        const response = await fetch(`/api/snapshots?path=${encodeURIComponent(path)}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error(await readError(response));
        const body = await response.json() as Versions;
        setData(body);
        setSelected(body.versions[0]?.snapshot ?? null);
      } catch (failure) {
        if (!controller.signal.aborted) setError(t("snapshots.loadFailed", { detail: failure instanceof Error ? failure.message : String(failure) }));
      }
    })();
    return () => controller.abort();
    // `t` changes only with the language; the list must not reload on it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, path]);

  const restore = useCallback(async (mode: RestoreMode) => {
    if (!selected) return;
    setBusy(mode);
    setError(null);
    try {
      const response = await fetch("/api/snapshots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, snapshot: selected, mode }),
      });
      if (!response.ok) throw new Error(await readError(response));
      const result = await response.json() as RestoreResult;
      setDone(result);
      toast.success(t("snapshots.restored", { name: result.path.split("/").pop() ?? name }));
      onRestored?.();
    } catch (failure) {
      setError(t("snapshots.restoreFailed", { detail: failure instanceof Error ? failure.message : String(failure) }));
    } finally {
      setBusy(null);
    }
  }, [name, onRestored, path, selected, t]);

  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const exists = data?.current != null;
  const isFolder = data?.versions.find((version) => version.snapshot === selected)?.kind === "dir";
  const pick = data?.versions.find((version) => version.snapshot === selected) ?? null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="ui-dialog"
        ariaLabel={t("snapshots.title", { name })}
        onClose={() => onOpenChange(false)}
        style={{ width: 460, maxWidth: "min(92vw, 460px)", padding: 22, display: "flex", flexDirection: "column", maxHeight: "min(86vh, 640px)", overflow: "hidden" }}
      >
        <DialogTitle style={{ paddingRight: 36, overflowWrap: "anywhere" }}>{t("snapshots.title", { name })}</DialogTitle>

        {!data && !error && (
          <div role="status" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--text-muted)" }}>
            <Loader2 size={14} className="icon-spin" aria-hidden="true" /> {t("snapshots.loading")}
          </div>
        )}

        {error && <div role="alert" style={{ fontSize: 13, color: "var(--status-error)", overflowWrap: "anywhere", marginBottom: 8 }}>{error}</div>}

        {data && done && (
          <div role="status" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 13 }}>
              <Check size={16} aria-hidden="true" style={{ color: "var(--status-success)", flexShrink: 0, marginTop: 1 }} />
              <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                <div>{t("snapshots.restored", { name: done.path.split("/").pop() ?? name })}</div>
                {done.trashId && <div style={{ color: "var(--text-muted)", marginTop: 2 }}>{t("snapshots.restoredReplaced")}</div>}
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="button" className="ui-focus-ring" onClick={() => onOpenChange(false)} style={{ ...buttonBase, background: "var(--accent-strong)", border: "none", color: "var(--on-accent)", fontWeight: 600, cursor: "pointer" }}>
                {t("snapshots.done")}
              </button>
            </div>
          </div>
        )}

        {data && !done && data.versions.length === 0 && (
          <div style={{ fontSize: 13, color: "var(--text-muted)", lineHeight: 1.5 }}>
            {data.readable ? t("snapshots.none") : t("snapshots.unreadable")}
          </div>
        )}

        {data && !done && data.versions.length > 0 && (
          <>
            {!exists && <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 8 }}>{t("snapshots.gone")}</div>}
            <ul role="radiogroup" aria-label={t("snapshots.earlier")} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 4, overflowY: "auto", minHeight: 0, flex: "1 1 auto" }}>
              {data.versions.map((version) => {
                const active = version.snapshot === selected;
                return (
                  <li key={version.snapshot}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={busy !== null}
                      onClick={() => setSelected(version.snapshot)}
                      className="ui-focus-ring"
                      style={{
                        width: "100%", display: "flex", justifyContent: "space-between", gap: 12, alignItems: "baseline",
                        padding: "8px 10px", textAlign: "left", fontSize: 13, cursor: busy ? "default" : "pointer",
                        color: "var(--text)",
                        background: active ? "var(--bg-selected)" : "transparent",
                        border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
                        borderRadius: "var(--radius-control)",
                      }}
                    >
                      <span>{when.format(version.takenAt)}</span>
                      <span style={{ color: "var(--text-muted)", fontSize: 12, flexShrink: 0 }}>
                        {version.kind === "dir" ? tn("snapshots.items", version.entries ?? 0) : formatBytes(version.size ?? 0)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>

            {busy && isFolder && (
              <div role="status" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--text-muted)", marginTop: 10 }}>
                <Loader2 size={13} className="icon-spin" aria-hidden="true" /> {t("snapshots.restoringFolder")}
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 14 }}>
              <button
                type="button"
                disabled={!pick || busy !== null}
                aria-busy={busy === "alongside" || busy === "in-place"}
                onClick={() => void restore(exists ? "alongside" : "in-place")}
                className="ui-focus-ring"
                style={{ ...buttonBase, background: "var(--accent-strong)", border: "none", color: "var(--on-accent)", fontWeight: 600, cursor: busy ? "wait" : "pointer", opacity: !pick || busy ? 0.7 : 1 }}
              >
                {busy === "alongside" || busy === "in-place" ? t("snapshots.restoring") : exists ? t("snapshots.restoreNext") : t("snapshots.restore")}
              </button>
              {exists && (
                <button
                  type="button"
                  disabled={!pick || busy !== null}
                  aria-busy={busy === "replace"}
                  onClick={() => void restore("replace")}
                  className="ui-focus-ring"
                  style={{ ...buttonBase, background: "none", border: "1px solid var(--border)", color: "var(--text-muted)", cursor: busy ? "wait" : "pointer", opacity: !pick || busy ? 0.7 : 1 }}
                >
                  {busy === "replace" ? t("snapshots.restoring") : t("snapshots.replace")}
                </button>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** A quiet icon button (same look as the viewer's download button) that opens the dialog for `path`. */
export function EarlierVersionsButton({ path, onRestored }: { path: string; onRestored?: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Tooltip content={t("snapshots.earlier")}>
        <button
          type="button"
          aria-label={t("snapshots.earlier")}
          onClick={() => setOpen(true)}
          className="file-viewer-icon-button"
          style={{ borderRadius: "var(--radius-control)", cursor: "pointer", transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)" }}
        >
          <History size={14} strokeWidth={2.2} aria-hidden="true" />
        </button>
      </Tooltip>
      {open && <EarlierVersionsDialog path={path} open={open} onOpenChange={setOpen} onRestored={onRestored} />}
    </>
  );
}
