"use client";

import { useEffect, useState } from "react";
import { DatabaseBackup, X } from "lucide-react";
import { useSnapshotHealth, type SnapshotHealthPayload } from "@/hooks/useSnapshotHealth";
import { useI18n } from "@/lib/i18n";
import { STORAGE_KEYS } from "@/lib/storage-keys";

type Condition = "hidden" | "unreadable" | "stale";

/** What, if anything, is wrong. Only an administrator is told: it is the server's backup, not a chat's problem. */
function conditionOf(health: SnapshotHealthPayload | null): Condition | null {
  if (!health || !health.admin) return null;
  if (!health.visible) return "hidden";
  if (!health.readable) return "unreadable";
  return health.stale ? "stale" : null;
}

function readDismissed(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEYS.snapshotBannerDismissed);
  } catch {
    return null;
  }
}

/**
 * One quiet strip under the top bar when the server's snapshots are missing, unreadable or old (administrators only).
 * Dismissing hides that condition until it clears and comes back; the age in the text keeps counting on its own.
 */
export function SnapshotBanner({ onOpenDetails }: { onOpenDetails: () => void }) {
  const { t } = useI18n();
  const health = useSnapshotHealth();
  const condition = conditionOf(health);
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => setDismissed(readDismissed()), []);
  useEffect(() => {
    // A condition that cleared is forgotten, so its return shows the banner again.
    if (health && condition === null && readDismissed() !== null) {
      try {
        localStorage.removeItem(STORAGE_KEYS.snapshotBannerDismissed);
      } catch {
        // Storage unavailable: the banner just stays dismissable per page load.
      }
      setDismissed(null);
    }
  }, [health, condition]);

  if (!health || condition === null || dismissed === condition) return null;

  let message: string;
  if (condition === "hidden") message = t("snapshots.banner.hidden");
  else if (condition === "unreadable") message = t("snapshots.banner.unreadable");
  else {
    const minutes = Math.max(1, Math.round((health.ageMs ?? 0) / 60_000));
    const age = minutes < 90 ? t("snapshots.age.minutes", { count: minutes })
      : minutes < 48 * 60 ? t("snapshots.age.hours", { count: Math.round(minutes / 60) })
        : t("snapshots.age.days", { count: Math.round(minutes / 1440) });
    message = t("snapshots.banner.stale", { age });
  }

  const dismiss = () => {
    setDismissed(condition);
    try {
      localStorage.setItem(STORAGE_KEYS.snapshotBannerDismissed, condition);
    } catch {
      // Storage unavailable: dismissed for this page load only.
    }
  };

  return (
    <div
      role="status"
      data-testid="snapshot-banner"
      style={{
        flexShrink: 0, display: "flex", alignItems: "center", gap: 8, padding: "4px 12px",
        fontSize: 12, lineHeight: 1.4, color: "var(--text-muted)",
        background: "color-mix(in srgb, var(--status-warning) 7%, var(--bg))",
        borderBottom: "1px solid color-mix(in srgb, var(--status-warning) 30%, var(--border))",
      }}
    >
      <DatabaseBackup size={14} aria-hidden="true" style={{ color: "var(--status-warning)", flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{message}</span>
      <button type="button" className="ui-focus-ring" onClick={onOpenDetails} style={{ flexShrink: 0, background: "none", border: "none", padding: "2px 4px", color: "var(--accent)", cursor: "pointer", fontSize: 12 }}>
        {t("snapshots.banner.details")}
      </button>
      <button type="button" className="ui-focus-ring" onClick={dismiss} aria-label={t("snapshots.banner.dismiss")} title={t("snapshots.banner.dismiss")} style={{ flexShrink: 0, display: "inline-flex", background: "none", border: "none", padding: 4, color: "var(--text-dim)", cursor: "pointer", borderRadius: "var(--radius-control)" }}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
