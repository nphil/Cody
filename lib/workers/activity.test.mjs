import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { localShell } from "./local-shell.mjs";

const jiti = createJiti(import.meta.url);
const { parseActivity, readActivity } = await jiti.import("./activity.ts");

/** What a job's processes do right now, read by the real script from real processes (this machine stands in for the worker). */

const base = realpathSync(mkdtempSync(join(tmpdir(), "cody-activity-")));
after(() => rmSync(base, { recursive: true, force: true }));

const ownProc = process.platform === "linux";

test("a job that computes and one that only waits are told apart, each by the program that matters", { skip: !ownProc && "needs /proc" }, async () => {
  const remote = localShell({});
  const jobs = [];
  const start = (id, command) => {
    const directory = join(base, id);
    mkdirSync(directory);
    jobs.push(spawn("sh", ["-c", command], { env: { ...process.env, CODY_JOB_DIR: directory }, stdio: "ignore", detached: true }));
    return directory;
  };
  try {
    const busy = start("j-busy", `${process.execPath} -e "for(;;);" | tail -1`);
    const waits = start("j-waits", `${process.execPath} -e "setTimeout(() => {}, 60000)" waiting-for-the-oven | tail -1`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const signal = AbortSignal.timeout(30_000);
    const [computing, waiting] = await Promise.all([busy, waits].map((directory) => readActivity(remote.shell, "root@w1", directory, { signal })));
    assert.ok(computing.cores > 0.2, `it computes: ${JSON.stringify(computing)}`);
    assert.match(computing.processes[0].name, /^node/);
    assert.ok(waiting.cores < 0.05, `it waits: ${JSON.stringify(waiting)}`);
    assert.match(waiting.processes[0].name, /^node/, "the node that waits, not the shell or the tail around it");
    assert.equal((await readActivity(remote.shell, "root@w1", join(base, "j-nobody"), { signal })).processes.length, 0);
  } finally {
    for (const job of jobs) process.kill(-job.pid, "SIGKILL");
    remote.stop();
  }
});

test("names, times and odd process names are read as they are", () => {
  const line = (pid, name, ticks, started) => `${pid} (${name}) S 1 1 1 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 0 1 0 ${started} 0 0`;
  const reading = (uptime, ...processes) => [`@ ${uptime}`, ...processes].join("\n");
  const text = [
    reading("100.00", line(1, "sh", 0, 10), "> sh -c x", line(2, "a (b) c", 100, 20), "> /opt/a (b) c", line(3, "python3", 50, 30), "> python3 -u /work/tests/wait.py --all"),
    reading("104.00", line(1, "sh", 0, 10), "> sh -c x", line(2, "a (b) c", 700, 20), "> /opt/a (b) c", line(3, "python3", 50, 30), "> python3 -u /work/tests/wait.py --all"),
  ].join("\n");
  assert.deepEqual(parseActivity(text), { cores: 1.5, processes: [{ name: "a (b) c", cores: 1.5 }, { name: "python3 wait.py", cores: 0 }] });
  assert.equal(parseActivity("@ 100.00\n"), null, "one reading says nothing");
  assert.equal(parseActivity(""), null);
});
