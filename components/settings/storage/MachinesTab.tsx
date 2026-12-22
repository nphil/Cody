"use client";

/** Settings › Storage › Machines: the workers' disks and one button each for what finished builds left behind. */
import { Eraser, Loader2, Server } from "lucide-react";
import { useState } from "react";
import { toast } from "@/components/ui/toast";
import { usePageWake } from "@/hooks/usePageWake";
import { useSettingsRoute } from "@/hooks/useSettingsData";
import { formatBytes } from "@/lib/format-bytes";
import { useI18n } from "@/lib/i18n";
import type { WorkerDisk, WorkerDisksPayload } from "@/lib/workers/storage-types";
import { ErrorNote, requestJson, smallButtonStyle } from "../account-controls";
import { LoadingLine } from "../EngineRoster";
import { PartsBar, RowText, Section } from "./parts";

export const WORKER_DISKS_ROUTE = "/api/machines/storage";
/** Below this a clear is not worth a button. */
const WORTH_CLEARING = 100 * 1024 * 1024;

function levelColor(disk: WorkerDisk): string {
  const free = disk.totalBytes ? (disk.availableBytes ?? 0) / disk.totalBytes : 1;
  return free < 0.1 ? "var(--status-error)" : free < 0.2 ? "var(--status-warning)" : "var(--accent)";
}

export function MachinesTab({ initial }: { initial?: WorkerDisksPayload }) {
  const { t, tn } = useI18n();
  const route = useSettingsRoute<WorkerDisksPayload>(WORKER_DISKS_ROUTE, { ttlMs: 60_000 });
  const [clearing, setClearing] = useState<string | null>(null);
  usePageWake(() => void route.reload());
  const machines = (route.data ?? initial)?.machines ?? null;

  const clear = (disk: WorkerDisk) => {
    setClearing(disk.id);
    requestJson<{ freedBytes: number }>(WORKER_DISKS_ROUTE, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: disk.id }) })
      .then((answer) => toast.success(t("storage.freed", { size: formatBytes(answer.freedBytes) })))
      .catch((failure: unknown) => toast.error(t("storage.freeFailed"), failure instanceof Error ? failure.message : String(failure)))
      .finally(() => {
        setClearing(null);
        void route.reload();
      });
  };

  const total = (machines ?? []).reduce((sum, disk) => sum + disk.clearableBytes, 0);
  return (
    <Section title={t("storage.machines.title")} total={total > WORTH_CLEARING ? t("storage.machines.total", { size: formatBytes(total) }) : undefined} intro={t("storage.machines.intro")}>
      <ErrorNote message={route.error} />
      {!machines && !route.error && <LoadingLine label={t("storage.machines.loading")} />}
      {machines && (
        <div className="storage-list">
          {machines.length === 0 && <p className="storage-empty">{t("storage.machines.none")}</p>}
          {machines.map((disk) => {
            const busy = clearing === disk.id || disk.clearing;
            const known = disk.totalBytes !== null && disk.availableBytes !== null;
            const lines = [
              known ? t("storage.machines.free", { free: formatBytes(disk.availableBytes ?? 0), total: formatBytes(disk.totalBytes ?? 0) }) : t("storage.machines.unreachable"),
              disk.systemAvailableBytes !== null ? t("storage.machines.system", { free: formatBytes(disk.systemAvailableBytes) }) : null,
              disk.jobs > 0 ? tn("storage.machines.jobs", disk.jobs) : null,
            ].filter(Boolean).join(" · ");
            return (
              <div key={disk.id} className="storage-row">
                <Server size={18} aria-hidden="true" className="storage-icon" />
                <span className="storage-machine">
                  <RowText title={disk.name} sub={<span title={disk.error}>{lines}</span>} />
                  {known && <PartsBar slim parts={[{ id: "used", value: (disk.totalBytes ?? 0) - (disk.availableBytes ?? 0), color: levelColor(disk) }]} total={disk.totalBytes ?? 0} />}
                </span>
                {disk.clearableBytes > WORTH_CLEARING && (
                  <button type="button" className="ui-focus-ring" onClick={() => clear(disk)} disabled={clearing !== null || busy} aria-busy={busy} style={{ ...smallButtonStyle, opacity: clearing !== null || busy ? 0.6 : 1 }}>
                    {busy ? <Loader2 size={14} className="icon-spin" aria-hidden="true" /> : <Eraser size={14} aria-hidden="true" />}
                    {t("storage.machines.clear", { size: formatBytes(disk.clearableBytes) })}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}
