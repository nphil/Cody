"use client";

/**
 * Settings › System › "Runs beside omp": engines that are never the app-wide
 * engine. Each one is Google's (or another vendor's) own program that serves
 * one chat at a time, only on messages the person types (Antigravity). The
 * list comes from `GET /api/engines/per-chat`; it is empty when per-chat
 * engines are switched off, and then this renders nothing at all. Install,
 * Update and Remove are admin actions streamed as NDJSON progress lines;
 * Remove asks first, in a DangerZone row.
 */
import { Download, Loader2, RefreshCw, Trash2, Waypoints } from "lucide-react";
import { useCallback, useState } from "react";
import { ConfirmDialog } from "@/components/ui/field";
import { toast } from "@/components/ui/toast";
import { useSettingsRoute } from "@/hooks/useSettingsData";
import { useI18n } from "@/lib/i18n";
import { dangerButtonStyle, ErrorNote, primaryButtonStyle, smallButtonStyle } from "./account-controls";
import { DangerZone, type DangerZoneRow } from "./DangerZone";
import { cardStyle, cardTitleStyle, dimLineStyle, ENGINES_ROUTE, mutedLineStyle, useSearchAnchor, type EnginesPayload } from "./EngineRoster";
import { perChatActions, PER_CHAT_ROUTE, runPerChatAction, type PerChatAction, type PerChatEngineRow } from "./per-chat-engines";
import { perChatChanged } from "./per-chat-changed";

interface Running { id: string; action: PerChatAction; line: string }

function EngineCard({ row, canManage, running, error, onRun }: { row: PerChatEngineRow; canManage: boolean; running: Running | null; error: string | null; onRun: (action: PerChatAction) => void }) {
  const { t } = useI18n();
  const anchor = useSearchAnchor(`per-chat-${row.id}`);
  const actions = perChatActions(row, canManage);
  const busy = running !== null;
  return (
    <section
      ref={anchor.ref}
      data-search-id={`per-chat-${row.id}`}
      aria-label={row.name}
      style={{ ...cardStyle, transition: "box-shadow var(--dur-fast), border-color var(--dur-fast)", ...(anchor.highlighted ? { boxShadow: "0 0 0 2px var(--accent)", borderColor: "var(--accent)" } : {}) }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ ...cardTitleStyle, flex: "1 1 160px" }}>
          <Waypoints size={13} aria-hidden="true" />
          {row.name}
          {row.installed && row.version && <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 400, color: "var(--text-muted)" }}>v{row.version}</span>}
        </div>
        <div style={{ display: "inline-flex", gap: 8, flexWrap: "wrap" }}>
          {actions.install && (
            <button type="button" className="ui-focus-ring" onClick={() => onRun("install")} disabled={busy} style={{ ...primaryButtonStyle, opacity: busy ? 0.6 : 1 }}>
              {running?.action === "install" ? <Loader2 size={13} aria-hidden="true" className="icon-spin" /> : <Download size={13} aria-hidden="true" />}
              {t("perChat.install")}
            </button>
          )}
          {actions.update && (
            <button type="button" className="ui-focus-ring" onClick={() => onRun("update")} disabled={busy} style={{ ...smallButtonStyle, opacity: busy ? 0.6 : 1 }}>
              {running?.action === "update" ? <Loader2 size={13} aria-hidden="true" className="icon-spin" /> : <RefreshCw size={13} aria-hidden="true" />}
              {t("perChat.update")}
            </button>
          )}
        </div>
      </div>
      <div style={mutedLineStyle}>{row.tagline}</div>
      {!row.installed && !running && <div style={dimLineStyle}>{canManage ? t("perChat.notInstalled", { name: row.name }) : t("perChat.adminOnly")}</div>}
      {running && (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: 6, ...dimLineStyle }}>
          <Loader2 size={11} aria-hidden="true" className="icon-spin" style={{ flexShrink: 0 }} />
          <span style={{ fontFamily: "var(--font-mono)" }}>{running.line || t("perChat.working")}</span>
        </div>
      )}
      {error && <ErrorNote message={error} />}
    </section>
  );
}

export function PerChatEngines() {
  const { t } = useI18n();
  const list = useSettingsRoute<PerChatEngineRow[]>(PER_CHAT_ROUTE);
  const roster = useSettingsRoute<EnginesPayload>(ENGINES_ROUTE);
  const canManage = roster.data?.canManage === true;
  const [running, setRunning] = useState<Running | null>(null);
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const [confirmRemove, setConfirmRemove] = useState<PerChatEngineRow | null>(null);

  const run = useCallback(async (row: PerChatEngineRow, action: PerChatAction) => {
    setRunning({ id: row.id, action, line: "" });
    setErrors((current) => ({ ...current, [row.id]: null }));
    try {
      const result = await runPerChatAction(row.id, action, (line) => setRunning((current) => (current ? { ...current, line } : current)));
      if (action === "remove" && result.removed === false) toast.info(t("perChat.nothingToRemove", { name: row.name }), result.detail);
      else if (action === "remove") toast.success(t("perChat.removed", { name: row.name }));
      else toast.success(t(action === "install" ? "perChat.installed" : "perChat.updated", { name: row.name, version: result.version ?? "" }).trim());
    } catch (failure) {
      setErrors((current) => ({ ...current, [row.id]: failure instanceof Error ? failure.message : String(failure) }));
    } finally {
      setRunning(null);
      perChatChanged();
    }
  }, [t]);

  const rows = Array.isArray(list.data) ? list.data : [];
  if (rows.length === 0) return null;

  const dangerRows: DangerZoneRow[] = rows
    .filter((row) => perChatActions(row, canManage).remove)
    .map((row) => ({
      title: t("perChat.remove", { name: row.name }),
      description: t("perChat.removeHint"),
      action: (
        <button type="button" className="ui-focus-ring" onClick={() => setConfirmRemove(row)} disabled={running !== null} style={{ ...dangerButtonStyle, opacity: running ? 0.6 : 1 }}>
          <Trash2 size={13} aria-hidden="true" />
          {t("perChat.removeAction")}
        </button>
      ),
    }));

  return (
    <>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div>
          <h4 style={{ margin: 0, fontSize: 13, fontWeight: 600 }}>{t("perChat.title")}</h4>
          <div style={{ ...dimLineStyle, marginTop: 2 }}>{t("perChat.subtitle")}</div>
        </div>
        {rows.map((row) => (
          <EngineCard key={row.id} row={row} canManage={canManage} running={running?.id === row.id ? running : null} error={errors[row.id] ?? null} onRun={(action) => void run(row, action)} />
        ))}
        <DangerZone title={t("perChat.dangerZone")} rows={dangerRows} />
      </div>
      <ConfirmDialog
        open={confirmRemove !== null}
        onOpenChange={(open) => { if (!open) setConfirmRemove(null); }}
        title={t("perChat.removeConfirmTitle", { name: confirmRemove?.name ?? "" })}
        description={t("perChat.removeConfirmBody", { name: confirmRemove?.name ?? "" })}
        confirmLabel={t("perChat.removeAction")}
        danger
        onConfirm={() => {
          const target = confirmRemove;
          setConfirmRemove(null);
          if (target) void run(target, "remove");
        }}
      />
    </>
  );
}
