import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { buildDisk, fakeRockchipDevice, rockchipContext, SECTOR, sha256 } from "./rockchip.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { rockchipFlasher } = await jiti.import("./rockchip.ts");
const { EdlError, edlTimeouts } = await jiti.import("./edl-link.ts");
const { rockTimeouts } = await jiti.import("./rockchip-usb.ts");
const { parseRockchipManifest } = await jiti.import("./rockchip-manifest.ts");

Object.assign(rockTimeouts, { command: 300, dataInactivity: 300, writeAck: 400, resyncQuiet: 30, resync: 300, resetStatus: 100 });
Object.assign(edlTimeouts, { cancelGrace: 200 });

// Sectors: uboot 16384-16447, boot_a 16448-16575, system_a 16576-16875, misc 16876-16915, userdata 16916-17415.
const PARTITIONS = [
  { name: "uboot", first: 16384, sectors: 64 },
  { name: "boot_a", sectors: 128 },
  { name: "system_a", sectors: 300 },
  { name: "misc", sectors: 40 },
  { name: "userdata", sectors: 500 },
];
const RANGES = { uboot: [16384, 16448], boot_a: [16448, 16576], system_a: [16576, 16876], misc: [16876, 16916], userdata: [16916, 17416] };
const TOTAL = 65536;
const diskImage = (partitions = PARTITIONS) => buildDisk({ sectors: TOTAL, partitions }).disk;
const device = (options = {}) => fakeRockchipDevice({ disk: diskImage(), ...options });
const spoiled = (disk, names, seed = 0x77) => {
  const copy = Buffer.from(disk);
  for (const name of names) copy.fill(seed, RANGES[name][0] * SECTOR, RANGES[name][1] * SECTOR);
  return copy;
};
const slice = (disk, name) => disk.subarray(RANGES[name][0] * SECTOR, RANGES[name][1] * SECTOR);

const run = (hardware, request, options = {}) => {
  const env = rockchipContext(hardware, options);
  env.context.reacquireTransport = async () => hardware.transport;
  const promise = rockchipFlasher.run({ protocol: "rockchip", ...request }, env.context);
  return { promise, ...env };
};
const finish = async (hardware, request, options) => {
  const operation = run(hardware, request, options);
  return { result: await operation.promise, ...operation };
};
const backup = (hardware, options = {}, extra = {}) => finish(hardware, { action: "exec", command: "backup", ...extra }, options);
const restore = (hardware, manifestSha256, options = {}, extra = {}) => run(hardware, { action: "exec", command: "restore", options: { manifestSha256, ...(extra.options ?? {}) }, ...extra.request }, options);
const refusedWith = (pattern) => (error) => error instanceof EdlError && error.kind === "refused" && pattern.test(error.message);
const said = (output, pattern) => output.some((line) => pattern.test(line));

/** A backup set taken from a fresh loader-mode unit, and the session files that hold it. */
async function takeSet(deviceOptions = {}, extra = {}) {
  const hardware = device(deviceOptions);
  const saved = [];
  const { result } = await backup(hardware, { saved }, extra);
  return { hardware, saved, result, disk: Buffer.from(hardware.disk), digest: result.sha256 };
}

// ---- the set -----------------------------------------------------------------------------------------------------------------

test("a backup set holds every partition and both tables, read twice, names the unit by its chip unique ID and records the disk GUID", async () => {
  const { result, saved, disk, hardware } = await takeSet();
  assert.ok(saved.every((file) => /^rockchip-/.test(file.name)));
  assert.equal(result.verified, true);
  assert.equal(result.details.restorable, true);
  assert.equal(result.details.identity, "chip-uid");
  assert.deepEqual(result.details.leftAloneByRestore, [], "no never-written partition in this layout");
  assert.deepEqual(result.details.guardedPartitions.sort(), ["misc", "uboot"]);
  for (const [name, [first, end]] of Object.entries(RANGES)) {
    const file = saved.find((entry) => new RegExp(`-set-p\\d+-${name}\\.bin$`).test(entry.name));
    assert.ok(file.bytes.equals(disk.subarray(first * SECTOR, end * SECTOR)), `${name} was saved byte for byte`);
  }
  const manifestFile = saved.find((entry) => /\.manifest\.json$/.test(entry.name));
  const manifest = parseRockchipManifest(manifestFile.bytes.toString("utf8"));
  assert.equal(manifest.unit.identity, "chip-uid");
  assert.equal(manifest.unit.uid, hardware.uid);
  assert.equal(manifest.unit.chipInfo, hardware.chipInfo);
  assert.equal(manifest.unit.flashId, hardware.flashId);
  assert.equal(manifest.unit.flashSectors, TOTAL);
  assert.equal(manifest.unit.diskGuid, "12345678-ABCD-4321-9876-0123456789AB");
  assert.equal(result.sha256, sha256(manifestFile.bytes));
  assert.deepEqual(hardware.forbidden, []);
  assert.deepEqual(hardware.writes, []);
  assert.ok(hardware.opcodes.every((opcode) => [0x00, 0x01, 0x14, 0x1a, 0x1b, 0x24].includes(opcode)), "a backup only reads");
});

test("a loader with no unique ID gives a set identified by the fallback, restorable, saying so plainly and recording which identity it used", async () => {
  const { result, saved } = await takeSet({ uidBehaviour: "reject" });
  assert.equal(result.details.identity, "fallback");
  assert.equal(result.details.restorable, true);
  assert.match(result.summary, /fallback identity.*cannot prove it is the same unit/);
  assert.match(result.details.identityNote, /cannot prove it is the same physical unit/);
  const manifest = parseRockchipManifest(saved.find((entry) => /\.manifest\.json$/.test(entry.name)).bytes.toString("utf8"));
  assert.equal(manifest.unit.identity, "fallback");
  assert.equal(manifest.unit.uid, null);
  assert.equal(manifest.unit.usbSerial, "RKTEST0001");
});

test("the names the restore never writes are saved but listed as left alone, and a backup takes no target, offset or length", async () => {
  const layout = buildDisk({ sectors: TOTAL, partitions: [{ name: "vendor_storage", first: 16384, sectors: 64 }, { name: "boot_a", sectors: 128 }, { name: "userdata", sectors: 200 }] }).disk;
  const { result } = await takeSet({ disk: layout });
  assert.deepEqual(result.details.leftAloneByRestore, ["vendor_storage"]);
  for (const extra of [{ target: "boot_a" }, { offset: 0 }, { length: 512 }]) {
    await assert.rejects(backup(device(), {}, extra), refusedWith(/takes no target, offset or length/));
  }
});

test("a set of some partitions only is saved but is not restorable", async () => {
  const { result } = await takeSet({}, { options: { partitions: ["boot_a", "userdata"] } });
  assert.equal(result.details.partial, true);
  assert.equal(result.details.restorable, false);
  assert.match(result.summary, /NOT RESTORABLE by Cody/);
});

// ---- restore -----------------------------------------------------------------------------------------------------------------

test("a restore puts the set back on the same unit: partitions first, the tables last, each region read back; guarded partitions are never written without the allowance", async () => {
  const { saved, disk, digest } = await takeSet();
  // Same disk GUID, same guarded partitions, another size for the last one: both tables differ from the set's.
  const otherLayout = diskImage([{ name: "uboot", first: 16384, sectors: 64 }, { name: "boot_a", sectors: 128 }, { name: "system_a", sectors: 300 }, { name: "misc", sectors: 40 }, { name: "userdata", sectors: 400 }]);
  const broken = spoiled(otherLayout, ["boot_a", "system_a", "userdata", "misc", "uboot"]);
  const unit = device({ disk: broken });
  const operation = restore(unit, digest, { saved });
  // misc is guarded but the table moved userdata only; guarded names still sit where the set has them.
  const result = await operation.promise;
  assert.equal(result.verified, true);
  for (const name of ["boot_a", "system_a", "userdata"]) assert.ok(slice(unit.disk, name).equals(slice(disk, name)), `${name} is the set's`);
  assert.ok(slice(unit.disk, "misc").equals(slice(broken, "misc")), "misc was left exactly as it was");
  assert.ok(slice(unit.disk, "uboot").equals(slice(broken, "uboot")), "uboot was left exactly as it was");
  assert.ok(unit.disk.subarray(64 * SECTOR, 16384 * SECTOR).equals(broken.subarray(64 * SECTOR, 16384 * SECTOR)), "nothing in sectors 64-16383 changed");
  assert.deepEqual(result.details.leftAlone.sort(), ["misc", "uboot"]);
  assert.equal(result.details.identity, "chip-uid");

  const lbas = unit.writes.map((entry) => entry.lba);
  const backupAt = lbas.findIndex((lba) => lba >= TOTAL - 64);
  const primaryAt = lbas.findIndex((lba) => lba === 0);
  assert.ok(backupAt > 0 && primaryAt > backupAt, `partitions, then the backup table (${backupAt}), then the primary table last (${primaryAt})`);
  assert.equal(primaryAt, lbas.length - 1);
  assert.ok(unit.writes.every((entry) => entry.lba === 0 || entry.lba >= 16384), "every write is a table sector 0-63 or at 16384 and above");
  assert.ok(unit.writes.every((entry) => !(entry.lba < 16916 && entry.lba + entry.count > 16876) && !(entry.lba < 16448 && entry.lba + entry.count > 16384 && entry.lba >= 16384)), "no write touched misc or uboot");
  assert.deepEqual(unit.forbidden, []);

  const pre = saved.filter((file) => /-restore-[0-9a-f]+-.*\.pre\.bin$/.test(file.name));
  assert.ok(pre.length >= 3);
  assert.deepEqual(operation.confirmations.map((risk) => risk.action), ["rockchip restore"]);
  assert.match(operation.confirmations[0].details, /NOT written by Cody, left exactly as they are on the device: .*misc/);
  assert.match(operation.confirmations[0].details, /Unit check passed: chip unique ID 0123456789abcdeffedcba9876543210/);
});

test("with options.allowGuarded naming a partition, a restore writes that one too, and says it is protected", async () => {
  const { saved, disk, digest } = await takeSet();
  const unit = device({ disk: spoiled(disk, ["misc", "boot_a"]) });
  const operation = restore(unit, digest, { saved }, { options: { allowGuarded: "misc" } });
  const result = await operation.promise;
  assert.ok(slice(unit.disk, "misc").equals(slice(disk, "misc")));
  assert.ok(slice(unit.disk, "boot_a").equals(slice(disk, "boot_a")));
  assert.deepEqual(result.details.leftAlone, ["uboot"]);
  assert.match(operation.confirmations[0].details, /PROTECTED partitions among them.*misc/);
});

test("a restore of a unit that already holds the set changes nothing and says so", async () => {
  const { saved, digest, hardware } = await takeSet();
  const fresh = device({ disk: Buffer.from(hardware.disk) });
  const operation = restore(fresh, digest, { saved });
  const result = await operation.promise;
  assert.match(result.summary, /Nothing to restore/);
  assert.deepEqual(fresh.writes, []);
  assert.equal(operation.confirmations.length, 0);
});

// ---- identity ------------------------------------------------------------------------------------------------------------------

test("a set with a chip ID is refused by a unit with another ID, and by a unit whose loader will not give one, with nothing written", async () => {
  const { saved, disk, digest } = await takeSet();
  const other = device({ disk: spoiled(disk, ["boot_a"]), uid: "ffeeddccbbaa99887766554433221100" });
  await assert.rejects(restore(other, digest, { saved }).promise, refusedWith(/chip unique ID: the set is from 0123.*this device reports ffeedd.*nothing was written/s));
  assert.deepEqual(other.writes, []);

  for (const uidBehaviour of ["reject", "silent", "zeros"]) {
    const silent = device({ disk: spoiled(disk, ["boot_a"]), uidBehaviour });
    await assert.rejects(restore(silent, digest, { saved }).promise, refusedWith(/this loader gave no ID, so the unit cannot be confirmed/), uidBehaviour);
    assert.deepEqual(silent.writes, [], uidBehaviour);
  }
});

test("a fallback set restores with the plain statement that the unit cannot be proven the same, and refuses a different flash ID, capacity, USB serial or disk", async () => {
  const { saved, disk, digest } = await takeSet({ uidBehaviour: "reject" });
  const unit = device({ disk: spoiled(disk, ["boot_a"]), uidBehaviour: "reject" });
  const operation = restore(unit, digest, { saved });
  const result = await operation.promise;
  assert.ok(slice(unit.disk, "boot_a").equals(slice(disk, "boot_a")));
  assert.equal(result.details.identity, "fallback");
  assert.match(result.summary, /Cody cannot prove it is the same physical unit/);
  assert.match(operation.confirmations[0].details, /WARNING: this set has no chip unique ID/);
  assert.ok(said(operation.output, /cannot prove it is the same physical unit/));

  const cases = [
    ["flash ID", { flashId: Buffer.from([0x99, 0x01, 0x00, 0x4a, 0x68]) }, /flash ID: the set is from 1501004a68/],
    ["USB serial", { usbSerial: "OTHER0002" }, /USB serial number: the set is from RKTEST0001, this device reports OTHER0002/],
    ["chip information", { chipInfo: Buffer.concat([Buffer.from("3576"), Buffer.alloc(12, 0x22)]) }, /chip information: the set is from/],
    ["another chip", { chipInfo: Buffer.concat([Buffer.from("3588"), Buffer.alloc(12, 0x11)]) }, /supports only RK3576/],
  ];
  for (const [label, options, pattern] of cases) {
    const other = device({ disk: spoiled(disk, ["boot_a"]), uidBehaviour: "reject", ...options });
    await assert.rejects(restore(other, digest, { saved }).promise, refusedWith(pattern), label);
    assert.deepEqual(other.writes, [], label);
  }
  const bigger = buildDisk({ sectors: TOTAL * 2, partitions: PARTITIONS }).disk;
  const capacity = device({ disk: bigger, uidBehaviour: "reject" });
  await assert.rejects(restore(capacity, digest, { saved }).promise, refusedWith(/flash capacity|capacity/));
  assert.deepEqual(capacity.writes, []);

  const otherGuid = diskImage();
  for (const lba of [1, TOTAL - 1]) otherGuid.fill(0xab, lba * SECTOR + 56, lba * SECTOR + 72);
  const wrongDisk = device({ disk: otherGuid, uidBehaviour: "reject" });
  await assert.rejects(restore(wrongDisk, digest, { saved }).promise, refusedWith(/disk GUID|partition table|CRC/i));
  assert.deepEqual(wrongDisk.writes, []);
});

// ---- the request and the set's integrity --------------------------------------------------------------------------------------------

test("restore takes only its manifest hash and the allowance, and a set that is not in the session is refused", async () => {
  const hardware = device();
  const cases = [
    [{ action: "exec", command: "restore" }, /options\.manifestSha256 must be the SHA-256/],
    [{ action: "exec", command: "restore", options: { manifestSha256: "nope" } }, /options\.manifestSha256 must be the SHA-256/],
    [{ action: "exec", command: "restore", options: { manifestSha256: "a".repeat(64), partitions: ["boot_a"] } }, /takes only options\.manifestSha256/],
    [{ action: "exec", command: "restore", target: "boot_a", options: { manifestSha256: "a".repeat(64) } }, /takes no target, offset or length/],
  ];
  for (const [request, pattern] of cases) await assert.rejects(run(hardware, request).promise, refusedWith(pattern), JSON.stringify(request).slice(0, 80));
  await assert.rejects(restore(hardware, "a".repeat(64), { saved: [] }).promise, (error) => error instanceof EdlError);
  assert.deepEqual(hardware.writes, []);
});

test("a saved region that no longer hashes to what the manifest says stops the restore before the device is spoken to", async () => {
  const { saved, disk, digest } = await takeSet();
  const target = saved.find((file) => /-set-p\d+-userdata\.bin$/.test(file.name));
  target.bytes = Buffer.from(target.bytes);
  target.bytes[100] ^= 1;
  const unit = device({ disk: spoiled(disk, ["userdata"]) });
  await assert.rejects(restore(unit, digest, { saved }).promise, (error) => error instanceof EdlError);
  assert.deepEqual(unit.writes, []);
  assert.deepEqual(unit.opcodes, []);
});

test("a partition table that moved a partition the restore never writes stops the restore before the first write", async () => {
  const { saved, digest } = await takeSet();
  const moved = diskImage([{ name: "uboot", first: 16384, sectors: 64 }, { name: "boot_a", sectors: 128 }, { name: "system_a", sectors: 300 }, { name: "misc", sectors: 50 }, { name: "userdata", sectors: 490 }]);
  const unit = device({ disk: moved });
  await assert.rejects(restore(unit, digest, { saved }).promise, refusedWith(/does not have misc where the set has them/));
  assert.deepEqual(unit.writes, []);
});

test("a write the loader acknowledges but did not keep stops the restore and the partition tables are never written", async () => {
  const { saved, disk, digest } = await takeSet();
  const broken = spoiled(disk, ["boot_a", "system_a"]);
  const unit = device({ disk: broken, writeFault: { atWrite: 1, kind: "reject" } });
  await assert.rejects(restore(unit, digest, { saved }).promise);
  assert.ok(unit.disk.subarray(0, 16384 * SECTOR).equals(broken.subarray(0, 16384 * SECTOR)), "the primary table was not touched");
  assert.equal(unit.writes.length, 1, "the first failure stopped the restore, nothing was repeated");
});

test("declining the restore question writes nothing and leaves the saved copies", async () => {
  const { saved, disk, digest } = await takeSet();
  const unit = device({ disk: spoiled(disk, ["boot_a"]) });
  let asked = 0;
  const operation = restore(unit, digest, { saved, approve: async () => { asked += 1; throw new DOMException("Operation cancelled.", "AbortError"); } });
  await assert.rejects(operation.promise, (error) => error.name === "AbortError");
  assert.equal(asked, 1);
  assert.deepEqual(unit.writes, []);
  assert.ok(saved.some((file) => /\.pre\.bin$/.test(file.name)));
});
