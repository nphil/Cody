import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { buildDisk, daPackage, fakeMtkDevice, mtkContext, SECTOR, sha256 } from "./mtk.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { mtkFlasher } = await jiti.import("./mtk.ts");
const { EdlError, EdlLink } = await jiti.import("./edl-link.ts");
const { mtkTimeouts } = await jiti.import("./mtk-brom.ts");
const { EMMC_PART, Xflash } = await jiti.import("./mtk-xflash.ts");
const { withThroughput, formatEta } = await jiti.import("./transfer-throughput.ts");
const { MTK_TRANSFER_LADDER } = await jiti.import("./mtk-session.ts");

Object.assign(mtkTimeouts, { handshakeWindow: 300, handshakeRepeat: 10, agentProbe: 40, agentProbeAnswer: 100, stage2Settle: 0, command: 500, authenticate: 800, agentStart: 800, agentCommand: 800, stage2: 800, firstAnswer: 800, dataInactivity: 600, writeAck: 800, resyncQuiet: 40, resync: 400, usbReturn: 400 });

const MIB = 1024 * 1024;
const DA = daPackage().file;
// 20 MiB partition: two "fast" read blocks (16 MiB each) hold it, five "medium" ones (4 MiB), forty "safe" ones (512 KiB).
const HUGE_SECTORS = 41000;
const HUGE_FIRST = 34;
const huge = () => buildDisk({ sectors: 45000, partitions: [{ name: "huge", sectors: HUGE_SECTORS }, { name: "boot_a", sectors: 64 }] }).disk;
const SMALL = buildDisk({ sectors: 2048, partitions: [{ name: "boot_a", sectors: 64 }, { name: "system_a", sectors: 300 }] }).disk;
const imageOf = (bytes, seed = 11) => Buffer.from(Array.from({ length: bytes }, (_, index) => (index * 7 + seed) & 0xff));
const agent = (options = {}) => fakeMtkDevice({ mode: "agent", disk: SMALL, ...options });
const hugeSlice = (hardware) => hardware.disk.subarray(HUGE_FIRST * SECTOR, (HUGE_FIRST + HUGE_SECTORS) * SECTOR);

const execute = async (hardware, request, { input, reacquire, restarts = [], ...options } = {}) => {
  const env = mtkContext(hardware, { input, ...options });
  if (reacquire) env.context.reacquireTransport = reacquire;
  env.context.expectDeviceRestart = (windowMs) => { restarts.push(windowMs); return () => undefined; };
  const promise = mtkFlasher.run({ protocol: "mtk", ...request }, env.context);
  return { promise, ...env };
};
const finish = async (...args) => {
  const operation = await execute(...args);
  return { result: await operation.promise, ...operation };
};
const connectRequest = { action: "exec", command: "connect", fileId: "da", sha256: sha256(DA) };
const connect = (hardware, options = {}) => finish(hardware, connectRequest, { input: new Blob([DA]), ...options });
const dumpHuge = (hardware, options) => finish(hardware, { action: "dump", target: "huge" }, options);
const lengthsOf = (hardware) => hardware.reads.filter((read) => read.length >= 64 * SECTOR && read.part === 8).map((read) => read.length);

// ---- sizes -----------------------------------------------------------------------------------------------------------------

test("a high-speed link reads in the largest blocks and USB requests by default; a full-speed link starts one step lower", async () => {
  const fast = agent({ disk: huge() });
  const { result } = await dumpHuge(fast);
  assert.equal(result.sha256, sha256(hugeSlice(fast)));
  assert.deepEqual(lengthsOf(fast), [32768 * SECTOR, (HUGE_SECTORS - 32768) * SECTOR], "16 MiB per read command, then the rest");
  assert.equal(fast.traffic.largestInRequest, 512 * 1024, "USB requests of 512 KiB");
  assert.equal(result.details.transfer.profile, "fast");
  assert.equal(result.details.transfer.usbSpeed, "high");
  assert.deepEqual(result.details.transfer.stepDowns, []);

  const slow = agent({ disk: huge(), usbSpeed: "full" });
  const second = await dumpHuge(slow);
  assert.equal(second.result.sha256, sha256(hugeSlice(slow)));
  assert.ok(lengthsOf(slow).every((length) => length <= 8192 * SECTOR), "a full-speed link keeps a cancel within a few seconds: 4 MiB blocks");
  assert.equal(slow.traffic.largestInRequest, 256 * 1024);
  assert.equal(second.result.details.transfer.profile, "medium");
  assert.equal(second.result.details.transfer.usbSpeed, "full");
});

test("throughput against block size, measured in the emulator: bigger blocks mean fewer commands and fewer USB requests", async (t) => {
  const measured = [];
  for (const profile of MTK_TRANSFER_LADDER.profiles) {
    const hardware = agent({ disk: huge() });
    const link = new EdlLink(hardware.transport, new AbortController().signal);
    link.readRequestBytes = profile.requestBytes;
    const xflash = new Xflash(link);
    await xflash.negotiatePacketSizes();
    const total = 16 * MIB;
    const block = profile.readSectors * SECTOR;
    const began = performance.now();
    for (let done = 0; done < total; done += block) await xflash.readBlock(EMMC_PART.user, HUGE_FIRST * SECTOR + done, Math.min(block, total - done), () => {});
    const seconds = (performance.now() - began) / 1000;
    const { inRequests, readCommands } = hardware.traffic;
    // The host-side cost model for a real link: 0.1 ms per USB request, 3 ms per command, a 35 MB/s bus. UNVERIFIED on hardware.
    const modelled = total / 1e6 / (inRequests * 0.0001 + readCommands * 0.003 + total / 35e6);
    measured.push({ name: profile.name, readCommands, inRequests, modelled, emulatorMBs: total / 1e6 / seconds });
    t.diagnostic(`${profile.name}: ${readCommands} read commands, ${inRequests} USB requests for 16 MiB; modelled ${modelled.toFixed(1)} MB/s; emulator wall clock ${(total / 1e6 / seconds).toFixed(0)} MB/s`);
  }
  const [fast, medium, safe] = measured;
  assert.equal(fast.readCommands, 1);
  assert.equal(medium.readCommands, 4);
  assert.equal(safe.readCommands, 32);
  assert.ok(fast.inRequests < medium.inRequests && medium.inRequests < safe.inRequests);
  assert.ok(fast.modelled > medium.modelled && medium.modelled > safe.modelled);
});

// ---- the speed switch ------------------------------------------------------------------------------------------------------

test("connect raises a full-speed link to high speed: announced, reopened through the runner, checked to be the same unit", async () => {
  const hardware = agent({ usbSpeed: "full" });
  const reacquired = [];
  const restarts = [];
  const { result, output } = await connect(hardware, {
    restarts,
    reacquire: async (options) => { reacquired.push(options); return hardware.transport; },
  });
  assert.deepEqual(hardware.speedSwitches, [0x0e8d2001]);
  assert.equal(restarts.length, 1, "the departure was announced to the runner before the switch");
  assert.equal(reacquired.length, 1);
  assert.ok(reacquired[0].deadline > Date.now() - 1 && reacquired[0].deadline <= Date.now() + mtkTimeouts.usbReturn, "the wait is bounded");
  assert.equal(result.details.transfer.speedSwitch.state, "switched");
  assert.equal(result.details.transfer.usbSpeed, "high");
  assert.equal(result.details.transfer.profile, "fast", "the new speed takes the large sizes");
  assert.match(result.summary, /USB link: high speed/);
  assert.ok(output.some((line) => /leaves the USB bus for a moment and Cody reopens the same device/.test(line)));
  assert.ok(output.some((line) => /same device \(eMMC CID [0-9a-f]+\) answered/.test(line)));
  assert.deepEqual(hardware.forbidden, []);
  assert.deepEqual(hardware.writes, []);
});

test("a device that comes back as a different unit is refused: nothing is read or changed on it", async () => {
  const hardware = agent({ usbSpeed: "full" });
  const stranger = agent({ cid: Buffer.from("90014a68424734613200ffffffffffff", "hex") });
  const operation = await execute(hardware, connectRequest, { input: new Blob([DA]), reacquire: async () => stranger.transport });
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && error.kind === "refused" && /different eMMC/.test(error.message));
  assert.deepEqual(stranger.reads.filter((read) => read.length > 0 && read.part === 8), [], "nothing was read from the other unit");
  assert.deepEqual(stranger.writes, []);
});

test("a device that does not come back in time is reported plainly and the connect still succeeds: the agent is running", async () => {
  const hardware = agent({ usbSpeed: "full" });
  const { result, output } = await connect(hardware, {
    reacquire: async () => { throw new EdlError("The device did not come back within 400 ms.", "timeout"); },
  });
  assert.equal(result.details.transfer.speedSwitch.state, "not-reopened");
  assert.match(result.summary, /Download agent running, but Cody lost the connection when the device switched USB speed/);
  assert.match(result.summary, /Choose the device again/);
  assert.ok(output.some((line) => /could not reopen it within/.test(line) && /no new Connect is needed/.test(line)));
  assert.deepEqual(hardware.forbidden, []);
});

test("a client that cannot reopen the device, the user's opt-out, an agent that refuses and an already fast link all leave the link alone", async () => {
  const unable = agent({ usbSpeed: "full" });
  const first = await connect(unable);
  assert.equal(first.result.details.transfer.speedSwitch.state, "declined");
  assert.match(first.result.details.transfer.speedSwitch.detail, /cannot reopen the device/);
  assert.deepEqual(unable.speedSwitches, []);

  const optedOut = agent({ usbSpeed: "full" });
  const second = await finish(optedOut, { ...connectRequest, options: { usbSpeed: "full" } }, { input: new Blob([DA]), reacquire: async () => optedOut.transport });
  assert.equal(second.result.details.transfer.speedSwitch.state, "declined");
  assert.match(second.result.details.transfer.speedSwitch.detail, /options\.usbSpeed is "full"/);
  assert.deepEqual(optedOut.speedSwitches, []);
  assert.equal(second.result.details.transfer.profile, "medium");

  const refusing = agent({ usbSpeed: "full", speedSwitchRejectCode: 0xc0010004 });
  const third = await connect(refusing, { reacquire: async () => refusing.transport });
  assert.equal(third.result.details.transfer.speedSwitch.state, "declined");
  assert.match(third.result.details.transfer.speedSwitch.detail, /refused the speed switch/);

  const fastAlready = agent();
  const fourth = await connect(fastAlready, { reacquire: async () => { throw new Error("must not be called"); } });
  assert.equal(fourth.result.details.transfer.speedSwitch.state, "not-needed");
  assert.deepEqual(fastAlready.speedSwitches, []);
});

// ---- reads step down and retry; writes never do ----------------------------------------------------------------------------

test("a read that fails on the wire is asked for again in smaller pieces, and the saved bytes are still exactly the device's", async () => {
  const hardware = agent({ disk: huge(), glitch: { atRead: 3, afterBytes: 3 * MIB } });
  const { result, output } = await dumpHuge(hardware);
  assert.equal(hardware.glitches, 1);
  assert.equal(result.sha256, sha256(hugeSlice(hardware)), "the bytes saved are the device's, with nothing from the failed attempt");
  const { stepDowns } = result.details.transfer;
  assert.equal(stepDowns.length, 1);
  assert.equal(stepDowns[0].from, "fast");
  assert.equal(stepDowns[0].to, "medium");
  assert.match(stepDowns[0].where, /user area sectors 34-/);
  assert.match(stepDowns[0].reason, /cut off after/);
  const lengths = lengthsOf(hardware);
  assert.equal(lengths[0], 32768 * SECTOR, "the first attempt was a fast block");
  assert.equal(hardware.reads.find((read) => read.length === lengths[0]).address, HUGE_FIRST * SECTOR);
  assert.ok(lengths.slice(1).every((length) => length <= 8192 * SECTOR), "every later read is a medium block");
  assert.equal(hardware.reads.filter((read) => read.address === HUGE_FIRST * SECTOR && read.part === 8 && read.length > 64 * SECTOR).length, 2, "the same range was read twice");
  assert.ok(output.some((line) => /Stepping down from the fast to the medium transfer size/.test(line)));
  assert.equal(result.details.transfer.profile, "medium");
  assert.deepEqual(hardware.forbidden, []);
  assert.deepEqual(hardware.writes, []);
});

test("it steps down again, to the smallest size, and then gives up with the agent idle and nothing changed", async () => {
  const hardware = agent({ disk: huge(), glitch: { atRead: [3, 4, 5], afterBytes: 100 * 1024 } });
  const operation = await execute(hardware, { action: "dump", target: "huge" });
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && /failed even at the smallest transfer size \(safe\)/.test(error.message) && /nothing was changed/.test(error.message));
  assert.equal(hardware.glitches, 3);
  assert.equal(operation.output.filter((line) => /Stepping down/.test(line)).length, 2, "fast to medium, medium to safe");
  assert.deepEqual(hardware.writes, []);
  assert.deepEqual(hardware.forbidden, []);
});

test("a stalled read (the agent goes silent) is not guessed at: no retry, and the session is marked out of step", async () => {
  const hardware = agent({ disk: huge(), readFault: { stallAfterBytes: 2 * MIB } });
  const operation = await execute(hardware, { action: "dump", target: "huge" });
  await assert.rejects(operation.promise, (error) => error instanceof EdlError && error.kind === "timeout");
  assert.equal(operation.output.filter((line) => /Stepping down/.test(line)).length, 0);
  assert.equal(hardware.reads.filter((read) => read.length > 64 * SECTOR && read.part === 8).length, 1, "the read was not repeated");
});

test("a write that fails is never repeated: it stays possibly modified, with no step down", async () => {
  const previous = mtkTimeouts.writeAck;
  mtkTimeouts.writeAck = 60;
  try {
    const hardware = agent({ writeFault: { ackSilent: true } });
    const image = imageOf(64 * SECTOR);
    const operation = await execute(hardware, { action: "flash", target: "boot_a", fileId: "image", sha256: sha256(image) }, { input: new Blob([image]) });
    await assert.rejects(operation.promise, (error) => error instanceof EdlError && /POSSIBLY MODIFIED/.test(error.message));
    assert.equal(hardware.writes.length, 1, "the block was sent once and never replayed");
    assert.equal(operation.output.filter((line) => /Stepping down/.test(line)).length, 0);
  } finally {
    mtkTimeouts.writeAck = previous;
  }
});

// ---- progress --------------------------------------------------------------------------------------------------------------

test("progress carries the live rate and the time left, measured over the same phase", () => {
  let clock = 0;
  const events = [];
  const report = withThroughput((event) => events.push(event), () => clock);
  const total = 100 * MIB;
  for (const [seconds, megabytes] of [[0, 0], [0.5, 5], [2, 20], [4, 40]]) {
    clock = seconds * 1000;
    report({ phase: "read", completed: megabytes * MIB, total, message: "Reading system_a" });
  }
  assert.equal(events[0].bytesPerSecond, undefined, "no rate in the first second: it would only flicker");
  assert.equal(events[1].bytesPerSecond, undefined);
  assert.equal(events[2].bytesPerSecond, 10 * MIB, "20 MiB in 2 s");
  const last = events[3];
  assert.equal(last.bytesPerSecond, 10 * MIB);
  assert.equal(last.etaSeconds, 6, "60 MiB left at 10 MiB/s");
  assert.match(last.message, /^Reading system_a \(10\.5 MB\/s, about 6 s left\)$/);
  assert.equal(formatEta(100), "2 min");
  assert.equal(formatEta(7500), "2 h 5 min");

  clock = 5000;
  report({ phase: "write", completed: 0, total, message: "Writing" });
  assert.equal(events.at(-1).bytesPerSecond, undefined, "a new phase starts its own measurement");
  report({ phase: "agent", completed: 10, total: 100, message: "tiny" });
  assert.equal(events.at(-1).message, "tiny", "small transfers carry no rate");
});

test("a dump on a link with a measurable speed reports MB/s and a time left while it runs", async () => {
  const hardware = agent({ disk: huge(), readDelayMs: 90 });
  const progress = [];
  await dumpHuge(hardware, { onProgress: (event) => progress.push(event) });
  const rated = progress.filter((event) => event.bytesPerSecond !== undefined);
  assert.ok(rated.length > 0, "at least one progress event carried a rate");
  assert.ok(rated.every((event) => event.bytesPerSecond > 0 && event.etaSeconds >= 0 && /MB\/s/.test(event.message)));
  assert.ok(rated.some((event) => /about .* left/.test(event.message)), "and a time left while the transfer is not finished");
});
