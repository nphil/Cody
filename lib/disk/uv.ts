import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findExecutable, lowPriorityCommand } from "./walk";

/**
 * uv manages its own cache: `uv cache clean` and `uv cache prune` wait for
 * every running uv process that reads it (its lock), which deleting the files
 * from outside would not.
 */

const UV_TIMEOUT_MS = 10 * 60_000;
/** uv gives up waiting for the cache lock after this; the cache is in use. */
const UV_LOCK_TIMEOUT_SECONDS = "60";

export function findUv(home: string = os.homedir()): string | null {
  const found = findExecutable("uv");
  if (found) return found;
  for (const candidate of [path.join(home, ".local/bin/uv"), path.join(home, ".cargo/bin/uv")]) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not installed there.
    }
  }
  return null;
}

export interface UvResult {
  ok: boolean;
  output: string;
}

/** `uv cache <verb>` on one cache folder, at low priority. Never throws. */
export function uvCache(binary: string, verb: "clean" | "prune", cacheDir: string): Promise<UvResult> {
  const command = lowPriorityCommand(binary, ["cache", verb, "--cache-dir", cacheDir]);
  const { promise, resolve } = Promise.withResolvers<UvResult>();
  execFile(
    command.command,
    command.args,
    { timeout: UV_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, encoding: "utf8", env: { ...process.env, UV_LOCK_TIMEOUT: UV_LOCK_TIMEOUT_SECONDS } },
    (error, stdout, stderr) => resolve({ ok: !error, output: `${stdout}\n${stderr}` }),
  );
  return promise;
}
