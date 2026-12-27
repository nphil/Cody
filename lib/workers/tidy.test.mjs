// The tidy step deletes folders on other machines, so the real script runs here with sh on temp folders. Change times
// cannot be set back, so "old" is made by asking for a disk that is short and by faking `find -cmin` ages in a shim.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
    // The folders above were touched by making this one; a chat whose folder is new counts as at work.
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

test("the scratch of a chat whose job is running is left alone, however full the disk; the next chat's is not", async () => {
  const { add, run, root } = worker();
  const mine = add("scratch/aaaa/tmp/warm", 5);
  const other = add("scratch/bbbb/tmp/warm", 5);
  const job = spawn("sleep", ["30"], { stdio: "ignore", env: { PATH: process.env.PATH, TMPDIR: join(root, "scratch/aaaa/tmp") } });
  try {
    await new Promise((resolve) => job.once("spawn", resolve));
    assert.match(run(FULL).stdout, /^@LATER$/m);
    assert.deepEqual(left([mine, other]), [mine]);
    assert.doesNotMatch(run(FINE).stdout, /@LATER/);
  } finally {
    job.kill("SIGKILL");
  }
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

test("downloads go when unused for two weeks or when space is nearly gone, whole, and never while a job runs", async () => {
  const { add, run, root } = worker();
  const stale = add("own/.cache/uv/x", 15 * DAY);
  const used = [add("own/.cargo/registry/src", 2), add("root/data/home/.npm/_cacache", 2), add("home/.cache/pip", 2)];
  const settings = add("own/.cargo/bin", 200 * DAY);
  // The library folder above it was made just now, which is a change of its own.
  utimesSync(join(root, "own/.cache/uv"), new Date(0), new Date(0));
  const job = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    await new Promise((resolve) => job.once("spawn", resolve));
    mkdirSync(join(root, "j-run-00000001"));
    writeFileSync(join(root, "j-run-00000001/.pid"), `${job.pid}\n`);
    run(FULL);
    assert.deepEqual(left([stale, ...used]), [stale, ...used], "a job may be reading them");
  } finally {
    const ended = new Promise((resolve) => job.once("exit", resolve));
    job.kill("SIGKILL");
    await ended;
  }
  run(SHORT);
  assert.deepEqual(left([stale, ...used]), used);
  run(FULL);
  assert.deepEqual(left([...used, settings]), [settings]);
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
  const { shell } = localShell({ behave: ({ kind }) => { assert.equal(kind, "tidy"); started += 1; return { rewrite: () => "echo @BEFORE 1; echo @AFTER 2" }; } });
  const machine = { id: "m-1", destination: "w" };
  const roomy = { diskFreeMB: 50_000, diskTotalMB: 60_000 };
  const short = { diskFreeMB: 10_000, diskTotalMB: 60_000 };
  const minutes = (count) => 1_000_000 + count * 60_000;
  const both = await Promise.all([tidyWorkerWhenDue(machine, short, shell, minutes(0)), tidyWorkerWhenDue(machine, short, shell, minutes(0))]);
  assert.deepEqual(both, [true, false]);
  assert.equal(await tidyWorkerWhenDue(machine, short, shell, minutes(20)), false);
  assert.equal(await tidyWorkerWhenDue(machine, short, shell, minutes(31)), true);
  assert.equal(await tidyWorkerWhenDue(machine, roomy, shell, minutes(120)), false);
  // A big disk at 74% with plenty free is not short.
  assert.equal(await tidyWorkerWhenDue(machine, { diskFreeMB: 66_000, diskTotalMB: 256_000 }, shell, minutes(120)), false);
  assert.equal(await tidyWorkerWhenDue(machine, roomy, shell, minutes(31 + 361)), true);
  assert.equal(started, 3);
});
