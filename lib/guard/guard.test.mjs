import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The delete guard (docker/guard): the real wrappers and the Python hook, driven in a private
 * folder. SAFETY: every wrapper gets a RECORDER in place of each real binary (`CODY_GUARD_*_REAL`),
 * so nothing is ever really deleted by `rm`/`find`/`rsync`/`git`, even if the guard is broken; the
 * data volume, home, agent dir, trash and shared temp folder are all moved into the private folder.
 * The only real deletions are the guard's own trash moves (renames) inside that folder.
 */
const guardDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "docker", "guard");
// Never below a CACHEDIR.TAG (a chat's scratch root has one): the guard deletes for real there, by design.
const marked = (dir) => existsSync(join(dir, "CACHEDIR.TAG")) || (dirname(dir) !== dir && marked(dirname(dir)));
const base = mkdtempSync(join(marked(tmpdir()) ? "/tmp" : tmpdir(), "cody-guard-test-"));
process.on("exit", () => rmSync(base, { recursive: true, force: true }));

const data = join(base, "data");
const dirs = {
  data,
  home: join(data, "home"),
  agent: join(data, "agent"),
  trash: join(data, ".cody-trash"),
  tmp: join(base, "faketmp"),
  log: join(data, "agent", "cody-guard", "audit.jsonl"),
  calls: join(base, "calls.log"),
};
for (const dir of [dirs.home, dirs.agent, dirs.tmp]) mkdirSync(dir, { recursive: true });
const recorder = join(base, "recorder");
writeFileSync(recorder, `#!/bin/sh\necho "$@" >> ${dirs.calls}\n`);
chmodSync(recorder, 0o755);

function guardEnv(extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: dirs.home,
    CODY_GUARD_DIR: guardDir,
    CODY_GUARD_DATA: dirs.data,
    CODY_GUARD_TMP: dirs.tmp,
    CODY_TRASH_DIR: dirs.trash,
    CODY_GUARD_LOG: dirs.log,
    CODY_GUARD_RM_REAL: recorder,
    CODY_GUARD_FIND_REAL: recorder,
    CODY_GUARD_RSYNC_REAL: recorder,
    CODY_GUARD_GIT_REAL: recorder,
    ...extra,
  };
}

function run(tool, args, env = {}, cwd = base) {
  const result = spawnSync(join(guardDir, tool), args, { env: guardEnv(env), cwd, encoding: "utf8" });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

function calls() {
  return existsSync(dirs.calls) ? readFileSync(dirs.calls, "utf8").trim().split("\n").filter(Boolean) : [];
}

function auditLines() {
  return existsSync(dirs.log) ? readFileSync(dirs.log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

function reset() {
  rmSync(dirs.calls, { force: true });
  rmSync(dirs.log, { force: true });
  rmSync(dirs.trash, { recursive: true, force: true });
}

function makeProject(name, files = 3) {
  const dir = join(dirs.home, name);
  mkdirSync(join(dir, "sub"), { recursive: true });
  for (let i = 0; i < files; i += 1) writeFileSync(join(dir, "sub", `f${i}.txt`), `file ${i}`);
  return dir;
}

test("rm: an empty variable (glob of the root), the data folders and the home are refused whole, nothing reaches the real rm", () => {
  reset();
  for (const args of [["-rf", "/bin", "/data", "/etc", "/usr"], ["-rf", "/"], ["-rf", "/*"], ["-rf", dirs.data], ["-rf", dirs.home], ["-rf", dirs.agent], ["-rf", join(dirs.agent, "sessions")], ["-rf", join(dirs.home, "..")], ["-rf", dirs.trash], ["-rf", "/."]]) {
    const result = run("rm", args);
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.err, /blocked/);
    assert.match(result.err, /CODY_SCRATCH/);
    assert.doesNotMatch(result.err, /\.real/);
  }
  assert.deepEqual(calls(), []);
  assert.ok(auditLines().every((line) => line.action === "blocked"));
});

test("rm: one protected operand refuses the whole command, even next to harmless ones", () => {
  reset();
  const ws = join(base, "ws-mixed");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "a"), "x");
  const result = run("rm", ["-rf", join(ws, "a"), "/etc"], { CODY_WORKSPACE: ws });
  assert.equal(result.code, 1);
  assert.deepEqual(calls(), []);
});

test("rm: a symlink to a protected folder is judged by where it points when followed, and removed as a link otherwise", () => {
  reset();
  const ws = join(base, "ws-link");
  mkdirSync(ws, { recursive: true });
  symlinkSync(dirs.home, join(ws, "link"));
  assert.equal(run("rm", ["-rf", join(ws, "link") + "/"], { CODY_WORKSPACE: ws }).code, 1, "link/ means the folder behind it");
  assert.equal(run("rm", ["-rf", `${ws}/link/..`], { CODY_WORKSPACE: ws }).code, 1);
  assert.deepEqual(calls(), []);
  const plain = run("rm", ["-f", join(ws, "link")], { CODY_WORKSPACE: ws });
  assert.equal(plain.code, 0);
  assert.equal(calls().length, 1, "the link itself is removed, silently");
});

test("rm: inside the chat's workspace, scratch or the temp folder it is a real, silent delete", () => {
  reset();
  const ws = join(base, "ws-free");
  const scratch = join(base, "scratch-free");
  mkdirSync(ws, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  const env = { CODY_WORKSPACE: ws, CODY_SCRATCH: scratch };
  for (const target of [join(ws, "a.txt"), join(scratch, "x"), scratch, join(dirs.tmp, "t")]) {
    const result = run("rm", ["-rf", target], env);
    assert.equal(result.code, 0, target);
    assert.equal(result.err, "");
  }
  assert.equal(calls().length, 4);
  assert.deepEqual(auditLines(), []);
});

test("rm: the workspace root itself is not exempt, and no workspace set means no exemption", () => {
  reset();
  const ws = makeProject("rootproj");
  const result = run("rm", ["-rf", ws], { CODY_WORKSPACE: ws });
  assert.equal(result.code, 0);
  assert.match(result.err, /moved to the trash/);
  assert.equal(existsSync(ws), false);
  const other = makeProject("noworkspace");
  run("rm", ["-rf", join(other, "sub")]);
  assert.equal(existsSync(join(other, "sub")), false);
  assert.deepEqual(calls(), []);
});

test("rm: 600 files in another project go to ONE trash entry, logged, and cody-trash restores them", () => {
  reset();
  const project = makeProject("bigproject", 600);
  const ws = join(base, "ws-other");
  mkdirSync(ws, { recursive: true });
  const result = run("rm", ["-rf", project], { CODY_WORKSPACE: ws, CODY_SESSION_ID: "sess1" });
  assert.equal(result.code, 0);
  assert.match(result.err, /moved to the trash instead of deleting/);
  assert.match(result.err, /cody-trash restore \d{8}T\d{6}-[0-9a-f]{6}/);
  assert.equal(existsSync(project), false);
  assert.deepEqual(calls(), [], "never reached the real rm");
  const entries = readdirSync(dirs.trash);
  assert.equal(entries.length, 1);
  const meta = JSON.parse(readFileSync(join(dirs.trash, entries[0], "meta.json"), "utf8"));
  assert.equal(meta.id, entries[0]);
  assert.equal(meta.session, "sess1");
  assert.equal(meta.items[0].original, project);
  assert.equal(meta.items[0].files, 601, "600 files and the sub folder");
  const logged = auditLines();
  assert.equal(logged.length, 1);
  assert.equal(logged[0].action, "trashed");
  assert.equal(logged[0].files, 601);
  assert.equal(logged[0].tool, "rm");

  const listed = spawnSync(join(guardDir, "cody-trash"), ["list"], { env: guardEnv(), encoding: "utf8" });
  assert.match(listed.stdout, new RegExp(entries[0]));
  const restored = spawnSync(join(guardDir, "cody-trash"), ["restore", entries[0]], { env: guardEnv(), encoding: "utf8" });
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(existsSync(join(project, "sub", "f599.txt")), true);
  assert.equal(readdirSync(dirs.trash).length, 0, "the emptied entry is gone");
});

test("cody-trash restore never overwrites: it refuses in place when the path is taken, and --alongside keeps both", () => {
  reset();
  const project = makeProject("restoreme");
  run("rm", ["-rf", project]);
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "new.txt"), "new");
  const id = readdirSync(dirs.trash)[0];
  const refused = spawnSync(join(guardDir, "cody-trash"), ["restore", id], { env: guardEnv(), encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--alongside/);
  assert.equal(readFileSync(join(project, "new.txt"), "utf8"), "new");
  const alongside = spawnSync(join(guardDir, "cody-trash"), ["restore", id, "--alongside"], { env: guardEnv(), encoding: "utf8" });
  assert.equal(alongside.status, 0, alongside.stderr);
  assert.equal(existsSync(`${project}.restored-${id.slice(-6)}`), true);
  assert.equal(readFileSync(join(project, "new.txt"), "utf8"), "new");
});

test("rm: rm semantics survive: -f on a missing file is silent, a missing file without -f and a folder without -r fail", () => {
  reset();
  const project = makeProject("semantics");
  assert.equal(run("rm", ["-f", join(project, "nope")]).code, 0);
  const missing = run("rm", [join(project, "nope")]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /No such file or directory/);
  const folder = run("rm", [join(project, "sub")]);
  assert.equal(folder.code, 1);
  assert.match(folder.err, /Is a directory/);
  assert.equal(existsSync(join(project, "sub")), true);
  assert.equal(run("rm", ["-d", join(project, "sub")]).code, 1, "not empty");
  assert.equal(run("rm", ["-f", "--", join(project, "sub", "f0.txt")]).code, 0);
  assert.equal(existsSync(join(project, "sub", "f0.txt")), false);
  assert.equal(run("rm", ["-rf", "."], {}, project).code, 1, "'.' is refused like the real rm does");
  assert.equal(run("rm", ["-f"]).code, 0);
});

test("rm: mixed operands: the allowed ones are really deleted, the others trashed", () => {
  reset();
  const ws = join(base, "ws-mix");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "mine"), "x");
  const project = makeProject("mixed");
  const result = run("rm", ["-rf", join(ws, "mine"), join(project, "sub")], { CODY_WORKSPACE: ws });
  assert.equal(result.code, 0);
  assert.equal(calls().length, 1);
  assert.match(calls()[0], /mine$/);
  assert.equal(existsSync(join(project, "sub")), false);
  assert.equal(readdirSync(dirs.trash).length, 1);
});

test("rm: rebuildable caches are really deleted and logged, not trashed", () => {
  reset();
  const project = makeProject("cacheproj");
  mkdirSync(join(project, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(project, "target"), { recursive: true });
  writeFileSync(join(project, "Cargo.toml"), "");
  const result = run("rm", ["-rf", join(project, "node_modules"), join(project, "target")]);
  assert.equal(result.code, 0);
  assert.equal(calls().length, 1);
  assert.equal(existsSync(dirs.trash), false);
  const line = auditLines()[0];
  assert.equal(line.action, "deleted");
  assert.match(line.reason, /cache/);
  // A folder called target WITHOUT Cargo.toml beside it is not a cache.
  const plain = makeProject("plaintarget");
  mkdirSync(join(plain, "target"));
  run("rm", ["-rf", join(plain, "target")]);
  assert.equal(readdirSync(dirs.trash).length, 1);
});

test("rm: under the agent dir only the chat's own data scratch is deletable; block-only mode never trashes", () => {
  reset();
  const own = join(dirs.agent, "cody-data-scratch", "aaaaaaaaaaaa");
  const foreign = join(dirs.agent, "cody-data-scratch", "bbbbbbbbbbbb");
  mkdirSync(own, { recursive: true });
  mkdirSync(foreign, { recursive: true });
  assert.equal(run("rm", ["-rf", own], { CODY_DATA_SCRATCH: own }).code, 0);
  assert.equal(calls().length, 1);
  assert.equal(run("rm", ["-rf", foreign], { CODY_DATA_SCRATCH: own }).code, 1);
  assert.equal(run("rm", ["-rf", join(dirs.agent, "agent.db")], { CODY_DATA_SCRATCH: own }).code, 1);
  const project = makeProject("blockonly");
  const result = run("rm", ["-rf", project], { CODY_GUARD_MODE: "block-only" });
  assert.equal(result.code, 0);
  assert.equal(calls().length, 2, "went to the real rm");
  assert.equal(existsSync(dirs.trash), false);
  assert.equal(run("rm", ["-rf", dirs.home], { CODY_GUARD_MODE: "block-only" }).code, 1, "still blocked");
});

test("rm: a workspace that is itself the home or data folder gives no exemption", () => {
  reset();
  const project = makeProject("viaworkspace");
  const result = run("rm", ["-rf", project], { CODY_WORKSPACE: dirs.home });
  assert.equal(result.code, 0);
  assert.match(result.err, /trash/);
  assert.deepEqual(calls(), []);
});

test("find -delete: refused from a protected start, logged outside the workspace, plain find runs at once", () => {
  reset();
  assert.equal(run("find", [dirs.home, "-name", "*.pyc", "-delete"]).code, 1);
  assert.equal(run("find", ["/", "-delete"]).code, 1);
  assert.deepEqual(calls(), []);
  const project = makeProject("findproj");
  assert.equal(run("find", [project, "-name", "*.txt", "-delete"]).code, 0);
  assert.equal(calls().length, 1);
  assert.equal(auditLines().at(-1).tool, "find");
  const ws = join(base, "ws-find");
  mkdirSync(join(ws, "inner"), { recursive: true });
  reset();
  assert.equal(run("find", [join(ws, "inner"), "-delete"], { CODY_WORKSPACE: ws }).code, 0);
  assert.deepEqual(auditLines(), []);
  assert.equal(run("find", ["/", "-name", "x"]).code, 0, "no -delete, no look");
});

test("rsync --delete: protected destination refused, outside logged, other flags untouched", () => {
  reset();
  assert.equal(run("rsync", ["-a", "--delete", `${base}/src/`, `${dirs.home}/`]).code, 1);
  assert.equal(run("rsync", ["-a", "--exclude", "x", "--delete-after", "src/", "/"]).code, 1);
  assert.deepEqual(calls(), []);
  const project = makeProject("rsyncproj");
  assert.equal(run("rsync", ["-a", "--delete", `${base}/src/`, `${project}/`]).code, 0);
  assert.equal(calls().length, 1);
  assert.equal(auditLines().at(-1).tool, "rsync");
  assert.equal(run("rsync", ["-a", "--delete", "src/", "host:/data"]).code, 0, "remote destinations are logged, not judged");
  assert.equal(run("rsync", ["-a", "src/", dirs.home + "/"]).code, 0, "no --delete");
});

// ---------------------------------------------------------------- git push
/** What the stand-in git was asked to push for real (the guard's own dry run and look-ups left out). */
const pushed = () => calls().filter((line) => /(^| )push /.test(`${line} `) && !line.includes("--dry-run"));

test("git push: whatever git cannot explain needs the owner; other git commands run at once", () => {
  reset();
  for (const args of [
    ["push", "-f"],
    ["push", "--force", "origin", "main"],
    ["push", "--force-with-lease", "origin", "main"],
    ["push", "origin", "+main"],
    ["push", "origin", ":old-branch"],
    ["push", "--delete", "origin", "old"],
    ["push", "--mirror"],
    ["-C", base, "push", "-fu", "origin", "main"],
  ]) {
    const result = run("git", args);
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.err, /force-push needs the owner's OK/);
  }
  assert.deepEqual(pushed(), []);
  reset();
  for (const args of [["push", "origin", "main"], ["push", "-u", "origin", "HEAD"], ["status"], ["log", "--oneline", "-f"]]) {
    assert.equal(run("git", args).code, 0, args.join(" "));
  }
  assert.equal(calls().length, 4);
});

const realGit = [process.env.CODY_TEST_GIT, "/usr/lib/cody-guard/git.real", "/usr/bin/git", "/usr/local/bin/git"].find((file) => file && existsSync(file));
const gitEnv = {
  CODY_GUARD_GIT_REAL: realGit,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  ...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "t"], [`GIT_${who}_EMAIL`, "t@example.com"]])),
};

/** Real git on a throwaway server: every branch and tag there differs from the clone's, so any forced push would lose something. */
function forge(name, head = "main") {
  const far = join(base, name, "LumaBrowser.git");
  const near = join(base, name, "clone");
  const git = (cwd, ...args) => {
    const result = spawnSync(realGit, args, { cwd, env: guardEnv(gitEnv), encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  mkdirSync(near, { recursive: true });
  git(base, "init", "-q", "--bare", "-b", head, far);
  git(near, "init", "-q", "-b", "main");
  git(near, "remote", "add", "origin", far);
  git(near, "commit", "-q", "--allow-empty", "-m", "first");
  for (const branch of ["side", "old", "old2", "release/1.2", "dev"]) git(near, "branch", branch);
  git(near, "tag", "v1");
  git(near, "push", "-q", "-u", "origin", "--all");
  git(near, "push", "-q", "origin", "v1");
  git(near, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten");
  for (const branch of ["side", "old", "old2", "release/1.2", "dev"]) git(near, "branch", "-q", "-f", branch, "main");
  git(near, "tag", "-f", "v1");
  return { far, near, git, refs: () => git(far, "for-each-ref", "--format=%(refname) %(objectname)"), at: (ref) => git(far, "rev-parse", ref) };
}

test("git push --force: a named side branch goes through without a card, and what it held is kept in the log", () => {
  const f = forge("side");
  const first = f.at("main");
  const mine = f.git(f.near, "rev-parse", "main");
  for (const [args, ref] of [
    [["push", "-f", "origin", "side"], "side"],
    [["push", "-q", "-f", "origin", "side"], "side"],
    [["push", "-qfu", "origin", "side"], "side"],
    [["push", "--forc", "origin", "side"], "side"],
    [["push", "--force-with-lease", "origin", "side"], "side"],
    [["push", "origin", "+side"], "side"],
    [["push", "origin", "+HEAD:refs/heads/side"], "side"],
    [["push", "-o", "x", "--repo", "origin", f.far, "+side"], "side"],
    [["push", "--signed=no", f.far, "+side:side"], "side"],
    [["-C", f.near, "push", "--force", "origin", "side", "--", "dev"], "dev"],
  ]) {
    if (args.includes("-o")) f.git(f.far, "config", "receive.advertisePushOptions", "true");
    for (const branch of ["side", "dev"]) f.git(f.far, "update-ref", `refs/heads/${branch}`, first);
    f.git(f.near, "fetch", "-q", "origin");
    reset();
    const result = run("git", args, gitEnv, args[0] === "-C" ? base : f.near);
    if (args.includes("--forc")) { // git itself calls that one ambiguous
      assert.notEqual(result.code, 0);
      assert.equal(f.at(ref), first);
      continue;
    }
    assert.equal(result.code, 0, `${args.join(" ")}: ${result.err}`);
    assert.equal(f.at(ref), mine, args.join(" "));
    const line = auditLines().at(-1);
    assert.deepEqual([line.action, line.reason, line.before[`refs/heads/${ref}`]], ["allowed", "side branch", first], args.join(" "));
    assert.match(result.err, new RegExp(`refs/heads/${ref} was at ${first}`));
  }
  assert.equal(f.at("main"), first);

  // The branch we are on, with its upstream worked out by git.
  f.git(f.far, "update-ref", "refs/heads/side", first);
  f.git(f.near, "fetch", "-q");
  f.git(f.near, "checkout", "-q", "side");
  f.git(f.near, "branch", "-q", "-u", "origin/side");
  assert.equal(run("git", ["push", "--force"], gitEnv, f.near).code, 0);
  assert.equal(f.at("side"), mine);

  for (const [args, ref] of [[["push", "origin", "--delete", "old"], "old"], [["push", "origin", `--force-with-lease=refs/heads/old2:${first}`, ":refs/heads/old2"], "old2"]]) {
    reset();
    assert.equal(run("git", args, gitEnv, f.near).code, 0, args.join(" "));
    assert.doesNotMatch(f.refs(), new RegExp(`refs/heads/${ref} `));
    assert.equal(auditLines().at(-1).before[`refs/heads/${ref}`], first);
  }
});

test("git push --force: a main version, a release, tags, bulk and anything unclear stay with the owner", () => {
  const f = forge("main");
  const untouched = f.refs();
  for (const args of [
    ["push", "-f", "origin", "main"],
    ["push", "--force-with-lease", "origin", "main"],
    ["push", "origin", "+side:main"],
    ["push", "-f", "origin", "HEAD"],
    ["push", "-f"],
    ["push", "origin", "--delete", "main"],
    ["push", "-f", "origin", "side", "main"],
    ["push", "-f", "origin", "release/1.2"],
    ["push", "origin", ":release/1.2"],
    ["push", "-f", "origin", "v1"],
    ["push", "origin", "+refs/tags/v1:refs/tags/v1"],
    ["push", "origin", "--delete", "v1"],
    ["push", "-f", "--tags", "origin"],
    ["push", "-f", "--follow-tags", "origin", "side"],
    ["push", "-f", "--all", "origin"],
    ["push", "--mirror", f.far],
    ["push", "--mir", f.far],
    ["push", "--prune", "origin", "side"],
    ["push", "origin", "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
    ["push", "origin", "+:"],
    ["push", "origin", "+side:refs/notes/x", "+side:refs/heads/main"],
    ["push", "--signed=no", "--recurse-submodules", "check", "origin", "+main"],
    ["push", "-f", "--no-dry-run", "origin", "side"],
    ["push", "-f", "--no-dry", "origin", "side"],
  ]) {
    const result = run("git", args, gitEnv, f.near);
    assert.equal(result.code, 1, `${args.join(" ")}: ${result.err}`);
    assert.match(result.err, /force-push needs the owner's OK/, args.join(" "));
    assert.equal(f.refs(), untouched, args.join(" "));
  }
  assert.equal(auditLines().at(-1).action, "denied");

  const odd = forge("odd", "dev"); // the server's main version has a name of its own
  const before = odd.refs();
  assert.match(run("git", ["push", "-f", "origin", "dev"], gitEnv, odd.near).err, /Overwrite the main version \(dev\) of LumaBrowser\?/);
  writeFileSync(join(odd.far, "HEAD"), `${odd.at("side")}\n`); // a server that names no main version: no telling
  assert.match(run("git", ["push", "-f", "origin", "side"], gitEnv, odd.near).err, /Allow this force-push\?/);
  assert.equal(odd.refs(), before);
});

test("git push --force that loses nothing asks nothing: a dry run, a new branch, a push git refuses by itself", () => {
  const f = forge("nothing");
  const untouched = f.refs();
  reset();
  assert.equal(run("git", ["push", "--force", "--dry-run", "origin", "main"], gitEnv, f.near).code, 0);
  assert.equal(run("git", ["push", "-nf", "origin", "main"], gitEnv, f.near).code, 0);
  for (const [args, words] of [
    [["push", "-f", "nowhere", "side"], /nowhere/],
    [["push", "-f", "origin", "no-such-branch"], /no-such-branch/],
    [["push", `--force-with-lease=main:${f.git(f.near, "rev-parse", "main")}`, "origin", "main"], /stale info/],
  ]) {
    const result = run("git", args, gitEnv, f.near);
    assert.notEqual(result.code, 0, args.join(" "));
    assert.match(result.err, words);
    assert.doesNotMatch(result.err, /owner's OK/);
  }
  assert.equal(f.refs(), untouched);
  assert.equal(run("git", ["push", "-f", "origin", "main:refs/heads/fresh"], gitEnv, f.near).code, 0);
  assert.equal(f.at("fresh"), f.git(f.near, "rev-parse", "main"));
  assert.deepEqual(auditLines(), []);
});

/** Push with a stand-in for Cody that gives `reply`. `asked` is what the guard sent it. */
async function pushAsking(reply, cwd, args, env = {}) {
  reset();
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  let asked;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      asked = { auth: req.headers.authorization, ...JSON.parse(body) };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const result = await new Promise((resolve) => {
    const child = spawn(join(guardDir, "git"), args, {
      env: guardEnv({ ...gitEnv, CODY_APPROVAL_ENDPOINT: `http://127.0.0.1:${port}/x`, CODY_APPROVAL_TOKEN: "tok", ...env }),
      cwd,
    });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => resolve({ code, err }));
  });
  server.closeAllConnections();
  server.close();
  return { ...result, asked };
}

test("git push --force: the owner's tap decides, and the card says in plain words what would be lost", async () => {
  const f = forge("tap");
  const first = f.at("main");
  f.git(f.near, "remote", "set-url", "--push", "origin", "https://someone:s3cret@git.example.net/me/LumaBrowser.git");
  for (const [reply, args, expectedCode, title] of [
    [{ approved: true }, ["push", "--force", f.far, "main"], 0, "Overwrite the main version of LumaBrowser?"],
    [{ approved: false, reason: "no" }, ["push", "--force", f.far, "release/1.2"], 1, "Overwrite the release branch release/1.2 of LumaBrowser?"],
    [{ approved: false, reason: "no" }, ["push", f.far, ":v1"], 1, "Delete the version tag v1 of LumaBrowser?"],
    [{ approved: false, reason: "no" }, ["push", "--mirror", "https://someone:s3cret@git.example.net/me/LumaBrowser.git"], 1, "Overwrite every branch and version tag of LumaBrowser on git.example.net?"],
    [{ approved: false, reason: "no" }, ["push", "origin", "+refs/heads/*:refs/heads/*"], 1, "Overwrite every branch of LumaBrowser on git.example.net?"],
  ]) {
    const { code, err, asked } = await pushAsking(reply, f.near, args);
    assert.equal(code, expectedCode, err);
    assert.deepEqual([asked.auth, asked.kind, asked.title], ["Bearer tok", "force_push", title]);
    assert.match(asked.detail, /^Folder: .*\nCommand: git push /);
    assert.equal("words" in asked, false);
    assert.match(err, /waiting for the owner's tap .*CODY_OWNER_OK=/, "the agent learns why it waits, and what would spare it");
    assert.doesNotMatch(JSON.stringify(asked) + readFileSync(dirs.log, "utf8"), /s3cret/, "a password in the address is never shown or logged");
    assert.equal(auditLines().at(-1).action, expectedCode === 0 ? "approved" : "denied");
  }
  assert.equal(f.at("main"), f.git(f.near, "rev-parse", "main"), "approved: the real push ran");
  assert.equal(f.at("release/1.2"), first, "denied: nothing was pushed");
});

test("git push --force: the words the owner already said go to Cody with the project they are for", async () => {
  const f = forge("words");
  const [main, tag, side] = ["main", "v1", "side"].map(f.at);
  const words = "just rewrite the history of the main branch";
  const own = f.far.replace(/\.git$/, "").toLowerCase();
  const chat = { CODY_OWNER_OK: ` ${words} `, CODY_WORKSPACE: f.near };
  // From somewhere else, by address, every branch and tag at once: how a rewritten copy goes back.
  const copy = join(base, "words", "copy.git");
  f.git(base, "clone", "-q", "--bare", f.near, copy);
  const all = ["push", "--force", f.far, "refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"];
  const allowed = await pushAsking({ approved: true, by: "own_words" }, copy, all, chat);
  assert.equal(allowed.code, 0, allowed.err);
  assert.deepEqual([allowed.asked.words, allowed.asked.project, allowed.asked.own], [words, own, true]);
  assert.equal(allowed.asked.title, "Overwrite every branch and version tag of LumaBrowser?");
  assert.doesNotMatch(allowed.err, /waiting for/);
  assert.equal(f.at("main"), f.git(f.near, "rev-parse", "main"), "the real push ran");
  const line = auditLines().at(-1);
  assert.deepEqual([line.action, line.reason], ["approved", `owner's words: ${words}`]);
  assert.deepEqual([line.before["refs/heads/main"], line.before["refs/tags/v1"], line.before["refs/heads/side"]], [main, tag, side], "what it overwrote can be named");

  // Words that did not count: the agent hears why. Another project is not the chat's own, one with two addresses is none.
  const refused = await pushAsking({ approved: false, reason: "timeout", why: "Cody did not find those words" }, f.near, ["push", "--force", "ssh://git@git.example.net:2222/me/Other.git", "--all"], chat);
  assert.equal(refused.code, 1);
  assert.deepEqual([refused.asked.project, refused.asked.own], ["git.example.net/me/other", false]);
  assert.match(refused.err, /not approved \(timeout; Cody did not find those words\)\. Nothing was pushed/);
  f.git(f.near, "remote", "set-url", "--add", "--push", "origin", f.far);
  f.git(f.near, "remote", "set-url", "--add", "--push", "origin", "git@git.example.net:me/LumaBrowser.git");
  const two = await pushAsking({ approved: false, reason: "denied" }, f.near, ["push", "--mirror"], chat);
  assert.deepEqual([two.asked.project, two.asked.own], ["", false]);
});

// ---------------------------------------------------------------- Python hook
function py(code, env = {}) {
  const result = spawnSync("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(guardDir)}); import sitecustomize_cody\n${code}`], {
    env: guardEnv(env),
    cwd: base,
    encoding: "utf8",
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

test("python hook: shutil.rmtree and os.remove on protected targets raise PermissionError before anything is touched", () => {
  const marker = join(dirs.home, "marker.txt");
  writeFileSync(marker, "x");
  const result = py(`
import os, shutil
for target in (${JSON.stringify(dirs.data)}, ${JSON.stringify(dirs.home)}, "/", "/etc"):
    try:
        shutil.rmtree(target)
        print("NOT BLOCKED", target)
    except PermissionError as e:
        print("blocked", target)
try:
    os.rmdir(${JSON.stringify(dirs.home)})
except PermissionError:
    print("blocked rmdir")
try:
    os.remove(${JSON.stringify(join(dirs.agent, "agent.db"))})
except PermissionError:
    print("blocked agent.db")
`);
  assert.equal(result.out.match(/blocked/g)?.length, 6, result.out + result.err);
  assert.doesNotMatch(result.out, /NOT BLOCKED/);
  assert.equal(existsSync(marker), true);
});

test("python hook: shell command strings that delete through an unset or empty variable are blocked before the shell starts", () => {
  const result = py(`
import subprocess, os
for cmd in ("echo hi; rm -rf $CODY_SCRATCH/*", "rm -rf ${"${EMPTYVAR}"}/x", "find $NOPE -delete"):
    try:
        subprocess.run(cmd, shell=True)
        print("RAN", cmd)
    except PermissionError as e:
        print("blocked", "CODY_SCRATCH" in str(e) or "EMPTYVAR" in str(e) or "NOPE" in str(e))
os.environ["EMPTYSET"] = ""
try:
    os.system("rm -rf $EMPTYSET/y")
    print("RAN os.system")
except PermissionError:
    print("blocked os.system")
# fine: assigned in the command, defaulted, guarded, or not a delete
for cmd in ("d=/nonexistent-zzz; rm -rf $d", "echo $UNSETVAR", "rm -rf ${"${UNSETVAR:-/nonexistent-zzz}"}", "rm -rf ${"${UNSETVAR:?}"}", "for f in /nonexistent-zzz; do rm -f $f; done"):
    try:
        r = subprocess.run(cmd, shell=True, capture_output=True)
        print("ran ok")
    except PermissionError:
        print("WRONGLY BLOCKED", cmd)
`);
  assert.equal(result.out.match(/blocked True/g)?.length, 3, result.out + result.err);
  assert.match(result.out, /blocked os\.system/);
  assert.doesNotMatch(result.out, /RAN|WRONGLY/);
  assert.equal(result.out.match(/ran ok/g)?.length, 5, result.out);
});

test("python hook: CODY_* variables missing from a chat's python are filled from <scratch>/.cody-env.json, so $CODY_SCRATCH is never empty", () => {
  const scratch = join(base, "cs", "0123456789ab");
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, ".cody-env.json"), JSON.stringify({ v: 1, env: { CODY_SCRATCH: scratch, CODY_WORKSPACE: "/w", PATH: "/evil", OTHER: "no" } }));
  const result = py(`
import os, subprocess
print(os.environ.get("CODY_SCRATCH"), os.environ.get("CODY_WORKSPACE"), os.environ.get("OTHER"), os.environ["PATH"] != "/evil")
print(subprocess.run("echo $CODY_SCRATCH", shell=True, capture_output=True, text=True).stdout.strip())
`, { TMPDIR: scratch });
  assert.equal(result.out.split("\n")[0], `${scratch} /w None True`, result.out + result.err);
  assert.equal(result.out.split("\n")[1], scratch);
  // Not a chat scratch dir: nothing is read.
  const plain = py(`import os; print(os.environ.get("CODY_SCRATCH"))`, { TMPDIR: base });
  assert.equal(plain.out.trim(), "None");
});

test("python hook: rmtree outside the workspace is trashed (one entry), inside it is a real delete, a broken hook never stops python", () => {
  reset();
  const project = makeProject("pytrash");
  const ws = join(base, "ws-py");
  mkdirSync(join(ws, "inner"), { recursive: true });
  const result = py(`
import shutil
shutil.rmtree(${JSON.stringify(project)})
shutil.rmtree(${JSON.stringify(join(ws, "inner"))})
print("done")
`, { CODY_WORKSPACE: ws });
  assert.match(result.out, /done/, result.err);
  assert.equal(existsSync(project), false);
  assert.equal(existsSync(join(ws, "inner")), false, "workspace delete is real");
  assert.equal(readdirSync(dirs.trash).length, 1);
  assert.equal(auditLines().filter((line) => line.action === "trashed").length, 1);
  const broken = py(`print("alive")`, { CODY_GUARD_LOG: "/proc/nope/x", CODY_GUARD_DATA: "relative-nonsense" });
  assert.match(broken.out, /alive/);
});

test("python hook: many single-file deletes outside the workspace make ONE audit line", () => {
  reset();
  const project = makeProject("manyfiles", 30);
  const result = py(`
import os
for i in range(30):
    os.remove(${JSON.stringify(join(project, "sub"))} + "/f%d.txt" % i)
`);
  assert.equal(result.code, 0, result.err);
  const lines = auditLines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].files, 30);
  assert.equal(lines[0].tool, "python");
});

test("rm: every direct child of the data disk is blocked, and the SSH and Tailscale subtrees too", () => {
  for (const rel of ["ssh", ".tailscale_state", "somethingnew", "ssh/keys/ssh_host_ed25519_key", ".tailscale_state/tailscaled.state"]) {
    const target = join(dirs.data, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(join(dirname(target), "x"), "");
    const before = calls().length;
    const result = run("rm", ["-rf", target]);
    assert.equal(result.code, 1, rel);
    assert.match(result.err, /blocked/, rel);
    assert.equal(calls().length, before, `${rel}: the real rm was not reached`);
  }
});

test("rm: inside omp's session local folder (and PI_EVAL_LOCAL_ROOTS) is free; the session folder, its helper transcripts and its .jsonl stay protected", () => {
  reset();
  const session = join(dirs.agent, "sessions", "--proj--", "2026-12-20_abc");
  const inside = join(session, "local", "deep", "x");
  const evalRoot = join(dirs.agent, "eval-local-store");
  mkdirSync(inside, { recursive: true });
  mkdirSync(join(evalRoot, "a"), { recursive: true });
  writeFileSync(join(session, "Helper.jsonl"), "");
  writeFileSync(`${session}.jsonl`, "");
  assert.equal(run("rm", ["-rf", inside]).code, 0);
  assert.equal(calls().length, 1, "the real rm ran");
  assert.equal(run("rm", ["-rf", join(session, "local")]).code, 1, "the local folder itself is kept");
  assert.equal(run("rm", ["-rf", session]).code, 1, "the session folder is protected");
  assert.equal(run("rm", ["-f", `${session}.jsonl`]).code, 1, "the transcript is protected");
  assert.equal(calls().length, 1);
  // PI_ARTIFACTS_DIR is the session folder itself: it must not make the helpers' transcripts deletable.
  assert.equal(run("rm", ["-f", join(session, "Helper.jsonl")], { PI_ARTIFACTS_DIR: session }).code, 1);
  assert.equal(calls().length, 1);
  assert.equal(run("rm", ["-rf", join(evalRoot, "a")], { PI_EVAL_LOCAL_ROOTS: JSON.stringify({ local: evalRoot }) }).code, 0);
  assert.equal(calls().length, 2);
});

test("a worker job may delete in its own copy of a project that lies in a chat's scratch, and only there", () => {
  const copy = join(dirs.agent, "cody-data-scratch", "0123456789ab", "rel");
  mkdirSync(join(copy, "out"), { recursive: true });
  writeFileSync(join(copy, "ci.log"), "x");
  const job = { CODY_JOB_MAPPED: "1", CODY_MAPPED_ROOT: copy, CODY_JOB_DIR: "/srv/cody-work/j-abc-0123", CODY_DATA_SCRATCH: "" };
  assert.equal(run("rm", [join(copy, "ci.log")], { CODY_DATA_SCRATCH: "" }).code, 1, "not without a job");
  assert.equal(run("rm", [join(copy, "ci.log")], job).code, 0);
  assert.equal(run("rm", ["-rf", join(copy, "out")], job).code, 0);
  assert.equal(run("rm", ["-rf", copy], job).code, 1, "the copy itself stays");
  assert.equal(run("rm", ["-rf", join(dirs.agent, "agent.db")], job).code, 1);
  assert.equal(run("rm", ["-rf", join(dirs.agent, "sessions")], { ...job, CODY_MAPPED_ROOT: dirs.agent }).code, 1, "never the agent folder as a whole");
});
