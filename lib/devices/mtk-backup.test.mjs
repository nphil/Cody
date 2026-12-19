import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { buildDisk, daPackage, fakeMtkDevice, mtkContext, patchGptHeader, SECTOR, sha256 } from "./mtk.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { mtkFlasher } = await jiti.import("./mtk.ts");
const { EdlError } = await jiti.import("./edl-link.ts");
const { mtkTimeouts } = await jiti.import("./mtk-brom.ts");
const { parseMtkManifest } = await jiti.import("./mtk-manifest.ts");

Object.assign(mtkTimeouts, { handshakeWindow: 300, handshakeRepeat: 10, agentProbe: 40, agentProbeAnswer: 100, stage2Settle: 0, command: 500, authenticate: 800, agentStart: 800, agentCommand: 800, stage2: 800, firstAnswer: 800, dataInactivity: 600, writeAck: 800 });

// Sectors: boot_a 34-97, system_a 98-397, nvram 398-437, userdata 438-937.
const PARTITIONS = [
  { name: "boot_a", sectors: 64 },
  { name: "system_a", sectors: 300 },
  { name: "nvram", sectors: 40 },
  { name: "userdata", sectors: 500 },
];
const RANGES = { boot_a: [34, 98], system_a: [98, 398], nvram: [398, 438], userdata: [438, 938] };
const DA = daPackage().file;
const diskImage = () => buildDisk({ sectors: 2048, partitions: PARTITIONS }).disk;
const device = (options = {}) => fakeMtkDevice({ disk: diskImage(), ...options });
const spoiled = (disk, names, seed = 0x77) => {
  const copy = Buffer.from(disk);
  for (const name of names) copy.fill(seed, RANGES[name][0] * SECTOR, RANGES[name][1] * SECTOR);
  return copy;
};
const slice = (disk, name) => disk.subarray(RANGES[name][0] * SECTOR, RANGES[name][1] * SECTOR);

const run = (hardware, request, options = {}) => {
  const env = mtkContext(hardware, options);
  const promise = mtkFlasher.run({ protocol: "mtk", ...request }, env.context);
  return { promise, ...env };
};
const finish = async (hardware, request, options) => {
  const operation = run(hardware, request, options);
  return { result: await operation.promise, ...operation };
};
const daRequest = { fileId: "da", sha256: sha256(DA) };
const backup = (hardware, options = {}, extra = {}) => finish(hardware, { action: "exec", command: "backup", ...daRequest, ...extra }, { input: new Blob([DA]), ...options });
const restore = (hardware, manifestSha256, options = {}, extra = {}) => run(hardware, { action: "exec", command: "restore", ...daRequest, options: { manifestSha256 }, ...extra }, { input: new Blob([DA]), ...options });
const said = (output, pattern) => output.some((line) => pattern.test(line));
const refusedWith = (pattern) => (error) => error instanceof EdlError && error.kind === "refused" && pattern.test(error.message);

/** A backup set taken from a fresh preloader-mode unit, and the session files that hold it. */
async function takeSet(extra = {}, deviceOptions = {}) {
  const hardware = device({ mode: "preloader", ...deviceOptions });
  const saved = [];
  const { result } = await backup(hardware, { saved }, extra);
  return { hardware, saved, result, disk: Buffer.from(hardware.disk), digest: result.details.manifest.sha256 };
}

// ---- the set -----------------------------------------------------------------------------------------------------------------

test("a backup set holds every partition and both tables, read twice, and names the unit by its ME_ID, eMMC CID and disk GUID", async () => {
  const { result, saved, disk, hardware } = await takeSet();
  const names = saved.map((file) => file.name);
  assert.ok(names.every((name) => /^mtk-/.test(name)));
  assert.equal(result.verified, true);
  assert.equal(result.details.restorable, true);
  assert.deepEqual(result.details.leftAloneByRestore, ["nvram"], "nvram is saved but a restore will never write it");
  for (const [name, [first, end]] of Object.entries(RANGES)) {
    const file = saved.find((entry) => new RegExp(`-set-p\\d+-${name}\\.bin$`).test(entry.name));
    assert.ok(file.bytes.equals(disk.subarray(first * SECTOR, end * SECTOR)), `${name} was saved byte for byte`);
  }
  const manifestFile = saved.find((entry) => /\.manifest\.json$/.test(entry.name));
  const manifest = parseMtkManifest(manifestFile.bytes.toString("utf8"));
  assert.equal(manifest.unit.meId, hardware.meId);
  assert.equal(manifest.unit.emmcCid, hardware.cid);
  assert.equal(manifest.unit.diskGuid, "12345678-ABCD-4321-9876-0123456789AB");
  assert.equal(manifest.unit.hwCode, 0x0707);
  assert.equal(manifest.restorable, true);
  assert.equal(result.sha256, sha256(manifestFile.bytes));
  assert.deepEqual(hardware.forbidden, []);
  assert.deepEqual(hardware.writes, []);
});

test("a set taken while an agent was already running has no ME_ID and says it cannot be restored", async () => {
  const hardware = device({ mode: "agent" });
  const saved = [];
  const { result, output } = await finish(hardware, { action: "exec", command: "backup" }, { saved });
  assert.equal(result.details.restorable, false);
  assert.match(result.summary, /NOT RESTORABLE by Cody/);
  assert.ok(said(output, /Backing up every partition/));
  const manifest = parseMtkManifest(saved.find((entry) => /\.manifest\.json$/.test(entry.name)).bytes.toString("utf8"));
  assert.equal(manifest.unit.meId, null);

  const operation = restore(device({ mode: "preloader" }), result.details.manifest.sha256, { saved });
  await assert.rejects(operation.promise, refusedWith(/does not record the boot stage's ME_ID.*will not restore it/));
});

test("a set of some partitions only is saved but is not restorable, and a backup takes no target, offset or length", async () => {
  const hardware = device({ mode: "preloader" });
  const { result } = await backup(hardware, {}, { options: { partitions: ["boot_a", "userdata"] } });
  assert.equal(result.details.partial, true);
  assert.equal(result.details.restorable, false);
  assert.deepEqual(result.details.scope.chosen.length, 2);
  for (const extra of [{ target: "boot_a" }, { offset: 0 }, { length: 512 }]) {
    await assert.rejects(backup(device({ mode: "agent" }), {}, extra), refusedWith(/takes no target, offset or length/));
  }
});

test("a backup of a device that must still be sent a package is bound to the package's digest and asks before reading", async () => {
  const hardware = device({ mode: "preloader" });
  const { confirmations } = await backup(hardware);
  assert.deepEqual(confirmations.map((risk) => risk.action), ["mtk load download agent", "mtk backup"]);
  assert.match(confirmations[1].details, /Every region is read a second time/);
  assert.match(confirmations[1].backup, /read-only/);
});

test("a first read that differs from the second makes the set refused with no manifest", async () => {
  const hardware = device({ mode: "preloader", readFault: { flip: { atRead: 8, offset: 40 } } });
  const saved = [];
  const operation = run(hardware, { action: "exec", command: "backup", ...daRequest }, { input: new Blob([DA]), saved });
  const outcome = await operation.promise.then(() => "ok", (error) => error);
  if (outcome === "ok") assert.fail("a flipped byte in one of the two readings must refuse the set");
  assert.ok(outcome instanceof EdlError);
  assert.ok(!saved.some((file) => /\.manifest\.json$/.test(file.name)), "no manifest, so no usable set");
});

// ---- restore -----------------------------------------------------------------------------------------------------------------

test("a restore puts the set back on the same unit: partitions first, the tables last, each region read back, and refused partitions never written", async () => {
  const { saved, disk, digest, hardware: original } = await takeSet();
  // Same disk GUID and the same nvram, but another layout after it, so both tables differ from the set's.
  const otherLayout = buildDisk({ sectors: 2048, partitions: [{ name: "boot_a", sectors: 64 }, { name: "system_a", sectors: 300 }, { name: "nvram", sectors: 40 }, { name: "userdata", sectors: 400 }] }).disk;
  const broken = spoiled(otherLayout, ["boot_a", "system_a", "userdata", "nvram"]);
  const unit = device({ mode: "preloader", disk: broken });
  const operation = restore(unit, digest, { saved });
  const result = await operation.promise;
  assert.equal(result.verified, true);
  for (const name of ["boot_a", "system_a", "userdata"]) assert.ok(slice(unit.disk, name).equals(slice(disk, name)), `${name} is the set's`);
  assert.ok(unit.disk.subarray(2015 * SECTOR).equals(disk.subarray(2015 * SECTOR)), "the backup table is the set's");
  assert.ok(slice(unit.disk, "nvram").equals(slice(broken, "nvram")), "nvram was left exactly as it was on the device");
  assert.ok(unit.disk.subarray(0, 34 * SECTOR).equals(disk.subarray(0, 34 * SECTOR)), "the primary table is the set's");
  assert.deepEqual(result.details.leftAlone, ["nvram"]);
  assert.equal(result.details.written.length, 5, "three partitions and both tables");

  // Order: every partition before the backup table, the backup table before the primary table.
  const sectors = unit.writes.map((entry) => entry.address / SECTOR);
  const backupAt = sectors.findIndex((sector) => sector >= 2008);
  const primaryAt = sectors.findIndex((sector) => sector === 0);
  assert.ok(backupAt > 0 && primaryAt > backupAt, `partitions, then the backup table (${backupAt}), then the primary table last (${primaryAt})`);
  assert.equal(primaryAt, sectors.length - 1);
  assert.ok(unit.writes.every((entry) => entry.part === 8));
  assert.ok(unit.writes.every((entry) => !(entry.address < 438 * SECTOR && entry.address + entry.length > 398 * SECTOR)), "no write touched nvram");
  assert.deepEqual(unit.forbidden, []);
  assert.equal(unit.boot1.equals(original.boot1), true, "the boot areas are untouched");

  // The previous contents were saved first, and the user was asked once for the write and once for the package.
  const pre = saved.filter((file) => /-restore-[0-9a-f]+-.*\.pre\.bin$/.test(file.name));
  assert.ok(pre.length >= 3);
  assert.ok(pre.every((file) => /^mtk-/.test(file.name)));
  assert.deepEqual(operation.confirmations.map((risk) => risk.action), ["mtk load download agent", "mtk restore"]);
  assert.match(operation.confirmations[1].details, /NEVER written by Cody, left exactly as they are on the device: nvram/);
  assert.match(operation.confirmations[1].details, /Unit check passed before anything was sent: ME_ID/);
});

test("a restore of a unit that already holds the set changes nothing and says so", async () => {
  const { saved, digest, hardware } = await takeSet();
  const fresh = device({ mode: "preloader", disk: Buffer.from(hardware.disk) });
  const operation = restore(fresh, digest, { saved });
  const result = await operation.promise;
  assert.match(result.summary, /Nothing to restore/);
  assert.deepEqual(fresh.writes, []);
  assert.equal(operation.confirmations.length, 1, "only the package was asked about");
});

test("a set from another unit is refused by ME_ID before the package is declared, let alone sent", async () => {
  const { saved, disk, digest } = await takeSet();
  const other = device({ mode: "preloader", disk: spoiled(disk, ["boot_a"]), meId: Buffer.from("ffeeddccbbaa99887766554433221100", "hex") });
  const operation = restore(other, digest, { saved });
  await assert.rejects(operation.promise, refusedWith(/taken from another unit - ME_ID: the set is from 0011.*this device reports ffeedd.*No download agent was sent and nothing was written/));
  assert.equal(operation.confirmations.length, 0);
  assert.equal(other.loaded.stage1, undefined);
  assert.deepEqual(other.writes, []);
});

test("a set from another eMMC, or another disk, is refused once the agent runs, with nothing written", async () => {
  const { saved, disk, digest } = await takeSet();
  const otherCid = device({ mode: "preloader", disk: spoiled(disk, ["boot_a"]), cid: Buffer.from("90014a68424734613200ffffffff0011", "hex") });
  let operation = restore(otherCid, digest, { saved });
  await assert.rejects(operation.promise, refusedWith(/does not match the unit.*eMMC CID/));
  assert.deepEqual(otherCid.writes, []);

  const otherGuid = diskImage();
  for (const lba of [1, 2047]) patchGptHeader(otherGuid, lba, (header) => header.fill(0xab, 56, 72));
  const wrongDisk = device({ mode: "preloader", disk: otherGuid });
  operation = restore(wrongDisk, digest, { saved });
  await assert.rejects(operation.promise, refusedWith(/does not match the unit.*disk GUID: the set is from 12345678-ABCD-4321-9876-0123456789AB/));
  assert.deepEqual(wrongDisk.writes, []);
  const smaller = device({ mode: "preloader", disk: Buffer.from(disk).subarray(0, 1024 * SECTOR) });
  operation = restore(smaller, digest, { saved });
  await assert.rejects(operation.promise, refusedWith(/does not match the unit/));
  assert.deepEqual(smaller.writes, []);
});

test("a restore onto a device whose agent is already running is refused: the ME_ID cannot be read any more", async () => {
  const { saved, digest, disk } = await takeSet();
  const running = device({ mode: "agent", disk });
  await assert.rejects(restore(running, digest, { saved }).promise, refusedWith(/already running, so the boot stage's identity \(ME_ID\) can no longer be read/));
  assert.deepEqual(running.writes, []);
});

test("restore takes only its manifest hash (and a preloader hash), and a set that is not in the session is refused", async () => {
  const hardware = device({ mode: "preloader" });
  const cases = [
    [{ action: "exec", command: "restore", ...daRequest }, /options\.manifestSha256 must be the SHA-256/],
    [{ action: "exec", command: "restore", ...daRequest, options: { manifestSha256: "nope" } }, /options\.manifestSha256 must be the SHA-256/],
    [{ action: "exec", command: "restore", ...daRequest, options: { manifestSha256: "a".repeat(64), partitions: ["boot_a"] } }, /takes only options\.manifestSha256/],
    [{ action: "exec", command: "restore", ...daRequest, target: "boot_a", options: { manifestSha256: "a".repeat(64) } }, /takes no target, offset or length/],
    [{ action: "exec", command: "restore", options: { manifestSha256: "a".repeat(64) } }, /needs the download-agent package as its file/],
  ];
  for (const [request, pattern] of cases) {
    const operation = run(hardware, request, { input: request.fileId ? new Blob([DA]) : undefined });
    await assert.rejects(operation.promise, refusedWith(pattern), JSON.stringify(request).slice(0, 80));
  }
  await assert.rejects(restore(hardware, "a".repeat(64), { saved: [] }).promise, (error) => error instanceof EdlError && /no file with SHA-256 a{64}|does not hold/.test(error.message));
  assert.equal(hardware.loaded.stage1, undefined);
  assert.deepEqual(hardware.writes, []);
});

test("a saved region that no longer hashes to what the manifest says stops the restore before the device is spoken to", async () => {
  const { saved, disk, digest } = await takeSet();
  const target = saved.find((file) => /-set-p\d+-userdata\.bin$/.test(file.name));
  target.bytes = Buffer.from(target.bytes);
  target.bytes[100] ^= 1;
  const unit = device({ mode: "preloader", disk: spoiled(disk, ["userdata"]) });
  const operation = restore(unit, digest, { saved });
  await assert.rejects(operation.promise, (error) => error instanceof EdlError);
  assert.deepEqual(unit.writes, []);
  assert.equal(unit.loaded.stage1, undefined);
});

test("a partition table that moved a partition the restore never writes stops the restore before the first write", async () => {
  const { saved, disk, digest } = await takeSet();
  const moved = buildDisk({ sectors: 2048, partitions: [{ name: "boot_a", sectors: 64 }, { name: "system_a", sectors: 300 }, { name: "nvram", sectors: 50 }, { name: "userdata", sectors: 490 }] }).disk;
  const unit = device({ mode: "preloader", disk: moved });
  const operation = restore(unit, digest, { saved });
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && /GUID|does not have nvram where the set has them|does not match/.test(error.message));
  assert.deepEqual(unit.writes, []);
  void disk;
});

test("a write the agent acknowledges but did not keep stops the restore and the partition tables are never written", async () => {
  const { saved, disk, digest } = await takeSet();
  const broken = spoiled(disk, ["boot_a", "system_a"]);
  const unit = device({ mode: "preloader", disk: broken, writeFault: { corrupt: { atWrite: 1, offset: 10 } } });
  const operation = restore(unit, digest, { saved });
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && /READ-BACK MISMATCH|did not read back|reads back/.test(error.message));
  assert.ok(unit.disk.subarray(0, 34 * SECTOR).equals(broken.subarray(0, 34 * SECTOR)), "the primary table was not touched");
  assert.ok(unit.writes.every((entry) => entry.address >= 34 * SECTOR && entry.address < 2000 * SECTOR));
  assert.equal(unit.writes.length, 1, "the first mismatch stopped the restore");
});

test("declining the restore question writes nothing and leaves the saved copies", async () => {
  const { saved, disk, digest } = await takeSet();
  const unit = device({ mode: "preloader", disk: spoiled(disk, ["boot_a"]) });
  let asked = 0;
  const operation = restore(unit, digest, { saved, approve: async (risk) => { asked += 1; if (risk.action === "mtk restore") throw new DOMException("Operation cancelled.", "AbortError"); } });
  await assert.rejects(operation.promise, (error) => error.name === "AbortError");
  assert.equal(asked, 2);
  assert.deepEqual(unit.writes, []);
  assert.ok(saved.some((file) => /\.pre\.bin$/.test(file.name)));
});
