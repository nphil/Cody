"use client";

/**
 * The last line of the Free up tab: what Cody clears without being asked, when
 * it last did, and the numbers behind it in a drawer. Reads and writes
 * `/api/disk` (lib/disk/settings.ts holds the limits).
 */
import { Check, Loader2, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { toast } from "@/components/ui/toast";
import { invalidateSettingsRoutes, setSettingsRouteData, useSettingsRoute } from "@/hooks/useSettingsData";
import type { DiskPayload, DiskSettings } from "@/lib/disk/types";
import { formatBytes } from "@/lib/format-bytes";
import { useI18n } from "@/lib/i18n";
import { ApiError, ErrorNote, primaryButtonStyle, requestJson, smallButtonStyle } from "../account-controls";
import { Drawer } from "../Drawer";
import { nativeInputStyle } from "../primitives";
import { whenText } from "./parts";
import { DISK_ROUTE, STORAGE_ROUTE } from "./useStorage";

/** In the order they are shown; the rest are the finer points under "More". */
const MAIN_FIELDS = ["downloadsIdleDays", "buildIdleDays", "scratchIdleDays"] as const satisfies ReadonlyArray<keyof DiskSettings>;
const MORE_FIELDS = ["checkpointMaxGb", "checkpointMaxAgeDays", "budgetPercent", "tmpIdleHours", "homeTmpIdleHours", "testLeftoverIdleHours"] as const satisfies ReadonlyArray<keyof DiskSettings>;
const FIELDS: ReadonlyArray<keyof DiskSettings> = [...MAIN_FIELDS, ...MORE_FIELDS];

type Draft = Record<keyof DiskSettings, string>;

const draftOf = (settings: DiskSettings): Draft => Object.fromEntries(FIELDS.map((key) => [key, String(settings[key])])) as Draft;

function TidySettings({ payload, now, onClose }: { payload: DiskPayload; now: number; onClose: () => void }) {
  const { t, locale } = useI18n();
  const uid = useId();
  const [draft, setDraft] = useState<Draft>(() => draftOf(payload.settings));
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Typed values restart from the saved ones only when the saved numbers change, not on every refresh.
  const savedKey = JSON.stringify(payload.settings);
  useEffect(() => setDraft(draftOf(JSON.parse(savedKey) as DiskSettings)), [savedKey]);

  const changes: Partial<DiskSettings> = {};
  let valid = true;
  for (const key of FIELDS) {
    const text = draft[key].trim();
    if (!/^\d{1,5}$/.test(text)) valid = false;
    else if (Number(text) !== payload.settings[key]) changes[key] = Number(text);
  }
  const dirty = !valid || Object.keys(changes).length > 0;
  const busy = cleaning || payload.running;

  const save = () => {
    if (!valid || !dirty) return;
    setSaving(true);
    setError(null);
    requestJson<DiskPayload>(DISK_ROUTE, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(changes) })
      .then((next) => {
        setSettingsRouteData(DISK_ROUTE, next);
        toast.success(t("storage.tidy.saved"));
      })
      .catch((failure: unknown) => {
        const refused = failure instanceof ApiError && failure.code === "invalid_disk_settings" ? FIELDS.find((key) => failure.message.startsWith(key)) : undefined;
        setError(refused ? t("storage.tidy.notAllowed", { label: t(`storage.tidy.${refused}`) }) : failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => setSaving(false));
  };

  const cleanNow = () => {
    setCleaning(true);
    setError(null);
    requestJson<DiskPayload>(DISK_ROUTE, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "clean" }) })
      .then((next) => {
        setSettingsRouteData(DISK_ROUTE, { ...next, freedBytes: undefined });
        invalidateSettingsRoutes(STORAGE_ROUTE);
        toast.success(next.freedBytes ? t("storage.freed", { size: formatBytes(next.freedBytes) }) : t("storage.tidy.nothing"));
      })
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setCleaning(false));
  };

  const field = (key: keyof DiskSettings) => (
    <div key={key} className="storage-field">
      <label htmlFor={`${uid}-${key}`}>{t(`storage.tidy.${key}`)}</label>
      <span>
        <input
          id={`${uid}-${key}`}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={draft[key]}
          disabled={!payload.canEdit || saving}
          aria-invalid={!/^\d{1,5}$/.test(draft[key].trim())}
          onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))}
          onKeyDown={(event) => { if (event.key === "Enter") save(); }}
          style={{ ...nativeInputStyle, width: 72, boxSizing: "border-box" }}
        />
        {t(`storage.tidy.${key}.unit`)}
      </span>
    </div>
  );

  return (
    <Drawer
      open
      title={t("storage.tidy.title")}
      onClose={onClose}
      dirty={dirty}
      footer={payload.canEdit ? (
        <button type="button" className="ui-focus-ring" onClick={save} disabled={saving || !dirty || !valid} aria-busy={saving} style={{ ...primaryButtonStyle, opacity: saving || !dirty || !valid ? 0.6 : 1 }}>
          {saving ? <Loader2 size={13} className="icon-spin" aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
          {t("storage.tidy.save")}
        </button>
      ) : undefined}
    >
      <p className="storage-note">{t("storage.tidy.never")}</p>
      {MAIN_FIELDS.map(field)}
      <details className="storage-details">
        <summary>{t("storage.tidy.more")}</summary>
        <div className="storage-fields">{MORE_FIELDS.map(field)}</div>
      </details>
      <ErrorNote message={error} />
      <div className="storage-actions" data-flush>
        {payload.canEdit && (
          <button type="button" className="ui-focus-ring" onClick={cleanNow} disabled={busy} aria-busy={busy} style={{ ...smallButtonStyle, opacity: busy ? 0.6 : 1 }}>
            {busy ? <Loader2 size={13} className="icon-spin" aria-hidden="true" /> : <Trash2 size={13} aria-hidden="true" />}
            {t("storage.tidy.now")}
          </button>
        )}
        <span className="storage-hint" role="status">
          {payload.lastRun && t("storage.tidy.last", { when: whenText(payload.lastRun.finishedAt, locale, now) })}
        </span>
      </div>
    </Drawer>
  );
}

export function TidyLine({ now }: { now: number }) {
  const { t, locale } = useI18n();
  const { data } = useSettingsRoute<DiskPayload>(DISK_ROUTE);
  const [open, setOpen] = useState(false);
  if (!data) return null;
  const { settings, lastRun } = data;
  const rules = [
    settings.downloadsIdleDays > 0 ? t("storage.tidy.rule.downloads", { days: settings.downloadsIdleDays }) : null,
    settings.buildIdleDays > 0 ? t("storage.tidy.rule.build", { days: settings.buildIdleDays }) : null,
    t("storage.tidy.rule.scratch", { days: settings.scratchIdleDays }),
  ].filter((rule): rule is string => rule !== null);

  return (
    <div className="storage-tidy">
      <Sparkles size={18} aria-hidden="true" />
      <p>
        <b>{t("storage.tidy.lead")}</b> {rules.join(" ")}{" "}
        {lastRun && (lastRun.freedBytes > 0
          ? t("storage.tidy.lastFreed", { when: whenText(lastRun.finishedAt, locale, now), size: formatBytes(lastRun.freedBytes) })
          : t("storage.tidy.last", { when: whenText(lastRun.finishedAt, locale, now) }))}
      </p>
      <button type="button" className="ui-focus-ring" onClick={() => setOpen(true)} style={smallButtonStyle}>{t("storage.tidy.change")}</button>
      {open && <TidySettings payload={data} now={now} onClose={() => setOpen(false)} />}
    </div>
  );
}
