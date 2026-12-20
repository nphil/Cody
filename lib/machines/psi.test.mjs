import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/**
 * The kernel's pressure numbers, from fixture files standing in for
 * /sys/fs/cgroup and /proc/pressure: Cody's own group first, the host's files
 * for what the group does not report, nothing at all on a machine without
 * them. Then the verdict: the lines at which the server counts as struggling.
 */
const jiti = createJiti(import.meta.url);
const { parsePressure, readPressure, isUnderPressure, pressureReason } = await jiti.import("./psi.ts");

const base = mkdtempSync(join(tmpdir(), "cody-psi-"));
after(() => rmSync(base, { recursive: true, force: true }));

function tree(name, files) {
  const root = join(base, name);
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), body);
  }
  return root;
}

const line = (some, full) => `some avg10=${some} avg60=0.50 avg300=0.10 total=12345\nfull avg10=${full} avg60=0.10 avg300=0.00 total=2345\n`;
const calm = { memory: { some10: 0, full10: 0 }, io: { some10: 0, full10: 0 }, cpu: { some10: 0, full10: 0 }, memoryUsedRatio: 0.3 };

test("a pressure file gives its ten-second averages, and a missing full line means none", () => {
  assert.deepEqual(parsePressure(line("1.06", "0.65")), { some10: 1.06, full10: 0.65 });
  assert.deepEqual(parsePressure("some avg10=12.50 avg60=1.00 avg300=1.00 total=1\n"), { some10: 12.5, full10: 0 });
  assert.deepEqual(parsePressure(""), { some10: 0, full10: 0 });
});

test("Cody's own group is read before the host, and memory use counts only what cannot be dropped", () => {
  const root = tree("v2", {
    "memory.pressure": line("12.00", "3.00"),
    "io.pressure": line("1.00", "0.50"),
    "cpu.pressure": "some avg10=4.00 avg60=1.00 avg300=1.00 total=1\n",
    "memory.current": "20000000000\n",
    "memory.max": "25000000000\n",
    "memory.high": "max\n",
    "memory.stat": "anon 1\ninactive_file 4000000000\nactive_file 5\n",
  });
  const proc = tree("v2-proc", { memory: line("99.00", "99.00"), io: line("99.00", "99.00"), cpu: line("99.00", "99.00") });
  const reading = readPressure({ cgroupRoot: root, procPressureDir: proc, selfCgroup: "0::/\n" });
  assert.deepEqual(reading.memory, { some10: 12, full10: 3 });
  assert.deepEqual(reading.io, { some10: 1, full10: 0.5 });
  assert.deepEqual(reading.cpu, { some10: 4, full10: 0 });
  assert.equal(reading.memoryUsedRatio, 16 / 25);
});

test("a group below the mount is found from /proc/self/cgroup, and memory.high is the limit when it is lower", () => {
  const root = tree("nested", {
    "docker/abc/memory.pressure": line("0.00", "0.00"),
    "docker/abc/io.pressure": line("0.00", "0.00"),
    "docker/abc/cpu.pressure": line("0.00", "0.00"),
    "docker/abc/memory.current": "9000\n",
    "docker/abc/memory.max": "20000\n",
    "docker/abc/memory.high": "10000\n",
    "memory.pressure": line("50.00", "50.00"),
  });
  const reading = readPressure({ cgroupRoot: root, procPressureDir: join(base, "none"), selfCgroup: "0::/docker/abc\n" });
  assert.equal(reading.memory.some10, 0, "the container's, not the mount's");
  assert.equal(reading.memoryUsedRatio, 0.9);
});

test("without a cgroup the host's pressure files are used, and no memory limit reads as 0", () => {
  const proc = tree("proc-only", { memory: line("20.00", "5.00"), io: line("0.00", "0.00"), cpu: line("0.00", "0.00") });
  const reading = readPressure({ cgroupRoot: join(base, "no-cgroup"), procPressureDir: proc, selfCgroup: "" });
  assert.deepEqual(reading.memory, { some10: 20, full10: 5 });
  assert.equal(reading.memoryUsedRatio, 0);
});

test("a machine with no pressure files at all reads as unknown, never as busy", () => {
  const reading = readPressure({ cgroupRoot: join(base, "nothing"), procPressureDir: join(base, "nothing"), selfCgroup: "" });
  assert.equal(reading, null);
  assert.equal(isUnderPressure(reading), false);
  assert.equal(pressureReason(reading), null);
});

test("the server counts as struggling past the default lines, and a caller can move them", () => {
  assert.equal(isUnderPressure(calm), false);
  assert.equal(isUnderPressure({ ...calm, memory: { some10: 10, full10: 2 } }), false, "exactly on the line is not past it");
  assert.equal(isUnderPressure({ ...calm, memory: { some10: 10.1, full10: 0 } }), true);
  assert.equal(isUnderPressure({ ...calm, memory: { some10: 0, full10: 2.1 } }), true);
  assert.equal(isUnderPressure({ ...calm, io: { some10: 80, full10: 10 } }), false, "some disk waiting alone is normal");
  assert.equal(isUnderPressure({ ...calm, io: { some10: 0, full10: 10.5 } }), true);
  assert.equal(isUnderPressure({ ...calm, cpu: { some10: 100, full10: 50 } }), false, "a busy cpu is what workers are for, not a reason to wait");
  assert.equal(isUnderPressure({ ...calm, memoryUsedRatio: 0.86 }), true);
  assert.equal(isUnderPressure({ ...calm, memoryUsedRatio: 0.86 }, { memorySome10: 10, memoryFull10: 2, ioFull10: 10, memoryUsedRatio: 0.95 }), false);
  assert.equal(pressureReason({ ...calm, memoryUsedRatio: 0.9 }), "memory is 90% full");
  assert.equal(pressureReason({ ...calm, io: { some10: 0, full10: 50 } }), "work is waiting for the disk");
});
