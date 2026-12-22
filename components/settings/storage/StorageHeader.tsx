"use client";

/** The part of Settings › Storage that stays above the tabs: how much is free, and what the rest is. */
import { HardDrive, Loader2, RefreshCw } from "lucide-react";
import { formatBytes } from "@/lib/format-bytes";
import type { DiskArea } from "@/lib/disk/types";
import type { StorageOverview, StoragePartId } from "@/lib/disk/storage-types";
import { useI18n } from "@/lib/i18n";
import { smallButtonStyle } from "../account-controls";
import { Dot, PartsBar, whenText } from "./parts";

export const PART_COLORS: Readonly<Record<StoragePartId, string>> = {
  projects: "var(--status-renamed)",
  downloads: "var(--status-modified)",
  build: "var(--status-success)",
  programs: "var(--text-dim)",
  chats: "var(--accent)",
  cody: "color-mix(in srgb, var(--accent) 50%, var(--text-dim))",
  other: "color-mix(in srgb, var(--text-dim) 55%, var(--bg-panel))",
};

/** A smaller part would be a sliver nobody can see and a row nobody needs. */
const MIN_PART_BYTES = 50 * 1024 ** 2;

const LEVEL_COLORS: Readonly<Record<DiskArea["level"], string>> = { ok: "var(--text-muted)", low: "var(--status-warning)", critical: "var(--status-error)" };

/** Free space in the size people read it in: "16 GB free", and how close to full it is. */
export function FreeLine({ disk }: { disk: DiskArea }) {
  const { t } = useI18n();
  return (
    <div className="storage-free">
      <strong>{t("storage.free", { size: formatBytes(disk.availableBytes) })}</strong>
      <span>{t("storage.used", { used: formatBytes(disk.usedBytes), total: formatBytes(disk.totalBytes) })}</span>
      {disk.level !== "ok" && <em style={{ color: LEVEL_COLORS[disk.level] }}>{t(`storage.level.${disk.level}`)}</em>}
    </div>
  );
}

export function StorageHeader({ overview, now, busy, onScan }: { overview: StorageOverview | null; now: number; busy: boolean; onScan: () => void }) {
  const { t, locale } = useI18n();
  const disk = overview?.disk ?? null;
  const scanning = overview?.scan.running === true || busy;
  const parts = (overview?.parts ?? []).filter((part) => part.bytes >= MIN_PART_BYTES).map((part) => ({ id: part.id, value: part.bytes, color: PART_COLORS[part.id] }));
  const measured = overview?.measuredAt ?? null;
  const files = overview?.scan.running ? overview.scan.entries.toLocaleString(locale) : null;

  return (
    <div className="storage-header">
      <div className="storage-title">
        <h3><HardDrive size={15} aria-hidden="true" /> {t("storage.title")}</h3>
        {overview && !overview.unavailable && (
          <button type="button" className="ui-focus-ring" onClick={onScan} disabled={scanning} aria-busy={scanning} style={{ ...smallButtonStyle, color: "var(--text-muted)", opacity: scanning ? 0.8 : 1 }}>
            {scanning ? <Loader2 size={13} className="icon-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
            <span role="status">
              {scanning
                ? files ? t("storage.measuring", { files }) : t("storage.measuringStart")
                : measured ? t("storage.measured", { when: whenText(measured, locale, now) }) : t("storage.measure")}
            </span>
          </button>
        )}
      </div>
      {disk && <FreeLine disk={disk} />}
      {disk && parts.length > 0 && (
        <>
          <PartsBar
            parts={parts}
            total={disk.totalBytes}
            label={parts.map((part) => `${t(`storage.part.${part.id}`)} ${formatBytes(part.value)}`).join(", ")}
          />
          <ul className="storage-legend">
            {parts.map((part) => (
              <li key={part.id}>
                <Dot color={part.color} />
                <span>{t(`storage.part.${part.id}`)}</span>
                <b>{formatBytes(part.value)}</b>
              </li>
            ))}
          </ul>
        </>
      )}
      {overview && !overview.complete && measured !== null && <p className="storage-note">{t("storage.partial")}</p>}
    </div>
  );
}
