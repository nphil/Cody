import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const relief = await jiti.import("./memory-relief.ts");
const chats = await jiti.import("./memory-chats.ts");
const watch = await jiti.import("./memory-watch.ts");

const GIB = 1024 ** 3;
const TOOLS = "/data/agent/tools";
const OMP = ["bun", `${TOOLS}/bin/omp`, "--mode", "rpc-ui"];
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const folders = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

/** A /proc of `[pid, ppid, argv, MB, env, working folder]` rows. */
function proc(rows) {
  const root = mkdtempSync(join(tmpdir(), "relief-"));
  folders.push(root);
  for (const [pid, ppid, argv, mb, env = {}, cwd = null] of rows) {
    mkdirSync(join(root, String(pid)));
    const write = (name, text) => writeFileSync(join(root, String(pid), name), text);
    write("stat", `${pid} (a (b) c) S ${ppid} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${1000 + pid} 0 0`);
    write("status", `Name:\tx\nVmRSS:\t 999999999 kB\nRssAnon:\t ${mb * 1024} kB\nRssFile:\t 5000000 kB\nRssShmem:\t 0 kB\nVmSwap:\t 0 kB\n`);
    write("cmdline", argv.join("\0") + "\0");
    write("environ", Object.entries(env).map(([name, value]) => `${name}=${value}\0`).join(""));
    if (cwd) symlinkSync(cwd, join(root, String(pid), "cwd"));
  }
  return root;
}
const chat = (scratch) => ({ CODY_SCRATCH: `/tmp/cs/${scratch}` });
const find = (rows, more = {}) => relief.findCommands({ procRoot: proc(rows), serverPid: 79, toolsDir: TOOLS, ownScratch: null, ...more });
const roots = (commands) => commands.map((command) => command.processes[0].pid);

const SERVER = [
  [1, 0, ["/usr/bin/tini", "--", "cody"], 1],
  [79, 1, ["node", "/app/bin/cody-server.js"], 700],
  [447, 79, OMP, 3000, chat(A)],
  [500, 79, OMP, 4000, chat(B)],
];

test("one command is what an engine started and everything under it, the biggest first", () => {
  const commands = find([
    ...SERVER,
    [9017, 447, ["python3", "/data/home/x/face_proof.py", "rest.tsv"], 20, chat(A)],
    [9018, 9017, ["uv", "run", "bridge.py"], 20, chat(A)],
    [9019, 9018, ["qemu-system-arm"], 900, chat(A)],
    [9020, 9017, ["qemu-system-arm"], 900, chat(A)],
    [9100, 500, ["cargo", "test"], 1000, chat(B)],
  ]);
  assert.deepEqual(roots(commands), [9017, 9100]);
  assert.equal(commands[0].bytes, 1840 * 1024 * 1024);
  assert.deepEqual(commands[0].processes.map((entry) => entry.pid).sort(), [9017, 9018, 9019, 9020]);
  assert.equal(commands[0].scratch, A);
  assert.equal(commands[0].label, "python3 face_proof.py rest.tsv");
});

test("engines, their workers, browsers and a person's terminals are never a command", () => {
  const commands = find([
    ...SERVER,
    [600, 79, ["/usr/bin/chromium", "--headless"], 5000],
    [601, 600, ["/usr/bin/chromium", "--type=renderer"], 5000],
    [610, 79, ["/bin/bash"], 5],
    [611, 610, ["cargo", "build"], 6000],
    [620, 79, ["node", `${TOOLS}/lib/node_modules/adapter/index.js`], 300, chat(B)],
    [621, 620, ["claude", "--stream"], 2000, chat(B)],
    [622, 621, ["pytest"], 700, chat(B)],
    // An engine installed somewhere else: the server started it, so it is not a command.
    [630, 79, ["/opt/my-engine", "--mode", "rpc-ui"], 2000, chat(A)],
    [238, 1, ["bun", `${TOOLS}/lib/omp/cli.js`, "__omp_worker_daemon"], 1, chat(A)],
    [321, 238, ["bun", `${TOOLS}/lib/omp/cli.js`, "__omp_worker_mnemopi_embed"], 900, chat(A)],
    [322, 238, ["bun", `${TOOLS}/lib/omp/cli.js`, "__omp_worker_shell_process"], 100, chat(A)],
    [323, 322, ["make", "-j16"], 800, chat(A)],
  ]);
  assert.deepEqual(roots(commands), [323, 622]);
});

test("an open analysis database is found under omp's shared daemon and belongs to the chat that opened it", () => {
  // The command lines and the variables of the four that filled the server on 2026-12-28.
  const worker = (backend) => ["/data/home/.omp/ghidra/pyghidra-3.2.0/bin/python", "-u", `/tmp/cs/${A}/omp-${backend}-worker-0/runner-1x2y3z.py`, "--socket", "/data/home/.omp/run/daemon/disasm/worker-9f.sock"];
  const commands = find([
    ...SERVER,
    [238, 1, ["bun", `${TOOLS}/lib/omp/cli.js`, "__omp_worker_daemon"], 1, chat(A)],
    [321, 238, ["bun", `${TOOLS}/lib/omp/cli.js`, "__omp_worker_mnemopi_embed"], 900, { TMPDIR: `/tmp/cs/${A}` }],
    [330, 238, worker("ghidra"), 1400, { TMPDIR: `/tmp/cs/${B}`, HOME: "/data/home" }, "/data/agent/ghidra-projects/18eae1b2c2bbc892-app.elf"],
    [331, 330, ["/data/home/.omp/ghidra/ghidra_12.2_PUBLIC/decompile"], 100, { TMPDIR: `/tmp/cs/${B}` }],
    [332, 238, worker("ida"), 900, { TMPDIR: `/tmp/cs/${A}` }],
    [333, 238, worker("ghidra"), 900, { TMPDIR: "/tmp" }],
  ]);
  assert.deepEqual(commands.map(({ scratch, kind, label, bytes }) => [scratch, kind, label, bytes / 1024 ** 2]), [
    [B, "database", "Ghidra database app.elf", 1500],
    [A, "database", "IDA database", 900],
  ]);
});

test("what a Python cell started ends without the kernel that started it", () => {
  const own = { TMPDIR: `/tmp/cs/${A}` };
  const commands = find([
    ...SERVER,
    [5638, 447, ["/usr/bin/python3", "-u", `/tmp/cs/${A}/omp-python-runner-0/runner-sdl.py`], 700, own],
    [5700, 5638, ["qemu-system-arm", "-M", "watch"], 900, own],
    [5701, 5700, ["helper"], 50, own],
  ]);
  assert.deepEqual(commands.map(({ kind, label, processes }) => [kind, label, processes.map((entry) => entry.pid)]), [
    ["command", "qemu-system-arm -M watch", [5700, 5701]],
    ["kernel", "the Python kernel of eval", [5638]],
  ]);
});

test("a job run_on_worker runs here, and what an ended command left behind, are commands", () => {
  assert.deepEqual(roots(find([
    ...SERVER,
    [700, 79, ["nice", "-n", "19", "sh"], 2, { ...chat(A), [relief.LOCAL_JOB_ENV]: "1" }],
    [701, 700, ["rustc"], 3000, chat(A)],
    [800, 1, ["node", "leftover.js"], 900, chat(B)],
    [801, 1, ["sshd"], 5000],
  ])), [700, 800]);
});

test("Cody developed inside Cody: what it starts carries the outer chat's folder and is left alone, and no command that holds the server itself is ended", () => {
  const rows = [
    [447, 0, OMP, 100, chat(A)],
    [70, 447, ["npm", "run", "dev"], 10, chat(A)],
    [79, 70, ["node", "cody-server.js"], 700, chat(A)],
    [90, 79, OMP, 500, chat(B)],
    [91, 90, ["cargo"], 900, chat(B)],
    [92, 79, ["chromium"], 900, chat(A)],
  ];
  assert.deepEqual(roots(find(rows, { ownScratch: A })), [91]);
  assert.deepEqual(roots(find(rows)), [91]);
});

test("a number that belongs to another process by now is left alone", () => {
  const root = proc([[10, 1, ["a"], 1], [11, 10, ["b"], 1]]);
  const sent = [];
  const at = (pid, start) => ({ pid, ppid: 1, start: String(start), bytes: 0, argv: ["a"] });
  relief.endCommand({ scratch: A, bytes: 0, label: "a", processes: [at(10, 1010), at(11, 5), at(12, 1012)] }, { procRoot: root, kill: (pid, signal) => sent.push([pid, signal]) });
  assert.deepEqual(sent, [[10, "SIGTERM"]]);
});

test("real processes: the whole command ends, also a child that ignores the polite signal", { skip: process.platform !== "linux" }, async () => {
  const script = `const { spawn } = require("node:child_process"); process.on("SIGTERM", () => {}); if (process.argv[1] === "top") { spawn(process.execPath, ["-e", process.env.SCRIPT, "child"], { stdio: "inherit", detached: true }); } console.log("up"); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["-e", script, "top"], { env: { ...process.env, SCRIPT: script, CODY_SCRATCH: `/tmp/cs/${B}`, [relief.LOCAL_JOB_ENV]: "1" }, stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise((resolve) => child.on("close", resolve)); // the child holds the pipe too, so this is both of them
  let up = "";
  await new Promise((resolve) => child.stdout.on("data", (chunk) => (up += chunk).split("up").length === 3 && resolve()));
  const command = relief.findCommands({ toolsDir: null, ownScratch: null }).find((entry) => entry.processes[0].pid === child.pid);
  assert.equal(command?.processes.length, 2);
  assert.ok(command.bytes > 0);
  relief.endCommand(command, { graceMs: 200 });
  const keepAlive = setTimeout(() => {}, 20_000);
  await closed;
  clearTimeout(keepAlive);
  assert.equal(child.signalCode, "SIGKILL");
});

// ── When it acts ─────────────────────────────────────────────────────────────

function watcher(commands) {
  const did = [];
  const state = { watcher: null, timer: null, pending: null, lastAt: 0, high: false, oomKills: null, over: 0, settleUntil: 0 };
  const act = {
    event: (event) => did.push(["event", event.detail.what]),
    notify: async (title) => void did.push(["push", title]),
    biggest: () => [],
    commands: () => commands,
    end: (command) => did.push(["end", command.label]),
    warn: async (commands) => void did.push(["warn", commands.map((entry) => entry.label).join("+")]),
    stopped: async (command) => void did.push(["stopped", command.label]),
  };
  const look = (usedGiB, now) => {
    did.length = 0;
    watch.checkLocalMemory(state, { usedBytes: usedGiB * GIB, limitBytes: 100 * GIB, pressure: null, oomKills: 0, bootId: "b" }, now, act);
    return did.filter(([what]) => what !== "event" && what !== "push").map((entry) => entry.join(" "));
  };
  return { look, did };
}
const command = (label, gib, scratch = A, kind = "command") => ({ label, kind, scratch, bytes: gib * GIB, processes: [{ pid: 1 }] });

test("each chat that holds much is told once, about all of it, when memory gets short", () => {
  const { look } = watcher([command("big", 9), command("one", 0.3, B), command("two", 0.3, B), command("second", 0.2), command("small", 0.1, "cccccccccccc")]);
  assert.deepEqual(look(75, 0), []);
  assert.deepEqual(look(81, 5_000), ["warn big+second", "warn one+two"]);
  assert.deepEqual(look(85, 6_000), []);
  assert.deepEqual(look(75, 7_000), [], "not yet under the clear line");
  assert.deepEqual(look(82, 8_000), []);
  look(60, 9_000);
  assert.deepEqual(look(82, 10_000), ["warn big+second", "warn one+two"], "a new episode");
});

test("the biggest command ends after two looks at the stop line, one at a time", () => {
  const { look, did } = watcher([command("big", 9), command("second", 5)]);
  look(85, 0);
  assert.deepEqual(look(93, 1_000), [], "one look may be a spike");
  assert.deepEqual(look(93, 2_000), ["end big", "stopped big"]);
  assert.deepEqual(look(94, 3_000), []);
  assert.deepEqual(look(94, 6_500), [], "it gets five seconds to give its memory back");
  assert.deepEqual(look(94, 7_100), ["end big", "stopped big"]);
  look(85, 20_000);
  assert.deepEqual(look(93, 21_000), [], "the count starts over once there was room");
  assert.deepEqual(look(97, 40_000), ["end big", "stopped big"]);
  assert.deepEqual(did.filter(([what]) => what === "event" || what === "push"), [["event", "stopped"], ["push", "Cody ended a program to stay alive"]]);
});

test("at 96% it does not wait for a second look, and nothing small is ended", () => {
  assert.deepEqual(watcher([command("big", 9)]).look(97, 1_000), ["end big", "stopped big"]);
  assert.deepEqual(watcher([command("small", 0.2)]).look(99, 1_000), []);
  assert.deepEqual(watcher([]).look(99, 1_000), []);
});

test("the chat whose command it was is told at its next step; a chat at rest or gone is left alone", async () => {
  process.env.PI_CODING_AGENT_DIR ??= mkdtempSync(join(tmpdir(), "relief-agent-"));
  const sent = [];
  const live = (id, scratch, running) => ({ sessionId: id, scratchDir: `/tmp/cs/${scratch}`, isAlive: () => true, isRunning: () => running, send: async (message) => void sent.push([id, message]) });
  const before = globalThis.__ompSessions;
  globalThis.__ompSessions = new Map([["one", live("one", A, true)], ["two", live("two", B, false)]]);
  try {
    const note = chats.stoppedNote({ ...command("python3 face_proof.py", 9), processes: [{}, {}] }, 20 * GIB, 21 * GIB);
    await chats.tellChat(A, note, 7);
    await chats.tellChat(B, note, 7);
    await chats.tellChat("cccccccccccc", note, 7);
    assert.deepEqual(sent.map(([id, message]) => [id, message.type, message.streamingBehavior, message.clientMessageId]), [["one", "prompt", "steer", `memory-${A}-7`]]);
    assert.match(sent[0][1].message, /ended `python3 face_proof\.py` \(2 processes, 9\.0 GB\).*20\.0 of 21\.0 GB/);
    // What to do depends on what it was: closing handles for a database, nothing about commands.
    const databases = [command("Ghidra database app.elf", 2.2, A, "database"), command("Ghidra database rec.elf", 1.4, A, "database")];
    const warning = chats.warnNote(databases, 17 * GIB, 21 * GIB);
    assert.match(warning, /`Ghidra database app\.elf` 2\.2 GB, `Ghidra database rec\.elf` 1\.4 GB\..*`close\(\)` each one/);
    assert.doesNotMatch(warning, /run_on_worker/);
    assert.match(chats.stoppedNote(databases[0], 20 * GIB, 21 * GIB), /ended `Ghidra database app\.elf` \(2\.2 GB\).*open it again when you need it/);
    assert.match(chats.warnNote(Array.from({ length: 7 }, (_, at) => command(`job ${at}`, 1)), 17 * GIB, 21 * GIB), /`job 3` 1\.0 GB, and 3 more\./);
  } finally {
    globalThis.__ompSessions = before;
  }
});
