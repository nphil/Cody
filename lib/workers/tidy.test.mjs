// The tidy step deletes folders on other machines, so the real script runs here with sh on temp folders. Change times
// cannot be set back, so "old" is made by asking for a disk that is short and by faking `find -cmin` ages in a shim.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { createJiti } from "jiti";
import { localShell } from "./local-shell.mjs";

const jiti = createJiti(import.meta.url);
const { buildWorkerTidyCommand, tidyWorkerWhenDue } = await jiti.import("./tidy.ts");

const base = mkdtempSync(join(tmpdir(), "cody-worker-tidy-"));
after(() => rmSync(base, { recursive: true, force: true }));
beforeEach(() => { globalThis.__codyWorkerTidy = undefined; });

// `find` with -cmin read as -mmin (tests can set that one), and a docker that is not there.
const bin = join(base, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "find"), '#!/bin/bash\nargs=(); for a in "$@"; do [ "$a" = -cmin ] && a=-mmin; args+=("$a"); done\nexec /usr/bin/find "${args[@]}"\n');
writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 1\n");
for (const name of ["find", "docker"]) chmodSync(join(bin, name), 0o755);

const HOUR = 1;
const DAY = 24;
let counter = 0;
function worker() {
  const root = join(base, `w${++counter}`);
  mkdirSync(root);
  const age = (path, hours) => utimesSync(path, new Date(Date.now() - hours * 3_600_000), new Date(Date.now() - hours * 3_600_000));
  /** A folder with a file in it, both last changed so many hours ago. */
  const add = (path, hours) => {
    const full = join(root, path);
    mkdirSync(full, { recursive: true });
    writeFileSync(join(full, "data"), Buffer.alloc(64 * 1024, 7));
    age(join(full, "data"), hours);
    age(full, hours);
    // The folders above were touched by making this one.
    for (let up = dirname(full); up !== root; up = dirname(up)) age(up, 2);
    return full;
  };
  const run = (options) => {
    const command = buildWorkerTidyCommand({ workRoot: root, ...options });
    const result = spawnSync("sh", ["-c", command], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^@BEFORE \d+$[\s\S]*^@AFTER \d+$/m);
    return result;
  };
  return { root, add, age, run };
}
/** Runs `body` while a job runs on that worker, started in `cwd`. */
async function whileJobRuns(root, body, cwd = root) {
  const job = spawn("sleep", ["30"], { stdio: "ignore", cwd });
  try {
    await new Promise((resolve) => job.once("spawn", resolve));
    mkdirSync(join(root, "j-run-00000001"), { recursive: true });
    writeFileSync(join(root, "j-run-00000001/.pid"), `${job.pid}\n`);
    body();
  } finally {
    const ended = new Promise((resolve) => job.once("exit", resolve));
    job.kill("SIGKILL");
    await ended;
  }
}
/** Any disk counts as fine, short, or nearly full with these. */
const FINE = { roomyKB: 0 };
const SHORT = { roomyKB: Number.MAX_SAFE_INTEGER, pressurePercent: 0, reliefPercent: 0, hardPercent: 101 };
const FULL = { ...SHORT, hardPercent: 0 };
const left = (paths) => paths.filter(existsSync);

test("a chat's scratch is tidied entry by entry: a day when there is room, an hour when space is short", () => {
  const { add, run } = worker();
  const old = add("scratch/aaaa/tmp/old", 30 * HOUR);
  const hours = [add("scratch/aaaa/tmp/hours", 5), add("scratch/aaaa/data/hours", 5), add("scratch/aaaa/tmp/.hidden", 5)];
  const fresh = add("scratch/aaaa/tmp/fresh", 0.5);
  run(FINE);
  assert.deepEqual(left([old, ...hours, fresh]), [...hours, fresh]);
  run(SHORT);
  assert.deepEqual(left([...hours, fresh]), [fresh]);
});

test("an old folder with something new deep inside stays", () => {
  const { add, age, run, root } = worker();
  add("scratch/aaaa/tmp/build/deep/er", 0.2);
  age(join(root, "scratch/aaaa/tmp/build"), 40);
  run(SHORT);
  assert.ok(existsSync(join(root, "scratch/aaaa/tmp/build/deep/er/data")));
});

test("a chat over its limit keeps only the last three hours", () => {
  const { add, run } = worker();
  const older = add("scratch/aaaa/tmp/older", 5);
  const newer = add("scratch/aaaa/tmp/newer", 2);
  run({ ...FINE, chatKB: 1 });
  assert.deepEqual(left([older, newer]), [newer]);
});

/** Processes of a chat's job on the worker, alive while `body` runs. */
async function whileRunning(root, chat, jobs, body) {
  const env = { PATH: process.env.PATH, CODY_SCRATCH: join(root, "scratch", chat, "tmp") };
  const running = jobs.map(([command, cwd]) => spawn("sh", ["-c", command], { stdio: "ignore", env, cwd, detached: true }));
  try {
    await Promise.all(running.map((job) => new Promise((resolve) => job.once("spawn", resolve))));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await body();
  } finally {
    for (const job of running) process.kill(-job.pid, "SIGKILL");
  }
}

test("a chat that sends one job after the other is tidied too: only what its running jobs may need stays", async () => {
  const { add, run, root } = worker();
  const old = [add("scratch/aaaa/tmp/warm", 5), add("scratch/aaaa/data/warm", 5)];
  const open = add("scratch/aaaa/tmp/open", 5);
  const named = add("scratch/aaaa/tmp/named", 5);
  const sinceItStarted = add("scratch/aaaa/tmp/recent", 2);
  const other = add("scratch/bbbb/tmp/recent", 2);
  await whileRunning(root, "aaaa", [["sleep 30; :", open], ["sleep 30; : /tmp/named/bin/tool", root]], () => {
    assert.match(run(SHORT).stdout, /^@LATER$/m);
    assert.deepEqual(left([...old, open, named, sinceItStarted, other]), [open, named, sinceItStarted]);
  });
  assert.doesNotMatch(run(SHORT).stdout, /@LATER/);
  assert.deepEqual(left([open, named, sinceItStarted]), []);
});

test("with room on the disk, what a chat at work left a day ago goes as well, and nothing needs a second look", async () => {
  const { add, run, root } = worker();
  const [day, open, hours] = [add("scratch/aaaa/tmp/day", 30), add("scratch/aaaa/tmp/open", 30), add("scratch/aaaa/tmp/hours", 5)];
  await whileRunning(root, "aaaa", [["sleep 30; :", open]], () => {
    assert.doesNotMatch(run(FINE).stdout, /@LATER/);
    assert.deepEqual(left([day, open, hours]), [open, hours]);
  });
});

/** Mark a folder as a build folder, the way Cargo and ios-check do. */
function mark(folder, hours, name = "CACHEDIR.TAG") {
  const at = new Date(Date.now() - hours * 3_600_000);
  writeFileSync(join(folder, name), "Signature: 8a477f597d28d172789f06886806bc55\n");
  for (const path of [join(folder, name), folder]) utimesSync(path, at, at);
}

test("build folders in one folder are judged one by one; a virtualenv or an unmarked folder in it is not", () => {
  const { add, run } = worker();
  const [old, fresh, plain, venv] = [add("scratch/aaaa/tmp/ios-check/old", 5), add("scratch/aaaa/tmp/ios-check/fresh", 0.2), add("scratch/aaaa/tmp/ios-check/plain", 5), add("scratch/aaaa/tmp/ios-check/venv", 5)];
  mark(old, 5);
  mark(fresh, 0.2);
  mark(venv, 5);
  mark(venv, 5, "pyvenv.cfg");
  run(SHORT);
  assert.deepEqual(left([old, fresh, plain, venv]), [fresh, plain, venv]);
});

test("a build folder in a cache folder that is in use, and what jobs left at a chat's own path, go like any cache folder", () => {
  const { add, run, root } = worker();
  writeFileSync(join(root, ".mirrored"), "toolchains\n");
  const ledger = add("root/data/home/.cache/project/ledger", 0.2);
  const [month, days] = [add("root/data/home/.cache/project/review-target", 30 * DAY), add("root/data/home/.cache/project/arm-target", 5 * DAY)];
  const tool = add("root/data/home/.cache/toolchains/sdk", 30 * DAY);
  const atItsPath = add("root/data/agent/cody-data-scratch/aaaa/tests", 5 * DAY);
  for (const [folder, hours] of [[month, 30 * DAY], [days, 5 * DAY], [tool, 30 * DAY]]) mark(folder, hours);
  utimesSync(dirname(atItsPath), new Date(0), new Date(0));
  const all = [ledger, month, days, tool, atItsPath];
  run(FINE);
  assert.deepEqual(left(all), [ledger, days, tool, atItsPath]);
  run(SHORT);
  assert.deepEqual(left(all), [ledger, tool]);
});

test("a folder disappears from its place at once, and what an interrupted run left is deleted by the next", () => {
  const { add, run, root } = worker();
  const old = add("scratch/aaaa/tmp/old", 5);
  const rm = join(bin, "rm");
  writeFileSync(rm, "#!/bin/sh\nexit 1\n");
  chmodSync(rm, 0o755);
  try {
    run(SHORT);
  } finally {
    rmSync(rm);
  }
  assert.ok(!existsSync(old));
  assert.equal(readdirSync(join(root, ".gone")).length, 1);
  run(FINE);
  assert.ok(!existsSync(join(root, ".gone")));
});

test("mirrored tools stay for ever; what jobs built goes after two weeks, or three days when space is short", () => {
  const { add, run, root } = worker();
  const tool = add("root/data/home/.cache/toolchains", 200 * DAY);
  const venv = add("root/data/home/.cache/reprise-venv", 200 * DAY);
  const outside = [add("root/data/home/toolchains/ios", 200 * DAY), add("root/data/home/.rustup/toolchains", 200 * DAY)];
  const ancient = add("root/data/home/.cache/project-a", 15 * DAY);
  const week = add("root/data/home/.cache/project-b", 7 * DAY);
  const recent = add("root/data/home/.cache/project-c", 2 * DAY);
  const all = [tool, venv, ...outside, ancient, week, recent];
  run(FULL);
  assert.deepEqual(left(all), all, "without the list of tools nothing is guessed");
  writeFileSync(join(root, ".mirrored"), "toolchains\nreprise-venv\n");
  run(FINE);
  assert.deepEqual(left(all), [tool, venv, ...outside, week, recent]);
  run(FULL);
  assert.deepEqual(left(all), [tool, venv, ...outside, recent]);
});

test("downloads go when unused for two weeks or when space is nearly gone, whole, and not while a job may read them", async () => {
  const { add, run, root } = worker();
  const stale = add("own/.cache/uv/x", 2 * DAY + 20);
  const used = [add("own/.cargo/registry/src", 2), add("root/data/home/.npm/_cacache", 2), add("home/.cache/pip", 2)];
  const settings = add("own/.cargo/bin", 200 * DAY);
  // The library folder above it was made just now, which is a change of its own.
  utimesSync(join(root, "own/.cache/uv"), new Date(0), new Date(0));
  await whileJobRuns(root, () => run(FULL));
  assert.deepEqual(left([stale, ...used]), [stale, ...used], "a job may be reading them");
  utimesSync(join(stale, "data"), new Date(0), new Date(0));
  utimesSync(stale, new Date(0), new Date(0));
  run(SHORT);
  assert.deepEqual(left([stale, ...used]), used);
  run(FULL);
  assert.deepEqual(left([...used, settings]), [settings]);
});

test("a worker that is never idle: when space is nearly gone, what is three days old and in nobody's use goes all the same", async () => {
  const { add, run, root } = worker();
  writeFileSync(join(root, ".mirrored"), "toolchains\n");
  const inUse = add("root/data/home/.cache/project-used/src", 5 * DAY);
  utimesSync(dirname(inUse), new Date(0), new Date(0));
  const old = [add("root/data/home/.cache/project-old", 5 * DAY), add("root/data/home/.gradle/caches", 5 * DAY), add("root/data/agent/cody-data-scratch/bbbb", 5 * DAY)];
  const kept = [inUse, add("root/data/home/.cache/project-new", 2 * DAY), add("root/data/home/.cache/toolchains", 200 * DAY), add("root/data/home/.npm/_cacache", 2)];
  await whileJobRuns(root, () => {
    run(SHORT);
    assert.deepEqual(left([...old, ...kept]), [...old, ...kept], "short of space only, they wait for a moment without a job");
    run(FULL);
    assert.deepEqual(left([...old, ...kept]), kept);
  }, inUse);
});

test("warm Cargo targets while a job runs: only what is older than a job lasts, and that when space is nearly gone", async () => {
  const { add, run, root } = worker();
  const [hours, fresh] = [add("keep/cccc", 5), add("keep/dddd", 2)];
  await whileJobRuns(root, () => {
    run(SHORT);
    assert.deepEqual(left([hours, fresh]), [hours, fresh]);
    run(FULL);
    assert.deepEqual(left([hours, fresh]), [fresh]);
  });
});

test("warm Cargo targets: two weeks, half a day when space is short, an hour when it is nearly gone", () => {
  const { add, run } = worker();
  const [ancient, day, hours, fresh] = [add("keep/aaaa", 15 * DAY), add("keep/bbbb", DAY), add("keep/cccc", 5), add("keep/dddd", 0.5)];
  // Making one touches keep/ itself, never its neighbours.
  run(FINE);
  assert.deepEqual(left([ancient, day, hours, fresh]), [day, hours, fresh]);
  run(SHORT);
  assert.deepEqual(left([day, hours, fresh]), [hours, fresh]);
  run(FULL);
  assert.deepEqual(left([hours, fresh]), [fresh]);
});

test("links are never followed, and what it does not know stays", () => {
  const { add, run, root } = worker();
  const elsewhere = add("somebody-elses/project", 200 * DAY);
  add("scratch/aaaa/tmp/x", 5);
  symlinkSync(elsewhere, join(root, "scratch/aaaa/tmp/link"));
  mkdirSync(join(root, "root/data"), { recursive: true });
  symlinkSync(join(root, "somebody-elses"), join(root, "root/data/home"));
  mkdirSync(join(root, "somebody-elses/.cache/precious"), { recursive: true });
  utimesSync(join(root, "somebody-elses/.cache/precious"), new Date(0), new Date(0));
  writeFileSync(join(root, ".mirrored"), "toolchains\n");
  run(FULL);
  assert.ok(existsSync(join(elsewhere, "data")));
  assert.ok(!existsSync(join(root, "scratch/aaaa/tmp/x")));
});

test("a chat that was at work is looked at again after ten minutes", async () => {
  const answers = ["echo @BEFORE 1; echo @LATER; echo @AFTER 1", "echo @BEFORE 1; echo @AFTER 2"];
  const { shell } = localShell({ behave: () => ({ rewrite: () => answers.shift() }) });
  const machine = { id: "m-1", destination: "w" };
  const roomy = { diskFreeMB: 50_000, diskTotalMB: 60_000 };
  const at = (minutes) => tidyWorkerWhenDue(machine, roomy, shell, 1_000_000 + minutes * 60_000);
  assert.deepEqual([await at(0), await at(5), await at(11), await at(30)], [true, false, true, false]);
});

test("unsafe paths and thresholds are refused", () => {
  assert.throws(() => buildWorkerTidyCommand({ workRoot: "/srv/x; rm -rf /" }), /unsafe path/);
  assert.throws(() => buildWorkerTidyCommand({ pressurePercent: 1.5 }), /threshold/);
});

test("it runs every six hours, every half hour while space is short, and never twice at once", async () => {
  let started = 0;
  const { shell } = localShell({ behave: ({ kind }) => { assert.equal(kind, "tidy"); started += 1; return { rewrite: () => "echo @BEFORE 50000000; echo @AFTER 50000000" }; } });
  const machine = { id: "m-1", destination: "w" };
  const roomy = { diskFreeMB: 50_000, diskTotalMB: 60_000 };
  const short = { diskFreeMB: 15_000, diskTotalMB: 60_000 };
  const minutes = (count) => 1_000_000 + count * 60_000;
  const both = await Promise.all([tidyWorkerWhenDue(machine, short, shell, minutes(0)), tidyWorkerWhenDue(machine, short, shell, minutes(0))]);
  assert.deepEqual(both, [true, false]);
  assert.equal(await tidyWorkerWhenDue(machine, short, shell, minutes(20)), false);
  assert.equal(await tidyWorkerWhenDue(machine, short, shell, minutes(31)), true);
  assert.equal(await tidyWorkerWhenDue(machine, roomy, shell, minutes(120)), false);
  // A big disk with room for two of the biggest builds is not short, whatever its percentage; one with less is.
  assert.equal(await tidyWorkerWhenDue(machine, { diskFreeMB: 90_000, diskTotalMB: 512_000 }, shell, minutes(120)), false);
  assert.equal(await tidyWorkerWhenDue(machine, roomy, shell, minutes(31 + 361)), true);
  assert.equal(await tidyWorkerWhenDue(machine, { diskFreeMB: 66_000, diskTotalMB: 256_000 }, shell, minutes(31 + 361 + 31)), true);
  assert.equal(started, 4);
  // Nearly gone: every ten minutes.
  assert.equal(await tidyWorkerWhenDue(machine, { diskFreeMB: 5_000, diskTotalMB: 60_000 }, shell, minutes(31 + 361 + 31 + 11)), true);
});

/** The notes sent after each tidying that left so many GB free, on a disk of this size. */
async function notesFor(totalGB, freeAfter) {
  const GB = 1024 * 1024;
  const left = [...freeAfter];
  const { shell } = localShell({ behave: () => ({ rewrite: () => `echo @BEFORE ${GB}; echo @AFTER ${left.shift() * GB}` }) });
  const told = [];
  const counts = [];
  for (let run = 0; run < freeAfter.length; run += 1) {
    await tidyWorkerWhenDue({ id: "m-1", destination: "w", name: "Gaming PC" }, { diskFreeMB: 1024, diskTotalMB: totalGB * 1024 }, shell, 1_000_000 + run * 31 * 60_000, async (...note) => { told.push(note.join(" | ")); });
    counts.push(told.length);
  }
  return { told, counts };
}

test("a big disk that stays short although it was tidied is told about once, and again only after it had room", async () => {
  const { told, counts } = await notesFor(350, [70, 60, 50, 40, 90, 60, 120, 60, 60, 60]);
  assert.deepEqual(counts, [0, 0, 1, 1, 1, 1, 1, 1, 1, 2]);
  assert.match(told[0], /^Gaming PC: disk nearly full \| Gaming PC has had less than 80 GB free for over an hour \(now 50\) /);
});

test("builds that fill a big disk for a while, and a small disk full of what jobs keep, are no news", async () => {
  assert.deepEqual((await notesFor(350, [70, 60, 130, 70, 60, 130])).told, []);
  assert.deepEqual((await notesFor(60, [6, 6, 6, 6, 6])).told, []);
});
