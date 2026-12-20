import type { HostToolDefinition } from "../pi-types";
import { formatBytes } from "../format-bytes";
import { formatToolTime, toolTimeZone } from "../tool-time";
import { isRecord } from "../type-guards";
import { getSnapshotHealth, listVersions, restore, RESTORE_MODES, SnapshotError, type RestoreMode } from "./index";

/** The agent's way back from a deleted or overwritten file: one tool, definition here, handler in lib/server-host-tools.ts. */
export const RESTORE_FROM_SNAPSHOT_TOOL: HostToolDefinition = {
  name: "restore_from_snapshot",
  description: "Get back an earlier version of a file or folder from the server's hourly disk snapshots (after a delete or a bad overwrite). Without `snapshot` it lists the versions; with one it restores that version, by default next to the current one as `<name>.restored-<time>`.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute path of the file or folder." },
      snapshot: { type: "string", description: "Snapshot name from the list; omit to list." },
      mode: { type: "string", enum: [...RESTORE_MODES], description: "alongside (default if it exists), replace (current copy goes to Recently deleted), in-place (only if missing)." },
    },
    required: ["path"],
  },
};

export interface SnapshotToolContext {
  sessionId: string;
  cwd: string;
  timeZone?: string;
}

/** Plain text for the model, or a SnapshotError's own words. */
export async function runRestoreFromSnapshot(args: unknown, context: SnapshotToolContext): Promise<{ text: string; isError: boolean }> {
  const input = isRecord(args) ? args : {};
  const target = typeof input.path === "string" ? input.path : "";
  const zone = toolTimeZone(context.timeZone);
  try {
    // Loaded here, not at the top: ./access reaches lib/harness through lib/file-access, and lib/harness loads
    // this module through lib/server-host-tools (a cycle at import time).
    const { snapshotAccessFor } = await import("./access");
    const access = { ...(await snapshotAccessFor(false, [context.cwd])), session: context.sessionId };
    if (typeof input.snapshot !== "string" || input.snapshot === "") {
      const list = listVersions(target, access);
      if (list.versions.length === 0) {
        const health = getSnapshotHealth();
        const why = !health.visible ? "Cody cannot see any snapshots." : !health.readable ? "Snapshots exist but Cody cannot read inside them yet (a server setting), so nothing can be restored from here." : "No earlier version of it differs from what is there now.";
        return { text: `No earlier versions of ${list.path}. ${why}`, isError: false };
      }
      const lines = list.versions.map((v) => `${v.snapshot}  ${formatToolTime(v.takenAt, zone)}  ${v.kind === "dir" ? `folder, ${v.entries ?? 0} items` : formatBytes(v.size ?? 0)}`);
      return { text: `${list.current ? "Current copy exists." : "Not there now."} Versions of ${list.path}, newest first:\n${lines.join("\n")}`, isError: false };
    }
    const mode = typeof input.mode === "string" ? input.mode as RestoreMode : undefined;
    const result = await restore(target, input.snapshot, mode, access);
    const trashed = result.trashId ? ` The previous copy is in Recently deleted (id ${result.trashId}).` : "";
    return { text: `Restored ${result.snapshot} to ${result.path} (${result.mode}, ${result.files} file${result.files === 1 ? "" : "s"}, ${formatBytes(result.bytes)}).${trashed}`, isError: false };
  } catch (error) {
    if (error instanceof SnapshotError) return { text: error.message, isError: true };
    return { text: `Restore failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
}
