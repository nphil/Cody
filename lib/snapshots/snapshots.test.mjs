import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const base = fs.mkdtempSync(path.join(os.tmpdir(), "cody-snapshots-test-"));
const trashDir = path.join(base, "trash");
process.env.CODY_TRASH_DIR = trashDir;
after(() => fs.rmSync(base, { recursive: true, force: true }));

const { getSnapshotHealth, listVersions, restore } = await jiti.import("./index.ts");
const { parseSnapshotName, parseZfsMounts, discoverSnapshotRoots, rootsFromMountinfo } = await jiti.import("./roots.ts");

const HOUR = 3_600_000;
let counter = 0;

/** A fake disk: `<live>` plus `<snaps>/<name>/` copies, wired to the roots the way a ZFS mount is. */
function disk(snapshots = {}) {
  const dir = path.join(base, `disk-${counter++}`);
  const live = path.join(dir, "live");
  const snaps = path.join(dir, "snaps");
  fs.mkdirSync(live, { recursive: true });
  fs.mkdirSync(snaps, { recursive: true });
  for (const [name, files] of Object.entries(snapshots)) {
    const snap = path.join(snaps, name);
    fs.mkdirSync(snap, { recursive: true });
    write(snap, files);
  }
  return { live: fs.realpathSync(live), snaps, roots: [{ mountpoint: fs.realpathSync(live), snapshotDir: snaps, datasetRoot: "/" }] };
}

function write(root, files) {
  for (const [name, spec] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { text, mtime } = typeof spec === "string" ? { text: spec, mtime: undefined } : spec;
    fs.writeFileSync(file, text);
    if (mtime) fs.utimesSync(file, mtime / 1000, mtime / 1000);
  }
}

const at = (date) => `autosnap_${date}_hourly`;

/** The snapshots something looked into while `run` ran, one entry per look (a look attaches a real ZFS snapshot on the server). */
async function looks(t, snaps, run) {
  const seen = [];
  const mocks = ["statSync", "lstatSync", "readdirSync", "existsSync", "openSync"].map((method) => {
    const real = fs[method];
    return t.mock.method(fs, method, function (target, ...rest) {
      if (String(target).startsWith(snaps + path.sep)) seen.push(path.relative(snaps, String(target)).split(path.sep)[0]);
      return real.call(this, target, ...rest);
    });
  });
  try {
    await run();
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }
  return seen;
}

test("snapshot names give their time: sanoid in local time, other stamps too, else the folder's own time", () => {
  const sanoid = parseSnapshotName("autosnap_2026-12-20_15:07:03_hourly", null);
  assert.equal(sanoid.takenAt, new Date(2026, 11, 20, 15, 7, 3).getTime());
  assert.equal(sanoid.kind, "hourly");
  assert.equal(parseSnapshotName("backup-2026-01-02-0304", null).takenAt, new Date(2026, 0, 2, 3, 4, 0).getTime());
  assert.equal(parseSnapshotName("nk_20261223T165753Z", null).takenAt, Date.UTC(2026, 11, 23, 16, 57, 53));
  assert.equal(parseSnapshotName("before-upgrade", 1234).takenAt, 1234);
  assert.equal(parseSnapshotName("before-upgrade", null), null);
});

test("zfs mounts are read from mountinfo, a bind mount of one folder keeps its dataset root", () => {
  const text = [
    "36646 36460 0:62 / /data rw,noatime - zfs nvme/appdata/cody rw",
    "36649 36460 0:62 /workspace /work\\040space rw - zfs nvme/appdata/cody rw",
    "36500 36460 0:5 / /proc rw - proc proc rw",
  ].join("\n");
  assert.deepEqual(parseZfsMounts(text).map((m) => [m.root, m.mountpoint]), [["/", "/data"], ["/workspace", "/work space"]]);
});

test("in a container only a mount shared with the host may be looked into, and attached snapshots are no disks", () => {
  const table = (options) => [
    `36646 36460 0:62 / /data rw,noatime${options} - zfs nvme/appdata/cody rw`,
    `36649 36460 0:62 /workspace /workspace rw - zfs nvme/appdata/cody rw`,
    "34811 36646 0:249 / /data/.zfs/snapshot/autosnap_2026-12-20_04:12:37_daily rw master:218 - zfs nvme/appdata/cody@autosnap_2026-12-20_04:12:37_daily rw",
  ].join("\n");
  const asked = [];
  const hasDirectory = (target) => { asked.push(target); return true; };
  const openable = (options, inContainer) => rootsFromMountinfo(table(options), inContainer, hasDirectory).map((root) => [root.mountpoint, root.snapshotDir, root.openable]);
  const dir = "/data/.zfs/snapshot";
  assert.deepEqual(openable(" master:7", true), [["/data", dir, true], ["/workspace", dir, true]]);
  assert.deepEqual(openable(" shared:7", true), [["/data", dir, true], ["/workspace", dir, true]]);
  assert.deepEqual(openable("", true), [["/data", dir, false], ["/workspace", dir, false]]);
  assert.deepEqual(openable("", false), [["/data", dir, true], ["/workspace", dir, true]]);
  assert.deepEqual([...new Set(asked)], [dir]);
});

test("a disk mounted privately and shared: the shared mount is the one used, whichever comes first", () => {
  const lines = ["1 0 0:62 / /private rw - zfs tank/cody rw", "2 0 0:62 / /shared rw master:7 - zfs tank/cody rw"];
  for (const order of [lines, [...lines].reverse()]) {
    const roots = rootsFromMountinfo(order.join("\n"), true, () => true);
    assert.deepEqual(new Set(roots.map((root) => root.snapshotDir)), new Set(["/shared/.zfs/snapshot"]));
    assert.ok(roots.every((root) => root.openable));
  }
});

test("snapshots that must not be opened are never looked into: seen, not readable, nothing to restore", async (t) => {
  const d = disk({ [at("2026-12-20_15:00:00")]: { "a.txt": "old" }, "before-upgrade": { "a.txt": "older" } });
  write(d.live, { "a.txt": "new" });
  const roots = d.roots.map((root) => ({ ...root, openable: false }));
  const seen = await looks(t, d.snaps, async () => {
    const health = getSnapshotHealth(new Date(2026, 11, 20, 16).getTime(), roots);
    assert.deepEqual([health.visible, health.readable, health.stale, health.count], [true, false, false, 1]);
    assert.deepEqual(listVersions(path.join(d.live, "a.txt"), undefined, roots).versions, []);
    await assert.rejects(restore(path.join(d.live, "a.txt"), at("2026-12-20_15:00:00"), "alongside", undefined, roots), { code: "not_readable" });
  });
  assert.deepEqual(seen, []);
  assert.deepEqual(fs.readdirSync(d.live), ["a.txt"]);
});

test("the health check looks into one snapshot per run, and dates a name without a time once", async (t) => {
  const d = disk({
    [at("2026-12-20_13:00:00")]: { "a.txt": "1" },
    [at("2026-12-20_14:00:00")]: { "a.txt": "1" },
    [at("2026-12-20_15:00:00")]: { "a.txt": "1" },
    "before-upgrade": { "a.txt": "1" },
  });
  fs.utimesSync(path.join(d.snaps, "before-upgrade"), 1000, 1000);
  const now = new Date(2026, 11, 20, 16).getTime();
  const first = await looks(t, d.snaps, () => { assert.deepEqual([getSnapshotHealth(now, d.roots).readable, getSnapshotHealth(now, d.roots).count], [true, 4]); });
  assert.deepEqual(first.sort(), [at("2026-12-20_15:00:00"), "before-upgrade"]);
  fs.mkdirSync(path.join(d.snaps, at("2026-12-20_16:00:00")));
  const later = await looks(t, d.snaps, () => {
    const health = getSnapshotHealth(now, d.roots);
    assert.deepEqual([health.readable, health.newestName, health.count], [true, at("2026-12-20_16:00:00"), 5]);
  });
  assert.deepEqual(later, []);
});

test("CODY_SNAPSHOT_ROOTS replaces discovery, longest mountpoint first", () => {
  const saved = process.env.CODY_SNAPSHOT_ROOTS;
  process.env.CODY_SNAPSHOT_ROOTS = JSON.stringify([{ mountpoint: "/a", snapshotDir: "/s1" }, { mountpoint: "/a/b", snapshotDir: "/s2", datasetRoot: "/b" }, { nope: 1 }]);
  try {
    assert.deepEqual(discoverSnapshotRoots().map((r) => [r.mountpoint, r.datasetRoot]), [["/a/b", "/b"], ["/a", "/"]]);
    process.env.CODY_SNAPSHOT_ROOTS = "not json";
    assert.deepEqual(discoverSnapshotRoots(), []);
  } finally {
    if (saved === undefined) delete process.env.CODY_SNAPSHOT_ROOTS;
    else process.env.CODY_SNAPSHOT_ROOTS = saved;
  }
});

test("versions: newest first, identical copies collapse, and a copy equal to the current one is left out", () => {
  const d = disk({
    [at("2026-12-20_10:00:00")]: { "docs/a.txt": { text: "old", mtime: 1_000_000 } },
    [at("2026-12-20_11:00:00")]: { "docs/a.txt": { text: "old", mtime: 1_000_000 } },
    [at("2026-12-20_12:00:00")]: { "docs/a.txt": { text: "mid!", mtime: 2_000_000 } },
    [at("2026-12-20_13:00:00")]: { "docs/a.txt": { text: "new!!", mtime: 3_000_000 } },
    [at("2026-12-20_14:00:00")]: { "other.txt": "x" },
  });
  write(d.live, { "docs/a.txt": { text: "new!!", mtime: 3_000_000 } });
  const result = listVersions(path.join(d.live, "docs/a.txt"), undefined, d.roots);
  assert.deepEqual(result.versions.map((v) => [v.snapshot, v.size]), [[at("2026-12-20_12:00:00"), 4], [at("2026-12-20_11:00:00"), 3]]);
  assert.equal(result.current.size, 5);
});

test("a deleted file lists every distinct version and no current copy; a folder lists as a folder", () => {
  const d = disk({
    [at("2026-12-20_10:00:00")]: { "proj/one.txt": "1" },
    [at("2026-12-20_11:00:00")]: { "proj/one.txt": "1", "proj/two.txt": "22" },
  });
  const folder = listVersions(path.join(d.live, "proj"), undefined, d.roots);
  assert.equal(folder.current, null);
  assert.deepEqual(folder.versions.map((v) => [v.kind, v.entries]), [["dir", 2], ["dir", 1]]);
});

test("confinement: relative paths, other disks, the disk root, .zfs and symlinks out of the disk are refused", () => {
  const d = disk({ [at("2026-12-20_10:00:00")]: { "a.txt": "1" } });
  const outside = path.join(base, `outside-${counter++}`);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "s");
  fs.symlinkSync(outside, path.join(d.live, "link"));
  const code = (fn) => { try { fn(); } catch (error) { return error.code; } return null; };
  assert.equal(code(() => listVersions("a.txt", undefined, d.roots)), "invalid_path");
  assert.equal(code(() => listVersions(path.join(outside, "secret.txt"), undefined, d.roots)), "not_snapshotted");
  assert.equal(code(() => listVersions(d.live, undefined, d.roots)), "invalid_path");
  assert.equal(code(() => listVersions(path.join(d.live, ".zfs/snapshot/x"), undefined, d.roots)), "invalid_path");
  assert.equal(code(() => listVersions(path.join(d.live, "link/secret.txt"), undefined, d.roots)), "not_snapshotted");
  assert.equal(code(() => listVersions(path.join(d.live, "a.txt"), { isAllowed: () => false }, d.roots)), "access_denied");
  assert.equal(code(() => listVersions(path.join(d.live, "../../../etc/passwd"), undefined, d.roots)), "not_snapshotted");
});

test("restore refuses a snapshot name that is not in the listing, including path tricks", async () => {
  const d = disk({ [at("2026-12-20_10:00:00")]: { "a.txt": "1" } });
  for (const name of ["../snaps/" + at("2026-12-20_10:00:00"), "..", "nope"]) {
    await assert.rejects(restore(path.join(d.live, "a.txt"), name, undefined, undefined, d.roots), { code: "snapshot_not_found" });
  }
});

test("in-place restores a deleted file with its mode and time, and refuses when something is there", async () => {
  const snapshot = at("2026-12-20_10:00:00");
  const d = disk({ [snapshot]: { "dir/run.sh": { text: "echo", mtime: 5_000_000 } } });
  fs.chmodSync(path.join(d.snaps, snapshot, "dir/run.sh"), 0o750);
  const target = path.join(d.live, "dir/run.sh");
  const result = await restore(target, snapshot, undefined, undefined, d.roots);
  assert.equal(result.mode, "in-place");
  assert.equal(result.path, target);
  assert.equal(fs.readFileSync(target, "utf8"), "echo");
  assert.equal(fs.statSync(target).mode & 0o777, 0o750);
  assert.equal(fs.statSync(target).mtimeMs, 5_000_000);
  await assert.rejects(restore(target, snapshot, "in-place", undefined, d.roots), { code: "exists" });
});

test("alongside is the default when the file exists: named with the snapshot time, never overwriting, numbered on a repeat", async () => {
  const snapshot = at("2026-12-20_10:05:00");
  const d = disk({ [snapshot]: { "a.txt": "old" } });
  write(d.live, { "a.txt": "current" });
  const first = await restore(path.join(d.live, "a.txt"), snapshot, undefined, undefined, d.roots);
  assert.equal(first.mode, "alongside");
  assert.equal(path.basename(first.path), "a.txt.restored-2026-12-20_1005");
  const second = await restore(path.join(d.live, "a.txt"), snapshot, "alongside", undefined, d.roots);
  assert.equal(path.basename(second.path), "a.txt.restored-2026-12-20_1005-2");
  assert.equal(fs.readFileSync(path.join(d.live, "a.txt"), "utf8"), "current");
  assert.equal(fs.readFileSync(first.path, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(d.live).filter((n) => n.includes("restoring")), []);
});

test("replace moves the current copy to Recently deleted first, then the old copy takes its place; a folder is copied whole", async () => {
  const snapshot = at("2026-12-20_10:00:00");
  const d = disk({ [snapshot]: { "proj/a.txt": "old-a", "proj/sub/b.txt": "old-b" } });
  write(d.live, { "proj/a.txt": "current-a", "proj/new.txt": "only now" });
  const result = await restore(path.join(d.live, "proj"), snapshot, "replace", { session: "chat-1" }, d.roots);
  assert.equal(result.mode, "replace");
  assert.equal(result.files, 2);
  assert.equal(fs.readFileSync(path.join(d.live, "proj/sub/b.txt"), "utf8"), "old-b");
  assert.equal(fs.existsSync(path.join(d.live, "proj/new.txt")), false);
  assert.ok(result.trashId);
  const held = path.join(trashDir, result.trashId);
  const found = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "new.txt") found.push(fs.readFileSync(full, "utf8"));
    }
  })(held);
  assert.deepEqual(found, ["only now"]);
});

test("a failed replace leaves the current copy where it was", async () => {
  const snapshot = at("2026-12-20_10:00:00");
  const d = disk({ [snapshot]: { "a.txt": "old" } });
  write(d.live, { "a.txt": "current" });
  fs.chmodSync(path.join(d.snaps, snapshot, "a.txt"), 0o000);
  if (process.getuid?.() === 0) return; // root reads anything, so there is no failure to provoke
  await assert.rejects(restore(path.join(d.live, "a.txt"), snapshot, "replace", undefined, d.roots), { code: "copy_failed" });
  assert.equal(fs.readFileSync(path.join(d.live, "a.txt"), "utf8"), "current");
  fs.chmodSync(path.join(d.snaps, snapshot, "a.txt"), 0o644);
});

test("a bind mount of one folder finds its files under the dataset root in the snapshot", () => {
  const dir = path.join(base, `bind-${counter++}`);
  const snaps = path.join(dir, "snaps", at("2026-12-20_10:00:00"));
  fs.mkdirSync(path.join(snaps, "workspace/p"), { recursive: true });
  fs.writeFileSync(path.join(snaps, "workspace/p/f.txt"), "old");
  const mount = path.join(dir, "mnt");
  fs.mkdirSync(path.join(mount, "p"), { recursive: true });
  const roots = [{ mountpoint: fs.realpathSync(mount), snapshotDir: path.join(dir, "snaps"), datasetRoot: "/workspace" }];
  assert.equal(listVersions(path.join(fs.realpathSync(mount), "p/f.txt"), undefined, roots).versions.length, 1);
});

test("health: none is stale, a recent one is fine, three hours is stale; names without files read as not readable", () => {
  const now = new Date(2026, 11, 20, 16, 0, 0).getTime();
  const none = getSnapshotHealth(now, []);
  assert.deepEqual([none.visible, none.stale, none.newestAt], [false, true, null]);

  const d = disk({
    [at("2026-12-20_12:30:00")]: { "a.txt": "1" },
    [at("2026-12-20_15:00:00")]: { "a.txt": "1" },
  });
  const fresh = getSnapshotHealth(now, d.roots);
  assert.equal(fresh.visible, true);
  assert.equal(fresh.readable, true);
  assert.equal(fresh.count, 2);
  assert.equal(fresh.newestName, at("2026-12-20_15:00:00"));
  assert.equal(fresh.ageMs, HOUR);
  assert.equal(fresh.stale, false);

  // The newest is 1 h old at `now`: exactly 2 h old is fine, a second past it is stale.
  assert.equal(getSnapshotHealth(now + HOUR, d.roots).stale, false);
  assert.equal(getSnapshotHealth(now + HOUR + 1000, d.roots).stale, true);

  const hollow = disk();
  fs.mkdirSync(path.join(hollow.snaps, at("2026-12-20_15:30:00")));
  const unreadable = getSnapshotHealth(now, hollow.roots);
  assert.deepEqual([unreadable.visible, unreadable.readable, unreadable.stale], [true, false, false]);
});
