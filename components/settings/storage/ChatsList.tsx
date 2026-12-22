"use client";

/** Every chat by size or age, each with Delete: the same delete as the sidebar's (`DELETE /api/sessions/<id>`), never by path. */
import { Loader2, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/ui/field";
import { toast } from "@/components/ui/toast";
import { invalidateSettingsRoutes } from "@/hooks/useSettingsData";
import type { UsageChat, UsageChatsPayload } from "@/lib/disk/usage-types";
import { formatRelativeTime } from "@/lib/format";
import { formatBytes } from "@/lib/format-bytes";
import { useI18n } from "@/lib/i18n";
import { ErrorNote, requestJson, smallButtonStyle } from "../account-controls";
import { dimLineStyle } from "../EngineRoster";

type ChatSort = "size" | "oldest";

export function ChatsList({ now, onChanged }: { now: number; onChanged: () => void }) {
  const { t, tn, locale } = useI18n();
  const [sort, setSort] = useState<ChatSort>("size");
  const [data, setData] = useState<UsageChatsPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<UsageChat | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback((which: ChatSort) => {
    return requestJson<UsageChatsPayload>(`/api/disk/chats?sort=${which}`)
      .then((next) => {
        setData(next);
        setError(null);
      })
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
  }, []);

  useEffect(() => {
    void load(sort);
  }, [load, sort]);

  const remove = () => {
    if (!pending) return;
    setDeleting(true);
    void requestJson(`/api/sessions/${encodeURIComponent(pending.id)}`, { method: "DELETE" })
      .then(() => {
        toast.success(t("storage.chats.deleted"));
        setPending(null);
        invalidateSettingsRoutes("/api/disk", { exact: true });
        onChanged();
        return load(sort);
      })
      .catch((failure: unknown) => toast.error(t("storage.chats.deleteFailed"), failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setDeleting(false));
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        {(["size", "oldest"] as const).map((which) => (
          <button
            key={which}
            type="button"
            className="ui-focus-ring"
            aria-pressed={sort === which}
            onClick={() => setSort(which)}
            style={{ ...smallButtonStyle, ...(sort === which ? { borderColor: "var(--accent)", background: "var(--accent-subtle, transparent)" } : {}) }}
          >
            {t(which === "size" ? "storage.chats.sizeSort" : "storage.chats.oldSort")}
          </button>
        ))}
        {data && <span style={dimLineStyle}>{tn("storage.chats.summary", data.count, { size: formatBytes(data.totalBytes) })}</span>}
      </div>
      {!data && !error && <span style={dimLineStyle}><Loader2 size={12} className="icon-spin" aria-hidden="true" /></span>}
      {data && data.chats.length === 0 && <span style={dimLineStyle}>{t("storage.chats.empty")}</span>}
      {data && data.chats.length > 0 && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 4 }}>
          {data.chats.map((chat) => (
            <li key={chat.id} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12, minWidth: 0 }}>
              <span style={{ flex: "1 1 160px", minWidth: 0, overflowWrap: "anywhere" }}>{chat.title}</span>
              <span style={{ color: "var(--text-muted)" }}>
                {formatBytes(chat.bytes)} · {formatRelativeTime(new Date(chat.modifiedMs).toISOString(), locale, now) ?? "?"}
              </span>
              <button type="button" className="ui-focus-ring" onClick={() => setPending(chat)} style={{ ...smallButtonStyle, color: "var(--status-error)" }}>
                <Trash2 size={12} aria-hidden="true" />
                {t("storage.chats.delete")}
              </button>
            </li>
          ))}
        </ul>
      )}
      <ErrorNote message={error} />
      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => { if (!open && !deleting) setPending(null); }}
        title={t("storage.chats.deleteTitle")}
        description={pending ? t("storage.chats.deleteBody", { title: pending.title, size: formatBytes(pending.bytes) }) : undefined}
        confirmLabel={t("storage.chats.delete")}
        cancelLabel={t("chatWindow.cancel")}
        danger
        busy={deleting}
        onConfirm={remove}
      />
    </div>
  );
}
