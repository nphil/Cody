"use client";

import { useCallback, useEffect, useState } from "react";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import type { ActivityDisplayMode } from "@/lib/types";

/** How this browser shows a transcript: tool activity and reasoning blocks (AppShell and the embedded chat). */
export function useChatDisplayPrefs(): {
  activityDisplayMode: ActivityDisplayMode;
  thinkingDefaultExpanded: boolean;
  setActivityDisplayMode: (mode: ActivityDisplayMode) => void;
  setThinkingDefaultExpanded: (expanded: boolean) => void;
} {
  const [activityDisplayMode, setMode] = useState<ActivityDisplayMode>("compact");
  const [thinkingDefaultExpanded, setExpanded] = useState(false);
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEYS.activityDisplayMode);
      if (stored === "compact" || stored === "full" || stored === "hidden") setMode(stored);
      else setMode(window.localStorage.getItem(STORAGE_KEYS.toolCallsCollapsed) === "false" ? "full" : "compact");
      setExpanded(window.localStorage.getItem(STORAGE_KEYS.thinkingExpanded) === "true");
    } catch {
      // Keep the compact default when storage is unavailable.
    }
  }, []);
  const setActivityDisplayMode = useCallback((mode: ActivityDisplayMode) => {
    setMode(mode);
    try {
      window.localStorage.setItem(STORAGE_KEYS.activityDisplayMode, mode);
      window.localStorage.setItem(STORAGE_KEYS.toolCallsCollapsed, String(mode !== "full"));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const setThinkingDefaultExpanded = useCallback((expanded: boolean) => {
    setExpanded(expanded);
    try {
      window.localStorage.setItem(STORAGE_KEYS.thinkingExpanded, String(expanded));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  return { activityDisplayMode, thinkingDefaultExpanded, setActivityDisplayMode, setThinkingDefaultExpanded };
}
