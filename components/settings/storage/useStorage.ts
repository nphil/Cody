"use client";

/**
 * Data and actions of Settings › Storage: the overview from
 * `/api/disk/storage` through the settings route cache, kept current while a
 * measurement or a clean-up runs and when the page wakes up.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { usePageWake } from "@/hooks/usePageWake";
import { invalidateSettingsRoutes, setSettingsRouteData, useSettingsRoute } from "@/hooks/useSettingsData";
import type { FreeRequest, FreeRun, RemoveAnswer, StorageOverview } from "@/lib/disk/storage-types";
import { requestJson } from "../account-controls";

export const STORAGE_ROUTE = "/api/disk/storage";
/** The disk meters and the tidy settings (any signed-in person may read them). */
export const DISK_ROUTE = "/api/disk";
const POLL_MS = 2_000;

function post<T>(body: object): Promise<T> {
  return requestJson<T>(STORAGE_ROUTE, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

export interface StorageData {
  overview: StorageOverview | null;
  loading: boolean;
  error: string | null;
  /** Ticks once a minute: what "2 hours ago" is judged against. */
  now: number;
  reload: () => void;
  scan: () => Promise<void>;
  free: (request: FreeRequest) => Promise<void>;
  previewRemove: (path: string) => Promise<RemoveAnswer>;
  remove: (path: string) => Promise<RemoveAnswer>;
}

export function useStorage(enabled: boolean, initial?: StorageOverview): StorageData {
  const { data, error, loading, reload } = useSettingsRoute<StorageOverview>(STORAGE_ROUTE, { enabled });
  const overview = data ?? initial ?? null;

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [data]);

  const cleaning = overview?.run != null && overview.run.finishedAt === null;
  const active = cleaning || overview?.scan.running === true;
  useEffect(() => {
    if (!enabled || !active) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, active, reload]);
  usePageWake(() => void reload(), enabled);

  // The rail's "16 GB free" and the tidy line read another route: they follow when a clean-up ends.
  const wasCleaning = useRef(false);
  useEffect(() => {
    if (wasCleaning.current && !cleaning) invalidateSettingsRoutes(DISK_ROUTE, { exact: true });
    wasCleaning.current = cleaning;
  }, [cleaning]);

  const scan = useCallback(async () => {
    setSettingsRouteData(STORAGE_ROUTE, await post<StorageOverview>({ action: "scan" }));
  }, []);
  const free = useCallback(async (request: FreeRequest) => {
    await post<FreeRun>({ action: "free", ...request });
    await reload();
  }, [reload]);
  const previewRemove = useCallback((path: string) => post<RemoveAnswer>({ action: "removePreview", path }), []);
  const remove = useCallback(async (path: string) => {
    const answer = await post<RemoveAnswer>({ action: "remove", path });
    invalidateSettingsRoutes(DISK_ROUTE);
    invalidateSettingsRoutes("/api/trash");
    return answer;
  }, []);

  return { overview, loading, error, now, reload: useCallback(() => void reload(), [reload]), scan, free, previewRemove, remove };
}
