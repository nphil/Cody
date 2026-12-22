import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { moveToTrash, TrashError, trashRoot } from "../guard/trash";
import { readLiveSessions, type LiveSessions } from "./live-sessions";
import { PathMentions, scanProcessUsage } from "./mentions";
import type { RemoveAnswer, RemoveFacts } from "./storage-types";
import {
  chatFolders,
  currentUsageContext,
  forgetFromCache,
  marksIn,
  measureWithScanner,
  realOrResolved,
  withDiskLock,
  type Measured,
  type UsageContext,
} from "./usage";
import { isProjectFolderName, isWithin, labelFor } from "./usage-rules";
import type { ClearRefusal } from "./usage-types";

/**
 * "Delete folder" on one of the person's own folders. It never deletes: the
 * folder moves to Recently deleted (lib/guard/trash.ts), where it can be put
 * back for three days.
 *
 * Refused unless the path is a real folder (no link in it) below the home
 * folder, inside one of the person's own top folders (not a dot folder, `tmp`
 * or a program folder), not a cache or build folder (those are cleared, not
 * trashed), not the engine's, temp, trash or this server's folder or one
 * around them, not used by a process or a running chat, and on the trash's
 * disk. A linked git worktree may only go when it is clean, and its
 * repository forgets it afterwards.
 */

/** A home holds projects a few folders down; a process's use of one must still be seen. */
const MENTION_DEPTH = 32;
const GIT_TIMEOUT_MS = 10_000;

export interface RemoveDeps {
  context: UsageContext;
  liveSessions: () => LiveSessions | null;
  processes: (context: UsageContext) => Promise<PathMentions | null>;
  measure: (target: string) => Promise<Measured | null>;
  isMountPoint: (dir: string) => boolean;
  /** The folder of every chat, of any engine. */
  chatCwds: () => Promise<string[]>;
  /** Move the folder to the trash; the new entry's id. */
  trash: (target: string) => Promise<string>;
  trashRoot: string;
  serverCwd: string;
}

async function homeMentions(context: UsageContext): Promise<PathMentions | null> {
  const mentions = new PathMentions([{ path: context.home }], [], { depth: MENTION_DEPTH });
  return (await scanProcessUsage(mentions)) ? mentions : null;
}

async function allChatCwds(): Promise<string[]> {
  // On demand: the session index is a large import that only this needs.
  const [{ listAllSessions }, { listEngineSessions }] = await Promise.all([import("../session-reader"), import("../harness/engine-sessions")]);
  return [...(await listAllSessions()), ...listEngineSessions()].map((session) => session.cwd).filter(Boolean);
}

export function defaultRemoveDeps(): RemoveDeps {
  const context = currentUsageContext();
  return {
    context,
    liveSessions: readLiveSessions,
    processes: homeMentions,
    measure: measureWithScanner,
    isMountPoint: (dir) => fs.statSync(dir).dev !== fs.statSync(path.dirname(dir)).dev,
    chatCwds: allChatCwds,
    trash: async (target) => (await moveToTrash(target, { reason: "Settings › Storage", workspace: context.home })).id,
    trashRoot: trashRoot(),
    serverCwd: realOrResolved(process.cwd()),
  };
}

/** The device the trash is (or will be) on: the nearest folder of its path that exists. */
function trashDevice(root: string): number | null {
  for (let dir = root; ; dir = path.dirname(dir)) {
    try {
      return fs.statSync(dir).dev;
    } catch {
      if (path.dirname(dir) === dir) return null;
    }
  }
}

// ---------- git ----------

/** Read-only git, never contacting a remote; null when it failed. */
function git(cwd: string, args: string[]): Promise<string | null> {
  const { promise, resolve } = Promise.withResolvers<string | null>();
  execFile(
    "git",
    ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", cwd, ...args],
    { timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
    (error, stdout) => resolve(error ? null : stdout.trim()),
  );
  return promise;
}

/** The repository a linked worktree (a `.git` FILE pointing into `.git/worktrees/`) belongs to. */
function worktreeRepository(dir: string): string | null {
  try {
    const dotGit = path.join(dir, ".git");
    if (!fs.lstatSync(dotGit).isFile()) return null;
    const gitDir = path.resolve(dir, fs.readFileSync(dotGit, "utf8").replace(/^gitdir:\s*/, "").trim());
    if (path.basename(path.dirname(gitDir)) !== "worktrees") return null;
    return path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim());
  } catch {
    return null;
  }
}

interface GitFacts {
  git: RemoveFacts["git"];
  /** The repository to tell once a linked worktree is gone. */
  repository: string | null;
  /** A linked worktree with work only in it (or unknown): trashing it would break it. */
  blocked: boolean;
}

/** Whether another copy of `dir` exists, as far as git can tell without contacting anything. */
async function gitFacts(dir: string): Promise<GitFacts> {
  const repository = worktreeRepository(dir);
  const none: GitFacts = { git: "none", repository, blocked: repository !== null };
  const top = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (top === null) return none;

  if (realOrResolved(top) !== dir) {
    // A plain folder inside a repository: only what that repository tracks in it has another copy.
    if (!(await git(dir, ["ls-files", "--", "."]))) return none;
    const changes = await git(dir, ["status", "--porcelain", "--untracked-files=normal", "--", "."]);
    const unpushed = await git(dir, ["rev-list", "-n", "1", "HEAD", "--branches", "--not", "--remotes", "--", "."]);
    if (changes === null || unpushed === null) return none;
    return { git: changes || unpushed ? "partly" : "pushed", repository, blocked: false };
  }

  const changes = await git(dir, ["status", "--porcelain", "--untracked-files=normal"]);
  if (changes === null || (await git(dir, ["rev-parse", "--verify", "-q", "HEAD"])) === null) return none;
  if (repository !== null) {
    // Its branches and stashes stay in the main repository; only what is checked
    // out here without a branch would be lost.
    const unpushed = await git(dir, ["rev-list", "-n", "1", "HEAD", "--not", "--remotes"]);
    const detached = (await git(dir, ["symbolic-ref", "-q", "HEAD"])) === null;
    const orphaned = detached ? await git(dir, ["rev-list", "-n", "1", "HEAD", "--not", "--branches", "--remotes"]) : "";
    if (unpushed === null || orphaned === null) return none;
    const blocked = changes !== "" || orphaned !== "";
    return { git: blocked || unpushed ? "partly" : "pushed", repository, blocked };
  }
  const unpushed = await git(dir, ["rev-list", "-n", "1", "HEAD", "--branches", "--not", "--remotes"]);
  if (unpushed === null) return none;
  const stashed = (await git(dir, ["rev-parse", "--verify", "-q", "refs/stash"])) !== null;
  return { git: changes || unpushed || stashed ? "partly" : "pushed", repository, blocked: false };
}

// ---------- checks ----------

type Inspected = { refused: ClearRefusal } | { facts: RemoveFacts; git: GitFacts };

const refuse = (code: ClearRefusal["code"], detail?: string): { refused: ClearRefusal } => ({ refused: detail === undefined ? { code } : { code, detail } });

/** Every check on the live disk, cheapest first, and the facts to show. Nothing is changed. */
async function inspect(target: unknown, deps: RemoveDeps): Promise<Inspected> {
  const { context } = deps;
  if (typeof target !== "string" || target === "" || target.includes("\0") || !path.isAbsolute(target) || path.resolve(target) !== target) return refuse("outside");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return refuse("missing");
  }
  if (stat.isSymbolicLink()) return refuse("symlink");
  if (!stat.isDirectory()) return refuse("not-recognised");
  if (realOrResolved(target) !== target) return refuse("symlink");
  if (target === context.home || !isWithin(target, context.home)) return refuse("outside");

  const parts = path.relative(context.home, target).split(path.sep);
  if (!isProjectFolderName(parts[0]) || parts.includes(".git")) return refuse("not-recognised");
  const protectedFolders = [context.agentDir, context.tmpDir, realOrResolved(deps.trashRoot), ...chatFolders()];
  if (protectedFolders.some((folder) => isWithin(target, folder) || isWithin(folder, target))) return refuse("outside");
  if (isWithin(deps.serverCwd, target)) return refuse("in-use", "server");

  const parentMarks = marksIn(path.dirname(target));
  const ownMarks = marksIn(target);
  if (parentMarks === null || ownMarks === null) return refuse("unmeasurable");
  if (labelFor({ path: target, parentMarks, ownMarks }, context)) return refuse("not-recognised");

  const live = deps.liveSessions();
  if (live === null) return refuse("process-table");
  for (const cwd of live.cwds) {
    if (isWithin(cwd, target)) return refuse("chat-cwd");
  }
  const used = await deps.processes(context);
  if (used === null) return refuse("process-table");
  if (used.has(target)) return refuse("in-use");

  const measured = await deps.measure(target);
  if (!measured) return refuse("unmeasurable");
  if (measured.missing) return refuse("missing");
  if (!measured.complete) return refuse("unmeasurable");
  if (measured.crossedDevice || deps.isMountPoint(target)) return refuse("mount");
  if (trashDevice(deps.trashRoot) !== stat.dev) return refuse("mount", "trash");

  const gitState = await gitFacts(target);
  const chats = (await deps.chatCwds()).filter((cwd) => isWithin(path.resolve(cwd), target)).length;
  return {
    facts: {
      path: target,
      name: path.relative(context.home, target),
      bytes: measured.bytes,
      files: measured.files,
      changedMs: measured.changedMs,
      git: gitState.git,
      chats,
    },
    git: gitState,
  };
}

const WORKTREE_REFUSAL: ClearRefusal = { code: "not-recognised", detail: "worktree-changes" };

/** What deleting `target` would move, or why it may not be. */
export async function previewRemove(target: unknown, deps: RemoveDeps = defaultRemoveDeps()): Promise<RemoveAnswer> {
  const found = await inspect(target, deps);
  if ("refused" in found) return { refused: found.refused };
  return found.git.blocked ? { facts: found.facts, refused: WORKTREE_REFUSAL } : { facts: found.facts };
}

/** Check everything again, then move `target` to the trash. */
export function removeOwn(target: unknown, deps: RemoveDeps = defaultRemoveDeps()): Promise<RemoveAnswer> {
  return withDiskLock(async () => {
    const found = await inspect(target, deps);
    if ("refused" in found) return { refused: found.refused };
    const { facts } = found;
    if (found.git.blocked) return { facts, refused: WORKTREE_REFUSAL };
    let trashId: string;
    try {
      trashId = await deps.trash(facts.path);
    } catch (error) {
      if (error instanceof TrashError && error.code === "other_filesystem") return { facts, refused: { code: "mount", detail: "trash" } };
      throw error;
    }
    if (found.git.repository) await git(found.git.repository, ["worktree", "prune"]);
    forgetFromCache(facts.path, facts.bytes);
    return { facts, trashId };
  });
}
