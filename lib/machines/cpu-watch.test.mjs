import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const cpu = await jiti.import("./cpu-watch.ts");
const { programName } = await jiti.import("./memory-relief.ts");

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const folders = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

const process = (pid, argv, ticks, endedTicks = 0) => ({ pid, ppid: 1, start: "1", bytes: 0, argv, ticks, endedTicks });
const command = (scratch, processes, over = {}) => ({ scratch, processes, bytes: 0, kind: "command", placed: false, label: "x", name: "x", ...over });
/** `cores` for `seconds`, in ticks. */
const worth = (cores, seconds = 30) => cores * seconds * 100;

test("a chat's use is what its commands took since the last look, short-lived children and all", () => {
  const first = cpu.usageSince(null, [command(A, [process(1, ["cargo", "build"], 100, 5_000), process(2, ["rustc"], 4_000)])], 30, 16);
  // rustc ended (its 4,000 and 2,000 more moved to cargo's account) and a new one came.
  const { chats } = cpu.usageSince(first.used, [command(A, [process(1, ["cargo", "build"], 100, 11_000), process(3, ["rustc"], 3_000)])], 30, 16);
  assert.deepEqual(chats, [{ scratch: A, cores: (2_000 + 3_000) / 3_000, movable: (2_000 + 3_000) / 3_000, programs: ["cargo", "rustc"] }]);
});

test("a program that outlives the shell it was started from is not counted from its birth", () => {
  const first = cpu.usageSince(null, [command(A, [process(1, ["bash", "-c", "x"], 0), process(2, ["qemu-system-arm"], 90_000)])], 30, 16);
  const { chats } = cpu.usageSince(first.used, [command(A, [process(2, ["qemu-system-arm"], 90_000 + worth(1))])], 30, 16);
  assert.equal(chats[0].cores, 1);
});

test("a Python cell's ended children are not counted a second time at the kernel", () => {
  const kernel = (ticks, ended) => command(A, [process(1, ["python3"], ticks, ended)], { kind: "kernel", name: "the Python kernel of eval" });
  const first = cpu.usageSince(null, [kernel(0, 0), command(A, [process(2, ["ffmpeg"], 50_000)])], 30, 16);
  const { chats } = cpu.usageSince(first.used, [kernel(worth(0.5), 51_000)], 30, 16);
  assert.deepEqual([chats[0].cores, chats[0].programs], [0.5, ["the Python kernel of eval"]]);
});

test("programs are named without anything a password could be in", () => {
  assert.equal(programName(["/usr/bin/python3", "-u", "/data/home/x/train.py", "--token", "hunter2"]), "train.py");
  assert.equal(programName(["node", "--max-old-space-size=4096", "check/smooth.mjs", "all"]), "smooth.mjs");
  assert.equal(programName(["bash", "-c", "curl -u me:hunter2 x.sh"]), "bash");
  assert.equal(programName(["/opt/qemu-system-arm", "-M", "watch"]), "qemu-system-arm");
  assert.equal(programName(["PGPASSWORD=hunter2 psql"]), "PGPASSWORDhunter2psql".slice(0, 40), "a program that renamed itself is only stripped");
});

function rig() {
  const did = [];
  const state = cpu.newCpuWatch();
  let ticks = {};
  let now = 0;
  const act = {
    commands: () => Object.entries(ticks).map(([scratch, { used, placed }], at) => command(scratch, [process(100 + at, ["python", "light.py"], used)], { placed })),
    tell: async (scratch, text) => void did.push(["tell", scratch, text]),
    notify: async (title, text) => void did.push(["notify", title, text]),
    title: async (scratch) => (scratch === A ? "NotchOS" : "Petkit"),
  };
  let machine = { total: 0, idle: 0 };
  let ownSeconds = 0;
  /** `minutes` of looks in which each chat uses its cores and Cody waits `waiting` percent of the time. */
  const run = async (minutes, waiting, use = {}, { placed = false, other = 0 } = {}) => {
    for (let at = 0; at < minutes * 2; at += 1) {
      now += 30_000;
      let all = other;
      for (const [scratch, cores] of Object.entries(use)) {
        ticks[scratch] = { used: (ticks[scratch]?.used ?? 0) + worth(cores), placed };
        all += cores;
        ownSeconds += cores * 30;
      }
      machine = { total: machine.total + worth(16), idle: machine.idle + worth(16 - all) };
      cpu.checkCpu(state, { waiting60: waiting, waiting300: waiting, machine, ownSeconds, cores: 16 }, now, act);
    }
    await new Promise((resolve) => setImmediate(resolve));
    return did.splice(0).map((entry) => entry);
  };
  return { run, state };
}

test("a chat that hogs a busy server is told once, in words that say what to do", async () => {
  const { run } = rig();
  assert.deepEqual(await run(30, 5, { [A]: 9 }), [], "nobody waits: use it all");
  assert.deepEqual(await run(3, 25, { [A]: 5, [B]: 1 }), [], "not after a short burst");
  const [[what, scratch, text], ...more] = await run(1, 25, { [A]: 5, [B]: 1 });
  assert.deepEqual([what, scratch, more], ["tell", A, []]);
  assert.match(text, /^This is an automatic message from Cody.*wait for the processor 25% of the time.*about 5\.0 of its 16 cores for the last 3 minutes \(`light\.py`\).*`run_on_worker`.*Nothing was stopped/);
  assert.deepEqual(await run(25, 25, { [A]: 5, [B]: 1 }), [], "not again for half an hour");
  assert.equal((await run(6, 25, { [A]: 5, [B]: 1 })).length, 1);
});

test("a job Cody itself put here is nobody's to move", async () => {
  assert.deepEqual(await rig().run(9, 25, { [A]: 8 }, { placed: true }), []);
});

test("the person is notified once when the server stays too busy, and by whom", async () => {
  const { run } = rig();
  assert.deepEqual(await run(9, 40, { [B]: 1 }, { other: 12 }), []);
  const [[what, title, text], ...more] = await run(2, 40, { [B]: 1 }, { other: 12 });
  assert.deepEqual([what, title, more], ["notify", "Cody's server is too busy", []]);
  assert.equal(text, "For 10 minutes Cody's programs had to wait for the processor 40% of the time, so chats are slow. Of 16 cores, programs the chats started here use 1.0: Petkit 1.0 (light.py). Everything outside Cody on this server uses 12.0.");
  assert.deepEqual(await run(60, 40, { [B]: 1 }), [], "once");
  await run(5, 3);
  await run(60, 3);
  assert.equal((await run(11, 40, { [B]: 1 })).length, 1, "again on another occasion");
});

test("calm for a moment ends the count; without the kernel's figures nothing happens", async () => {
  const { run } = rig();
  await run(9, 40);
  await run(1, 5);
  assert.deepEqual(await run(9, 40), []);
  assert.equal(cpu.readCpu(join(tmpdir(), "nothing-here")), null);
  const root = mkdtempSync(join(tmpdir(), "cpu-"));
  folders.push(root);
  mkdirSync(join(root, "proc"));
  writeFileSync(join(root, "cpu.pressure"), "some avg10=1.00 avg60=22.50 avg300=31.00 total=5\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n");
  writeFileSync(join(root, "cpu.stat"), "usage_usec 2500000\nuser_usec 1\n");
  writeFileSync(join(root, "proc", "stat"), "cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 1 1 1\n");
  const { cores, ...reading } = cpu.readCpu(root, join(root, "proc"));
  assert.ok(cores >= 1);
  assert.deepEqual(reading, { waiting60: 22.5, waiting300: 31, machine: { total: 1000, idle: 800 }, ownSeconds: 2.5 });
});
