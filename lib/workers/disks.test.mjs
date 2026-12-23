// Clearing a worker removes other people's build folders if it is wrong about what is a leftover, so the real script is
// run with sh on temp folders: a running job, a folder used within the hour and anything it does not know must stay.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildWorkerDiskCommand, parseWorkerDisk } = await jiti.import("./disks.ts");

const base = mkdtempSync(join(tmpdir(), "cody-worker-disks-"));
after(() => rmSync(base, { recursive: true, force: true }));

let counter = 0;
function worker() {
  const dir = join(base, `w${++counter}`);
  const workRoot = join(dir, "work");
  const tmpDir = join(dir, "tmp");
  mkdirSync(workRoot, { recursive: true });
  mkdirSync(tmpDir);
  /** A folder with 1 MB in it, last used so many hours ago. */
  const add = (path, hoursAgo, pid) => {
    const full = path.startsWith("tmp/") ? join(dir, path) : join(workRoot, path);
    mkdirSync(full, { recursive: true });
    writeFileSync(join(full, "data"), Buffer.alloc(1024 * 1024, 7));
    if (pid) writeFileSync(join(full, ".pid"), `${pid}\n`);
    const then = new Date(Date.now() - hoursAgo * 3_600_000);
    utimesSync(full, then, then);
    return full;
  };
  const run = (clear) => {
    const result = spawnSync("sh", ["-c", buildWorkerDiskCommand({ clear, workRoot, tmpDir })], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    assert.equal(result.status, 0, result.stderr);
    return parseWorkerDisk(result.stdout);
  };
  return { add, run };
}

test("a clear takes what finished jobs left and nothing else", () => {
  const { add, run } = worker();
  const gone = [add("j-old-00000001", 3), add("keep/aaaa", 5), add("scratch/bbbb", 5), add("tmp/lt-old-target", 30)];
  const stay = [add("j-new-00000002", 0.2), add("keep/cccc", 0.2), add("scratch/dddd", 0.5), add("tmp/today", 3), add("tmp/.X11-unix", 90), add("root/data/home/toolchains", 900), add("own", 900), add("somebody-elses", 900)];

  const before = run(false);
  assert.equal(before.ok, true);
  assert.equal(before.leftKB, null, "reading clears nothing");
  assert.ok(gone.every(existsSync));
  assert.ok(before.totalKB > 0 && before.availableKB > 0);

  const cleared = run(true);
  assert.deepEqual(gone.filter(existsSync), [], "the leftovers are gone");
  assert.deepEqual(stay.filter((path) => !existsSync(path)), [], "everything else is still there");
  assert.equal(cleared.leftKB, 0);
});

test("while a job runs, its directory and every build folder of the last half day stay", () => {
  const { add, run } = worker();
  const job = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    const running = add("j-run-00000001", 20, job.pid);
    // The other repositories it builds from: a folder of their own, with no process number in it.
    const outside = add("j-run-00000001-ext", 20);
    const dead = [add("j-cut-00000002", 3, 999999999), add("j-cut-00000002-ext", 3)];
    // The job started 5 hours ago and touched its kept build folder only then.
    const inUse = add("keep/aaaa", 5);
    const old = add("keep/bbbb", 20);
    const result = run(true);
    assert.equal(result.jobs, 1);
    assert.deepEqual([existsSync(running), existsSync(outside), existsSync(inUse), existsSync(old)], [true, true, true, false]);
    assert.deepEqual(dead.filter(existsSync), [], "a job that was cut off goes, with its outside copies");
  } finally {
    job.kill("SIGKILL");
  }
});

test("an answer that stopped halfway, or a machine without a work folder, is an error and not a zero", () => {
  assert.equal(parseWorkerDisk("@DISK 100 50\n@JOBS 0\n").ok, false);
  assert.equal(parseWorkerDisk("@NOROOT\n").ok, false);
  assert.deepEqual(parseWorkerDisk("banner\n@DISK 100 50\n@SYSTEM 7\n@JOBS 2\n@LEFTOVERS 9\n@END\n"), { ok: true, totalKB: 100, availableKB: 50, systemAvailableKB: 7, jobs: 2, leftoversKB: 9, leftKB: null });
});

test("a path with shell characters is refused", () => {
  assert.throws(() => buildWorkerDiskCommand({ workRoot: "/srv/$(rm)" }), /unsafe/);
});
