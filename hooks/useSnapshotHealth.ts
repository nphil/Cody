"use client";

import { useCallback, useEffect, useState } from "react";
import { usePageWake } from "@/hooks/usePageWake";
import type { SnapshotHealth } from "@/lib/snapshots";

export type SnapshotHealthPayload = SnapshotHealth & { admin: boolean };

/** Snapshots change hourly, so a look every ten minutes (and on page wake) is plenty. */
export const SNAPSHOT_HEALTH_INTERVAL_MS = 10 * 60_000;

/**
 * Snapshot health (`GET /api/snapshots`): once on mount, every ten minutes while the page is visible, and when the page
 * wakes. A failed read leaves the previous answer: a flaky network must not look like "snapshots are stale".
 * `enabled: false` makes it inert.
 */
export function useSnapshotHealth(enabled = true): SnapshotHealthPayload | null {
  const [health, setHealth] = useState<SnapshotHealthPayload | null>(null);

  const read = useCallback(async () => {
    try {
      const response = await fetch("/api/snapshots", { cache: "no-store" });
      if (response.ok) setHealth(await response.json() as SnapshotHealthPayload);
    } catch {
      // Keep what we had.
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void read();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void read();
    }, SNAPSHOT_HEALTH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enabled, read]);

  usePageWake(() => { void read(); }, enabled);

  return health;
}
