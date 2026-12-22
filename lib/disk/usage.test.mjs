import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const usage = await jiti.import("./usage.ts");
const { PathMentions } = await jiti.import("./mentions.ts");
const { removeTree } = await jiti.import("./walk.ts");
const { projectsOf, cacheFolders } = await jiti.import("./projects.ts");

// tmpfs when there is one: some disks (ZFS) report a fresh file's allocation late, which the size assertions below cannot wait for.
const base = fs.realpathSync(fs.mkdtempSync(path.join(fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir(), "cody-usage-test-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const scanner = path.resolve(import.meta.dirname, "../../bin/cody-disk-usage.mjs");

const home = path.join(base, "home");
const agentDir = path.join(base, "agent");
const tmpDir = path.join(base, "tmp");
const outside = path.join(base, "outside");
const context = { home, agentDir, tmpDir };
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.CODY_PACKAGE_DIR = path.resolve(import.meta.dirname, "../..");

const HOUR = 3_600_000;
const NOW = Date.now() + 2 * HOUR; // "now" for the fixture: what it holds was written two hours ago, well past the 15-minute rule.
const at = (rel) => path.join(home, rel);

function put(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, randomBytes(bytes));
}

function build() {
  fs.rmSync(base, { recursive: true, force: true });
  for (const dir of [home, agentDir, tmpDir, outside]) fs.mkdirSync(dir, { recursive: true });
  put(at("rusty/Cargo.toml"), 10);
  put(at("rusty/src/main.rs"), 8_000);
  put(at("rusty/.git/HEAD"), 10);
  put(at("rusty/target/debug/big.bin"), 200_000);
  put(at("rusty/target-fast/.rustc_info.json"), 10);
  put(at("rusty/target-fast/big.bin"), 30_000);
  put(at("web/package.json"), 10);
  put(at("web/node_modules/dep/index.js"), 120_000);
  put(at("web/src/app.ts"), 4_000);
  put(at("plain/target/thing.bin"), 50_000);
  put(at("docs/big.txt"), 300_000);
  put(at(".cache/pip/http/data.bin"), 90_000);
  put(at(".cache/uv/wheels/w.bin"), 60_000);
  put(at(".cache/jdk-21/bin/java"), 70_000);
  put(at(".cache/venv/pyvenv.cfg"), 10);
  put(at(".omp/agent/sessions/a.jsonl"), 40_000);
  put(at(".omp/node_modules/x/index.js"), 1_000);
  put(at(".omp/package.json"), 10);
  put(path.join(agentDir, "sessions/a.jsonl"), 40_000);
  put(path.join(agentDir, "blobs/b"), 10_000);
  put(path.join(outside, "secret.txt"), 500_000);
  fs.symlinkSync(outside, at("escape"));
}

function scan() {
  const spec = { ...usage.scanSpec(context), minBytes: 1, deadlineMs: 60_000 };
  const files = usage.usageFiles();
  execFileSync(process.execPath, [scanner, "scan", "--spec", JSON.stringify(spec), "--out", files.result, "--partial", files.partial]);
  return files;
}

const find = (node, ...names) => names.reduce((current, name) => current?.children?.find((child) => child.name === name), node);
const homeRoot = (data) => data.roots.find((root) => root.label === "home").node;

test("the scanner reports sizes and build output, never follows a link, and leaves no progress file", () => {
  build();
  const files = scan();
  assert.equal(fs.existsSync(files.partial), false);
  assert.equal(fs.statSync(files.result).mode & 0o777, 0o600);
  const data = usage.readScan();
  assert.equal(data.complete, true);
  const homeNode = homeRoot(data);
  assert.ok(homeNode.bytes >= 200_000 + 120_000 + 300_000, "the files under home are counted");
  assert.ok(homeNode.bytes < 500_000 + 200_000 + 120_000 + 300_000 + 500_000, "what the link points at is not counted");
  const sorted = homeNode.children.map((child) => child.bytes);
  assert.deepEqual(sorted, [...sorted].sort((a, b) => b - a), "biggest first");
  const builds = projectsOf(data, context).flatMap((project) => project.builds.map((entry) => path.relative(home, entry.path))).sort();
  assert.deepEqual(builds, ["rusty/target", "rusty/target-fast", "web/node_modules"]);
  assert.deepEqual(cacheFolders(data, context).map((cache) => cache.rel).sort(), [".cache/pip", ".cache/uv"]);
  assert.ok(data.watched[agentDir].bytes >= 50_000);
});

test("a folder's own change time leaves out build output and git's folder", () => {
  build();
  const past = new Date(Date.now() - 40 * 24 * HOUR);
  for (const rel of ["rusty/Cargo.toml", "rusty/src/main.rs", "rusty/src", "rusty"]) fs.utimesSync(at(rel), past, past);
  scan();
  const rusty = find(homeRoot(usage.readScan()), "rusty");
  assert.ok(Math.abs(rusty.ownChangedMs - past.getTime()) < 1000);
  assert.ok(rusty.changedMs > rusty.ownChangedMs);
});

test("a scan runs one at a time, and a finished one replaces the progress", async () => {
  build();
  assert.equal(usage.readScan(), null, "never measured");
  const finished = Promise.withResolvers();
  assert.equal(usage.startUsageScan(context, finished.resolve), "started");
  assert.equal(usage.startUsageScan(context), "running", "a second scan waits for the first");
  assert.equal(usage.readScanState().running, true);
  // The scanner process is unref'd: something else has to keep the test alive until it ends.
  const alive = setInterval(() => {}, 1_000);
  await finished.promise;
  clearInterval(alive);
  assert.equal(usage.scanRunning(), false);
  assert.equal(usage.readScan().complete, true);
  assert.equal(fs.existsSync(usage.usageFiles().partial), false);
  assert.deepEqual(fs.readdirSync(agentDir).filter((name) => name.endsWith(".tmp")), [], "no half-written file is left");
});

test("pruning removes a dead scan's progress file at once and results 30 days old", () => {
  build();
  const files = usage.usageFiles();
  const older = path.join(agentDir, "cody-disk-usage-tmp.json");
  for (const file of [files.result, files.partial, older]) fs.writeFileSync(file, "{}");
  usage.pruneUsageCache(Date.now() + 5 * 60_000);
  assert.equal(fs.existsSync(files.partial), false);
  assert.equal(fs.existsSync(files.result), true);
  assert.equal(fs.existsSync(older), true);
  usage.pruneUsageCache(Date.now() + 31 * 24 * HOUR);
  assert.equal(fs.existsSync(older), false);
  assert.equal(fs.existsSync(files.result), false);
});

const idle = { ids: new Set(), cwds: new Set(), dirs: new Set() };
function measureReal(target) {
  return Promise.resolve(JSON.parse(execFileSync(process.execPath, [scanner, "measure", target], { encoding: "utf8" }).trim().split("\n").pop()));
}
function deps(over = {}) {
  return { context, liveSessions: () => idle, processes: async () => new PathMentions([{ path: home }, { path: tmpDir }]), measure: measureReal, remove: removeTree, isMountPoint: () => false, uvClean: null, now: () => NOW, ...over };
}
const check = async (target, over) => {
  const these = deps(over);
  return usage.checkClearable(target, these, usage.freshMentions(these));
};
const refusal = async (target, over) => (await check(target, over)).refused?.code;

test("clearing refuses everything that is not build output or a package cache", async () => {
  build();
  const rusty = at("rusty");
  assert.equal((await check(path.join(rusty, "target"))).plan.rule, "cargo-target");
  assert.equal((await check(path.join(rusty, "target-fast"))).plan.rule, "cargo-target", "Cargo's own marker inside");
  assert.equal((await check(at(".cache/pip"))).plan.rule, "pip");
  for (const refused of [at(".cache/jdk-21"), at(".cache/venv"), at(".cache/jdk-21/bin"), at(".omp/node_modules"), at(".omp/agent/sessions"), at(".omp"), at("docs"), at("plain/target"), rusty, path.join(rusty, ".git"), path.join(rusty, "src"), path.join(rusty, "Cargo.toml")]) {
    assert.equal(await refusal(refused), "not-recognised", refused);
  }
  assert.equal(await refusal(home), "outside", "home itself");
  assert.equal(await refusal(base), "outside", "above home");
  assert.equal(await refusal(outside), "outside", "a folder outside home and temp");
  assert.equal(await refusal(agentDir), "outside", "the engine's folder");
  assert.equal(await refusal(path.join(agentDir, "sessions")), "outside");
  assert.equal(await refusal("relative/target"), "outside");
  assert.equal(await refusal(`${rusty}/../rusty/target`), "outside", "an unnormalised path");
  assert.equal(await refusal(42), "outside");
  assert.equal(await refusal(path.join(rusty, "nope")), "missing");
});

test("clearing never follows a link: not as the item, not as a parent", async () => {
  build();
  const victim = path.join(outside, "target");
  put(path.join(outside, "Cargo.toml"), 10);
  put(path.join(victim, "x.bin"), 1000);
  fs.symlinkSync(victim, at("rusty/linked-target"));
  assert.equal(await refusal(at("rusty/linked-target")), "symlink");
  fs.symlinkSync(outside, at("via"));
  assert.equal(await refusal(at("via/target")), "symlink", "a link in the middle of the path");
  assert.equal((await usage.clearUsageItem(at("via/target"), deps())).cleared, false);
  assert.equal(fs.existsSync(path.join(victim, "x.bin")), true, "what the link points at is untouched");
  // A link swapped in after the checks is caught by the last look before the delete.
  const target = at("rusty/target");
  const answer = await usage.clearUsageItem(target, deps({
    measure: async (folder) => {
      const measured = await measureReal(folder);
      fs.rmSync(target, { recursive: true, force: true });
      fs.symlinkSync(outside, target);
      return measured;
    },
  }));
  assert.equal(answer.refused.code, "symlink");
  assert.equal(fs.existsSync(path.join(outside, "secret.txt")), true);
});

test("clearing refuses what changed lately, what a process or a chat uses, and anything it cannot judge", async () => {
  build();
  const target = at("rusty/target");
  const recent = await check(target, { now: () => Date.now() + 5.5 * 60_000 });
  assert.deepEqual(recent.refused, { code: "recent", detail: 5 }, "minutes since the last change");
  assert.equal(await refusal(target, { now: () => Date.now() + 16 * 60_000 }), undefined);
  assert.equal(await refusal(at(".cache/pip"), { now: () => Date.now() + 60_000 }), "recent");
  assert.equal(await refusal(at(".cache/pip"), { now: () => Date.now() + 3 * 60_000 }), undefined, "a cache is quiet after two minutes");

  const mentions = new PathMentions([{ path: home }, { path: tmpDir }]);
  mentions.addText(`cargo run --manifest-path ${home}/rusty/target/debug/app`);
  assert.equal(await refusal(target, { processes: async () => mentions }), "in-use");
  assert.equal(await refusal(at("web/node_modules"), { processes: async () => mentions }), undefined, "another folder is not in use");

  assert.equal(await refusal(target, { liveSessions: () => ({ ...idle, cwds: new Set([at("rusty/target/debug")]) }) }), "chat-cwd");
  assert.equal(await refusal(target, { liveSessions: () => null }), "process-table", "the chat registry cannot be read");
  assert.equal(await refusal(target, { processes: async () => null }), "process-table", "the process table cannot be trusted");
  assert.equal(await refusal(target, { measure: async () => null }), "unmeasurable");
  assert.equal(await refusal(target, { measure: async (t) => ({ ...(await measureReal(t)), complete: false }) }), "unmeasurable");
  assert.equal(await refusal(target, { measure: async (t) => ({ ...(await measureReal(t)), crossedDevice: true }) }), "mount");
  assert.equal(fs.existsSync(target), true, "nothing was deleted by any of these");
});

test("clearing frees exactly what was measured, reports it, and updates the cached tree", async () => {
  build();
  scan();
  const target = at("rusty/target");
  const before = usage.readScan();
  const rustyBefore = find(homeRoot(before), "rusty").bytes;
  const plan = (await check(target)).plan;
  assert.ok(plan.bytes >= 200_000);

  const answer = await usage.clearUsageItem(target, deps());
  assert.equal(answer.cleared, true);
  assert.equal(answer.freedBytes, plan.bytes);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(at("rusty/Cargo.toml")), true, "the project beside it is untouched");
  assert.equal(fs.existsSync(path.join(outside, "secret.txt")), true);

  const after = usage.readScan();
  assert.equal(find(homeRoot(after), "rusty", "target"), undefined, "gone from the tree");
  assert.equal(find(homeRoot(after), "rusty").bytes, rustyBefore - plan.bytes, "and the folder above it shrank");
  assert.ok(!after.candidates.some((item) => item.path === target));
  assert.equal((await usage.clearUsageItem(target, deps())).refused.code, "missing");
});

test("a cache with a disk mounted on it is emptied, never removed", async () => {
  build();
  const cache = at(".cache/pip");
  const answer = await usage.clearUsageItem(cache, deps({ isMountPoint: (folder) => folder === cache }));
  assert.equal(answer.cleared, true);
  assert.ok(answer.freedBytes >= 90_000);
  assert.deepEqual(fs.readdirSync(cache), []);
});

test("uv's cache is cleared by uv, and a uv that will not is in use", async () => {
  build();
  const cache = at(".cache/uv");
  const removed = [];
  const refused = await usage.clearUsageItem(cache, deps({ uvClean: async () => false, remove: async (folder) => removed.push(folder) }));
  assert.deepEqual(refused.refused, { code: "in-use", detail: "uv" });
  assert.equal(fs.existsSync(path.join(cache, "wheels/w.bin")), true);
  assert.deepEqual(removed, [], "never deleted from outside");
  const answer = await usage.clearUsageItem(cache, deps({ uvClean: async (folder) => (await removeTree(folder), true) }));
  assert.equal(answer.cleared, true);
});

test("deletes wait for one another", async () => {
  build();
  const release = Promise.withResolvers();
  const first = usage.clearUsageItem(at("rusty/target"), deps({ measure: async (t) => (await release.promise, measureReal(t)) }));
  let secondDone = false;
  const second = usage.clearUsageItem(at("web/node_modules"), deps()).then((answer) => ((secondDone = true), answer));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(secondDone, false);
  release.resolve();
  assert.equal((await first).cleared, true);
  assert.equal((await second).cleared, true);
});
