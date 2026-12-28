import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, afterEach } from "node:test";
import { createJiti } from "jiti";

const { freshenCheckout } = await createJiti(import.meta.url).import("./fresh-checkout.ts");

const root = realpathSync(mkdtempSync(join(tmpdir(), "fresh-checkout-")));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  globalThis.__ompSessions = undefined;
  globalThis.__codyFreshCheckout = undefined;
  delete process.env.CODY_FRESH_CHECKOUT;
});

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (repo, file, text) => {
  writeFileSync(join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "-q", "-m", `${file}: ${text}`);
};

let count = 0;
/** A project folder two commits behind its remote. `push` adds one more there. */
function behind() {
  const at = join(root, `case-${++count}`);
  mkdirSync(at);
  const [remote, other, folder] = ["remote.git", "other", "project"].map((name) => join(at, name));
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "clone", "-q", remote, other);
  git(other, "checkout", "-q", "-B", "main");
  commit(other, "AGENTS.md", "old rules");
  git(other, "push", "-q", "-u", "origin", "main");
  git(root, "clone", "-q", remote, folder);
  const push = (file, text) => {
    commit(other, file, text);
    git(other, "push", "-q");
  };
  push("AGENTS.md", "new rules");
  push("NEW.md", "new");
  return { at, remote, other, folder, push, head: () => git(folder, "rev-parse", "HEAD"), rules: () => readFileSync(join(folder, "AGENTS.md"), "utf8") };
}

/** Make the folder reach its remote through a script, as over ssh: `first` runs before the answer. */
function throughSsh({ at, remote, folder }, first) {
  const script = join(at, "ssh.sh");
  writeFileSync(script, `#!/bin/sh\necho call >> '${at}/calls'\nfor last; do :; done\n${first}\nexec sh -c "$last"\n`);
  chmodSync(script, 0o755);
  git(folder, "config", "core.sshCommand", script);
  git(folder, "config", "ssh.variant", "ssh"); // else git first asks an unknown program what it is
  git(folder, "remote", "set-url", "origin", `ssh://host${remote}`);
  return () => readFileSync(join(at, "calls"), "utf8").split("\n").length - 1;
}

const leaves = async (project, why, cwd = project.folder) => {
  const before = project.head();
  assert.deepEqual(await freshenCheckout(cwd), { left: why });
  assert.equal(project.head(), before, `${why}: the folder has not moved`);
};

test("a clean folder is brought up to date, also when the chat starts below it, without running its hooks", async () => {
  const project = behind();
  mkdirSync(join(project.folder, "sub"));
  writeFileSync(join(project.folder, "notes.txt"), "mine"); // untracked files stay
  const hook = join(project.folder, ".git", "hooks", "post-merge");
  mkdirSync(join(project.folder, ".git", "hooks"), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ntouch '${project.at}/hook-ran'\n`);
  chmodSync(hook, 0o755);

  assert.deepEqual(await freshenCheckout(join(project.folder, "sub")), { updated: 2 });
  assert.equal(project.rules(), "new rules");
  assert.equal(readFileSync(join(project.folder, "notes.txt"), "utf8"), "mine");
  assert.equal(existsSync(join(project.at, "hook-ran")), false);
  assert.deepEqual(await freshenCheckout(project.folder), { updated: 0 });
  project.push("AGENTS.md", "newest rules");
  assert.deepEqual(await freshenCheckout(project.folder), { updated: 1 }, "a push a moment later is seen by the next chat");
});

test("a folder with work of its own is left exactly as it is", async () => {
  const edited = behind();
  writeFileSync(join(edited.folder, "AGENTS.md"), "my edit");
  await leaves(edited, "changed");
  assert.equal(edited.rules(), "my edit");

  const staged = behind();
  writeFileSync(join(staged.folder, "added.txt"), "x");
  git(staged.folder, "add", "added.txt");
  await leaves(staged, "changed");

  const ahead = behind();
  commit(ahead.folder, "mine.txt", "x");
  await leaves(ahead, "own-commits");

  const detached = behind();
  git(detached.folder, "checkout", "-q", "--detach");
  await leaves(detached, "no-upstream");

  const local = behind();
  git(local.folder, "checkout", "-q", "-b", "local");
  await leaves(local, "no-upstream");

  const merging = behind();
  git(merging.folder, "checkout", "-q", "-b", "side");
  commit(merging.folder, "side.txt", "x");
  git(merging.folder, "checkout", "-q", "main");
  git(merging.folder, "merge", "-q", "--no-commit", "--no-ff", "-s", "ours", "side");
  await leaves(merging, "refused");

  const inTheWay = behind();
  writeFileSync(join(inTheWay.folder, "NEW.md"), "mine, never committed");
  await leaves(inTheWay, "refused");
  assert.equal(readFileSync(join(inTheWay.folder, "NEW.md"), "utf8"), "mine, never committed");
  assert.equal(inTheWay.rules(), "old rules", "nothing half done");

  const rewritten = behind();
  git(rewritten.other, "checkout", "-q", "--orphan", "again");
  commit(rewritten.other, "AGENTS.md", "history rewritten");
  git(rewritten.other, "push", "-q", "origin", "again");
  git(rewritten.remote, "update-ref", "refs/heads/main", "refs/heads/again");
  await leaves(rewritten, "refused");
});

test("worktrees, submodules and folders without git are none of its business", async () => {
  const project = behind();
  const worktree = join(project.at, "worktree");
  git(project.folder, "worktree", "add", "-q", "--track", "-b", "wt", worktree, "origin/main");
  const before = git(worktree, "rev-parse", "HEAD");
  await leaves(project, "not-a-main-checkout", worktree);
  assert.equal(git(worktree, "rev-parse", "HEAD"), before);

  const parent = behind();
  git(parent.folder, "submodule", "add", "-q", project.remote, "part");
  await leaves(parent, "submodules");

  await leaves(project, "not-a-main-checkout", project.at);
  await leaves(project, "not-a-main-checkout", join(project.at, "gone"));
});

test("a folder a chat works in is left alone; one that rests, or works next door, is no reason to wait", async () => {
  const project = behind();
  const chat = (cwd, running) => ({ cwd, isRunning: () => running });
  globalThis.__ompSessions = new Map([["a", chat(join(project.folder, "deeper"), true)]]);
  await leaves(project, "in-use");
  globalThis.__ompSessions = new Map([["a", chat(project.folder, false)], ["b", chat(`${project.folder}-2`, true)], ["c", chat(project.at, true)]]);
  assert.deepEqual(await freshenCheckout(project.folder), { updated: 2 });
});

test("a slow remote holds the chat up for the set time only, and its download serves the next chat", async () => {
  const project = behind();
  const calls = throughSsh(project, "sleep 2");
  const started = Date.now();
  assert.deepEqual(await freshenCheckout(project.folder, 300), { left: "remote-silent" });
  assert.ok(Date.now() - started < 1_900, "it did not wait for the download");
  assert.equal(project.rules(), "old rules");
  assert.deepEqual(await freshenCheckout(project.folder, 20_000), { updated: 2 });
  assert.equal(calls(), 1, "the second chat waited for the same download");
});

test("a dead remote costs one try, not one per chat", async () => {
  const project = behind();
  const calls = throughSsh(project, "exit 255");
  await leaves(project, "remote-silent");
  await leaves(project, "remote-silent");
  assert.equal(calls(), 1);
});

test("chats that start together share one update, and it can be turned off", async () => {
  const project = behind();
  process.env.CODY_FRESH_CHECKOUT = "0";
  await leaves(project, "off");
  delete process.env.CODY_FRESH_CHECKOUT;
  assert.deepEqual(await Promise.all([freshenCheckout(project.folder), freshenCheckout(project.folder)]), [{ updated: 2 }, { updated: 2 }]);
});
