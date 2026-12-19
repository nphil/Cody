import { buildDisk, edlContext, fillSectors, patchGptHeader, sha256 } from "./edl.test-helper.mjs";

export { buildDisk, edlContext as mtkContext, patchGptHeader, sha256 };
export const SECTOR = 512;
const PACKET = 512;
const MAGIC = 0xfeeeeeef;

const gone = () => new DOMException("The device was disconnected.", "NotFoundError");
const aborted = () => Object.assign(new Error("The device read was cancelled."), { name: "AbortError" });

/** The XFLASH command words the emulator knows. Anything else the host sends lands in `forbidden`. */
const CMD = {
  sync: 0x434e5953,
  deviceControl: 0x010009,
  readData: 0x010005,
  writeData: 0x010004,
  shutdown: 0x010007,
  bootTo: 0x010008,
  initExtRam: 0x01000a,
  setupEnvironment: 0x010100,
  setupHwInitParams: 0x010101,
  switchUsbSpeed: 0x01000b,
};
const CTRL = {
  setChecksumLevel: 0x020003,
  setResetKey: 0x020004,
  getEmmcInfo: 0x040001,
  getExpireData: 0x040006,
  getPacketLength: 0x040007,
  getConnectionAgent: 0x04000a,
  getChipId: 0x04000d,
  getUsbSpeed: 0x04000b,
  getHrid: 0x040014,
  slaEnabledStatus: 0x040016,
  optionalDownloadAction: 0x080005,
};
const CMD_NAME = Object.fromEntries(Object.entries(CMD).map(([name, code]) => [code, name]));
const CTRL_NAME = Object.fromEntries(Object.entries(CTRL).map(([name, code]) => [code, name]));

const be32 = (value) => { const out = Buffer.alloc(4); out.writeUInt32BE(value >>> 0); return out; };
const be16 = (value) => { const out = Buffer.alloc(2); out.writeUInt16BE(value & 0xffff); return out; };
const le32 = (value) => { const out = Buffer.alloc(4); out.writeUInt32LE(value >>> 0); return out; };

/** Synthetic all-in-one download-agent package: the public layout, with made-up agent bytes (never a real agent). */
export function daPackage({ chips = [{ hwCode: 0x6768, hwVersion: 0xca00, swVersion: 0 }], stage1 = 4096, stage2 = 8192, stage2Signature = 16, label = "MTK_AllInOne_DA_v3.test", old = false, seed = 1 } = {}) {
  const stride = old ? 0xd8 : 0xdc;
  const fill = (size, tag) => { const out = Buffer.alloc(size); for (let index = 0; index < size; index += 1) out[index] = (index * 7 + tag + (index >> 5)) & 0xff; return out; };
  const regionsData = chips.map((chip, index) => ({ zero: fill(32, seed + index * 9), one: fill(stage1, seed + index * 9 + 1), two: fill(stage2, seed + index * 9 + 2) }));
  const tableEnd = 0x6c + chips.length * stride;
  const header = Buffer.alloc(tableEnd);
  header.write(label, 0, "latin1");
  header.writeUInt32LE(chips.length, 0x68);
  const bodies = [];
  let offset = tableEnd;
  chips.forEach((chip, index) => {
    const base = 0x6c + index * stride;
    header.writeUInt16LE(0xdada, base);
    header.writeUInt16LE(chip.hwCode, base + 2);
    header.writeUInt16LE(chip.hwSubCode ?? 0x8a00, base + 4);
    header.writeUInt16LE(chip.hwVersion, base + 6);
    let at = base + 8;
    if (!old) { header.writeUInt16LE(chip.swVersion ?? 0, at); at += 4; }
    header.writeUInt16LE(chip.regions ?? 5, at + 6);
    at += 8;
    const parts = [regionsData[index].zero, regionsData[index].one, regionsData[index].two];
    const signatures = [0, 0, stage2Signature];
    const loads = [0x100000, 0x200000 + index * 0x1000, 0x40000000 + index * 0x1000];
    for (let region = 0; region < (chip.regions ?? 5); region += 1) {
      const data = parts[region] ?? parts[0];
      const where = at + region * 20;
      header.writeUInt32LE(region < 3 ? offset : 0, where);
      header.writeUInt32LE(region < 3 ? data.length : 0, where + 4);
      header.writeUInt32LE(loads[region] ?? 0, where + 8);
      header.writeUInt32LE(0, where + 12);
      header.writeUInt32LE(region < 3 ? signatures[region] : 0, where + 16);
      if (region < 3) { bodies.push(data); offset += data.length; }
    }
  });
  const file = Buffer.concat([header, ...bodies.filter(Boolean)]);
  const entries = chips.map((chip, index) => ({
    hwCode: chip.hwCode,
    stage1: regionsData[index].one,
    stage2: regionsData[index].two,
    stage1Address: 0x200000 + index * 0x1000,
    stage2Address: 0x40000000 + index * 0x1000,
    stage2Program: regionsData[index].two.subarray(0, regionsData[index].two.length - stage2Signature),
  }));
  return { file, entries };
}

/** Synthetic preloader image whose tail carries a memory-settings block in the layout Cody looks for. */
export function preloaderImage({ settingsBytes = 300, signature = 32, prefix = 0x200, seed = 4 } = {}) {
  const settings = Buffer.alloc(settingsBytes);
  settings.write("MTK_BLOADER_INFO_v", 0, "latin1");
  for (let index = 18; index < settingsBytes; index += 1) settings[index] = (index * 5 + seed) & 0xff;
  const body = Buffer.concat([Buffer.alloc(0x38 - 0x00), Buffer.alloc(prefix, 0x11), settings, le32(settingsBytes)]);
  const lead = Buffer.from([0x4d, 0x4d, 0x4d, 0x01, 0x38, 0x00, 0x00, 0x00]);
  lead.copy(body, 0);
  body.writeUInt32LE(body.length + signature, 0x20);
  body.writeUInt32LE(signature, 0x2c);
  return { file: Buffer.concat([Buffer.alloc(64, 0x77), body, Buffer.alloc(signature, 0x99)]), settings };
}

/**
 * A MediaTek MT6768 at the bulk-transfer boundary: the boot ROM or preloader's one-byte handshake and command set, the
 * first-stage download agent's start, and the second stage's XFLASH command loop over a real byte image of an eMMC user
 * area (plus boot1 / boot2). Cody's real MediaTek layer talks to it, so what is on the wire is observable.
 *
 * The device-to-host side is packet accurate in the way `fakeEdlDevice` is (512-byte packets; a request ends on a short
 * or zero-length packet). A command Cody never sends (a format, an eFuse or OTP access, a memory write other than the
 * watchdog register, a write to a boot area) is recorded in `forbidden` AND carried out where it can be, so a host that ever
 * sent one could not hide it.
 *
 * This is an emulator written from the same public wire description Cody's code follows. Passing against it proves the code
 * is consistent with that description and its own safety rules; it says nothing about a real unit.
 */
export function fakeMtkDevice(options = {}) {
  const {
    /** "brom" or "preloader" (waiting for the handshake), "agent" (a second-stage agent already running), or "silent". */
    mode: initialMode = "preloader",
    hwCode = 0x0707,
    hwSubCode = 0x8a00,
    hwVersion = 0xca00,
    swVersion = 0,
    targetConfig = 0,
    meId = Buffer.from("00112233445566778899aabbccddeeff", "hex"),
    socId = Buffer.alloc(32, 0x5a),
    withIds = true,
    blVersion = 0x05,
    agentStartDelayMs = 0,
    /**
     * Whether a boot stage already past the handshake answers a fresh 0xA0 and starts over. A real MT6768 preloader does not
     * (once per power-on, seen on the Skylight Calendar 2): the default. Tests of a fresh handshake never need it.
     */
    rehandshake = false,
    /** What the boot ROM answers to a download-agent announcement: 0 = ok; 0x1d0d = wants a vendor-signed agent. */
    daAnnounceStatus = 0,
    /** The final verdict on an uploaded agent. */
    daVerdict = 0,
    daChecksumDelta = 0,
    /** What GET_CONNECTION_AGENT reports; defaults to the mode the agent was started from. */
    connectionAgent = undefined,
    sla = false,
    /** Command codes of DEVICE_CONTROL queries the agent refuses (status 0xC0020004-style). */
    refuseControl = [],
    expireStatus = 0,
    disk = buildDisk({ sectors: 4096, partitions: [{ name: "boot_a", sectors: 64 }, { name: "boot_b", sectors: 64 }, { name: "system_a", sectors: 256 }, { name: "userdata", sectors: 512 }] }).disk,
    boot1Bytes = 128 * 1024,
    boot2Bytes = 128 * 1024,
    rpmbBytes = 128 * 1024,
    cid = Buffer.from("90014a68424734613200a1b2c3d40011", "hex"),
    readPacket = 1024 * 1024,
    writePacket = 1024 * 1024,
    zlp = true,
    /** Read behaviour: { rejectAt (1-based read command number), rejectCode, leaveAfterBytes, endEarlyAfterBytes, flip: { atRead, offset }, stallAfterBytes }. */
    readFault = undefined,
    /** Write behaviour: { rejectAt, rejectCode, ignore, corrupt: { atWrite, offset }, dieAfterSectors, closingSilent, ackSilent (the data is kept but its acknowledgement never comes) }. */
    writeFault = undefined,
    shutdownLeaves = true,
    /** The agent waits this long before each data packet of a read: a link with a measurable speed. */
    readDelayMs = 0,
    /** The USB speed the agent reports until it is told to switch: "full" or "high". */
    usbSpeed: initialSpeed = "high",
    /** The agent refuses the speed switch with this status. */
    speedSwitchRejectCode = undefined,
    /** Called when the agent has accepted the speed switch, with the word it was sent. The test decides whether and how the device comes back. */
    onSpeedSwitch = () => {},
    /**
     * A transient fault on the host's side of the wire: { atRead (the 1-based number of a read command, or a list of them), afterBytes }.
     * In each listed read command the transport read that carries the data past `afterBytes` fails once with a NetworkError
     * (those bytes are lost) while the agent carries on.
     */
    glitch = undefined,
    /** Called with the 1-based number of each WRITE_DATA command the agent accepts, before it is carried out. */
    onWrite = () => {},
    onShutdown = () => {},
  } = options;

  const store = Buffer.from(disk);
  const boot1 = fillSectors(Buffer.alloc(boot1Bytes), 0, 31);
  const boot2 = fillSectors(Buffer.alloc(boot2Bytes), 0, 37);
  const waiters = new Set();
  const transfers = [];
  const commands = [];
  const forbidden = [];
  const writes = [];
  const reads = [];
  const watchdogWrites = [];
  const log = [];
  const ignored = [];
  const bromBytes = [];
  let pendingIn;
  let inbox = Buffer.alloc(0);
  let pendingTake;
  let onBus = true;
  // One object per stay on the bus, like Chrome's USBDevice: the same across operations until the device leaves.
  let busConnection = {};
  let mode = initialMode;
  let requestedLength = 0;
  let zlps = 0;
  let loaded = {};
  let stage = initialMode === "agent" ? 2 : 0;
  let shutdowns = 0;
  let readsDone = 0;
  let writesDone = 0;
  let sectorsWritten = 0;
  let desyncs = 0;
  let bytesReceived = 0;
  let speed = initialSpeed;
  let glitched = 0;
  let glitchBytes = 0;
  let glitchedRead = 0;
  const glitchedReads = new Set();
  const speedSwitches = [];
  const traffic = { inRequests: 0, outTransfers: 0 };
  let startedFrom = initialMode === "brom" ? "brom" : "preloader";

  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  const push = (bytes, { shortPacket = zlp } = {}) => {
    transfers.push({ bytes: Buffer.from(bytes), position: 0, zlp: shortPacket });
    wake();
  };
  const header = (length) => { const out = Buffer.alloc(12); out.writeUInt32LE(MAGIC, 0); out.writeUInt32LE(1, 4); out.writeUInt32LE(length, 8); return out; };
  const sendPacket = (body) => { push(header(body.length)); push(body); };
  const sendStatus = (code = 0) => sendPacket(le32(code));

  const takeTransfer = (length, partial) => {
    for (;;) {
      const head = transfers[0];
      if (!head) return { done: false };
      const space = length - partial.total;
      if (space <= 0) return { done: true };
      const remaining = head.bytes.length - head.position;
      if (remaining === 0) { transfers.shift(); return { done: true }; }
      const fullPackets = Math.floor(remaining / PACKET);
      if (fullPackets > 0) {
        const spacePackets = Math.floor(space / PACKET);
        if (spacePackets === 0) {
          if (partial.total === 0) throw Object.assign(new Error("babble: a full packet to a request smaller than a packet"), { status: "babble" });
          return { done: true };
        }
        const take = Math.min(fullPackets, spacePackets) * PACKET;
        partial.parts.push(head.bytes.subarray(head.position, head.position + take));
        head.position += take;
        partial.total += take;
        if (head.position === head.bytes.length && !head.zlp) transfers.shift();
        continue;
      }
      if (space < remaining) throw Object.assign(new Error("babble: a short packet does not fit the request"), { status: "babble" });
      partial.parts.push(head.bytes.subarray(head.position));
      partial.total += remaining;
      transfers.shift();
      return { done: true };
    }
  };

  const waitFor = (ready, timeoutMs, signal, { background = false } = {}) => new Promise((resolve, reject) => {
    let timer;
    const settle = (outcome) => { clearTimeout(timer); waiters.delete(check); signal?.removeEventListener("abort", onAbort); outcome(); };
    const check = () => { if (ready()) settle(() => resolve(true)); };
    const onAbort = () => settle(() => reject(aborted()));
    if (signal?.aborted) return onAbort();
    waiters.add(check);
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => settle(() => resolve(false)), timeoutMs);
    if (background) timer.unref();
    return check();
  });

  const bulkIn = async (length, signal) => {
    const partial = { parts: [], total: 0 };
    for (;;) {
      if (!onBus) throw gone();
      if (signal?.aborted) throw aborted();
      const result = takeTransfer(length, partial);
      if (result.done) return Buffer.concat(partial.parts);
      await waitFor(() => transfers.length > 0 || !onBus, 60_000, signal, { background: true });
    }
  };

  const leave = () => {
    onBus = false;
    busConnection = {};
    mode = "gone";
    if (pendingTake) { pendingTake.reject(gone()); pendingTake = undefined; }
    wake();
  };

  // ---- the device's own script: a coroutine reading the host's bytes ----------------------------------------------

  const pump = () => {
    if (pendingTake && inbox.length >= pendingTake.n) {
      const { n, resolve } = pendingTake;
      pendingTake = undefined;
      const out = Buffer.from(inbox.subarray(0, n));
      inbox = inbox.subarray(n);
      resolve(out);
    }
  };
  const take = (n) => new Promise((resolve, reject) => {
    if (!onBus) return reject(gone());
    pendingTake = { n, resolve, reject };
    pump();
  });
  const takePacket = async () => {
    const head = await take(12);
    const magic = head.readUInt32LE(0);
    const length = head.readUInt32LE(8);
    if (magic !== MAGIC) { forbidden.push(`bad packet magic 0x${magic.toString(16)}`); return Buffer.alloc(0); }
    return length === 0 ? Buffer.alloc(0) : take(length);
  };

  const bromReply = (...parts) => { for (const part of parts) push(part); };
  const echo = (byte) => push(Buffer.from([byte]));

  const bromLoop = async (primed = false) => {
    // The handshake: 0xA0 (repeated until answered), then 0x0A, 0x50, 0x05. Anything else before it is ignored. Once past
    // it, 0xA0 is an unknown command (ignored, no 0x5F) unless `rehandshake` is set.
    const expected = [0x0a, 0x50, 0x05];
    let seenFirst = primed;
    let next = 0;
    while (next < expected.length) {
      const byte = (await take(1))[0];
      if (mode === "silent") continue;
      if (byte === 0xa0) { seenFirst = true; next = 0; push(Buffer.from([0x5f])); continue; }
      if (seenFirst && byte === expected[next]) { push(Buffer.from([~byte & 0xff])); next += 1; continue; }
      ignored.push(byte);
    }
    log.push("handshake done");
    for (;;) {
      const command = (await take(1))[0];
      bromBytes.push(command);
      if (command === 0xa0) {
        if (rehandshake) { push(Buffer.from([0x5f])); return bromLoop(true); }
        ignored.push(command);
        continue;
      }
      if (command === 0xfe) { if (mode === "brom") echo(0xfe); else push(Buffer.from([blVersion])); continue; }
      if (command === 0xfd) { echo(0xfd); bromReply(Buffer.concat([be16(hwCode), be16(0)])); continue; }
      if (command === 0xfc) { echo(0xfc); bromReply(Buffer.concat([be16(hwSubCode), be16(hwVersion), be16(swVersion), be16(0)])); continue; }
      if (command === 0xd8) { echo(0xd8); bromReply(Buffer.concat([be32(targetConfig), be16(0)])); continue; }
      if (command === 0xe1 || command === 0xe7) {
        echo(command);
        const value = command === 0xe1 ? meId : socId;
        if (!withIds) { bromReply(be32(value.length), value, Buffer.from([0x01, 0x00])); continue; }
        bromReply(be32(value.length), value, Buffer.from([0x00, 0x00]));
        continue;
      }
      if (command === 0xd4) {
        echo(0xd4);
        const address = (await take(4)).readUInt32BE(0); push(be32(address));
        const count = (await take(4)).readUInt32BE(0); push(be32(count));
        push(be16(0));
        for (let index = 0; index < count; index += 1) {
          const value = (await take(4)).readUInt32BE(0);
          watchdogWrites.push({ address, value });
          push(be32(value));
        }
        push(be16(0));
        continue;
      }
      if (command === 0xd7) {
        echo(0xd7);
        const address = (await take(4)).readUInt32BE(0); push(be32(address));
        const length = (await take(4)).readUInt32BE(0); push(be32(length));
        const signature = (await take(4)).readUInt32BE(0); push(be32(signature));
        push(be16(daAnnounceStatus));
        if (daAnnounceStatus !== 0) continue;
        const data = await take(length);
        let sum = 0;
        for (let index = 0; index + 1 < data.length; index += 2) sum ^= data[index] | (data[index + 1] << 8);
        if (data.length % 2) sum ^= data[data.length - 1];
        loaded.stage1 = { address, signature, data };
        push(be16((sum + daChecksumDelta) & 0xffff));
        push(be16(daVerdict));
        continue;
      }
      if (command === 0xd5) {
        echo(0xd5);
        const address = (await take(4)).readUInt32BE(0); push(be32(address));
        push(be16(0));
        loaded.jump = address;
        if (agentStartDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, agentStartDelayMs));
        startedFrom = mode === "brom" ? "brom" : "preloader";
        push(Buffer.from([0xc0]));
        stage = 1;
        mode = "agent";
        return;
      }
      ignored.push(command);
    }
  };

  // ---- the download agent ---------------------------------------------------------------------------------------

  const emmcInfo = () => {
    const out = Buffer.alloc(96);
    out.writeUInt32LE(1, 0);
    out.writeUInt32LE(SECTOR, 4);
    out.writeBigUInt64LE(BigInt(boot1Bytes), 8);
    out.writeBigUInt64LE(BigInt(boot2Bytes), 16);
    out.writeBigUInt64LE(BigInt(rpmbBytes), 24);
    out.writeBigUInt64LE(BigInt(store.length), 8 + 7 * 8);
    cid.copy(out, 72);
    return out;
  };
  const chipId = () => { const out = Buffer.alloc(8); out.writeUInt16LE(hwCode, 0); out.writeUInt16LE(hwSubCode, 2); out.writeUInt16LE(hwVersion, 4); out.writeUInt16LE(swVersion, 6); return out; };
  const answers = {
    [CTRL.getEmmcInfo]: emmcInfo,
    [CTRL.getChipId]: chipId,
    [CTRL.getUsbSpeed]: () => Buffer.from(speed === "full" ? "full-speed" : "high-speed"),
    [CTRL.getExpireData]: () => Buffer.alloc(4),
    [CTRL.getPacketLength]: () => Buffer.concat([le32(writePacket), le32(readPacket)]),
    [CTRL.getConnectionAgent]: () => Buffer.from(connectionAgent ?? startedFrom, "latin1"),
    [CTRL.getHrid]: () => Buffer.from("00112233445566778899aabbccddeeff", "hex"),
    [CTRL.slaEnabledStatus]: () => le32(sla ? 1 : 0),
    [CTRL.optionalDownloadAction]: () => Buffer.alloc(4),
  };

  const partBuffer = (part) => (part === 8 ? store : part === 1 ? boot1 : part === 2 ? boot2 : undefined);
  const transferParams = (body) => ({ storage: body.readUInt32LE(0), part: body.readUInt32LE(4), address: Number(body.readBigUInt64LE(8)), length: Number(body.readBigUInt64LE(16)) });

  const handleRead = async () => {
    sendStatus(0);
    const params = transferParams(await takePacket());
    sendStatus(0);
    sendStatus(0);
    readsDone += 1;
    reads.push(params);
    if (stage < 2) { forbidden.push("read before the second stage"); return; }
    const target = partBuffer(params.part);
    if (!target) { forbidden.push(`read of partition ${params.part}`); }
    if (readFault?.rejectAt === readsDone) { sendPacket(le32(readFault.rejectCode ?? 0xc0010005)); return; }
    let sent = 0;
    while (sent < params.length) {
      const length = Math.min(readPacket, params.length - sent);
      let chunk = Buffer.from(target ? target.subarray(params.address + sent, params.address + sent + length) : Buffer.alloc(length));
      if (readFault?.flip?.atRead === readsDone && readFault.flip.offset >= sent && readFault.flip.offset < sent + length) chunk[readFault.flip.offset - sent] ^= 0xff;
      if (readFault?.atRead === undefined || readFault.atRead === readsDone) {
        if (readFault?.leaveAfterBytes !== undefined && sent + length > readFault.leaveAfterBytes) {
          push(header(length));
          push(chunk.subarray(0, Math.max(0, readFault.leaveAfterBytes - sent)));
          leave();
          return;
        }
        if (readFault?.endEarlyAfterBytes !== undefined && sent >= readFault.endEarlyAfterBytes) { sendPacket(le32(0)); return; }
        if (readFault?.stallAfterBytes !== undefined && sent >= readFault.stallAfterBytes) { desyncs += 1; await new Promise(() => {}); }
      }
      if (readDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, readDelayMs));
      push(header(length));
      push(chunk);
      sent += length;
      await takePacket();
    }
    sendStatus(0);
  };

  const handleWrite = async () => {
    sendStatus(0);
    const params = transferParams(await takePacket());
    writesDone += 1;
    const number = writesDone;
    const entry = { ...params, number, bytes: 0 };
    writes.push(entry);
    onWrite(number);
    if (stage < 2) { forbidden.push("write before the second stage"); }
    if (params.part !== 8) forbidden.push(`write to partition ${params.part}`);
    if (writeFault?.rejectAt === number) { sendStatus(writeFault.rejectCode ?? 0xc0010004); return; }
    sendStatus(0);
    const target = partBuffer(params.part);
    let received = 0;
    while (received < params.length) {
      await takePacket();
      const sumPacket = await takePacket();
      const data = await takePacket();
      void sumPacket;
      if (target && !writeFault?.ignore) {
        const copy = Buffer.from(data);
        if (writeFault?.corrupt?.atWrite === number && copy.length > writeFault.corrupt.offset) copy[writeFault.corrupt.offset] ^= 0xff;
        const room = Math.max(0, Math.min(copy.length, target.length - (params.address + received)));
        if (writeFault?.dieAfterSectors !== undefined && sectorsWritten + room / SECTOR > writeFault.dieAfterSectors) {
          const keep = Math.max(0, (writeFault.dieAfterSectors - sectorsWritten) * SECTOR);
          copy.copy(target, params.address + received, 0, keep);
          leave();
          return;
        }
        copy.copy(target, params.address + received, 0, room);
      }
      sectorsWritten += data.length / SECTOR;
      received += data.length;
      entry.bytes = received;
      if (writeFault?.ackSilent) return;
      sendStatus(0);
    }
    sendStatus(0);
  };

  const handleControl = async () => {
    sendStatus(0);
    const code = (await takePacket()).readUInt32LE(0);
    commands.push(`ctrl:${CTRL_NAME[code] ?? `0x${code.toString(16)}`}`);
    if (!CTRL_NAME[code]) { forbidden.push(`device control 0x${code.toString(16)}`); sendStatus(0xc0020004); return; }
    if (refuseControl.includes(code) || (code === CTRL.getExpireData && expireStatus !== 0)) { sendStatus(code === CTRL.getExpireData ? expireStatus : 0xc0020004); return; }
    sendStatus(0);
    if (code === CTRL.setChecksumLevel || code === CTRL.setResetKey) {
      const value = await takePacket();
      loaded[code === CTRL.setResetKey ? "resetKey" : "checksumLevel"] = value.readUInt32LE(0);
      sendStatus(0);
      return;
    }
    const answer = answers[code]();
    if (code === CTRL.optionalDownloadAction && writeFault?.closingSilent) return;
    sendPacket(answer);
    sendStatus(0);
  };

  const agentLoop = async () => {
    for (;;) {
      const body = await takePacket();
      if (body.length < 4) { forbidden.push("short command packet"); continue; }
      const command = body.readUInt32LE(0);
      const name = CMD_NAME[command];
      if (name) commands.push(`da:${name}`);
      if (command === CMD.sync) continue;
      if (command === CMD.setupEnvironment) {
        loaded.environment = await takePacket();
        sendStatus(0);
        continue;
      }
      if (command === CMD.setupHwInitParams) {
        await takePacket();
        sendStatus(0);
        sendPacket(le32(CMD.sync));
        continue;
      }
      if (command === CMD.deviceControl) { await handleControl(); continue; }
      if (command === CMD.switchUsbSpeed) {
        if (speedSwitchRejectCode !== undefined) { sendStatus(speedSwitchRejectCode); continue; }
        sendStatus(0);
        const word = (await takePacket()).readUInt32LE(0);
        speedSwitches.push(word);
        speed = "high";
        sendStatus(0);
        onSpeedSwitch(word);
        continue;
      }
      if (command === CMD.initExtRam) {
        sendStatus(0);
        await takePacket();
        loaded.dram = await takePacket();
        sendStatus(0);
        continue;
      }
      if (command === CMD.bootTo) {
        sendStatus(0);
        const params = await takePacket();
        const head = await take(12);
        const data = await take(head.readUInt32LE(8));
        loaded.stage2 = { address: Number(params.readBigUInt64LE(0)), length: Number(params.readBigUInt64LE(8)), data };
        sendStatus(0);
        sendStatus(0);
        stage = 2;
        continue;
      }
      if (command === CMD.readData) { await handleRead(); continue; }
      if (command === CMD.writeData) { await handleWrite(); continue; }
      if (command === CMD.shutdown) {
        sendStatus(0);
        await takePacket();
        shutdowns += 1;
        onShutdown();
        if (shutdownLeaves) { leave(); return; }
        sendStatus(0);
        continue;
      }
      forbidden.push(`command 0x${command.toString(16)}`);
      sendStatus(0xc0010004);
    }
  };

  const script = async () => {
    try {
      if (mode === "brom" || mode === "preloader" || mode === "silent") {
        await bromLoop();
      }
      if (mode === "agent") await agentLoop();
    } catch (error) {
      if (onBus && !(error instanceof DOMException)) log.push(`device script error: ${error.message}`);
    }
  };

  const receive = (bytes) => {
    if (bytes.length === 0) { zlps += 1; return; }
    traffic.outTransfers += 1;
    bytesReceived += bytes.length;
    inbox = Buffer.concat([inbox, Buffer.from(bytes)]);
    pump();
  };

  // A pre-running agent (mode "agent") has finished both stages already.
  if (initialMode === "agent") { stage = 2; startedFrom = "preloader"; }
  void script();

  let completed;
  let failure;
  const startNativeRead = () => {
    const controller = new AbortController();
    pendingIn = { controller };
    traffic.inRequests += 1;
    bulkIn(requestedLength, controller.signal).then(
      (value) => { if (pendingIn?.controller === controller) { pendingIn = undefined; completed = value; wake(); } },
      (error) => { if (pendingIn?.controller === controller) { pendingIn = undefined; failure = error; wake(); } },
    );
  };

  const transport = {
    kind: "usb",
    async read(length, timeoutMs, signal) {
      if (!onBus) throw gone();
      if (signal?.aborted) throw aborted();
      requestedLength = Math.max(requestedLength, length);
      if (failure) { const error = failure; failure = undefined; throw error; }
      if (completed === undefined && !pendingIn) startNativeRead();
      try {
        await waitFor(() => completed !== undefined || failure !== undefined, timeoutMs, signal);
      } catch (error) {
        pendingIn?.controller.abort();
        pendingIn = undefined;
        completed = undefined;
        throw error;
      }
      if (failure) { const error = failure; failure = undefined; throw error; }
      if (completed === undefined) return null;
      const value = completed;
      completed = undefined;
      if (glitch && readsDone > 0 && [glitch.atRead].flat().includes(readsDone) && !glitchedReads.has(readsDone)) {
        if (glitchedRead !== readsDone) { glitchedRead = readsDone; glitchBytes = 0; }
        glitchBytes += value.length;
        if (glitchBytes > glitch.afterBytes) { glitched += 1; glitchedReads.add(readsDone); throw new DOMException("The transfer failed.", "NetworkError"); }
      }
      return Uint8Array.from(value);
    },
    async write(bytes, signal) {
      if (!onBus) throw gone();
      if (signal?.aborted) throw aborted();
      receive(bytes);
    },
    connected: () => onBus,
    get connection() { return busConnection; },
  };

  return {
    transport,
    bulkIn,
    bulkOut: async (bytes) => { if (!onBus) throw gone(); receive(bytes); },
    leave,
    commands,
    /** Every boot-ROM / preloader command byte the host sent after the handshake, in order. */
    bromBytes,
    /** Bytes the boot stage did not understand and ignored (a probe's header, for one). */
    ignored,
    /** Commands Cody must never send (format, eFuse/OTP, boot-area writes, other memory writes, ...) that arrived; there must be none. */
    forbidden,
    /** Every WRITE_DATA the agent accepted, in order: { part, address, length, bytes }. */
    writes,
    reads,
    watchdogWrites,
    log,
    get disk() { return store; },
    boot1,
    boot2,
    get loaded() { return loaded; },
    get stage() { return stage; },
    get mode() { return mode; },
    get onBus() { return onBus; },
    get shutdowns() { return shutdowns; },
    get zeroLengthPackets() { return zlps; },
    get sectorsWritten() { return sectorsWritten; },
    get bytesReceived() { return bytesReceived; },
    get usbSpeed() { return speed; },
    /** The words the agent was sent after SWITCH_USB_SPEED. */
    speedSwitches,
    get glitches() { return glitched; },
    /** USB requests the host made: bulk IN requests started, bulk OUT transfers received, and the largest IN request length asked for. */
    get traffic() { return { ...traffic, largestInRequest: requestedLength, readCommands: readsDone, writeCommands: writesDone }; },
    get pendingTransfers() { return transfers.length; },
    meId: meId.toString("hex"),
    cid: cid.toString("hex"),
    sector: SECTOR,
  };
}
