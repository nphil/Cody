"use client";

/**
 * Settings › System › Backups & undo: are the server's disk snapshots there and fresh (`GET /api/snapshots`), and the
 * things Cody moved aside instead of deleting ("Recently deleted", `GET/POST /api/trash`) with a Restore button each.
 * Older versions of a single file are in the file explorer ("Earlier versions"). English-only, like the rest of the
 * settings dialog. Types come from lib/snapshots (types only: the module itself reads the file system).
 */
import { DatabaseBackup, Loader2, RotateCcw } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { toast } from "@/components/ui/toast";
import { useSettingsRoute } from "@/hooks/useSettingsData";
import { formatBytes } from "@/lib/format-bytes";
import { formatRelativeTime } from "@/lib/format";
import type { SnapshotHealth } from "@/lib/snapshots";
import { ApiError, ErrorNote, requestJson, smallButtonStyle } from "./account-controls";
import { cardStyle, cardTitleStyle, dimLineStyle, LoadingLine, mutedLineStyle } from "./EngineRoster";
import { SettingsHighlightContext } from "./primitives";

export const SNAPSHOTS_ROUTE = "/api/snapshots";
export const TRASH_ROUTE = "/api/trash";

const RING_STYLE = { boxShadow: "0 0 0 2px var(--accent)", borderColor: "var(--accent)" } as const;

interface TrashItem {
  id: string;
  at: string | number;
  session?: string | null;
  items: Array<{ original: string; files: number; bytes: number }>;
}

/** "3 hours" / "40 minutes", for "newest is … old". */
function spanOf(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

function snapshotLine(health: SnapshotHealth): { text: string; tone: "ok" | "warn" } {
  if (!health.visible) return { text: "Cody can't see any snapshots of this server's disk.", tone: "warn" };
  if (!health.readable) return { text: "Snapshots exist, but Cody can't read inside them yet, so nothing can be restored from here.", tone: "warn" };
  const count = `${health.count} ${health.count === 1 ? "snapshot" : "snapshots"} kept`;
  if (health.stale) return { text: `The newest snapshot is ${spanOf(health.ageMs ?? 0)} old. ${count}.`, tone: "warn" };
  return { text: `The newest snapshot is ${spanOf(health.ageMs ?? 0)} old. ${count}.`, tone: "ok" };
}

function describe(item: TrashItem): string {
  const first = item.items[0]?.original ?? "(unknown)";
  return item.items.length > 1 ? `${first} and ${item.items.length - 1} more` : first;
}

function TrashRow({ item, now, onRestored }: { item: TrashItem; now: number; onRestored: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState(false);
  const bytes = item.items.reduce((sum, entry) => sum + entry.bytes, 0);
  const at = typeof item.at === "number" ? new Date(item.at).toISOString() : item.at;

  const restore = (mode: "in-place" | "alongside") => {
    setBusy(true);
    setError(null);
    void requestJson<{ restored: string[] }>(TRASH_ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: item.id, mode }),
    })
      .then((result) => {
        toast.success("Restored", result.restored[0]);
        onRestored();
      })
      .catch((failure: unknown) => {
        if (failure instanceof ApiError && failure.status === 409) setBlocked(true);
        else setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => setBusy(false));
  };

  return (
    <li style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 220px", minWidth: 0 }}>
          <div style={{ fontSize: 12, fontFamily: "var(--font-mono)", overflowWrap: "anywhere" }}>{describe(item)}</div>
          <div style={dimLineStyle}>{formatRelativeTime(at, "en", now) ?? "earlier"} · {formatBytes(bytes)}</div>
        </div>
        <button
          type="button"
          className="ui-focus-ring"
          disabled={busy}
          aria-busy={busy}
          onClick={() => restore(blocked ? "alongside" : "in-place")}
          style={{ ...smallButtonStyle, opacity: busy ? 0.6 : 1 }}
        >
          {busy ? <Loader2 size={13} className="icon-spin" aria-hidden="true" /> : <RotateCcw size={13} aria-hidden="true" />}
          {blocked ? "Restore next to it" : "Restore"}
        </button>
      </div>
      {blocked && <div style={dimLineStyle}>Something is already at that place, so it is restored next to it.</div>}
      <ErrorNote message={error} />
    </li>
  );
}

export function BackupsSection() {
  const snapshots = useSettingsRoute<SnapshotHealth & { admin: boolean }>(SNAPSHOTS_ROUTE);
  const trash = useSettingsRoute<{ items: TrashItem[] }>(TRASH_ROUTE);

  const highlightId = useContext(SettingsHighlightContext);
  const cardRef = useRef<HTMLElement | null>(null);
  const highlighted = highlightId === "backups";
  useEffect(() => {
    if (highlighted) cardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [highlighted]);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [snapshots.data, trash.data]);

  // The card only exists on a server that has both routes.
  if (snapshots.unsupported && trash.unsupported) return null;
  // Restoring and Recently deleted are administrator tools.
  if (snapshots.data && !snapshots.data.admin) return null;

  const health = snapshots.data;
  const line = health ? snapshotLine(health) : null;
  const items = trash.data?.items ?? [];

  return (
    <section
      ref={cardRef}
      data-search-id="backups"
      aria-label="Backups and undo"
      style={{ ...cardStyle, minWidth: 0, transition: "box-shadow var(--dur-fast), border-color var(--dur-fast)", ...(highlighted ? RING_STYLE : {}) }}
    >
      <div style={cardTitleStyle}>
        <DatabaseBackup size={13} aria-hidden="true" />
        Backups &amp; undo
      </div>
      <div style={mutedLineStyle}>
        The server&apos;s disk is snapshotted every hour, so a deleted or overwritten file can come back: open a file or folder in the file explorer and choose Earlier versions. Anything Cody removes for you waits here first.
      </div>

      {snapshots.loading && !health && <LoadingLine label="Checking snapshots…" />}
      {snapshots.error && !health && <ErrorNote message={snapshots.error} />}
      {line && (
        <div role="status" style={{ ...mutedLineStyle, display: "flex", gap: 8, alignItems: "baseline", color: line.tone === "warn" ? "var(--status-warning)" : "var(--text-muted)" }}>
          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: "50%", flexShrink: 0, background: line.tone === "warn" ? "var(--status-warning)" : "var(--status-success)" }} />
          <span>{line.text}</span>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 8, borderTop: "1px solid var(--border)" }}>
        <div style={{ fontSize: 12, fontWeight: 600 }}>Recently deleted</div>
        {trash.loading && !trash.data && <LoadingLine label="Reading…" />}
        {trash.error && !trash.data && <ErrorNote message={trash.error} />}
        {trash.data && items.length === 0 && <div style={dimLineStyle}>Nothing waiting. Files Cody removes outside a chat&apos;s own folders show up here.</div>}
        {items.length > 0 && (
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 10 }}>
            {items.map((item) => (
              <TrashRow key={item.id} item={item} now={now} onRestored={() => { void trash.reload(); }} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
