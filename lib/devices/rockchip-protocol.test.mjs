import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { BOOT_KEY, loaderFile, referenceCrc16, referenceCrc32, referenceRc4 } from "./rockchip.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const usb = await jiti.import("./rockchip-usb.ts");
const loader = await jiti.import("./rockchip-loader-file.ts");
const maskrom = await jiti.import("./rockchip-maskrom.ts");
const protect = await jiti.import("./rockchip-protect.ts");
const { EdlError } = await jiti.import("./edl-link.ts");
const { chipDigits } = await jiti.import("./rockchip-session.ts");

const refused = (pattern) => (error) => error instanceof EdlError && error.kind === "refused" && pattern.test(error.message);

// ---- the command table is closed ---------------------------------------------------------------------------------------------

test("every opcode outside the table is refused before a byte is framed, including every fuse and one-time-programmable write", () => {
  const known = new Set(Object.keys(usb.ROCKUSB_COMMANDS).map(Number));
  assert.deepEqual([...known].sort((a, b) => a - b), [0x00, 0x01, 0x14, 0x15, 0x1a, 0x1b, 0x24, 0xaa, 0xff]);
  for (let opcode = -2; opcode < 0x140; opcode++) {
    if (known.has(opcode)) continue;
    assert.throws(() => usb.frameCommand(opcode, { tag: 1, length: 0 }), refused(/not one of the commands Cody sends/), `opcode ${opcode}`);
  }
  // The ones named in the public descriptions of the protocol: eFuse and OTP writes, the old eFuse read, memory access, SPI flash, vendor erase.
  for (const opcode of [0x1f, 0x20, 0x23, 0x25, 0x10, 0x11, 0x12, 0x16, 0x17, 0x18, 0x19, 0x1c, 0x1d, 0x1e, 0x2a, 0x30, 0xa0]) {
    assert.throws(() => usb.frameCommand(opcode, { tag: 1, length: 0 }), refused(/not one of the commands/), `0x${opcode.toString(16)}`);
  }
  for (const odd of [1.5, Number.NaN, "0x24", undefined, null, Infinity]) assert.throws(() => usb.commandFor(odd), refused(/not one of the commands/));
  assert.throws(() => { usb.ROCKUSB_COMMANDS[0x1f] = { name: "X", direction: "out", cdbLength: 10 }; }, TypeError, "the table is frozen");
  assert.equal(Object.isFrozen(usb.ROCKUSB_COMMANDS), true);
});

test("the only fuse-related opcode is the unique-ID read, and its place and length are fixed", () => {
  assert.equal(usb.CHIP_UID.offset, 0x0a);
  assert.equal(usb.CHIP_UID.bytes, 16);
  const cbw = usb.frameCommand(usb.OPCODE.readUniqueId, { tag: 9, length: 16, address: usb.CHIP_UID.offset, count: usb.CHIP_UID.bytes });
  assert.equal(cbw[15], 0x24);
  assert.equal(Buffer.from(cbw).readUInt32BE(17), 0x0a);
  assert.equal(Buffer.from(cbw).readUInt16BE(22), 16);
  assert.equal(cbw[12], 0x80, "data comes in");
});

test("a command block is the 31-byte wrapper with the tag, length, direction and the sector address and count big-endian", () => {
  const cbw = Buffer.from(usb.frameCommand(usb.OPCODE.readLba, { tag: 0x01020304, length: 8 * 512, address: 0x00123456, count: 8 }));
  assert.equal(cbw.length, 31);
  assert.equal(cbw.toString("latin1", 0, 4), "USBC");
  assert.equal(cbw.readUInt32LE(4), 0x01020304);
  assert.equal(cbw.readUInt32LE(8), 4096);
  assert.equal(cbw[12], 0x80);
  assert.equal(cbw[14], 10);
  assert.equal(cbw[15], 0x14);
  assert.equal(cbw.readUInt32BE(17), 0x00123456);
  assert.equal(cbw.readUInt16BE(22), 8);
  const out = Buffer.from(usb.frameCommand(usb.OPCODE.writeLba, { tag: 1, length: 512, address: 7, count: 1 }));
  assert.equal(out[12], 0x00);
  assert.throws(() => usb.frameCommand(usb.OPCODE.testUnitReady, { tag: 1, length: 4 }), refused(/no data stage/));
  assert.throws(() => usb.frameCommand(usb.OPCODE.readLba, { tag: 1, length: 0, address: 1, count: 1 }), refused(/needs a data stage/));
  assert.throws(() => usb.frameCommand(usb.OPCODE.readLba, { tag: 1, length: 512, address: 2 ** 32, count: 1 }), refused(/invalid address/));
  assert.throws(() => usb.frameCommand(usb.OPCODE.readLba, { tag: 1, length: 512, address: 1, count: 0x10000 }), refused(/invalid count/));
});

test("a status is 13 bytes, must carry the signature, and keeps the tag, residue and result", () => {
  const raw = Buffer.alloc(13);
  raw.write("USBS", 0, "latin1");
  raw.writeUInt32LE(77, 4);
  raw.writeUInt32LE(5, 8);
  raw[12] = 1;
  assert.deepEqual(usb.parseStatus(raw), { tag: 77, residue: 5, status: 1 });
  assert.throws(() => usb.parseStatus(raw.subarray(0, 12)), /13 bytes/);
  raw[0] = 0;
  assert.throws(() => usb.parseStatus(raw), /not a RockUSB status/);
});

// ---- the reserved area and the guarded names ----------------------------------------------------------------------------------

test("sectors 0-16383 are never written, but the partition table's own sectors (0-63) may be rewritten by a whole-set restore", () => {
  assert.equal(protect.reservedRangeProblem(0, 34), undefined);
  assert.equal(protect.reservedRangeProblem(0, 64), undefined);
  assert.match(protect.reservedRangeProblem(0, 65), /first 16384 sectors/);
  assert.match(protect.reservedRangeProblem(64, 1), /first 16384 sectors/);
  assert.match(protect.reservedRangeProblem(16000, 1000), /first 16384 sectors/);
  assert.match(protect.reservedRangeProblem(16383, 1), /first 16384 sectors/);
  assert.equal(protect.reservedRangeProblem(16384, 1), undefined);
  assert.equal(protect.reservedRangeProblem(1_000_000, 8), undefined);
});

test("the partition classes: vendor storage and security are never written; misc, uboot, trust and vbmeta need the explicit allowance", () => {
  for (const name of ["security", "vendor_storage", "vendorstorage", "Vendor-Storage", "VENDOR_STORAGE", "idbloader", "loader1", "otp", "efuse", "rpmb", "boot0", "mmcblk0boot1"]) {
    assert.equal(protect.classifyRockchipPartition(name).level, "refused", name);
    assert.equal(protect.classifyRockchipPartition(name, [name]).level, "refused", `${name}: no allowance can unlock it`);
  }
  for (const name of ["misc", "uboot", "trust", "vbmeta", "vbmeta_system", "vbmeta_a", "uboot_b", "MISC"]) {
    assert.equal(protect.classifyRockchipPartition(name).level, "refused", name);
    assert.match(protect.classifyRockchipPartition(name).reason, /options\.allowGuarded/);
    assert.equal(protect.classifyRockchipPartition(name, [name]).level, "protected", `${name} allowed by its exact name`);
    assert.equal(protect.classifyRockchipPartition(name, ["other"]).level, "refused");
  }
  for (const name of ["boot_a", "system_a", "userdata", "super", "cache"]) assert.equal(protect.classifyRockchipPartition(name).level, "ordinary", name);
  assert.deepEqual([...protect.ROCKCHIP_GUARDED_NAMES], ["misc", "uboot", "trust", "vbmeta*"]);
  assert.deepEqual(protect.allowedGuarded({ allowGuarded: "misc" }), ["misc"]);
  assert.throws(() => protect.allowedGuarded({ allowGuarded: true }), refused(/exact partition name/));
  assert.throws(() => protect.allowedGuarded({ allowGuarded: [] }), refused(/exact partition name/));
});

// ---- the loader file and the boot-ROM stages -----------------------------------------------------------------------------------

test("RC4 and the two checksums match independent reference implementations and published check values", () => {
  // The standard RC4 test vector: key "Key", plaintext "Plaintext".
  assert.equal(Buffer.from(loader.rc4(Buffer.from("Key"), Buffer.from("Plaintext"))).toString("hex"), "bbf316e8d940af0ad3");
  const sample = Buffer.from(Array.from({ length: 5000 }, (_, index) => (index * 31 + 7) & 0xff));
  assert.equal(Buffer.from(loader.rc4(BOOT_KEY, sample)).toString("hex"), referenceRc4(BOOT_KEY, sample).toString("hex"));
  // CRC-16/CCITT-FALSE check value, and the loader file's CRC-32 against a bitwise reference.
  assert.equal(loader.crc16(Buffer.from("123456789")), 0x29b1);
  assert.equal(loader.crc16(sample), referenceCrc16(sample));
  assert.equal(loader.loaderCrc32(sample), referenceCrc32(sample));
  assert.equal(loader.loaderCrc32(Buffer.from("123456789")), referenceCrc32(Buffer.from("123456789")));
  assert.deepEqual([...loader.BOOT_RC4_KEY], [...BOOT_KEY]);
});

// ---- facts measured on a real RK3576 (ApoloSign 15.6", 2026-12-20) and a real boot_merger loader file ----------------------

test("the loader file checksum is Rockchip's CRC-32 variant (polynomial 0x04C10DB7), not the IEEE one", () => {
  // Check value computed by an independent implementation of the boot_merger variant; the IEEE polynomial gives 0x89a1897f.
  assert.equal(loader.loaderCrc32(Buffer.from("123456789")), 0x889a9615);
  assert.equal(loader.loaderCrc32(Buffer.alloc(0)), 0);
});

test("a real loader file parses when one is supplied (CODY_RK3576_LOADER=<path to an RK3576 RKBOOT/LDR file>)", { skip: process.env.CODY_RK3576_LOADER ? false : "no real loader file supplied" }, async () => {
  const { readFile } = await import("node:fs/promises");
  const parsed = loader.parseLoaderFile(new Uint8Array(await readFile(process.env.CODY_RK3576_LOADER)));
  assert.equal(parsed.chipText, "3576");
  assert.ok(parsed.ddr.length > 0 && parsed.usbplug.length > 0);
});

test("the chip information is read as a little-endian word, and either byte order of RK3576 is accepted", () => {
  const reply = (text, fill = 0) => Buffer.concat([Buffer.from(text, "latin1"), Buffer.alloc(12, fill)]);
  assert.equal(chipDigits(reply("6753")), "3576", "the real RK3576 reply");
  assert.equal(chipDigits(reply("3576", 0x11)), "3576", "the digits in reading order");
  assert.ok(!chipDigits(reply("8853")).includes("3576"), "an RK3588 reply");
  assert.equal(chipDigits(reply("8853")), "3588");
  assert.equal(chipDigits(Buffer.alloc(16)), undefined);
});

/** A RockUSB link that answers each command with the next scripted reply (data bytes, then a 13-byte status). */
function scriptedLink(replies) {
  const queue = [];
  return {
    transport: {},
    written: [],
    async write(bytes) { this.written.push(Buffer.from(bytes)); if (bytes.length === 31) queue.push(...replies.shift()(Buffer.from(bytes).readUInt32LE(4))); },
    async read(count) { const next = queue.shift(); assert.equal(next.length, count); return next; },
    async readSome() { return queue.shift(); },
    async drain() { return 0; },
  };
}
const statusReply = (tag, status, residue) => {
  const out = Buffer.alloc(13);
  out.write("USBS", 0, "latin1");
  out.writeUInt32LE(tag, 4);
  out.writeUInt32LE(residue, 8);
  out[12] = status;
  return out;
};

test("a command without data is judged by its status and tag, not the residue field (the RK3576 loader sends 0x06000000 there)", async () => {
  const rock = new usb.RockUsb(scriptedLink([(tag) => [statusReply(tag, 0, 0x06000000)]]));
  await rock.testUnitReady();
  assert.equal(rock.desynchronised, false);
  const refusedTur = new usb.RockUsb(scriptedLink([(tag) => [statusReply(tag, 1, 0x06000000)]]));
  await assert.rejects(refusedTur.testUnitReady(), (error) => error instanceof usb.RockRejection);
  const otherTag = new usb.RockUsb(scriptedLink([(tag) => [statusReply(tag + 1, 0, 0)]]));
  await assert.rejects(otherTag.testUnitReady(), /answers another command/);
});

test("a command with data still needs a zero residue", async () => {
  const chip = Buffer.concat([Buffer.from("6753", "latin1"), Buffer.alloc(12)]);
  const good = new usb.RockUsb(scriptedLink([(tag) => [chip, statusReply(tag, 0, 0)]]));
  assert.deepEqual(Buffer.from(await good.readChipInfo()), chip);
  const short = new usb.RockUsb(scriptedLink([(tag) => [chip, statusReply(tag, 0, 4)]]));
  await assert.rejects(short.readChipInfo(), /4 bytes unaccounted for/);
});

test("a loader file is parsed, declared by entry name and size, and refused when it is damaged, for another chip or too large", () => {
  const built = loaderFile();
  const parsed = loader.parseLoaderFile(built.file);
  assert.equal(parsed.tag, "BOOT");
  assert.equal(parsed.chipText, "3576");
  assert.equal(parsed.ddr[0].name, "rk3576_ddr.bin");
  assert.deepEqual(Buffer.from(parsed.ddr[0].data), built.ddr);
  assert.deepEqual(Buffer.from(parsed.usbplug[0].data), built.usbplug);
  assert.equal(parsed.flash.length, 1);
  const lines = loader.describeLoaderFile(parsed, "ab".repeat(32)).join("\n");
  assert.match(lines, /File contains RK3576: yes/);
  assert.match(lines, /rk3576_ddr\.bin \(1500 bytes\)/);
  assert.match(lines, /rk3576_usbplug\.bin \(5000 bytes\)/);
  assert.match(lines, /RC4-encoded/);

  assert.throws(() => loader.parseLoaderFile(loaderFile({ chip: "3588" }).file), refused(/chip "3588", not RK3576/));
  assert.throws(() => loader.parseLoaderFile(loaderFile({ damage: "crc" }).file), refused(/checksum does not match/));
  assert.throws(() => loader.parseLoaderFile(loaderFile({ damage: "entry" }).file), refused(/checksum|outside the file/));
  assert.throws(() => loader.parseLoaderFile(Buffer.alloc(300)), refused(/loader tag/));
  assert.throws(() => loader.parseLoaderFile(Buffer.alloc(10)), refused(/too short/));
  assert.throws(() => loader.parseLoaderFile(new Uint8Array(loader.MAX_LOADER_BYTES + 1)), refused(/up to/));
  assert.equal(loader.parseLoaderFile(loaderFile({ rc4Flag: 1 }).file).rc4Disabled, true);
});

test("a boot-ROM stage is RC4-encoded, followed by its CRC-16 big-endian, and padded one byte when the last chunk would be exactly full", () => {
  const entry = { type: "ddr", name: "x", data: Buffer.from(Array.from({ length: 1500 }, (_, index) => index & 0xff)), delayMs: 0 };
  const sent = Buffer.from(maskrom.encodeStage(entry, false));
  const body = referenceRc4(BOOT_KEY, entry.data);
  assert.equal(sent.length, 1502);
  assert.deepEqual(sent.subarray(0, 1500), body);
  assert.equal(sent.readUInt16BE(1500), referenceCrc16(body));

  const plain = Buffer.from(maskrom.encodeStage(entry, true));
  assert.deepEqual(plain.subarray(0, 1500), entry.data);

  const exact = { ...entry, data: Buffer.alloc(4096 - 2, 9) };
  const padded = Buffer.from(maskrom.encodeStage(exact, false));
  assert.equal(padded.length, 4097, "4094 + 2 CRC bytes is one full chunk, so one zero byte follows");
  assert.equal(padded[4096], 0);
  assert.equal(Buffer.from(maskrom.encodeStage({ ...entry, data: Buffer.alloc(100, 1) }, false)).length, 102);
});
