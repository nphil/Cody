"use client";

/**
 * Settings › System: the Cody card (app update) over `EngineRoster` (every
 * engine, every engine action, the Danger zone). `SystemUpdates` owns the
 * `settings-panel-system` tabpanel root, so the registry marks this section
 * `ownsTabpanel`.
 *
 * Search: `SEARCH_ENTRIES` are the static cards this hub renders;
 * `useSystemSearchEntries` derives one `engine-<id>` row per engine from the
 * cached roster for the dialog-wide search's dynamic sources.
 */
import { useMemo } from "react";
import { useSettingsRoute } from "@/hooks/useSettingsData";
import { ENGINES_ROUTE, type EnginesPayload } from "../EngineRoster";
import type { SearchEntry } from "../search-index";
import { useSettingsShell } from "../shell-context";
import { SystemUpdates } from "../SystemUpdates";

export const SYSTEM_PANEL_ID = "system";

const TRAIL: readonly string[] = ["Cody", "System"];

export const SEARCH_ENTRIES: readonly SearchEntry[] = [
  { id: "cody-application", tab: "system", label: "Cody application", description: "This instance's version and how it updates.", keywords: ["version", "update", "docker", "image", "upgrade"], breadcrumb: TRAIL, action: "jump" },
  { id: "machines", tab: "system", label: "Machines", description: "Choose which machines show CPU and memory meters in the top bar.", keywords: ["cpu", "memory", "ram", "ssh", "server", "monitor", "top bar", "meter", "proxmox", "unraid", "runner"], breadcrumb: TRAIL, scope: "Cody only", action: "jump" },
  { id: "add-machine", tab: "system", label: "Add a machine", description: "Show another computer's CPU and memory in the top bar, reached over SSH.", keywords: ["ssh", "remote", "host", "address", "computer", "server"], breadcrumb: TRAIL, scope: "Cody only", action: "jump" },
  { id: "disk", tab: "system", label: "Disk space", description: "How full the server's disks are, what is using the space (biggest folders, what is safe to clear), and cleaning up idle scratch.", keywords: ["storage", "tmp", "temp", "scratch", "clean", "cleanup", "janitor", "full", "quota", "free space", "snapshots", "checkpoints", "undo", "biggest folders", "node_modules", "target", "cargo", "cache", "build output", "delete", "data folder"], breadcrumb: TRAIL, scope: "Cody only", action: "jump" },
  { id: "backups", tab: "system", label: "Backups & undo", description: "Whether the server's hourly disk snapshots are there and fresh, and what was recently deleted, with Restore buttons.", keywords: ["snapshot", "snapshots", "zfs", "backup", "restore", "undo", "recently deleted", "trash", "recycle bin", "earlier versions", "previous versions", "recover"], breadcrumb: TRAIL, scope: "Cody only", action: "jump" },
  { id: "services", tab: "system", label: "Background services", description: "Dev servers and watchers the agent started, which keep running after a chat ends; stop them here.", keywords: ["service", "process", "daemon", "dev server", "watcher", "background", "stop", "kill", "ps", "running"], breadcrumb: TRAIL, scope: "Cody only", action: "jump" },
  { id: "engine-database", tab: "system", label: "Engine database", description: "Health of the engine's own database (saved logins, settings, cached usage): last check, automatic repair, check or repair now.", keywords: ["database", "agent.db", "sqlite", "corrupt", "damaged", "repair", "integrity", "usage", "stale", "backup"], breadcrumb: TRAIL, scope: "Cody only", action: "jump" },
  { id: "agent-engines", tab: "system", label: "Agent engines", description: "Install, switch, update, revert or reinstall the coding agents this server can run.", keywords: ["install", "switch", "update", "revert", "reinstall", "changelog", "engine", "active"], breadcrumb: TRAIL, action: "jump" },
  { id: "engine-danger-zone", tab: "system", label: "Restart all sessions", description: "Restart every agent session, or uninstall an engine Cody installed.", keywords: ["uninstall", "remove", "restart", "danger"], breadcrumb: [...TRAIL, "Danger zone"], action: "jump" },
];

/** One search row per engine in the cached roster (`engine-<id>`), so
 * "codex" finds its row under System › Agent engines. */
export function useSystemSearchEntries(): SearchEntry[] {
  const roster = useSettingsRoute<EnginesPayload>(ENGINES_ROUTE);
  return useMemo(() => (roster.data?.engines ?? []).map((engine) => ({
    id: `engine-${engine.id}`,
    tab: "system" as const,
    label: engine.name,
    description: `${engine.installed ? (engine.version ? `v${engine.version}` : "Installed") : "Not installed"} · ${engine.tagline}`,
    keywords: [engine.id, engine.shortName, engine.binaryName],
    breadcrumb: [...TRAIL, "Agent engines"],
    action: "jump" as const,
  })), [roster.data]);
}

export function SystemPanel() {
  const { capabilities, callbacks } = useSettingsShell();
  return <SystemUpdates capabilities={capabilities} onOmpUpdateAvailabilityChange={callbacks.onOmpUpdateAvailabilityChange} />;
}
