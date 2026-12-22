"use client";

/**
 * Settings › Storage: what fills this server's disk and what can go. The meter
 * stays on top; below it one job per tab: Free up (what can go now), Projects
 * (what each one takes) and Machines (the workers' disks).
 *
 * The overview names every person's project folders, so only an administrator
 * (or anyone on an install without accounts) gets it; other people see the
 * meter, from `/api/disk`.
 */
import { useSettingsRoute } from "@/hooks/useSettingsData";
import type { DiskPayload } from "@/lib/disk/types";
import type { StorageOverview } from "@/lib/disk/storage-types";
import { useI18n } from "@/lib/i18n";
import { toast } from "@/components/ui/toast";
import { useState } from "react";
import { ErrorNote } from "../account-controls";
import { LoadingLine } from "../EngineRoster";
import { SegmentedControl } from "../SegmentedControl";
import type { SearchEntry } from "../search-index";
import { useSettingsShell } from "../shell-context";
import { FreeUpTab } from "../storage/FreeUpTab";
import { MachinesTab } from "../storage/MachinesTab";
import { ProjectsTab } from "../storage/ProjectsTab";
import { FreeLine, StorageHeader } from "../storage/StorageHeader";
import { DISK_ROUTE, useStorage } from "../storage/useStorage";

const TABS = ["free", "projects", "machines"] as const;
type StorageTab = (typeof TABS)[number];

export const SEARCH_ENTRIES: readonly SearchEntry[] = [
  { id: "storage-free", tab: "storage", label: "Free up space", description: "Everything that can be cleared safely, with one button, and your big folders nobody touched for a month.", keywords: ["disk", "space", "full", "clean", "cleanup", "clear", "cache", "downloads", "build output", "node_modules", "target", "janitor", "scratch", "archive", "hard drive", "delete"], breadcrumb: ["Storage", "Free up"], scope: "Cody only", action: "jump" },
  { id: "storage-projects", tab: "storage", sub: "projects", label: "Space by project", description: "How much each project takes, what is inside it, and the biggest chats.", keywords: ["disk", "size", "biggest folders", "projects", "chats", "usage"], breadcrumb: ["Storage", "Projects"], scope: "Cody only", action: "jump" },
  { id: "storage-machines", tab: "storage", sub: "machines", label: "Build machines' disks", description: "Free space on the workers and what finished builds left there.", keywords: ["worker", "proxmox", "unraid", "disk", "leftovers", "build"], breadcrumb: ["Storage", "Machines"], scope: "Cody only", action: "jump" },
];

export function StorageView({ tab, onTab, initial }: { tab: StorageTab; onTab: (tab: StorageTab) => void; initial?: StorageOverview }) {
  const { t } = useI18n();
  const storage = useStorage(true, initial);
  const [starting, setStarting] = useState(false);
  const { overview } = storage;

  const scan = () => {
    setStarting(true);
    storage.scan()
      .catch((failure: unknown) => toast.error(t("storage.scanFailed"), failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setStarting(false));
  };

  return (
    <>
      <StorageHeader overview={overview} now={storage.now} busy={starting} onScan={scan} />
      <SegmentedControl label={t("storage.tabs.aria")} value={tab} options={TABS.map((id) => ({ id, label: t(`storage.tab.${id}`) }))} onChange={(id) => onTab(TABS.find((entry) => entry === id) ?? "free")} fullWidth />
      <div role="tabpanel" id={`settings-subpanel-${tab}`} aria-labelledby={`settings-subtab-${tab}`} className="storage-panel">
        {tab === "machines" ? <MachinesTab /> : (
          <>
            <ErrorNote message={overview ? null : storage.error} />
            {!overview && storage.loading && <LoadingLine label={t("storage.loading")} />}
            {overview?.unavailable && <p className="storage-empty">{t("storage.unavailable")}</p>}
            {overview && !overview.unavailable && overview.measuredAt === null && <p className="storage-empty">{t(overview.scan.running ? "storage.firstRunning" : "storage.never")}</p>}
            {overview && overview.measuredAt !== null && (tab === "projects" ? <ProjectsTab overview={overview} storage={storage} /> : <FreeUpTab overview={overview} storage={storage} />)}
          </>
        )}
      </div>
    </>
  );
}

export function StoragePanel() {
  const { sub, callbacks } = useSettingsShell();
  const { t } = useI18n();
  const { data: disk, error } = useSettingsRoute<DiskPayload>(DISK_ROUTE);
  const area = disk?.areas.find((entry) => entry.id === "data") ?? disk?.areas[0] ?? null;

  return (
    <div className="storage-hub">
      {disk?.canEdit
        ? <StorageView tab={TABS.find((entry) => entry === sub) ?? "free"} onTab={(tab) => callbacks.selectSection("storage", tab)} />
        : (
          <>
            {!disk && !error && <LoadingLine label={t("storage.loading")} />}
            <ErrorNote message={disk ? null : error} />
            {area && <FreeLine disk={area} />}
            {disk && <p className="storage-empty">{t("storage.adminOnly")}</p>}
          </>
        )}
    </div>
  );
}
