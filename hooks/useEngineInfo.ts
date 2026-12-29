"use client";

import { useEffect, useState } from "react";
import { loadEngineInfo } from "@/lib/engine-capabilities";
import { ALL_CAPABILITIES, normalizeCapabilities, type ActiveEngineInfo, type EngineCapabilities } from "@/components/SettingsTabs";

/**
 * What the active engine can serve, and who it is, for a page that shows a chat
 * (AppShell and the embedded chat). Everything defaults to enabled: a server
 * that does not report capabilities, or cannot be reached, keeps the full UI,
 * and gating only bites on an explicit false.
 */
export function useEngineInfo(): { capabilities: EngineCapabilities; activeEngine: ActiveEngineInfo | null; capabilitiesLoaded: boolean } {
  const [capabilities, setCapabilities] = useState<EngineCapabilities>(ALL_CAPABILITIES);
  const [activeEngine, setActiveEngine] = useState<ActiveEngineInfo | null>(null);
  const [capabilitiesLoaded, setCapabilitiesLoaded] = useState(false);
  useEffect(() => {
    let cancelled = false;
    // One memoized /api/info read for the whole page (lib/engine-capabilities).
    void loadEngineInfo().then(({ capabilities: flags, engine }) => {
      if (cancelled) return;
      setCapabilities(normalizeCapabilities(flags));
      if (engine) setActiveEngine(engine);
      setCapabilitiesLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return { capabilities, activeEngine, capabilitiesLoaded };
}
