import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { BOOT_KEY, buildDisk, fakeRockchipDevice, loaderFile, referenceCrc16, referenceRc4, rockchipContext, SECTOR, sha256 } from "./rockchip.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { rockchipFlasher, parseRockchipCommand } = await jiti.import("./rockchip.ts");
const { EdlError, edlTimeouts } = await jiti.import("./edl-link.ts");
const { rockTimeouts } = await jiti.import("./rockchip-usb.ts");

// The emulator answers within the same tick, so every wait can be short.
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
const built = () => buildDisk({ sectors: 65536, partitions: PARTITIONS }).disk;
const device = (options = {}) => fakeRockchipDevice({ disk: built(), ...options });
const LOADER = loaderFile();
const imageOf = (bytes, seed = 11) => Buffer.from(Array.from({ length: bytes }, (_, index) => (index * 7 + seed) & 0xff));
const said = (output, pattern) => output.some((line) => pattern.test(line));

const run = (hardware, request, options = {}) => {
  const env = rockchipContext(hardware, options);
  env.context.reacquireTransport = options.reacquire ?? (async () => hardware.transport);
  const restarts = [];
  env.context.expectDeviceRestart = (windowMs) => { restarts.push(windowMs); return () => undefined; };
  const promise = rockchipFlasher.run({ protocol: "rockchip", ...request }, env.context);
  return { promise, restarts, ...env };
};
const finish = async (hardware, request, options) => {
  const operation = run(hardware, request, options);
  return { result: await operation.promise, ...operation };
};
const exec = (hardware, command, options = {}, extra = {}) => finish(hardware, { action: "exec", command, ...extra }, options);
const connectOptions = { input: new Blob([LOADER.file]) };
const connectExtra = { fileId: "loader", sha256: sha256(LOADER.file) };
const refusedBeforeWire = async (hardware, operation, pattern, label) => {
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && error.kind === "refused" && pattern.test(error.message), label);
  assert.deepEqual(hardware.writes, [], `${label}: nothing was written`);
  assert.equal(operation.confirmations.length, 0, `${label}: the user was never asked`);
};
const flashRun = (hardware, target, image, options = {}, extra = {}) => run(hardware, { action: "flash", target, fileId: "image", sha256: sha256(image), ...extra }, { input: new Blob([image]), ...options });
const flashFinish = async (...args) => {
  const operation = flashRun(...args);
  return { result: await operation.promise, ...operation };
};

// ---- the surface -----------------------------------------------------------------------------------------------------------

test("Rockchip declares the actions the panel and the tools can use, and the commands it accepts", () => {
  assert.equal(rockchipFlasher.protocol, "rockchip");
  assert.deepEqual([...rockchipFlasher.actions].sort(), ["detect", "dump", "exec", "flash"]);
  for (const word of ["connect", "printgpt", "check", "backup", "restore", "erase", "reset", "reset-maskrom"]) assert.equal(parseRockchipCommand(word), word);
  assert.equal(parseRockchipCommand("rockchip printgpt"), "printgpt");
  assert.throws(() => parseRockchipCommand("wipe-efuse"), (error) => error.kind === "refused" && /not a Rockchip command/.test(error.message));
});

// ---- detect ----------------------------------------------------------------------------------------------------------------

test("detect of a MaskROM device says so and sends nothing; of a loader it reads chip, flash and unique ID, read-only", async () => {
  const rom = device({ mode: "maskrom" });
  const first = await finish(rom, { action: "detect" });
  assert.equal(first.result.details.mode, "maskrom");
  assert.equal(rom.controlLog.length, 0);
  assert.equal(rom.opcodes.length, 0);

  const hardware = device();
  const { result, confirmations } = await finish(hardware, { action: "detect" });
  assert.equal(result.details.mode, "loader");
  assert.equal(result.details.identity, "chip-uid");
  assert.equal(result.details.unit.uid, hardware.uid);
  assert.equal(result.details.identityNote, "", "a chip ID needs no warning");
  assert.equal(confirmations.length, 0);
  assert.deepEqual(hardware.forbidden, []);
  assert.deepEqual(hardware.writes, []);
  assert.ok(hardware.opcodes.every((opcode) => [0x00, 0x01, 0x1a, 0x1b, 0x24].includes(opcode)), `only read-only queries: ${hardware.opcodes}`);
  assert.deepEqual(hardware.reads.filter((read) => read.kind === "uid"), [{ kind: "uid", offset: 0x0a, bytes: 16, length: 16 }]);
});

test("when the descriptor's USB version cannot be read, the mode is found by asking a loader", async () => {
  const hardware = device({ reportVersion: false });
  const { result } = await finish(hardware, { action: "detect" });
  assert.equal(result.details.mode, "loader");
});

test("a bridge that drops or zeroes bcdUSB's subminor does not turn a running loader into MaskROM: the real descriptor decides", async () => {
  for (const reportedVersion of [0x0200, 0x0000]) {
    const hardware = device({ reportedVersion });
    const { result, output } = await finish(hardware, { action: "detect" });
    assert.equal(result.details.mode, "loader", `reported 0x${reportedVersion.toString(16)}`);
    assert.ok(said(output, /bcdUSB 0x0201/));
    assert.equal(hardware.descriptorReads.length, 1, "one read-only descriptor read");
    assert.deepEqual(hardware.forbidden, []);
  }
});

test("when the descriptor cannot be read either, a TEST_UNIT_READY answered with status 0 proves a loader", async () => {
  const hardware = device({ reportedVersion: 0x0200, descriptorReadable: false });
  const { result, output } = await finish(hardware, { action: "detect" });
  assert.equal(result.details.mode, "loader");
  assert.ok(said(output, /TEST_UNIT_READY/));
});

test("true MaskROM (descriptor bcdUSB 0x0200): one bounded TEST_UNIT_READY gets no answer, it stays MaskROM, and connect still loads", async () => {
  for (const bootRomBulk of ["ignore", "stall", "hang"]) {
    const hardware = device({ mode: "maskrom", reportedVersion: 0x0000, bootRomBulk });
    const started = Date.now();
    const { result, output } = await finish(hardware, { action: "detect" });
    assert.equal(result.details.mode, "maskrom", bootRomBulk);
    assert.ok(Date.now() - started < 6_000, `${bootRomBulk}: detection is bounded in time`);
    assert.equal(hardware.bootRomBulkWrites, 1, `${bootRomBulk}: exactly one bulk command (TEST_UNIT_READY) reached the boot ROM`);
    assert.ok(said(output, /bcdUSB 0x0200/) && said(output, /no answer, so the boot ROM is waiting/), bootRomBulk);
    assert.deepEqual(hardware.forbidden, []);
    const connecting = device({ mode: "maskrom", reportedVersion: 0x0000, bootRomBulk });
    const { result: connected } = await exec(connecting, "connect", connectOptions, connectExtra);
    assert.equal(connected.details.mode, "loader", `${bootRomBulk}: connect loads after the probe`);
  }
});

test("a unit already running Rockchip's usbplug loader (bcdUSB 0x0200, even like MaskROM) is found as a loader by TEST_UNIT_READY", async () => {
  const hardware = device({ loaderBcd: 0x0200, reportedVersion: 0x0200 });
  const { result, output } = await finish(hardware, { action: "detect" });
  assert.equal(result.details.mode, "loader");
  assert.ok(said(output, /bcdUSB 0x0200/) && said(output, /it was answered, a loader is running/));
  assert.equal(hardware.descriptorReads.length, 1);
  assert.deepEqual(hardware.forbidden, []);
});

test("MaskROM whose descriptor cannot be read and that does not answer TEST_UNIT_READY is MaskROM", async () => {
  const hardware = device({ mode: "maskrom", descriptorReadable: false, reportVersion: false });
  const { result } = await finish(hardware, { action: "detect" });
  assert.equal(result.details.mode, "maskrom");
});

// ---- connect -----------------------------------------------------------------------------------------------------------------

test("connect in MaskROM declares the loader file, sends both stages RC4-encoded with their CRC, and opens the Loader-mode device", async () => {
  const hardware = device({ mode: "maskrom" });
  const { result, confirmations, output, restarts } = await exec(hardware, "connect", connectOptions, connectExtra);
  assert.equal(confirmations.length, 1);
  const [risk] = confirmations;
  assert.equal(risk.action, "rockchip load loader");
  assert.equal(risk.sha256, sha256(LOADER.file));
  assert.match(risk.details, /File contains RK3576: yes/);
  assert.match(risk.details, /rk3576_ddr\.bin \(1500 bytes\)/);
  assert.match(risk.details, /never bypasses a signature check/);

  const ddr = hardware.stages.ddr();
  assert.deepEqual(ddr.subarray(0, 1500), referenceRc4(BOOT_KEY, LOADER.ddr));
  assert.equal(ddr.readUInt16BE(1500), referenceCrc16(ddr.subarray(0, 1500)));
  const plug = hardware.stages.usbplug();
  assert.deepEqual(plug.subarray(0, 5000), referenceRc4(BOOT_KEY, LOADER.usbplug));
  assert.ok(hardware.controlLog.every((entry) => entry.requestType === "vendor" && entry.recipient === "device" && entry.request === 0x0c && entry.value === 0));
  assert.ok(hardware.controlLog.every((entry) => entry.length <= 4096));
  assert.deepEqual(hardware.controlLog.map((entry) => entry.index), [0x471, 0x472, 0x472]);
  assert.equal(hardware.mode, "loader");
  assert.deepEqual(hardware.forbidden, []);
  assert.equal(restarts.length, 1, "the departure was announced");
  assert.equal(result.details.mode, "loader");
  assert.equal(result.details.loaded.sha256, sha256(LOADER.file));
  assert.equal(result.details.identity, "chip-uid");
  assert.ok(said(output, /Sent the USB loader stage/));
});

test("a boot ROM that does not accept the loader is reported, and a loader that is refused before sending is never sent", async () => {
  const hardware = device({ mode: "maskrom", acceptLoader: false });
  hardware.transport.connected = () => true;
  await assert.rejects(exec(hardware, "connect", connectOptions, connectExtra), (error) => /did not accept the loader|could not reopen|still reporting MaskROM/.test(error.message) || error.kind === "protocol");

  const wrongChip = device({ mode: "maskrom" });
  await assert.rejects(exec(wrongChip, "connect", { input: new Blob([loaderFile({ chip: "3588" }).file]) }, connectExtra), (error) => error.kind === "refused" && /not RK3576/.test(error.message));
  assert.equal(wrongChip.controlLog.length, 0);

  const missing = device({ mode: "maskrom" });
  await assert.rejects(exec(missing, "connect", {}, {}), (error) => error.kind === "refused" && /needs a loader file/.test(error.message));
  assert.equal(missing.controlLog.length, 0);

  const declined = device({ mode: "maskrom" });
  await assert.rejects(exec(declined, "connect", { ...connectOptions, approve: false }, connectExtra), (error) => error.name === "AbortError");
  assert.equal(declined.controlLog.length, 0, "declined: nothing sent");
});

test("a unit with no USB serial number cannot be found again, so Connect stops with the way forward instead of guessing", async () => {
  const hardware = device({ mode: "maskrom", usbSerial: null });
  const { result } = await exec(hardware, "connect", connectOptions, connectExtra);
  assert.equal(result.details.regrantNeeded, true);
  assert.match(result.summary, /no USB serial number/);
  assert.match(result.summary, /Choose the device again/);
  assert.equal(hardware.mode, "loader");
});

test("connect to a loader that already runs sends nothing, and an operation on a MaskROM device is told to run Connect first", async () => {
  const hardware = device();
  const { output } = await exec(hardware, "connect", connectOptions, connectExtra);
  assert.deepEqual(hardware.controlLog, []);
  assert.ok(said(output, /already running on the device, so the chosen file was not sent/));

  const rom = device({ mode: "maskrom" });
  for (const operation of [run(rom, { action: "dump", target: "boot_a" }), run(rom, { action: "exec", command: "printgpt" }), flashRun(rom, "boot_a", imageOf(128 * SECTOR))]) {
    await refusedBeforeWire(rom, operation, /in MaskROM.*run Connect/s, "maskrom");
  }
  assert.equal(rom.controlLog.length, 0);
});

// ---- identity ---------------------------------------------------------------------------------------------------------------

test("a loader that refuses, ignores or zero-fills the unique-ID read gives the fallback identity, said plainly, with the loader still usable", async () => {
  for (const uidBehaviour of ["reject", "silent", "zeros", "ones"]) {
    const hardware = device({ uidBehaviour });
    const { result, output } = await exec(hardware, "connect", {}, {});
    assert.equal(result.details.identity, "fallback", uidBehaviour);
    assert.equal(result.details.unit.uid, null);
    assert.match(result.details.identityNote, /Cody cannot prove it is the same physical unit/);
    assert.ok(said(output, /unique ID: not available/), uidBehaviour);
    // Still usable afterwards.
    const { result: gpt } = await exec(hardware, "printgpt");
    assert.equal(gpt.details.partitionCount, 5, uidBehaviour);
    assert.deepEqual(hardware.forbidden, []);
  }
});

// ---- reads -------------------------------------------------------------------------------------------------------------------

test("printgpt lists the partitions in the shape the panel reads; check passes; a partition dumps byte for byte", async () => {
  const hardware = device();
  const { result } = await exec(hardware, "printgpt");
  assert.deepEqual(result.details.partitions.map((part) => [part.name, part.bytes]), PARTITIONS.map((part) => [part.name, part.sectors * SECTOR]));
  assert.equal(result.details.partitionCount, 5);
  assert.equal(result.verified, true);
  const check = await exec(hardware, "check");
  assert.equal(check.result.verified, true);

  const dumped = await finish(hardware, { action: "dump", target: "system_a" });
  assert.equal(dumped.result.sha256, sha256(hardware.disk.subarray(...RANGES.system_a.map((sector) => sector * SECTOR))));
  assert.equal(dumped.confirmations.length, 1);
  assert.deepEqual(hardware.writes, []);
  assert.deepEqual(hardware.forbidden, []);
});

test("boot-area is the first 16384 sectors, read-only; user-area needs the verified sector count", async () => {
  const hardware = device();
  const area = await finish(hardware, { action: "dump", target: "boot-area" });
  assert.equal(area.result.sha256, sha256(hardware.disk.subarray(0, 16384 * SECTOR)));
  assert.equal(area.result.details.sectors, 16384);
  await assert.rejects(finish(hardware, { action: "dump", target: "boot-area", offset: 0 }), (error) => error.kind === "refused");
  await assert.rejects(finish(hardware, { action: "dump", target: "user-area" }), (error) => error.kind === "refused" && /options\.sectors/.test(error.message));
  const sectors = hardware.disk.length / SECTOR;
  await assert.rejects(finish(hardware, { action: "dump", target: "user-area", options: { sectors: sectors - 1 } }), (error) => error.kind === "refused");
  const all = await finish(hardware, { action: "dump", target: "user-area", options: { sectors } });
  assert.equal(all.result.sha256, sha256(hardware.disk));
  assert.deepEqual(hardware.writes, []);
});

// ---- flash and erase ----------------------------------------------------------------------------------------------------------

test("flash writes an image the exact size of its partition: saved first, asked once with the exact sectors, read back", async () => {
  const hardware = device();
  const before = Buffer.from(hardware.disk);
  const image = imageOf(128 * SECTOR);
  const { result, confirmations, saved } = await flashFinish(hardware, "boot_a", image);
  assert.equal(result.verified, true);
  assert.equal(result.sha256, sha256(image));
  assert.ok(hardware.disk.subarray(16448 * SECTOR, 16576 * SECTOR).equals(image));
  assert.ok(hardware.disk.subarray(0, 16448 * SECTOR).equals(before.subarray(0, 16448 * SECTOR)), "the first 16448 sectors are untouched");
  assert.ok(hardware.disk.subarray(16576 * SECTOR).equals(before.subarray(16576 * SECTOR)));
  const copy = saved.find((file) => /boot_a\.preflash\.bin$/.test(file.name));
  assert.match(copy.name, /^rockchip-/);
  assert.ok(copy.bytes.equals(before.subarray(16448 * SECTOR, 16576 * SECTOR)));
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].action, "rockchip flash");
  assert.match(confirmations[0].details, /Write grant for flash boot_a: Cody may write only sectors 16448-16575/);
  assert.deepEqual(hardware.writes.map((entry) => [entry.lba, entry.count]), [[16448, 128]]);
  assert.deepEqual(hardware.forbidden, []);
  assert.ok(hardware.opcodes.every((opcode) => [0x00, 0x01, 0x14, 0x15, 0x1a, 0x1b, 0x24].includes(opcode)));
});

test("guarded partitions (misc, uboot, trust, vbmeta*) are refused unless the request names exactly that partition", async () => {
  const hardware = device();
  const misc = imageOf(40 * SECTOR);
  await refusedBeforeWire(hardware, flashRun(hardware, "misc", misc), /guarded partition.*options\.allowGuarded/s, "misc without allowance");
  await refusedBeforeWire(hardware, flashRun(hardware, "uboot", imageOf(64 * SECTOR)), /guarded partition/, "uboot without allowance");
  await refusedBeforeWire(hardware, flashRun(hardware, "misc", misc, {}, { options: { allowGuarded: "uboot" } }), /may name only the partition it writes/, "allowance for another partition");
  await refusedBeforeWire(hardware, flashRun(hardware, "misc", misc, {}, { options: { allowGuarded: ["misc", "uboot"] } }), /may name only/, "a list that names more");
  await refusedBeforeWire(hardware, flashRun(hardware, "misc", misc, {}, { options: { allowGuarded: true } }), /exact partition name/, "not a name");
  assert.deepEqual(hardware.forbidden, []);

  const { result, confirmations } = await flashFinish(hardware, "misc", misc, {}, { options: { allowGuarded: "misc" } });
  assert.equal(result.verified, true);
  assert.match(confirmations[0].details, /PROTECTED/);
  assert.ok(hardware.disk.subarray(16876 * SECTOR, 16916 * SECTOR).equals(misc));
});

test("a never-written partition, and a partition that sits in the first 16384 sectors, cannot be written with or without the allowance", async () => {
  const layout = buildDisk({ sectors: 65536, partitions: [{ name: "vendor_storage", first: 8192, sectors: 64 }, { name: "oddly_early", first: 9000, sectors: 64 }, { name: "security", first: 16384, sectors: 64 }, { name: "userdata", sectors: 500 }] }).disk;
  const hardware = fakeRockchipDevice({ disk: layout });
  const image = imageOf(64 * SECTOR);
  await refusedBeforeWire(hardware, flashRun(hardware, "vendor_storage", image), /never writes it/, "vendor storage");
  await refusedBeforeWire(hardware, flashRun(hardware, "vendor_storage", image, {}, { options: { allowGuarded: "vendor_storage" } }), /never writes it/, "vendor storage with allowance");
  await refusedBeforeWire(hardware, flashRun(hardware, "security", image), /never writes it/, "security");
  await refusedBeforeWire(hardware, flashRun(hardware, "oddly_early", image), /first 16384 sectors/, "an ordinary name inside the reserved area");
  const erase = run(hardware, { action: "exec", command: "erase", target: "oddly_early" });
  await refusedBeforeWire(hardware, erase, /first 16384 sectors/, "erase inside the reserved area");
  assert.deepEqual(hardware.forbidden, []);
  assert.deepEqual(hardware.opcodes.filter((opcode) => opcode === 0x15), []);
});

test("erase zero-fills one partition through the write command and reads it back; a guarded one needs the allowance", async () => {
  const hardware = device();
  await refusedBeforeWire(hardware, run(hardware, { action: "exec", command: "erase", target: "misc" }), /guarded partition/, "erase misc");
  const { result, confirmations } = await exec(hardware, "erase", {}, { target: "system_a" });
  assert.equal(result.verified, true);
  assert.ok(hardware.disk.subarray(16576 * SECTOR, 16876 * SECTOR).equals(Buffer.alloc(300 * SECTOR)));
  assert.equal(confirmations.length, 1);
  assert.ok(hardware.writes.every((write) => write.bytes.every((byte) => byte === 0)));
  assert.deepEqual(hardware.opcodes.filter((opcode) => ![0x00, 0x01, 0x14, 0x15, 0x1a, 0x1b, 0x24].includes(opcode)), [], "no vendor erase command exists");
  const allowed = await exec(hardware, "erase", {}, { target: "misc", options: { allowGuarded: "misc" } });
  assert.equal(allowed.result.verified, true);
});

test("a write the loader refuses stops at once and is never repeated", async () => {
  const hardware = device({ writeFault: { atWrite: 1, kind: "reject" } });
  const operation = flashRun(hardware, "boot_a", imageOf(128 * SECTOR));
  await assert.rejects(operation.promise);
  assert.equal(hardware.writes.length, 1, "one attempt, no retry");
});

// ---- reset ---------------------------------------------------------------------------------------------------------------------

test("reset restarts normally, reset-maskrom asks for MaskROM; both announce the departure and neither runs in MaskROM", async () => {
  const normal = device();
  const first = await exec(normal, "reset");
  assert.deepEqual(normal.resets, [0]);
  assert.equal(first.restarts.length, 1);
  assert.equal(first.confirmations.length, 1);
  assert.equal(first.result.verified, false);

  const toRom = device();
  const second = await exec(toRom, "reset-maskrom");
  assert.deepEqual(toRom.resets, [3]);
  assert.match(second.result.summary, /UNVERIFIED/);

  const rom = device({ mode: "maskrom" });
  await assert.rejects(exec(rom, "reset"), (error) => error.kind === "refused" && /in MaskROM/.test(error.message));
});

// ---- a cut-off read ------------------------------------------------------------------------------------------------------------

test("a read cut off mid-data steps down once, asks again, and the dump is still exact", async () => {
  const hardware = device({ readFault: { atRead: 3, kind: "stall", afterBytes: 2048 } });
  const { result, output } = await finish(hardware, { action: "dump", target: "boot-area" });
  assert.equal(result.sha256, sha256(hardware.disk.subarray(0, 16384 * SECTOR)));
  assert.equal(result.details.transfer.stepDowns.length, 1);
  assert.ok(said(output, /Stepping down/));
  assert.deepEqual(hardware.writes, []);
});

test("a loader that cannot be brought back after a cut-off read is reported as out of step, and nothing is written", async () => {
  const hardware = device({ readFault: { atRead: 3, kind: "dead", afterBytes: 2048 } });
  await assert.rejects(finish(hardware, { action: "dump", target: "boot-area" }));
  assert.deepEqual(hardware.writes, []);
});
