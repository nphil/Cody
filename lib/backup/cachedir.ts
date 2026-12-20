import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The standard cache-directory tag (https://bford.info/cachedir/): a file named
 * `CACHEDIR.TAG` whose first line is this signature marks the whole directory as
 * disposable. tar (`--exclude-caches`), restic, borg, rsync filters and most
 * backup tools skip such a directory, so Cody's scratch and cache folders never
 * end up in a backup without anyone having to list them.
 */
export const CACHEDIR_TAG_NAME = "CACHEDIR.TAG";
export const CACHEDIR_TAG_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";

const CACHEDIR_TAG_BODY = `${CACHEDIR_TAG_SIGNATURE}\n# This directory holds rebuildable or throwaway data made by Cody.\n# It is safe to leave out of a backup. See https://bford.info/cachedir/\n`;

/**
 * Put the tag in `dir`, if it is not there yet. Idempotent and cheap (one failed
 * exclusive create when the tag exists), and it never throws: a folder that cannot
 * be tagged must not stop a chat from starting. Does nothing for a directory that
 * does not exist; the caller tags it where it makes it.
 */
export function tagCacheDir(dir: string): boolean {
  try {
    fs.writeFileSync(path.join(dir, CACHEDIR_TAG_NAME), CACHEDIR_TAG_BODY, { flag: "wx", mode: 0o644 });
    return true;
  } catch {
    return false;
  }
}
