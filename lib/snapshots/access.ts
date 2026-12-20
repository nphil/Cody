import fs from "fs";
import { getAllowedFileRoots, isFilePathAllowed, normalizeSlashes } from "../file-access";
import type { SnapshotAccess } from "./index";

/**
 * Who may bring back what. An administrator (or anyone on an instance with no
 * accounts) may restore anywhere inside a snapshotted disk; everyone else only
 * inside the folders the file explorer lets them open (chat folders, project
 * roots, folders allowed on purpose), plus any `extraRoots` such as the chat's own
 * folder. Paths are compared after symlinks are resolved, like every file route.
 */
export async function snapshotAccessFor(admin: boolean, extraRoots: readonly string[] = []): Promise<SnapshotAccess> {
  if (admin) return {};
  const roots = await getAllowedFileRoots();
  const real = new Set<string>();
  for (const root of [...roots, ...extraRoots.map(normalizeSlashes)]) {
    real.add(root);
    try {
      real.add(fs.realpathSync(root));
    } catch {
      // A root of a removed chat or worktree.
    }
  }
  return { isAllowed: (target) => isFilePathAllowed(target, real) };
}
