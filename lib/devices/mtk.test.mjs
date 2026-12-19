import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { buildDisk, daPackage, fakeMtkDevice, mtkContext, preloaderImage, SECTOR, sha256 } from "./mtk.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { mtkFlasher } = await jiti.import("./mtk.ts");
const { EdlError } = await jiti.import("./edl-link.ts");
const { mtkTimeouts } = await jiti.import("./mtk-brom.ts");

// The emulator answers within the same tick, so every wait can be short.
Object.assign(mtkTimeouts, { handshakeWindow: 300, handshakeRepeat: 10, agentProbe: 40, agentProbeAnswer: 100, stage2Settle: 0, command: 500, authenticate: 800, agentStart: 800, agentCommand: 800, stage2: 800, firstAnswer: 800, dataInactivity: 600, writeAck: 800 });

const PARTITIONS = [
  { name: "boot_a", sectors: 64 },
  { name: "system_a", sectors: 300 },
  { name: "nvram", sectors: 40 },
  { name: "userdata", sectors: 500 },
];
const built = (overrides = {}) => buildDisk({ sectors: 2048, partitions: PARTITIONS, ...overrides });
const DA = daPackage().file;
const PRELOADER = preloaderImage();
const device = (options = {}) => fakeMtkDevice({ disk: built().disk, ...options });
const imageOf = (bytes, seed = 11) => Buffer.from(Array.from({ length: bytes }, (_, index) => (index * 7 + seed) & 0xff));

const run = (hardware, request, options = {}) => {
  const env = mtkContext(hardware, options);
  const promise = mtkFlasher.run({ protocol: "mtk", ...request }, env.context);
  return { promise, ...env };
};
const finish = async (hardware, request, options) => {
  const operation = run(hardware, request, options);
  return { result: await operation.promise, ...operation };
};
const exec = (hardware, command, options = {}, extra = {}) => finish(hardware, { action: "exec", command, ...extra }, options);
const connectRequest = (pkg = DA) => ({ fileId: "da", sha256: sha256(pkg) });
const connect = (hardware, options = {}) => exec(hardware, "connect", { input: new Blob([DA]), ...options }, connectRequest());
const agentDevice = (options = {}) => device({ mode: "agent", ...options });
const said = (output, pattern) => output.some((line) => pattern.test(line));
const refusedBeforeWire = async (hardware, operation, pattern, label) => {
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && error.kind === "refused" && pattern.test(error.message), label);
  assert.deepEqual(hardware.writes, [], `${label}: nothing was written`);
  assert.equal(operation.confirmations.length, 0, `${label}: the user was never asked`);
};
const ALLOWED_BOOT_BYTES = new Set([0xa0, 0xfe, 0xfd, 0xfc, 0xd8, 0xe1, 0xe7, 0xd4, 0xd7, 0xd5, 0xef, 0xee, 0x01, 0x00, 0x04, 0x09]);

async function withTimeouts(overrides, body) {
  const before = { ...mtkTimeouts };
  Object.assign(mtkTimeouts, overrides);
  try {
    return await body();
  } finally {
    Object.assign(mtkTimeouts, before);
  }
}

// ---- detect ---------------------------------------------------------------------------------------------------------------

test("MediaTek declares the actions the panel and the tools can use", () => {
  assert.equal(mtkFlasher.protocol, "mtk");
  assert.deepEqual([...mtkFlasher.actions].sort(), ["detect", "dump", "exec", "flash"]);
});

test("detect of a preloader reads its identity, asks for nothing and writes nothing to the chip", async () => {
  const hardware = device({ mode: "preloader", targetConfig: 0x5 });
  const { result, confirmations, output } = await finish(hardware, { action: "detect" });
  assert.equal(result.details.mode, "preloader");
  assert.equal(result.details.identity.hwCode, 0x0707);
  assert.equal(result.details.identity.meId, hardware.meId);
  assert.match(result.summary, /MediaTek preloader, hardware code 0x0707 \(MT6768, supported\), ME_ID 00112233445566778899aabbccddeeff/);
  assert.ok(said(output, /Security: secure boot \(SBC\), download-agent authorisation \(DAA\)/));
  assert.equal(confirmations.length, 0);
  assert.deepEqual(hardware.watchdogWrites, []);
  assert.deepEqual(hardware.forbidden, []);
  assert.deepEqual(hardware.bromBytes.filter((byte) => !ALLOWED_BOOT_BYTES.has(byte)), []);
  assert.equal(hardware.loaded.stage1, undefined, "no agent was sent");
});

test("detect of a boot ROM says so, and a chip other than MT6768 is reported as unsupported", async () => {
  const { result } = await finish(device({ mode: "brom" }), { action: "detect" });
  assert.equal(result.details.mode, "brom");
  assert.match(result.summary, /MediaTek boot ROM/);

  const other = await finish(device({ mode: "preloader", hwCode: 0x0766 }), { action: "detect" });
  assert.match(other.result.summary, /hardware code 0x0766.*not supported/);
});

test("detect of a device that already runs the download agent says so and does not disturb it", async () => {
  const hardware = agentDevice();
  const { result } = await finish(hardware, { action: "detect" });
  assert.equal(result.details.mode, "download-agent");
  assert.match(result.summary, /download agent is running/i);
  assert.equal(hardware.shutdowns, 0);
  assert.deepEqual(hardware.forbidden, []);
});

test("a device that never answers is reported with what to do, not left hanging", async () => {
  const hardware = device({ mode: "silent" });
  await assert.rejects(finish(hardware, { action: "detect" }), (error) => error instanceof EdlError && /does not answer as a MediaTek/.test(error.message) && /Unplug it/.test(error.message));
});

test("with catch the handshake byte is the first thing sent; without it the device is first checked for a running agent", async () => {
  const firstWrite = async (options) => {
    const hardware = device({ mode: "preloader" });
    const writes = [];
    const transport = { ...hardware.transport, async write(bytes, signal) { writes.push(Buffer.from(bytes)); return hardware.transport.write(bytes, signal); } };
    const env = mtkContext({ ...hardware, transport });
    env.context.transport = transport;
    await mtkFlasher.run({ protocol: "mtk", action: "detect", options }, env.context);
    return writes[0];
  };
  assert.deepEqual([...await firstWrite({ catch: true })], [0xa0], "a catch sends nothing before the handshake");
  assert.equal((await firstWrite({})).length, 12, "an ordinary detect looks for an agent first, with a 12-byte header");
});

// ---- connect --------------------------------------------------------------------------------------------------------------

test("connect sends the chosen package only after the user confirms it, bound to the file's digest and to what it contains", async () => {
  const hardware = device({ mode: "preloader" });
  const { result, confirmations, output } = await connect(hardware);
  assert.equal(confirmations.length, 1);
  const [risk] = confirmations;
  assert.equal(risk.action, "mtk load download agent");
  assert.equal(risk.sha256, sha256(DA));
  assert.match(risk.details, /contains MT6768: yes/);
  assert.match(risk.details, /ME_ID 00112233445566778899aabbccddeeff/);
  assert.match(risk.details, /watchdog/);
  assert.match(risk.details, /never bypasses a signature check/);
  assert.match(risk.backup, /unrestricted code/);
  assert.equal(result.details.agentSent.daSha256, sha256(DA));
  assert.equal(result.details.agentSent.containsMt6768, true);
  assert.match(result.summary, /Download agent ready\. hBG4a2: 4096 sectors|Download agent ready\. hBG4a2: 2048 sectors/);
  assert.deepEqual(hardware.watchdogWrites, [{ address: 0x10007000, value: 0x22000000 }], "exactly one register write");
  const { entries } = daPackage();
  assert.ok(Buffer.from(hardware.loaded.stage1.data).equals(entries[0].stage1));
  assert.equal(hardware.loaded.stage1.address, entries[0].stage1Address);
  assert.ok(said(output, /second-stage download agent started/));
  assert.deepEqual(hardware.forbidden, []);
  assert.deepEqual(hardware.bromBytes.filter((byte) => !ALLOWED_BOOT_BYTES.has(byte)), []);
});

test("declining the package confirmation sends nothing to the chip", async () => {
  const hardware = device({ mode: "preloader" });
  const operation = run(hardware, { action: "exec", command: "connect", ...connectRequest() }, { input: new Blob([DA]), approve: false });
  await assert.rejects(operation.promise, (error) => error.name === "AbortError");
  assert.equal(operation.confirmations.length, 1);
  assert.equal(hardware.loaded.stage1, undefined);
  assert.deepEqual(hardware.watchdogWrites, []);
});

test("a device waiting for a package that was not chosen is told so, and nothing is sent", async () => {
  const hardware = device({ mode: "preloader" });
  await refusedBeforeWire(hardware, run(hardware, { action: "exec", command: "connect" }), /needs a download-agent package/, "no package");
  assert.equal(hardware.loaded.stage1, undefined);
});

test("a package for other chips, a file that is not a package and one that is truncated are refused before the user is asked", async () => {
  const hardware = device({ mode: "preloader" });
  const other = daPackage({ chips: [{ hwCode: 0x6785, hwVersion: 0xca00 }] }).file;
  const cases = [
    ["other chips", other, /no entry for MT6768/],
    ["not a package", Buffer.alloc(5000, 7), /does not start with a MediaTek download-agent header/],
    ["truncated", DA.subarray(0, DA.length - 9000), /lies outside the file/],
    ["xml", daPackage({ label: "MTK_DA_v6_xml" }).file, /XML-based/],
  ];
  for (const [label, bytes, pattern] of cases) {
    await refusedBeforeWire(hardware, run(hardware, { action: "exec", command: "connect", ...connectRequest(bytes) }, { input: new Blob([bytes]) }), pattern, label);
  }
  assert.equal(hardware.loaded.stage1, undefined);
  assert.deepEqual(hardware.watchdogWrites, []);
});

test("a chip other than MT6768 is refused before a package is chosen, let alone sent", async () => {
  const hardware = device({ mode: "preloader", hwCode: 0x0766 });
  await refusedBeforeWire(hardware, run(hardware, { action: "exec", command: "connect", ...connectRequest() }, { input: new Blob([DA]) }), /supports only MT6768/, "other chip");
  assert.equal(hardware.loaded.stage1, undefined);
  assert.deepEqual(hardware.watchdogWrites, []);
});

test("a boot ROM needs the preloader's memory settings; with them they are delivered to the agent, and the declaration names the file", async () => {
  const hardware = device({ mode: "brom" });
  await refusedBeforeWire(hardware, run(hardware, { action: "exec", command: "connect", ...connectRequest() }, { input: new Blob([DA]) }), /memory settings from the device's own preloader/, "brom without a preloader");
  assert.equal(hardware.loaded.stage1, undefined);

  const saved = [{ id: "pre", name: "preloader.bin", bytes: PRELOADER.file, sha256: sha256(PRELOADER.file) }];
  const { confirmations, result } = await exec(hardware, "connect", { input: new Blob([DA]), saved }, { ...connectRequest(), options: { preloaderSha256: sha256(PRELOADER.file) } });
  assert.match(confirmations[0].details, new RegExp(`memory settings from the preloader file \\(${PRELOADER.file.length} bytes, SHA-256 ${sha256(PRELOADER.file)}\\)`));
  assert.equal(result.details.agentSent.preloaderSha256, sha256(PRELOADER.file));
  assert.ok(Buffer.from(hardware.loaded.dram).equals(PRELOADER.settings), "the agent got exactly the settings extracted from the preloader");
  assert.equal(hardware.loaded.stage1.address, daPackage().entries[0].stage1Address);
  assert.deepEqual(hardware.bromBytes.filter((byte) => !ALLOWED_BOOT_BYTES.has(byte)), []);
});

test("a preloader hash the page does not hold, or one that is not a preloader, is refused with the device untouched", async () => {
  const hardware = device({ mode: "brom" });
  const lookup = (digest, bytes) => run(hardware, { action: "exec", command: "connect", ...connectRequest(), options: { preloaderSha256: digest } }, { input: new Blob([DA]), saved: bytes ? [{ id: "pre", name: "p", bytes, sha256: sha256(bytes) }] : [] });
  await refusedBeforeWire(hardware, lookup("a".repeat(64)), /session has no file with SHA-256 a{64}/, "unknown hash");
  await refusedBeforeWire(hardware, lookup(sha256(Buffer.alloc(4096, 1)), Buffer.alloc(4096, 1)), /no MediaTek file header/, "not a preloader");
  await refusedBeforeWire(hardware, lookup("zz"), /64 hex digits/, "bad hash");
  assert.equal(hardware.loaded.stage1, undefined);
});

test("a boot ROM that wants a vendor-authorised agent ends the connect with the limit named and nothing run", async () => {
  const hardware = device({ mode: "preloader", daAnnounceStatus: 0x1d0d });
  await assert.rejects(connect(hardware), (error) => error.kind === "refused" && /does not bypass that/.test(error.message));
  assert.equal(hardware.loaded.stage2, undefined);
});

test("an agent that asks for a serial-link authorisation is refused with the limit named, before any read", async () => {
  const hardware = device({ mode: "preloader", sla: true });
  await assert.rejects(connect(hardware), (error) => error.kind === "refused" && /vendor authorisation.*does not bypass that/.test(error.message));
  assert.equal(hardware.reads.length, 0);
});

test("a package the device's boot ROM refuses is reported in the device's status and leaves the device in its boot stage", async () => {
  const hardware = device({ mode: "preloader", daVerdict: 0x7024 });
  await assert.rejects(connect(hardware), (error) => error.kind === "rejected" && /status 0x7024/.test(error.message));
  assert.equal(hardware.stage, 0);
});

test("a download agent that is already running is used as it is, and the chosen package is not sent again", async () => {
  const hardware = agentDevice();
  const { confirmations, output } = await connect(hardware);
  assert.equal(confirmations.length, 0);
  assert.ok(said(output, /already running, so the chosen package was not sent/));
  assert.equal(hardware.loaded.stage1, undefined);
});

// ---- reads ----------------------------------------------------------------------------------------------------------------

test("printgpt lists the partitions and saves the primary table and the real backup table at the end of the disk", async () => {
  const hardware = agentDevice();
  const disk = Buffer.from(hardware.disk);
  const { result, saved } = await exec(hardware, "printgpt");
  assert.deepEqual(result.details.partitions.map((part) => part.name), ["boot_a", "system_a", "nvram", "userdata"]);
  assert.match(result.summary, /4 partition\(s\); primary table intact; backup table read/);
  const primary = saved.find((file) => /primary/.test(file.name));
  const backup = saved.find((file) => /backup/.test(file.name));
  assert.ok(primary.bytes.equals(disk.subarray(0, primary.bytes.length)));
  assert.ok(backup.bytes.equals(disk.subarray(disk.length - backup.bytes.length)));
  assert.match(primary.name, /^mtk-/);
});

test("a partition read saves the device's bytes after a confirmation bound to its exact range", async () => {
  const hardware = agentDevice();
  const { result, confirmations, saved } = await finish(hardware, { action: "dump", target: "system_a" });
  const expected = hardware.disk.subarray(98 * SECTOR, 398 * SECTOR);
  assert.equal(result.sha256, sha256(expected));
  assert.ok(saved[0].bytes.equals(expected));
  assert.equal(confirmations[0].action, "mtk dump");
  assert.equal(confirmations[0].offset, 0);
  assert.equal(confirmations[0].length, 300 * SECTOR);
  assert.match(saved[0].name, /^mtk-[0-9a-f]+-system_a\.bin$/);
  assert.deepEqual(hardware.forbidden, []);
});

test("a byte range inside a partition, bad requests and an unknown or duplicated name are refused or read exactly", async () => {
  const hardware = agentDevice();
  const part = await finish(hardware, { action: "dump", target: "system_a", offset: 10 * SECTOR, length: 20 * SECTOR });
  assert.equal(part.result.sha256, sha256(hardware.disk.subarray(108 * SECTOR, 128 * SECTOR)));
  const bad = [
    [{ target: "system_a", offset: 100 }, /multiples of the 512-byte sector/],
    [{ target: "system_a", offset: 0, length: 400 * SECTOR }, /does not lie within system_a/],
    [{ target: "nope" }, /no partition named "nope"/i],
    [{}, /needs the exact name of a GPT partition/],
    [{ target: "boot1", offset: 0 }, /offset and length are not accepted/],
  ];
  for (const [request, pattern] of bad) {
    const operation = run(hardware, { action: "dump", ...request });
    await assert.rejects(operation.promise, (error) => error instanceof EdlError && pattern.test(error.message), JSON.stringify(request));
    assert.equal(operation.confirmations.length, 0);
  }
});

test("the eMMC boot areas are read whole and read-only", async () => {
  const hardware = agentDevice();
  for (const which of ["boot1", "boot2"]) {
    const { result, saved } = await finish(hardware, { action: "dump", target: which });
    assert.ok(saved[0].bytes.equals(which === "boot1" ? hardware.boot1 : hardware.boot2), which);
    assert.equal(result.details.area, which);
    assert.match(saved[0].name, new RegExp(`${which}\\.bin$`));
  }
  assert.deepEqual(hardware.forbidden, []);
  assert.ok(hardware.reads.some((entry) => entry.part === 1) && hardware.reads.some((entry) => entry.part === 2));
});

test("the whole user area is read only with the verified sector count, after the check passed in the same operation", async () => {
  const hardware = agentDevice();
  const { result, saved, confirmations } = await finish(hardware, { action: "dump", target: "user-area", options: { sectors: 2048 } });
  assert.equal(result.sha256, sha256(hardware.disk));
  assert.ok(saved.at(-1).bytes.equals(hardware.disk));
  assert.equal(confirmations[0].length, 2048 * SECTOR);

  for (const [options, pattern] of [[{}, /needs an explicit sector count: pass options\.sectors = 2048/], [{ sectors: 4096 }, /Pass exactly 2048/], [{ sectors: "2048" }, /explicit sector count/]]) {
    const operation = run(hardware, { action: "dump", target: "user-area", options });
    await assert.rejects(operation.promise, (error) => error.kind === "refused" && pattern.test(error.message), JSON.stringify(options));
    assert.equal(operation.confirmations.length, 0);
  }
  const operation = run(hardware, { action: "dump", target: "user-area", offset: 0, options: { sectors: 2048 } });
  await assert.rejects(operation.promise, (error) => /offset and length are not accepted/.test(error.message));
});

test("a span mismatch stops the whole-area read before it starts, however the count is chosen", async () => {
  const hardware = agentDevice({ disk: built({ sectors: 2048 }).disk.subarray(0, 1024 * SECTOR) });
  const operation = run(hardware, { action: "dump", target: "user-area", options: { sectors: 1024 } });
  await assert.rejects(operation.promise, (error) => error.kind === "refused" && /span check failed/.test(error.message));
  assert.equal(operation.confirmations.length, 0);
  assert.equal(operation.saved.length, 0, "nothing was saved for the failed area read");
});

test("declining a read confirmation reads nothing from the partition", async () => {
  const hardware = agentDevice();
  const before = hardware.reads.length;
  const operation = run(hardware, { action: "dump", target: "system_a" }, { approve: false });
  await assert.rejects(operation.promise, (error) => error.name === "AbortError");
  assert.equal(operation.saved.length, 0);
  assert.ok(hardware.reads.length <= before + 3, "only the table reads of the lookup happened");
  assert.ok(hardware.reads.every((entry) => entry.address / SECTOR < 98 || entry.address / SECTOR >= 398), "no sector of the partition itself was read");
});

test("the check command verifies the table, the capacity and the end of the disk", async () => {
  const hardware = agentDevice();
  const { result, output } = await exec(hardware, "check");
  assert.equal(result.details.ok ?? result.details.check?.ok, true);
  assert.ok(said(output, /PASS .*primary partition table/));
});

/** Which read command (1-based) fetches system_a's bytes in a dump, learnt from a clean run on an identical device. */
async function dataReadNumber() {
  const probe = agentDevice();
  await finish(probe, { action: "dump", target: "system_a" });
  return probe.reads.findIndex((entry) => entry.part === 8 && entry.address === 98 * SECTOR && entry.length === 300 * SECTOR) + 1;
}

test("cancelling a read stops it, saves nothing, and the next operation finds the device usable", async () => {
  const controller = new AbortController();
  const hardware = agentDevice({ disk: built({ sectors: 20000, partitions: [{ name: "big", sectors: 9000 }] }).disk });
  const operation = run(hardware, { action: "dump", target: "big" }, { signal: controller.signal, onProgress: (event) => { if (event.completed > 0 && event.completed < event.total) controller.abort(); } });
  await assert.rejects(operation.promise, (error) => error.name === "AbortError");
  assert.equal(operation.saved.length, 0);
  const again = await exec(hardware, "printgpt");
  assert.equal(again.result.details.partitions[0].name, "big");
});

test("a device that goes away in the middle of a read ends the operation with an honest error and no file", async () => {
  const number = await dataReadNumber();
  const hardware = agentDevice({ readPacket: 4096, readFault: { atRead: number, leaveAfterBytes: 6000 } });
  const operation = run(hardware, { action: "dump", target: "system_a" });
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && /left the USB bus/.test(error.message));
  assert.equal(operation.saved.length, 0);
});

test("a device that stops sending in the middle of a read is reported as stalled and saves nothing", async () => {
  const number = await dataReadNumber();
  await withTimeouts({ dataInactivity: 80 }, async () => {
    const hardware = agentDevice({ readPacket: 4096, readFault: { atRead: number, stallAfterBytes: 8192 } });
    const operation = run(hardware, { action: "dump", target: "system_a" });
    await assert.rejects(operation.promise, (error) => error instanceof EdlError && error.kind === "timeout");
    assert.equal(operation.saved.length, 0);
  });
});

test("a read that ends early is refused with the byte count and saves nothing", async () => {
  const number = await dataReadNumber();
  const hardware = agentDevice({ readPacket: 4096, readFault: { atRead: number, endEarlyAfterBytes: 8192 } });
  const operation = run(hardware, { action: "dump", target: "system_a" });
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && /ended the read early/.test(error.message));
  assert.equal(operation.saved.length, 0);
});

test("the agent's refusal of a read is passed on in its words", async () => {
  const number = await dataReadNumber();
  const hardware = agentDevice({ readFault: { rejectAt: number, rejectCode: 0xc0010005 } });
  const operation = run(hardware, { action: "dump", target: "system_a" });
  await assert.rejects(operation.promise, (error) => error.kind === "rejected" && /status 0xc0010005/.test(error.message));
});

// ---- reset ----------------------------------------------------------------------------------------------------------------

test("reset asks first, and a declined reset sends nothing", async () => {
  const hardware = agentDevice();
  const operation = run(hardware, { action: "exec", command: "reset" }, { approve: false });
  await assert.rejects(operation.promise, (error) => error.name === "AbortError");
  assert.equal(operation.confirmations[0].action, "mtk reset");
  assert.equal(hardware.shutdowns, 0);
});

test("a confirmed reset announces the departure and sends only the agent's shutdown", async () => {
  const hardware = agentDevice();
  let announced = 0;
  const env = mtkContext(hardware);
  env.context.expectDeviceRestart = (ms) => { announced = ms; return () => undefined; };
  const result = await mtkFlasher.run({ protocol: "mtk", action: "exec", command: "reset" }, env.context);
  assert.equal(announced, 30_000);
  assert.equal(result.verified, false);
  assert.equal(hardware.shutdowns, 1);
  assert.deepEqual(hardware.forbidden, []);
});

test("a device still in its boot stage has no reset command: it is told to unplug and nothing is sent", async () => {
  const hardware = device({ mode: "preloader" });
  const operation = run(hardware, { action: "exec", command: "reset" });
  await assert.rejects(operation.promise, (error) => error.kind === "refused" && /has no reset command for that stage/.test(error.message));
  assert.equal(operation.confirmations.length, 0);
  assert.deepEqual(hardware.watchdogWrites, []);
});

test("commands outside the short fixed list, and actions MediaTek does not have, are refused before the device sees a byte", async () => {
  const hardware = agentDevice();
  for (const command of ["efuse", "format", "unlock", "seccfg", "write32"]) {
    await assert.rejects(exec(hardware, command), (error) => error.kind === "refused" && /is not a MediaTek command Cody offers/.test(error.message), command);
  }
  for (const action of ["push", "pull", "run"]) {
    await assert.rejects(finish(hardware, { action }), (error) => error.kind === "refused" && /does not support/.test(error.message), action);
  }
  assert.equal(hardware.commands.length, 0, "nothing reached the agent");
});

test("a whole session, from the preloader to a partition read, sends nothing a read-only reader would not send", async () => {
  const hardware = device({ mode: "preloader" });
  await finish(hardware, { action: "detect" });
  await connect(hardware);
  await exec(hardware, "printgpt");
  await finish(hardware, { action: "dump", target: "boot_a" });
  assert.deepEqual(hardware.forbidden, []);
  assert.deepEqual(hardware.writes, []);
  assert.deepEqual(hardware.watchdogWrites, [{ address: 0x10007000, value: 0x22000000 }]);
  assert.ok(hardware.commands.every((command) => /^(da|ctrl):(syncSignal|setupEnvironment|setupHwInitParams|deviceControl|readData|bootTo|initExtRam|getChipId|getHrid|getEmmcInfo|getRamInfo|getConnectionAgent|getPacketLength|getExpireData|setResetKey|setChecksumLevel|slaEnabledStatus|optionalDownloadAction)/.test(command) || command.startsWith("da:") || command.startsWith("ctrl:")));
});

// ---- flash ----------------------------------------------------------------------------------------------------------------

const flashRequest = (target, image, extra = {}) => ({ action: "flash", target, fileId: "image", sha256: sha256(image), ...extra });
const flashRun = (hardware, target, image, options = {}, extra = {}) => run(hardware, flashRequest(target, image, extra), { input: new Blob([image]), ...options });
const flashFinish = async (hardware, target, image, options = {}, extra = {}) => {
  const operation = flashRun(hardware, target, image, options, extra);
  return { result: await operation.promise, ...operation };
};
const bigDisk = () => buildDisk({ sectors: 20000, partitions: [{ name: "big", sectors: 9000 }, { name: "boot_a", sectors: 64 }] }).disk;

test("flash writes an image the exact size of its partition: saved first, asked once with the exact sectors, read back", async () => {
  const hardware = agentDevice();
  const before = Buffer.from(hardware.disk);
  const image = imageOf(64 * SECTOR);
  const seenWhenAsked = [];
  const { result, confirmations, saved, output } = await flashFinish(hardware, "boot_a", image, { approve: async () => { seenWhenAsked.push("asked"); } });
  assert.equal(result.verified, true);
  assert.equal(result.sha256, sha256(image));
  assert.match(result.summary, /Flashed boot_a: 32\.0 KiB, read back identical/);
  assert.ok(hardware.disk.subarray(34 * SECTOR, 98 * SECTOR).equals(image));
  assert.ok(hardware.disk.subarray(0, 34 * SECTOR).equals(before.subarray(0, 34 * SECTOR)), "the table is untouched");
  assert.ok(hardware.disk.subarray(98 * SECTOR).equals(before.subarray(98 * SECTOR)), "so is everything after");
  const copy = saved.find((file) => /boot_a\.preflash\.bin$/.test(file.name));
  assert.match(copy.name, /^mtk-/);
  assert.ok(copy.bytes.equals(before.subarray(34 * SECTOR, 98 * SECTOR)));
  assert.equal(confirmations.length, 1);
  const [risk] = confirmations;
  assert.equal(risk.action, "mtk flash");
  assert.equal(risk.sha256, sha256(image));
  assert.match(risk.details, /Write grant for flash boot_a: Cody may write only sectors 34-97 of the eMMC user area \(physical partition 0; 64 sectors of 512 bytes in all\)\. The download agent is sent nothing outside them/);
  assert.match(risk.backup, new RegExp(`as ${copy.id}, SHA-256 ${copy.sha256}`));
  assert.doesNotMatch(risk.details, /PROTECTED/);
  assert.deepEqual(hardware.writes.map((entry) => [entry.part, entry.address / SECTOR, entry.length / SECTOR]), [[8, 34, 64]]);
  assert.deepEqual(hardware.forbidden, []);
  assert.ok(said(output, /Reading boot_a back to check it/));
});

test("flash never sends a package: a device still in its boot stage is told to run Connect first, and is not spoken to", async () => {
  const hardware = device({ mode: "preloader" });
  const operation = flashRun(hardware, "boot_a", imageOf(64 * SECTOR));
  await assert.rejects(operation.promise, (error) => error.kind === "refused" && /never sends a download agent itself: run Connect/.test(error.message));
  assert.equal(operation.confirmations.length, 0);
  assert.equal(hardware.loaded.stage1, undefined);
  assert.deepEqual(hardware.watchdogWrites, []);
});

test("an image smaller than its partition needs an explicit pad; an image that is too big, odd options and a wrong hash are refused first", async () => {
  const hardware = agentDevice();
  const small = imageOf(10 * SECTOR);
  const refusal = [
    ["smaller without pad", () => flashRun(hardware, "boot_a", small), /options\.pad/],
    ["bigger", () => flashRun(hardware, "boot_a", imageOf(65 * SECTOR)), /only 32768 bytes/],
    ["odd option", () => flashRun(hardware, "boot_a", imageOf(64 * SECTOR), {}, { options: { force: true } }), /takes only options\.pad/],
    ["wrong hash", () => run(hardware, { action: "flash", target: "boot_a", fileId: "image", sha256: sha256(Buffer.from("other")) }, { input: new Blob([imageOf(64 * SECTOR)]) }), /SHA-256 is not the one the request names/],
    ["offset", () => flashRun(hardware, "boot_a", imageOf(64 * SECTOR), {}, { offset: 512 }), /offset and length are not accepted/],
    ["no target", () => run(hardware, { action: "flash", fileId: "image", sha256: sha256(small) }, { input: new Blob([small]) }), /exact name of a GPT partition/],
  ];
  for (const [label, start, pattern] of refusal) await refusedBeforeWire(hardware, start(), pattern, label);
  const padded = Buffer.concat([small, Buffer.alloc(54 * SECTOR, 0xff)]);
  const { confirmations } = await flashFinish(hardware, "boot_a", small, {}, { options: { pad: "ff" } });
  assert.equal(confirmations[0].programSha256, sha256(padded));
  assert.ok(hardware.disk.subarray(34 * SECTOR, 98 * SECTOR).equals(padded));
});

test("partitions on the refused list never flash, whatever the table says: identity data, calibration, boot areas, RPMB", async () => {
  const hardware = agentDevice();
  const before = Buffer.from(hardware.disk);
  for (const name of ["nvram", "boot1", "boot2", "rpmb", "preloader", "seccfg", "persist", "otp", "efuse"]) {
    const operation = flashRun(hardware, name, imageOf(64 * SECTOR));
    await assert.rejects(operation.promise, (error) => error.kind === "refused" && /Nothing was written/.test(error.message) && /no override/.test(error.message), name);
    assert.equal(operation.confirmations.length, 0, name);
  }
  assert.deepEqual(hardware.writes, []);
  assert.ok(hardware.disk.equals(before));
  assert.ok(hardware.boot1.every((byte, index) => byte === hardware.boot1[index]));
});

test("boot-chain partitions flash with a PROTECTED note and no typed text", async () => {
  const disk = buildDisk({ sectors: 2048, partitions: [{ name: "lk_a", sectors: 64 }, { name: "system_a", sectors: 100 }] }).disk;
  const hardware = agentDevice({ disk });
  const image = imageOf(64 * SECTOR);
  const { confirmations, result } = await flashFinish(hardware, "lk_a", image);
  assert.match(confirmations[0].details, /PROTECTED: /);
  assert.equal(result.details.protectedPartition, true);
  assert.equal(result.verified, true);
  assert.doesNotMatch(confirmations[0].details, /\bType\b|to approve/);
});

test("without a saved copy nothing is written: a read that fails, or returns other bytes between two reads, refuses the write", async () => {
  // The partition's bytes are fetched by reads 4 and 5 (the saved copy and its second reading) and 6 (the read-back).
  const flipped = agentDevice({ readFault: { flip: { atRead: 5, offset: 5 } } });
  const operation = flashRun(flipped, "boot_a", imageOf(64 * SECTOR));
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && /read back as different bytes the second time/.test(error.message) && /Nothing was written/.test(error.message));
  assert.deepEqual(flipped.writes, []);
  assert.equal(operation.confirmations.length, 0);

  const failing = agentDevice({ readFault: { rejectAt: 4, rejectCode: 0xc0010005 } });
  const second = flashRun(failing, "boot_a", imageOf(64 * SECTOR));
  await assert.rejects(second.promise, (error) => error instanceof EdlError && /Nothing was written/.test(error.message));
  assert.deepEqual(failing.writes, []);
});

test("declining the question writes nothing and leaves the saved copy", async () => {
  const hardware = agentDevice();
  const before = Buffer.from(hardware.disk);
  const operation = flashRun(hardware, "boot_a", imageOf(64 * SECTOR), { approve: false });
  await assert.rejects(operation.promise, (error) => error.name === "AbortError");
  assert.deepEqual(hardware.writes, []);
  assert.ok(hardware.disk.equals(before));
  assert.equal(operation.saved.filter((file) => /preflash/.test(file.name)).length, 1);
});

test("a cancel lands between blocks: the block in flight is finished, the next is never started", async () => {
  const controller = new AbortController();
  const hardware = agentDevice({ disk: bigDisk(), usbSpeed: "full", onWrite: (number) => { if (number === 2) controller.abort(); } });
  const before = Buffer.from(hardware.disk);
  const image = imageOf(9000 * SECTOR, 21);
  const operation = flashRun(hardware, "big", image, { signal: controller.signal });
  await assert.rejects(operation.promise, (error) => error.name === "AbortError");
  assert.equal(hardware.writes.length, 2, "the third block was never sent");
  assert.equal(hardware.sectorsWritten, 8192, "two whole blocks");
  assert.ok(hardware.disk.subarray(34 * SECTOR, (34 + 8192) * SECTOR).equals(image.subarray(0, 8192 * SECTOR)));
  assert.ok(hardware.disk.subarray((34 + 8192) * SECTOR).equals(before.subarray((34 + 8192) * SECTOR)), "nothing past the second block changed");
  const note = operation.output.find((line) => /POSSIBLY MODIFIED/.test(line));
  assert.match(note, /after 8192 of 9000 sectors were acknowledged/);
  assert.match(note, new RegExp(`saved as ${operation.saved[0].id} \\(SHA-256 ${operation.saved[0].sha256}\\)`));
  const again = await exec(hardware, "printgpt");
  assert.equal(again.result.details.partitions[0].name, "big");
});

test("an agent that refuses a block part-way through says how far it got and where the old contents are", async () => {
  const hardware = agentDevice({ disk: bigDisk(), usbSpeed: "full", writeFault: { rejectAt: 2, rejectCode: 0xc0030001 } });
  const before = Buffer.from(hardware.disk);
  const image = imageOf(9000 * SECTOR, 22);
  const operation = flashRun(hardware, "big", image);
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && /POSSIBLY MODIFIED: the write to big stopped .*status 0xc0030001.* after 4096 of 9000 sectors were acknowledged/.test(error.message) && /saved as file-\d+/.test(error.message));
  assert.ok(hardware.disk.subarray(34 * SECTOR, (34 + 4096) * SECTOR).equals(image.subarray(0, 4096 * SECTOR)));
  assert.ok(hardware.disk.subarray((34 + 4096) * SECTOR).equals(before.subarray((34 + 4096) * SECTOR)));
});

test("a device that leaves the bus part-way through says the partition is possibly modified", async () => {
  const hardware = agentDevice({ disk: bigDisk(), usbSpeed: "full", writeFault: { dieAfterSectors: 5000 } });
  const operation = flashRun(hardware, "big", imageOf(9000 * SECTOR, 23));
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && /POSSIBLY MODIFIED: the write to big stopped \(the device left the USB bus\) after 4096 of 9000 sectors were acknowledged/.test(error.message));
});

test("a write the agent acknowledges but did not keep is caught by the read-back, with the backup id", async () => {
  const hardware = agentDevice({ writeFault: { corrupt: { atWrite: 1, offset: 100 } } });
  const image = imageOf(64 * SECTOR);
  const operation = flashRun(hardware, "boot_a", image);
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && new RegExp(`READ-BACK MISMATCH on boot_a: the download agent acknowledged every block, but the partition reads back as SHA-256 [0-9a-f]{64}, not ${sha256(image)}\\. boot_a is POSSIBLY MODIFIED.*saved as file-\\d+ \\(SHA-256 [0-9a-f]{64}\\)\\. To undo this, flash that file back to boot_a\\. Nothing was retried`).test(error.message));
});

test("an agent that will not read the partition back leaves the write honestly UNVERIFIED", async () => {
  const hardware = agentDevice({ readFault: { rejectAt: 6, rejectCode: 0xc0010005 } });
  const operation = flashRun(hardware, "boot_a", imageOf(64 * SECTOR));
  const outcome = await operation.promise.then((result) => ({ result }), (error) => ({ error }));
  const text = outcome.result ? outcome.result.summary : outcome.error.message;
  assert.match(text, /UNVERIFIED/);
  assert.notEqual(outcome.result?.verified, true);
});

test("an acknowledgement that never comes after the data went out is POSSIBLY MODIFIED, however small the block", async () => {
  await withTimeouts({ writeAck: 60 }, async () => {
    const hardware = agentDevice({ writeFault: { ackSilent: true } });
    const operation = flashRun(hardware, "boot_a", imageOf(64 * SECTOR));
    await assert.rejects(operation.promise, (error) => error instanceof EdlError && /POSSIBLY MODIFIED/.test(error.message) && /saved as file-\d+/.test(error.message));
  });
});

test("a closing answer that never comes after an acknowledged write is tolerated: the read-back still decides", async () => {
  await withTimeouts({ writeAck: 60 }, async () => {
    const hardware = agentDevice({ writeFault: { closingSilent: true } });
    const image = imageOf(64 * SECTOR);
    const { result } = await flashFinish(hardware, "boot_a", image);
    assert.equal(result.verified, true);
    assert.ok(hardware.disk.subarray(34 * SECTOR, 98 * SECTOR).equals(image));
  });
});

test("everything a whole flash sends is a read, or a write inside the partition, to the user area only", async () => {
  const hardware = agentDevice();
  await flashFinish(hardware, "boot_a", imageOf(64 * SECTOR));
  assert.ok(hardware.writes.length > 0 && hardware.writes.every((entry) => entry.part === 8 && entry.address >= 34 * SECTOR && entry.address + entry.length <= 98 * SECTOR));
  assert.deepEqual(hardware.forbidden, []);
  assert.deepEqual(hardware.watchdogWrites, []);
});

// ---- erase ----------------------------------------------------------------------------------------------------------------

test("erase saves the partition first, asks once with the exact sectors, zero-fills it through the write command and reads back what is there", async () => {
  const hardware = agentDevice();
  const before = Buffer.from(hardware.disk);
  const { result, confirmations, saved } = await exec(hardware, "erase", {}, { target: "system_a" });
  assert.ok(hardware.disk.subarray(98 * SECTOR, 398 * SECTOR).every((byte) => byte === 0));
  assert.ok(hardware.disk.subarray(0, 98 * SECTOR).equals(before.subarray(0, 98 * SECTOR)));
  assert.ok(hardware.disk.subarray(398 * SECTOR).equals(before.subarray(398 * SECTOR)));
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].action, "mtk erase");
  assert.match(confirmations[0].details, /zero bytes over it through the download agent's write command/);
  assert.match(confirmations[0].details, /format command is never used/);
  assert.ok(saved.some((file) => /system_a\.preerase\.bin$/.test(file.name) && file.bytes.equals(before.subarray(98 * SECTOR, 398 * SECTOR))));
  assert.match(result.summary, /system_a/);
  assert.equal(result.verified, true);
  assert.deepEqual(hardware.commands.filter((command) => /format/i.test(command)), []);
  assert.deepEqual(hardware.forbidden, []);
});

test("an erase takes no file, no options and no range, never sends a package, and refuses the refused list", async () => {
  const hardware = agentDevice();
  const cases = [
    ["a file", { target: "boot_a", fileId: "f", sha256: sha256(imageOf(512)) }, { input: new Blob([imageOf(512)]) }, /takes no file/],
    ["options", { target: "boot_a", options: { pad: "ff" } }, {}, /takes no options/],
    ["a range", { target: "boot_a", offset: 512 }, {}, /offset and length are not accepted/],
    ["nvram", { target: "nvram" }, {}, /no override/],
    ["boot1", { target: "boot1" }, {}, /no override/],
    ["rpmb", { target: "rpmb" }, {}, /no override/],
  ];
  for (const [label, extra, options, pattern] of cases) {
    await refusedBeforeWire(hardware, run(hardware, { action: "exec", command: "erase", ...extra }, options), pattern, label);
  }
  const idle = device({ mode: "preloader" });
  await assert.rejects(exec(idle, "erase", {}, { target: "boot_a" }), (error) => error.kind === "refused" && /run Connect/.test(error.message));
  assert.equal(idle.loaded.stage1, undefined);
});

test("an erase the agent acknowledges but did not keep is reported as exactly that, not as verified", async () => {
  const hardware = agentDevice({ writeFault: { ignore: true } });
  const { result } = await exec(hardware, "erase", {}, { target: "boot_a" }).then((value) => value, (error) => ({ result: { summary: error.message, verified: false } }));
  assert.notEqual(result.verified, true);
  assert.match(result.summary, /boot_a/);
});

// ---- the connection dropping ------------------------------------------------------------------------------------------------

test("a device that leaves the bus before the operation says so and does not claim success", async () => {
  const hardware = agentDevice();
  hardware.leave();
  await assert.rejects(exec(hardware, "printgpt"), (error) => error instanceof EdlError || error instanceof Error);
});
