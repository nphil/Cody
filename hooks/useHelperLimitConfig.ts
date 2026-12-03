"use client";

import { useEffect } from "react";
import { refreshSettingsRoutes, useSettingsRoute } from "./useSettingsData";
import { SETTINGS_ROUTE, type NativeSettings } from "./useConfigWriter";

/** How old the cached config may get before a watching chip re-reads it, and how often it checks. */
export const HELPER_CONFIG_REFRESH_MS = 60_000;

/**
 * Keeps the helper-limit config fresh while a chip is on screen. The route cache
 * only re-reads on a mount or an invalidation, and a chat's roster never empties
 * (finished helpers stay listed), so a page left open on a phone read the file
 * ONCE: a read that failed in a dropped connection, or landed while the file was
 * being rewritten, then showed every chip at the model's full window ("93k/1000k",
 * no yellow) until the page was reloaded. Re-checks when the tab comes back or the
 * network returns, and (with `poll`, while a helper runs) once a minute while
 * visible; a re-check only fetches when the cached read is older than the interval
 * or failed. Returns the stop function.
 */
export function watchHelperLimitConfig(
  doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">,
  win: Pick<Window, "addEventListener" | "removeEventListener">,
  poll: boolean,
): () => void {
  const check = () => {
    if (doc.visibilityState === "visible") refreshSettingsRoutes([SETTINGS_ROUTE], HELPER_CONFIG_REFRESH_MS);
  };
  const timer = poll ? setInterval(check, HELPER_CONFIG_REFRESH_MS) : undefined;
  doc.addEventListener("visibilitychange", check);
  win.addEventListener("online", check);
  win.addEventListener("focus", check);
  return () => {
    if (timer !== undefined) clearInterval(timer);
    doc.removeEventListener("visibilitychange", check);
    win.removeEventListener("online", check);
    win.removeEventListener("focus", check);
  };
}

/**
 * The slice of omp's config.yml that decides how big a helper's history may
 * grow (task.agentCompactionThresholdOverrides, compaction.threshold*), read
 * through the same cached /api/omp-settings route the Settings cards use, so
 * many chips cost one fetch. Null until it is read, or when the engine has no
 * config to read (the chip then simply shows the model's full window).
 * It re-reads when the tab returns or the network comes back, and every minute
 * while `running` (see {@link watchHelperLimitConfig}).
 */
export function useHelperLimitConfig(enabled = true, running = false): Pick<NativeSettings, "task" | "compaction"> | null {
  const route = useSettingsRoute<{ settings?: NativeSettings }>(SETTINGS_ROUTE, { enabled });
  useEffect(() => (enabled ? watchHelperLimitConfig(document, window, running) : undefined), [enabled, running]);
  return route.data?.settings ?? null;
}
