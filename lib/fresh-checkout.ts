import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { readEnv } from "./env";
import type { EngineSession } from "./harness/types";

/**
 * Brings a project's folder up to date before a new chat starts in it.
 *
 * Agents work in worktrees and push, so nobody pulls the main folder itself. A
 * new chat reads that folder first: on 2026-12-28 one followed rules that were
 * a day old, and 17 of the owner's projects lagged behind their remote.
 *
 * Only a plain fast-forward, and only where nobody can miss anything: the main
 * checkout (never a worktree) on a branch with an upstream, no changed file, no
 * commit of its own, no chat at work in it. Everything else is left as it is,
 * silently; a merge under way or an untracked file in the way makes git itself
 * refuse. The start of the chat never fails on this and waits a few seconds at
 * most: a download that takes longer finishes by itself and serves the next
 * chat. `CODY_FRESH_CHECKOUT=0` turns it off.
 */

const execFileAsync = promisify(execFile);

/** A new chat waits this long for the download ... */
const WAIT_MS = 8_000;
/** ... which ends for good after this. */
const FETCH_TIMEOUT_MS = 120_000;
const LOOK_TIMEOUT_MS = 5_000;
/** A remote that did not answer is left alone this long, so that being offline costs one wait. */
const RETRY_MS = 10 * 60_000;

/** The commits taken over (0: it was up to date), or why the folder was left as it is. */
export type FreshCheckout = { updated: number } | { left: "off" | "not-a-main-checkout" | "no-upstream" | "in-use" | "changed" | "own-commits" | "submodules" | "remote-silent" | "refused" };

declare global {
  /** The live-session registry lib/rpc-manager.ts keeps; read here without importing that module. */
  var __ompSessions: Map<string, EngineSession> | undefined;
  /** The updates under way by the folder a chat asked for; per checkout the download under way, and when the last one failed. */
  var __codyFreshCheckout: { updates: Map<string, Promise<FreshCheckout>>; fetches: Map<string, Promise<boolean>>; failedAt: Map<string, number> } | undefined;
}

function state(): NonNullable<typeof globalThis.__codyFreshCheckout> {
  return (globalThis.__codyFreshCheckout ??= { updates: new Map(), fetches: new Map(), failedAt: new Map() });
}

/** `timeout` 0: never cut short. The project's own hooks do not run: nobody asked for an install or a build. */
async function git(cwd: string, args: string[], timeout: number): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], {
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS_REQUIRE: "never" },
  });
  return stdout.trim();
}

/** Whether a chat is in the middle of a turn, or its background work goes on, in this folder or below it. */
function chatWorksIn(folder: string): boolean {
  for (const session of globalThis.__ompSessions?.values() ?? []) {
    if (!session.cwd || !(session.isRunning() || session.hasLeftJobs?.())) continue;
    let cwd = session.cwd;
    try {
      cwd = realpathSync(cwd);
    } catch {
      // gone from the disk: compare it as it was written
    }
    if (`${cwd}${path.sep}`.startsWith(`${folder}${path.sep}`)) return true;
  }
  return false;
}

/** Download the branch. True once it is here, false when the remote did not answer in time. */
async function fetchBranch(folder: string, remote: string, ref: string, waitMs: number): Promise<boolean> {
  const { fetches, failedAt } = state();
  if (Date.now() - (failedAt.get(folder) ?? -Infinity) < RETRY_MS) return false;
  let running = fetches.get(folder);
  if (!running) {
    running = git(folder, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", remote, ref], FETCH_TIMEOUT_MS)
      .then(() => {
        failedAt.delete(folder);
        return true;
      }, () => {
        failedAt.set(folder, Date.now());
        return false;
      })
      .finally(() => fetches.delete(folder));
    fetches.set(folder, running);
  }
  let timer: NodeJS.Timeout | undefined;
  const patience = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), waitMs);
  });
  try {
    return await Promise.race([running, patience]);
  } finally {
    clearTimeout(timer);
  }
}

async function freshen(cwd: string, waitMs: number): Promise<FreshCheckout> {
  const [folder, gitDir, commonDir] = (await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"], LOOK_TIMEOUT_MS).catch(() => "")).split("\n");
  if (!folder || gitDir !== commonDir) return { left: "not-a-main-checkout" };
  if (chatWorksIn(folder)) return { left: "in-use" };
  // Its submodules would stay behind, and the folder would look changed from then on.
  if (existsSync(path.join(folder, ".gitmodules"))) return { left: "submodules" };

  const status = (await git(folder, ["status", "--porcelain=v2", "--branch", "--untracked-files=no"], LOOK_TIMEOUT_MS)).split("\n");
  const head = status.find((line) => line.startsWith("# branch.head "))?.slice("# branch.head ".length);
  const ahead = status.map((line) => /^# branch\.ab \+(\d+) /.exec(line)?.[1]).find((count) => count !== undefined);
  // No such line: no upstream, or one that was never fetched; detached heads have none either.
  if (!head || ahead === undefined) return { left: "no-upstream" };
  if (status.some((line) => !line.startsWith("#"))) return { left: "changed" };
  if (ahead !== "0") return { left: "own-commits" };

  const [remote, ref] = (await git(folder, ["for-each-ref", "--format=%(upstream:remotename)%09%(upstream:remoteref)", `refs/heads/${head}`], LOOK_TIMEOUT_MS)).split("\t");
  if (!remote || !ref) return { left: "no-upstream" };
  if (!(await fetchBranch(folder, remote, ref, waitMs))) return { left: "remote-silent" };

  const behind = Number(await git(folder, ["rev-list", "--count", "HEAD..@{upstream}"], LOOK_TIMEOUT_MS));
  if (behind === 0) return { updated: 0 };
  // The download took a moment: a chat may have started to work here meanwhile.
  if (chatWorksIn(folder)) return { left: "in-use" };
  // Never cut short: a killed merge leaves half a folder.
  await git(folder, ["merge", "--quiet", "--ff-only", "@{upstream}"], 0);
  console.log(`[fresh-checkout] ${folder}: ${behind} ${behind === 1 ? "commit" : "commits"} taken over from ${remote}/${head} for a new chat`);
  return { updated: behind };
}

/** The first line git itself wrote about a failure, else the error's own. */
function reasonOf(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === "string" && stderr.trim() ? stderr : error instanceof Error ? error.message : String(error);
  return text.trim().split("\n")[0];
}

/** Bring the project folder a new chat starts in up to date, when that is safe. Never throws. Chats that start together share one update. */
export function freshenCheckout(cwd: string, waitMs = WAIT_MS): Promise<FreshCheckout> {
  if (readEnv("FRESH_CHECKOUT")?.trim() === "0") return Promise.resolve({ left: "off" });
  const { updates } = state();
  let update = updates.get(cwd);
  if (!update) {
    update = freshen(cwd, waitMs)
      .catch((error: unknown): FreshCheckout => {
        console.warn(`[fresh-checkout] ${cwd} stays as it is: ${reasonOf(error)}`);
        return { left: "refused" };
      })
      .finally(() => updates.delete(cwd));
    updates.set(cwd, update);
  }
  return update;
}
