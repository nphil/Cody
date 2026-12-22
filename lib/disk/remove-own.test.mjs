import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { previewRemove, removeOwn } = await jiti.import("./remove-own.ts");
const { PathMentions } = await jiti.import("./mentions.ts");
const { listTrash, moveToTrash } = await jiti.import("../guard/trash.ts");

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cody-remove-own-test-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const home = path.join(base, "home");
const context = { home, agentDir: path.join(home, "work/.agent"), tmpDir: path.join(base, "tmp") };
process.env.PI_CODING_AGENT_DIR = context.agentDir;
process.env.CODY_TRASH_DIR = path.join(base, "trash");
for (const dir of [context.agentDir, context.tmpDir]) fs.mkdirSync(dir, { recursive: true });

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });

function put(file, text = "content") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const idle = { ids: new Set(), cwds: new Set(), dirs: new Set() };
function deps(over = {}) {
  return {
    context,
    liveSessions: () => idle,
    processes: async () => new PathMentions([{ path: home }], [], { depth: 32 }),
    measure: async () => ({ bytes: 100, entries: 2, files: 1, newestMs: 0, changedMs: 5, complete: true, crossedDevice: false }),
    isMountPoint: () => false,
    chatCwds: async () => [],
    trash: async (target) => (await moveToTrash(target)).id,
    trashRoot: process.env.CODY_TRASH_DIR,
    serverCwd: path.join(home, "server/app"),
    ...over,
  };
}

/** A repository with one commit that is also on its remote. */
function pushed(name) {
  const origin = path.join(base, `${name}.git`);
  execFileSync("git", ["init", "--bare", "-q", origin]);
  const repo = path.join(home, name);
  put(path.join(repo, "src/a.txt"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "one");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  return repo;
}

test("a plain folder goes to the trash with what is known about it", async () => {
  const folder = path.join(home, "stuff/footage");
  put(path.join(folder, "clip.bin"));
  const cwds = async () => [folder, path.join(folder, "raw"), path.join(home, "stuff")];
  const preview = await previewRemove(folder, deps({ chatCwds: cwds }));
  assert.deepEqual(preview, { facts: { path: folder, name: path.join("stuff", "footage"), bytes: 100, files: 1, changedMs: 5, git: "none", chats: 2 } });
  assert.equal(fs.existsSync(folder), true, "a preview changes nothing");

  const removed = await removeOwn(folder, deps());
  assert.equal(fs.existsSync(folder), false);
  const entry = (await listTrash()).find((candidate) => candidate.id === removed.trashId);
  assert.equal(fs.readFileSync(path.join(entry.items[0].stored, "clip.bin"), "utf8"), "content");
});

test("git says whether another copy exists, without contacting anything", async () => {
  const repo = pushed("clean");
  const facts = async (folder) => (await previewRemove(folder, deps())).facts.git;
  assert.equal(await facts(repo), "pushed");
  assert.equal(await facts(path.join(repo, "src")), "pushed");
  put(path.join(repo, "untracked/new.txt"));
  assert.equal(await facts(repo), "partly");
  assert.equal(await facts(path.join(repo, "untracked")), "none", "git does not track it, so this is the only copy");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "two");
  assert.equal(await facts(repo), "partly", "a commit the remote does not have");
});

test("a linked worktree only goes when it is clean, and its repository forgets it", async () => {
  const repo = pushed("main-repo");
  const tree = path.join(home, "trees/feature");
  git(repo, "worktree", "add", "-q", "-b", "feature", tree);
  put(path.join(tree, "wip.txt"));
  const dirty = await removeOwn(tree, deps());
  assert.deepEqual(dirty.refused, { code: "not-recognised", detail: "worktree-changes" });
  assert.equal(dirty.facts.git, "partly");
  assert.equal(fs.existsSync(path.join(tree, "wip.txt")), true);

  fs.rmSync(path.join(tree, "wip.txt"));
  assert.ok((await removeOwn(tree, deps())).trashId);
  assert.equal(fs.existsSync(tree), false);
  assert.ok(!git(repo, "worktree", "list").includes("trees/feature"));
});

test("everything that is not a folder of the person's own, or is in use, is refused", async () => {
  const code = async (folder, over) => (await removeOwn(folder, deps(over))).refused?.code;
  put(path.join(home, "p/Cargo.toml"));
  put(path.join(home, "p/target/bin"));
  put(path.join(home, "p/data/x"));
  put(path.join(home, ".config/app/x"));
  put(path.join(home, "server/app/index.js"));
  fs.symlinkSync(path.join(home, "p"), path.join(home, "link"));

  assert.equal(await code(home), "outside");
  assert.equal(await code(base), "outside");
  assert.equal(await code(`${home}/p/../p/data`), "outside", "an unnormalised path");
  assert.equal(await code(path.join(home, "gone")), "missing");
  assert.equal(await code(path.join(home, "p/Cargo.toml")), "not-recognised", "a file");
  assert.equal(await code(path.join(home, "link")), "symlink");
  assert.equal(await code(path.join(home, "link/data")), "symlink");
  assert.equal(await code(path.join(home, ".config/app")), "not-recognised", "a dot folder");
  assert.equal(await code(path.join(home, "p/target")), "not-recognised", "build output is cleared, not trashed");
  assert.equal(await code(path.join(home, "work")), "outside", "the engine lives inside it");
  assert.equal(await code(path.join(home, "server")), "in-use", "this server runs from inside it");

  const data = path.join(home, "p/data");
  const mentions = new PathMentions([{ path: home }], [], { depth: 32 });
  mentions.addPath(path.join(data, "open-file"));
  assert.equal(await code(data, { processes: async () => mentions }), "in-use");
  assert.equal(await code(data, { processes: async () => null }), "process-table");
  assert.equal(await code(data, { liveSessions: () => null }), "process-table");
  assert.equal(await code(data, { liveSessions: () => ({ ...idle, cwds: new Set([path.join(data, "sub")]) }) }), "chat-cwd");
  assert.equal(await code(data, { isMountPoint: () => true }), "mount");
  assert.equal(await code(data, { measure: async () => null }), "unmeasurable");
  assert.equal(fs.existsSync(path.join(data, "x")), true, "nothing moved");
});
