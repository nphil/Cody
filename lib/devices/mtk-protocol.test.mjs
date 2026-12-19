import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { daPackage, fakeMtkDevice, preloaderImage, SECTOR } from "./mtk.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { EdlLink } = await jiti.import("./edl-link.ts");
const brom = await jiti.import("./mtk-brom.ts");
const xflash = await jiti.import("./mtk-xflash.ts");
const { classifyMtkPartition } = await jiti.import("./mtk-protect.ts");
const { containsMt6768, extractDramSettings, parseDaFile, selectEntry } = await jiti.import("./mtk-da-file.ts");
const { parseMtkCommand } = await jiti.import("./mtk.ts");

Object.assign(brom.mtkTimeouts, { handshakeWindow: 300, handshakeRepeat: 10, agentProbe: 40, agentProbeAnswer: 100, stage2Settle: 0, command: 500, authenticate: 800, agentStart: 800, agentCommand: 800, stage2: 800, firstAnswer: 800, dataInactivity: 600, writeAck: 800 });

const linkOf = (hardware) => new EdlLink(hardware.transport, new AbortController().signal);
const refusedWith = (pattern) => (error) => error.kind === "refused" && pattern.test(error.message);

// ---- the partition classes ----------------------------------------------------------------------------------------

test("identity, calibration and security partitions, boot areas and fuses are refused whatever the slot suffix or case; the boot chain is protected; the rest is ordinary", () => {
  for (const name of ["nvram", "NVDATA", "nvcfg", "protect1", "protect2", "persist", "proinfo", "otp", "seccfg", "seccfg_a", "protect1_b", "boot1", "boot2", "BOOT0", "rpmb", "preloader", "preloader_a", "mmcblk0boot1", "efuse", "e-fuse_a"]) {
    assert.equal(classifyMtkPartition(name).level, "refused", name);
  }
  for (const name of ["lk", "lk_a", "tee1", "scp_b", "vbmeta", "vbmeta_system_a", "md1img", "pgpt", "sgpt", "expdb"]) {
    assert.equal(classifyMtkPartition(name).level, "protected", name);
  }
  for (const name of ["system_a", "userdata", "boot_a", "super", "cache", "metadata", "recovery", "logo"]) {
    assert.equal(classifyMtkPartition(name).level, "ordinary", name);
  }
  assert.match(classifyMtkPartition("nvram").reason, /no override/);
});

// ---- the DA package --------------------------------------------------------------------------------------------------

test("a DA package is parsed into its chip entries and the two agent stages; the signature stays at the end of its stage", () => {
  const { file, entries } = daPackage({ chips: [{ hwCode: 0x6785, hwVersion: 0xca00 }, { hwCode: 0x6768, hwVersion: 0xca00, swVersion: 3 }] });
  const parsed = parseDaFile(file);
  assert.equal(parsed.label, "MTK_AllInOne_DA_v3.test");
  assert.equal(parsed.xml, false);
  assert.deepEqual(parsed.entries.map((entry) => entry.hwCode), [0x6785, 0x6768]);
  assert.equal(containsMt6768(parsed), true);
  const entry = parsed.entries[1];
  assert.equal(entry.swVersion, 3);
  assert.ok(Buffer.from(entry.stage1.data).equals(entries[1].stage1));
  assert.equal(entry.stage1.loadAddress, entries[1].stage1Address);
  assert.ok(Buffer.from(entry.stage2.data).equals(entries[1].stage2));
  assert.equal(entry.stage2.signatureLength, 16);
});

test("the older entry layout (no software version) parses too", () => {
  const { file } = daPackage({ chips: [{ hwCode: 0x6785, hwVersion: 0xca00 }, { hwCode: 0x6768, hwVersion: 0xca00 }], old: true });
  const parsed = parseDaFile(file);
  assert.deepEqual(parsed.entries.map((entry) => [entry.hwCode, entry.swVersion]), [[0x6785, null], [0x6768, null]]);
});

test("a file that is not a DA package, is cut short, lists regions outside itself or is the XML-based format is refused with nothing sent", () => {
  const good = daPackage().file;
  const cases = [
    ["too small", Buffer.alloc(40), /too small/],
    ["no header text", Buffer.alloc(0x400), /does not start with a MediaTek download-agent header/],
    ["no entries", (() => { const copy = Buffer.from(good); copy.writeUInt32LE(0, 0x68); return copy; })(), /lists 0 chip entries/],
    ["entries past the end", (() => { const copy = Buffer.from(good); copy.writeUInt32LE(60, 0x68); return copy.subarray(0, 0x200); })(), /entry table runs past the end/],
    ["a bad entry marker", (() => { const copy = Buffer.from(good); copy.writeUInt16LE(0, 0x6c); return copy; })(), /does not start with the expected marker/],
    ["a truncated body", good.subarray(0, good.length - 20_000), /lies outside the file/],
    ["the XML format", daPackage({ label: "MTK_DA_v6_xml" }).file, /XML-based/],
  ];
  for (const [label, bytes, pattern] of cases) {
    assert.throws(() => selectEntry(parseDaFile(bytes), { hwVersion: 0xca00, swVersion: 0 }), refusedWith(pattern), label);
  }
});

test("a package with no entry for MT6768 is refused, and the entry for the device's silicon is the one chosen", () => {
  const without = parseDaFile(daPackage({ chips: [{ hwCode: 0x6785, hwVersion: 0xca00 }] }).file);
  assert.equal(containsMt6768(without), false);
  assert.throws(() => selectEntry(without, { hwVersion: 0xca00, swVersion: 0 }), refusedWith(/no entry for MT6768.*0x6785/));

  const several = parseDaFile(daPackage({ chips: [{ hwCode: 0x6768, hwVersion: 0xca00, swVersion: 0 }, { hwCode: 0x6768, hwVersion: 0xcb00, swVersion: 0 }, { hwCode: 0x6768, hwVersion: 0xcc00, swVersion: 1 }] }).file);
  assert.equal(selectEntry(several, { hwVersion: 0xcb00, swVersion: 0 }).entry.hwVersion, 0xcb00, "an exact match");
  assert.equal(selectEntry(several, { hwVersion: 0xcb10, swVersion: 0 }).entry.hwVersion, 0xcb00, "else the newest that is not newer than the device");
  assert.throws(() => selectEntry(several, { hwVersion: 0xc900, swVersion: 0 }), refusedWith(/newer silicon/));
});

// ---- the preloader's memory settings -----------------------------------------------------------------------------------------

test("the memory settings are taken from the preloader's own header and tail, and a file without that structure is refused", () => {
  const { file, settings } = preloaderImage();
  assert.ok(Buffer.from(extractDramSettings(file)).equals(settings));
  assert.throws(() => extractDramSettings(Buffer.alloc(4096, 1)), refusedWith(/no MediaTek file header/));
  const damaged = Buffer.from(file);
  damaged.write("XXXX_BLOADER_INFO_v", damaged.length - 32 - 4 - settings.length, "latin1");
  assert.throws(() => extractDramSettings(damaged), refusedWith(/not in a layout Cody recognises/));
  const empty = preloaderImage({ settingsBytes: 300 }).file;
  empty.writeUInt32LE(0, 64 + 0x20 + 0); // a length of zero in the header
  assert.throws(() => extractDramSettings(empty), refusedWith(/does not fit in the file/));
});

test("the upload checksum is the XOR of the 16-bit little-endian words, a last odd byte alone", () => {
  assert.equal(brom.wordChecksum(Uint8Array.of(0x01, 0x00, 0x02, 0x00)), 0x0003);
  assert.equal(brom.wordChecksum(Uint8Array.of(0x01, 0x02)), 0x0201);
  assert.equal(brom.wordChecksum(Uint8Array.of(0xff, 0xff, 0xff)), 0xff00);
  assert.equal(brom.wordChecksum(new Uint8Array(0)), 0);
});

// ---- the command tables are closed ---------------------------------------------------------------------------------------------

test("the XFLASH command tables hold exactly the commands Cody uses: no format, no eFuse, no OTP, no memory access", () => {
  assert.deepEqual(Object.keys(xflash.DA).sort(), ["bootTo", "deviceControl", "initExtRam", "readData", "setupEnvironment", "setupHwInitParams", "shutdown", "switchUsbSpeed", "syncSignal", "writeData"]);
  assert.deepEqual(Object.keys(xflash.DEVICE_CONTROL).sort(), ["getChipId", "getConnectionAgent", "getEmmcInfo", "getExpireData", "getHrid", "getPacketLength", "getRamInfo", "getUsbSpeed", "optionalDownloadAction", "setChecksumLevel", "setResetKey", "slaEnabledStatus"]);
  assert.deepEqual(Object.keys(xflash.EMMC_PART).sort(), ["boot1", "boot2", "user"], "RPMB is not addressable");
});

test("the MediaTek command words are a short fixed list; anything else is refused before the device sees a byte", () => {
  assert.equal(parseMtkCommand("connect"), "connect");
  assert.equal(parseMtkCommand("MTK  Printgpt".replace("  ", " ")), "printgpt");
  assert.equal(parseMtkCommand("load"), "connect");
  assert.equal(parseMtkCommand("gpt"), "printgpt");
  assert.equal(parseMtkCommand("span"), "check");
  assert.equal(parseMtkCommand("reboot"), "reset");
  assert.equal(parseMtkCommand("shutdown"), "reset");
  for (const bad of ["efuse", "format", "unlock", "seccfg", "write32", "da", "peek", "", undefined, "erase-all"]) {
    assert.throws(() => parseMtkCommand(bad), refusedWith(/is not a MediaTek command Cody offers/), String(bad));
  }
});

// ---- the handshake and the identity ------------------------------------------------------------------------------------------

test("the handshake sends 0xA0 until answered and then the other three bytes, each answered with its complement", async () => {
  const hardware = fakeMtkDevice({ mode: "preloader" });
  assert.equal(await brom.handshake(linkOf(hardware)), "ok");
  assert.deepEqual(hardware.log, ["handshake done"]);
  assert.deepEqual(hardware.ignored, []);
});

test("a device that never answers the handshake is reported as silent after the window, not hung on", async () => {
  const hardware = fakeMtkDevice({ mode: "silent" });
  const started = Date.now();
  assert.equal(await brom.handshake(linkOf(hardware), 120), "silent");
  assert.ok(Date.now() - started < 1_000);
});

test("leftovers in the pipe from an earlier conversation are cleared and the handshake still succeeds", async () => {
  const hardware = fakeMtkDevice({ mode: "preloader" });
  let first = true;
  const transport = {
    ...hardware.transport,
    async read(length, timeoutMs, signal) {
      if (first) { first = false; return Uint8Array.of(0x41, 0x42); }
      return hardware.transport.read(length, timeoutMs, signal);
    },
  };
  assert.equal(await brom.handshake(new EdlLink(transport, new AbortController().signal)), "ok");
});

test("a device that answers a later handshake byte wrongly is not treated as MediaTek, with advice", async () => {
  const queue = [];
  const transport = {
    kind: "usb",
    async read() { return queue.shift() ?? null; },
    async write(bytes) { queue.push(Uint8Array.of(bytes[0] === 0xa0 ? 0x5f : 0x00)); },
    connected: () => true,
  };
  await assert.rejects(brom.handshake(new EdlLink(transport, new AbortController().signal)), (error) => error.kind === "protocol" && /not talking to a MediaTek BROM or preloader.*power it on into BROM or preloader mode again/.test(error.message));
});

test("the identity of a preloader and of a boot ROM is read, and the two are told apart", async () => {
  for (const mode of ["preloader", "brom"]) {
    const hardware = fakeMtkDevice({ mode, targetConfig: 0x5 });
    const link = linkOf(hardware);
    await brom.handshake(link);
    const identity = await brom.readIdentity(link);
    assert.equal(identity.mode, mode);
    assert.equal(identity.blVersion, mode === "brom" ? null : 5);
    assert.equal(identity.hwCode, 0x0707);
    assert.equal(identity.hwVersion, 0xca00);
    assert.equal(identity.meId, hardware.meId);
    assert.equal(identity.socId.length, 64);
    assert.deepEqual([identity.targetConfig.secureBoot, identity.targetConfig.serialLinkAuth, identity.targetConfig.daAuth], [true, false, true]);
    assert.deepEqual(identity.warnings, []);
    assert.match(brom.describeTargetConfig(identity.targetConfig), /secure boot \(SBC\), download-agent authorisation \(DAA\)/);
    assert.deepEqual(hardware.watchdogWrites, [], "reading an identity writes nothing to the chip");
    assert.deepEqual(hardware.bromBytes.filter((byte) => ![0xfe, 0xfd, 0xfc, 0xd8, 0xe1, 0xe7].includes(byte)), []);
  }
});

test("an ME_ID the chip will not give is noted in the identity, not fatal", async () => {
  const hardware = fakeMtkDevice({ mode: "preloader", withIds: false });
  const link = linkOf(hardware);
  await brom.handshake(link);
  const identity = await brom.readIdentity(link);
  assert.equal(identity.meId, null);
  assert.equal(identity.socId, null);
  assert.equal(identity.hwCode, 0x0707);
  assert.equal(identity.warnings.length, 2);
  assert.match(identity.warnings[0], /ME_ID could not be read/);
});

// ---- the download-agent upload -----------------------------------------------------------------------------------------------

test("a boot ROM that asks for a vendor-authorised agent is told no: Cody names the limit and does not send the agent", async () => {
  const hardware = fakeMtkDevice({ mode: "brom", daAnnounceStatus: 0x1d0d });
  const link = linkOf(hardware);
  await brom.handshake(link);
  await assert.rejects(brom.sendDownloadAgent(link, 0x200000, Buffer.alloc(1024, 3), 0), (error) => error.kind === "refused" && /does not bypass that/.test(error.message));
  assert.equal(hardware.loaded.stage1, undefined, "no agent bytes went out");
});

test("a damaged upload (the device's checksum differs) and a refused agent are reported before anything is started", async () => {
  const damaged = fakeMtkDevice({ mode: "preloader", daChecksumDelta: 1 });
  let link = linkOf(damaged);
  await brom.handshake(link);
  await assert.rejects(brom.sendDownloadAgent(link, 0x200000, Buffer.alloc(1024, 3), 0), (error) => error.kind === "protocol" && /upload was damaged\. Nothing was started/.test(error.message));

  const refused = fakeMtkDevice({ mode: "preloader", daVerdict: 0x7024 });
  link = linkOf(refused);
  await brom.handshake(link);
  await assert.rejects(brom.sendDownloadAgent(link, 0x200000, Buffer.alloc(1024, 3), 0), (error) => error.kind === "rejected" && /refused the download agent \(status 0x7024\).*does not bypass that/.test(error.message));
});

test("an upload whose length fills whole packets is ended with a zero-length packet", async () => {
  const hardware = fakeMtkDevice({ mode: "preloader" });
  const link = linkOf(hardware);
  await brom.handshake(link);
  await brom.sendDownloadAgent(link, 0x200000, Buffer.alloc(4096, 9), 0);
  assert.equal(hardware.zeroLengthPackets, 1);
  assert.equal(hardware.loaded.stage1.data.length, 4096);
});

// ---- the XFLASH agent --------------------------------------------------------------------------------------------------------

test("a look for a running agent gets no answer from a boot stage and the chip's identity from an agent", async () => {
  const idle = fakeMtkDevice({ mode: "preloader" });
  assert.equal(await new xflash.Xflash(linkOf(idle)).probe(), null);
  const running = fakeMtkDevice({ mode: "agent" });
  const chip = await new xflash.Xflash(linkOf(running)).probe();
  assert.deepEqual(chip, { hwCode: 0x0707, hwSubCode: 0x8a00, hwVersion: 0xca00, swVersion: 0 });
  assert.deepEqual(running.forbidden, []);
});

test("the eMMC report is parsed into sizes, CID, product name and serial", async () => {
  const running = fakeMtkDevice({ mode: "agent" });
  const agent = new xflash.Xflash(linkOf(running));
  const info = await agent.emmcInfo();
  assert.equal(info.present, true);
  assert.equal(info.blockSize, 512);
  assert.equal(info.userBytes, running.disk.length);
  assert.equal(info.boot1Bytes, 128 * 1024);
  assert.equal(info.cid, running.cid);
  assert.equal(info.productName, "hBG4a2");
  assert.equal(info.serial, "a1b2c3d4".replace("a1b2c3d4", running.cid.slice(20, 28)));
  await assert.rejects(async () => xflash.parseEmmcInfo(new Uint8Array(40)), /at least 88 are expected/);
});

test("a read hands over exactly the sectors asked for, a packet at a time, and refuses a range that is not whole sectors before sending", async () => {
  const running = fakeMtkDevice({ mode: "agent", readPacket: 2048 });
  const agent = new xflash.Xflash(linkOf(running));
  const pieces = [];
  await agent.readBlock(xflash.EMMC_PART.user, 10 * SECTOR, 20 * SECTOR, (piece) => pieces.push(Buffer.from(piece)));
  assert.ok(Buffer.concat(pieces).equals(running.disk.subarray(10 * SECTOR, 30 * SECTOR)));
  assert.equal(agent.desynchronised, false);
  const before = running.reads.length;
  for (const [address, length] of [[1, SECTOR], [0, 100], [0, 0], [-512, 512]]) {
    await assert.rejects(agent.readBlock(xflash.EMMC_PART.user, address, length, () => {}), refusedWith(/whole number of 512-byte sectors/));
  }
  assert.equal(running.reads.length, before, "nothing was sent for them");
});

test("a read cut off part-way leaves the agent marked out of step, so nothing else is sent to it", async () => {
  const running = fakeMtkDevice({ mode: "agent", readPacket: 2048, readFault: { endEarlyAfterBytes: 2048 } });
  const agent = new xflash.Xflash(linkOf(running));
  await assert.rejects(agent.readBlock(xflash.EMMC_PART.user, 0, 8192, () => {}), /ended the read early: 6144 of 8192 bytes were not sent/);
  assert.equal(agent.desynchronised, true);
});

test("the agent's refusal of a read is its own status, passed on", async () => {
  const running = fakeMtkDevice({ mode: "agent", readFault: { rejectAt: 1, rejectCode: 0xc0010005 } });
  const agent = new xflash.Xflash(linkOf(running));
  await assert.rejects(agent.readBlock(xflash.EMMC_PART.user, 0, 1024, () => {}), (error) => error.kind === "rejected" && /refused the read \(status 0xc0010005\)/.test(error.message));
});

test("a write needs a write grant that covers exactly those sectors: a forged or mismatched one sends nothing", async () => {
  const running = fakeMtkDevice({ mode: "agent" });
  const agent = new xflash.Xflash(linkOf(running));
  await assert.rejects(agent.writeBlock({}, "program", 0, Buffer.alloc(SECTOR)), Error);
  await assert.rejects(agent.writeBlock({ spec: { ranges: [] } }, "program", 0, Buffer.alloc(SECTOR)), Error);
  assert.deepEqual(running.writes, []);
  assert.deepEqual(running.commands.filter((command) => command.includes("writeData")), []);
  await assert.rejects(agent.writeBlock({}, "program", 100, Buffer.alloc(100)), refusedWith(/whole number of 512-byte sectors/));
});
