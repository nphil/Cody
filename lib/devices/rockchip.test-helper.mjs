import { createHash } from "node:crypto";
import { buildDisk, edlContext, patchGptHeader, sha256 } from "./edl.test-helper.mjs";

export { buildDisk, edlContext as rockchipContext, patchGptHeader, sha256 };
export const SECTOR = 512;

const gone = () => new DOMException("The device was disconnected.", "NotFoundError");
const aborted = () => Object.assign(new Error("The device read was cancelled."), { name: "AbortError" });

/** The opcodes the emulator knows. Anything else the host sends lands in `forbidden`. */
const OP = { testUnitReady: 0x00, readFlashId: 0x01, readLba: 0x14, writeLba: 0x15, readFlashInfo: 0x1a, readChipInfo: 0x1b, readUniqueId: 0x24, readCapability: 0xaa, reset: 0xff };

// ---- independent reference implementations (the tests do not trust the library's own) --------------------------------------

/** RC4, written out separately from the library's. */
export function referenceRc4(key, data) {
  const s = Array.from({ length: 256 }, (_, index) => index);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  let a = 0;
  let b = 0;
  for (let n = 0; n < data.length; n++) {
    a = (a + 1) & 0xff;
    b = (b + s[a]) & 0xff;
    [s[a], s[b]] = [s[b], s[a]];
    out[n] = data[n] ^ s[(s[a] + s[b]) & 0xff];
  }
  return out;
}

/** Bitwise CRC-16, polynomial 0x1021, start 0xFFFF. */
export function referenceCrc16(data) {
  let crc = 0xffff;
  for (const byte of data) {
    for (let bit = 7; bit >= 0; bit--) {
      const top = (crc >> 15) & 1;
      crc = (crc << 1) & 0xffff;
      if (top ^ ((byte >> bit) & 1)) crc ^= 0x1021;
    }
  }
  return crc;
}

/** Bitwise CRC-32, polynomial 0x04C11DB7, most significant bit first, start 0, no final inversion. */
export function referenceCrc32(data) {
  let crc = 0;
  for (const byte of data) {
    for (let bit = 7; bit >= 0; bit--) {
      const top = (crc >>> 31) & 1;
      crc = (crc << 1) >>> 0;
      // Rockchip's boot_merger polynomial (verified on a real RK3576 loader file), not the IEEE 0x04c11db7.
      if (top ^ ((byte >> bit) & 1)) crc = (crc ^ 0x04c10db7) >>> 0;
    }
  }
  return crc >>> 0;
}

export const BOOT_KEY = Buffer.from([124, 78, 3, 4, 85, 5, 9, 7, 45, 44, 123, 56, 23, 13, 23, 17]);

/**
 * A synthetic loader file in the public RKBOOT layout, with made-up stage bytes (never a real loader): one 0x471 entry, one
 * 0x472 entry and one flash-loader entry.
 */
export function loaderFile({ chip = "3576", tag = "BOOT", ddr = 1500, usbplug = 5000, flash = 700, rc4Flag = 0, delay = 0, seed = 3, damage = undefined } = {}) {
  const stage = (bytes, salt) => Buffer.from(Array.from({ length: bytes }, (_, index) => (index * 5 + salt + seed) & 0xff));
  const entries = [
    { table: 0, name: "rk3576_ddr.bin", data: stage(ddr, 1) },
    { table: 1, name: "rk3576_usbplug.bin", data: stage(usbplug, 2) },
    { table: 2, name: "rk3576_flash.bin", data: stage(flash, 3) },
  ];
  const header = 0x66;
  const tableAt = [header, header + 57, header + 114];
  let dataAt = header + 3 * 57;
  const placed = entries.map((entry) => { const at = dataAt; dataAt += entry.data.length; return { ...entry, at }; });
  const out = Buffer.alloc(dataAt + 4);
  out.write(tag === "LDR " ? "LDR " : "BOOT", 0, "latin1");
  out.writeUInt16LE(header, 4);
  out.writeUInt32LE(0x0102, 6);
  out.writeUInt32LE(0x0001, 10);
  out.writeUInt16LE(2026, 14);
  out.set([12, 24, 10, 30, 5], 16);
  // Stored as boot_merger stores it: the four digits as a little-endian word ("3576" is the bytes "6753").
  out.write([...chip].reverse().join(""), 21, "latin1");
  [0, 1, 2].forEach((table) => {
    const at = 25 + table * 6;
    out[at] = 1;
    out.writeUInt32LE(tableAt[table], at + 1);
    out[at + 5] = 57;
  });
  out[43] = 0;
  out[44] = rc4Flag;
  for (const entry of placed) {
    const at = tableAt[entry.table];
    out[at] = 57;
    out.writeUInt32LE(entry.table === 0 ? 0x471 : entry.table === 1 ? 0x472 : 0x400, at + 1);
    out.write(entry.name, at + 5, "utf16le");
    out.writeUInt32LE(entry.at, at + 45);
    out.writeUInt32LE(entry.data.length, at + 49);
    out.writeUInt32LE(delay, at + 53);
    entry.data.copy(out, entry.at);
  }
  if (damage === "entry") out.writeUInt32LE(out.length + 100, tableAt[1] + 45);
  out.writeUInt32LE(referenceCrc32(out.subarray(0, out.length - 4)), out.length - 4);
  if (damage === "crc") out[header + 200] ^= 0xff;
  return { file: out, ddr: entries[0].data, usbplug: entries[1].data, flash: entries[2].data };
}

/** The flash capacity a test device reports, in sectors, follows its disk. */
export function fakeRockchipDevice(options = {}) {
  const {
    /** "loader" (a RockUSB loader runs) or "maskrom" (the boot ROM waits for the two stages). */
    mode: initialMode = "loader",
    disk = buildDisk({ sectors: 65536, partitions: [{ name: "uboot", first: 16384, sectors: 64 }, { name: "boot_a", sectors: 128 }, { name: "system_a", sectors: 300 }, { name: "misc", sectors: 40 }, { name: "userdata", sectors: 500 }] }).disk,
    /** The 16-byte unique ID in hex, or null for a loader that has none. */
    uid = "0123456789abcdeffedcba9876543210",
    /** How the loader treats the unique-ID read: "ok", "reject" (a failed status), "silent" (never answers), "zeros", "ones". */
    uidBehaviour = "ok",
    usbSerial = "RKTEST0001",
    /** The real RK3576 reply (verified): "6753", the digits as a little-endian word, then zeros. */
    chipInfo = Buffer.concat([Buffer.from("6753", "latin1"), Buffer.alloc(12, 0)]),
    /** The residue the loader puts in TEST_UNIT_READY's status: the real RK3576 loader sends 0x06000000 (verified). */
    turResidue = 0x06000000,
    flashId = Buffer.from([0x15, 0x01, 0x00, 0x4a, 0x68]),
    /** Whether the boot ROM accepts the two stages (otherwise it stays in MaskROM). */
    acceptLoader = true,
    /** Read behaviour: { atRead (1-based number of a READ_LBA, or a list), kind: "stall" | "dead", afterBytes }. */
    readFault = undefined,
    /** Write behaviour: { atWrite (1-based), kind: "reject" | "silent" }. */
    writeFault = undefined,
    onWrite = () => {},
    onReset = () => {},
    /** Whether bcdUSB is reported at all. */
    reportVersion = true,
    /** What the bridge reports as bcdUSB, overriding the true one (Android WebUSB drops the subminor: 0x0200; or 0). */
    reportedVersion = undefined,
    /** Whether a standard GET_DESCRIPTOR control read works (otherwise only TEST_UNIT_READY can tell the mode). */
    descriptorReadable = true,
    /** bcdUSB of a loader already running when the test starts: U-Boot's RockUSB reports 0x0201 (verified). */
    loaderBcd = 0x0201,
    /** bcdUSB once the boot ROM has run the two stages: Rockchip's rk3576_usbplug reports 0x0200, even like MaskROM (verified). */
    usbplugBcd = 0x0200,
    /** What the boot ROM does with a bulk command (UNVERIFIED on hardware): "ignore" (taken, never answered), "stall" (refused), "hang" (never taken). */
    bootRomBulk = "ignore",
  } = options;

  const store = Buffer.from(disk);
  const waiters = new Set();
  const outbox = [];
  const forbidden = [];
  const writes = [];
  const reads = [];
  const opcodes = [];
  const controlLog = [];
  const descriptorReads = [];
  const stages = { 0x471: [], 0x472: [] };
  const resets = [];
  let mode = initialMode;
  let bcdInLoader = loaderBcd;
  let bootRomBulkWrites = 0;
  let onBus = true;
  let busConnection = {};
  let inbox = Buffer.alloc(0);
  let pendingWrite;
  let deadFromNow = false;
  let readsDone = 0;
  let writesDone = 0;
  let uidReads = 0;

  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  const push = (bytes) => { outbox.push(Buffer.from(bytes)); wake(); };
  const csw = (tag, status = 0, residue = 0) => {
    const out = Buffer.alloc(13);
    out.write("USBS", 0, "latin1");
    out.writeUInt32LE(tag, 4);
    out.writeUInt32LE(residue, 8);
    out[12] = status;
    return out;
  };
  const leave = () => { onBus = false; busConnection = {}; mode = "gone"; wake(); };
  const waitFor = (ready, timeoutMs, signal) => new Promise((resolve, reject) => {
    let timer;
    const settle = (outcome) => { clearTimeout(timer); waiters.delete(check); signal?.removeEventListener("abort", onAbort); outcome(); };
    const check = () => { if (ready()) settle(() => resolve(true)); };
    const onAbort = () => settle(() => reject(aborted()));
    if (signal?.aborted) return onAbort();
    waiters.add(check);
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => settle(() => resolve(false)), timeoutMs);
    return check();
  });

  const handleCbw = (cbw) => {
    const tag = cbw.readUInt32LE(4);
    const length = cbw.readUInt32LE(8);
    const cdb = cbw.subarray(15, 15 + cbw[14]);
    const opcode = cdb[0];
    opcodes.push(opcode);
    if (deadFromNow) return;
    switch (opcode) {
      case OP.testUnitReady: push(csw(tag, 0, turResidue)); return;
      case OP.readFlashId: push(flashId); push(csw(tag)); return;
      case OP.readFlashInfo: {
        const info = Buffer.alloc(11);
        info.writeUInt32LE(store.length / SECTOR, 0);
        info.writeUInt16LE(1024, 4);
        info[6] = 8; info[7] = 4; info[8] = 40; info[9] = 0x15; info[10] = 1;
        push(info); push(csw(tag)); return;
      }
      case OP.readChipInfo: push(chipInfo); push(csw(tag)); return;
      case OP.readCapability: push(Buffer.alloc(8, 0x07)); push(csw(tag)); return;
      case OP.readUniqueId: {
        uidReads += 1;
        reads.push({ kind: "uid", offset: cdb.readUInt32BE(2), bytes: cdb.readUInt16BE(7), length });
        if (uidBehaviour === "silent") return;
        if (uidBehaviour === "reject") { push(csw(tag, 1)); return; }
        const bytes = uidBehaviour === "zeros" ? Buffer.alloc(16) : uidBehaviour === "ones" ? Buffer.alloc(16, 0xff) : Buffer.from(uid ?? "", "hex");
        if (bytes.length !== 16) { push(csw(tag, 1)); return; }
        push(bytes); push(csw(tag)); return;
      }
      case OP.readLba: {
        const lba = cdb.readUInt32BE(2);
        const count = cdb.readUInt16BE(7);
        readsDone += 1;
        reads.push({ kind: "lba", lba, count, length });
        if (lba + count > store.length / SECTOR) { push(csw(tag, 1)); return; }
        const data = store.subarray(lba * SECTOR, (lba + count) * SECTOR);
        const fault = readFault && [readFault.atRead].flat().includes(readsDone) ? readFault : undefined;
        if (fault) {
          push(data.subarray(0, Math.min(fault.afterBytes ?? 1024, data.length)));
          if (fault.kind === "dead") deadFromNow = true;
          return;
        }
        push(data); push(csw(tag)); return;
      }
      case OP.writeLba: {
        const lba = cdb.readUInt32BE(2);
        const count = cdb.readUInt16BE(7);
        pendingWrite = { tag, lba, count, need: count * SECTOR, got: [] };
        return;
      }
      case OP.reset: {
        resets.push(cdb[1]);
        onReset(cdb[1]);
        push(csw(tag));
        leave();
        return;
      }
      default:
        forbidden.push(`opcode 0x${opcode.toString(16)}`);
        push(csw(tag, 1));
    }
  };

  const finishWrite = () => {
    const { tag, lba, count, got } = pendingWrite;
    pendingWrite = undefined;
    writesDone += 1;
    const bytes = Buffer.concat(got);
    writes.push({ lba, count, bytes: Buffer.from(bytes) });
    onWrite(writesDone, { lba, count });
    if (writeFault && writeFault.atWrite === writesDone) {
      if (writeFault.kind === "silent") return;
      push(csw(tag, 1));
      return;
    }
    bytes.copy(store, lba * SECTOR);
    push(csw(tag));
  };

  const receive = (bytes) => {
    if (bytes.length === 0) return;
    inbox = Buffer.concat([inbox, Buffer.from(bytes)]);
    for (;;) {
      if (pendingWrite) {
        const used = pendingWrite.got.reduce((sum, part) => sum + part.length, 0);
        const take = Math.min(pendingWrite.need - used, inbox.length);
        if (take > 0) { pendingWrite.got.push(inbox.subarray(0, take)); inbox = inbox.subarray(take); }
        if (pendingWrite.got.reduce((sum, part) => sum + part.length, 0) === pendingWrite.need) { finishWrite(); continue; }
        return;
      }
      if (inbox.length < 31) return;
      const cbw = inbox.subarray(0, 31);
      inbox = inbox.subarray(31);
      if (cbw.readUInt32LE(0) !== 0x43425355) { forbidden.push("bad command block signature"); continue; }
      handleCbw(Buffer.from(cbw));
    }
  };

  const transport = {
    kind: "usb",
    get usbVersion() { return !reportVersion ? undefined : reportedVersion ?? (mode === "loader" ? bcdInLoader : 0x0200); },
    get controlIn() {
      if (!descriptorReadable) return undefined;
      return async (setup, length) => {
        if (!onBus) throw gone();
        if (setup.requestType !== "standard" || setup.request !== 6 || setup.value !== 0x0100) { forbidden.push("control read"); return new Uint8Array(0); }
        descriptorReads.push({ ...setup, length });
        const bcd = mode === "loader" ? bcdInLoader : 0x0200;
        return Uint8Array.from([18, 1, bcd & 0xff, bcd >> 8, 0, 0, 0, 0x40, 0x07, 0x22, 0x0e, 0x35, 0x23, 0x02, 1, 2, 3, 1].slice(0, length));
      };
    },
    get usbSerial() { return usbSerial ?? undefined; },
    async read(length, timeoutMs, signal) {
      if (!onBus) throw gone();
      if (signal?.aborted) throw aborted();
      if (mode !== "loader") {
        // The boot ROM has no bulk answers: a read finds nothing.
        await waitFor(() => !onBus, timeoutMs, signal);
        if (!onBus) throw gone();
        return null;
      }
      await waitFor(() => outbox.length > 0 || !onBus, timeoutMs, signal);
      if (!onBus) throw gone();
      if (outbox.length === 0) return null;
      const head = outbox[0];
      const take = Math.min(length, head.length);
      const piece = head.subarray(0, take);
      if (take === head.length) outbox.shift();
      else outbox[0] = head.subarray(take);
      return Uint8Array.from(piece);
    },
    async write(bytes, signal) {
      if (!onBus) throw gone();
      if (signal?.aborted) throw aborted();
      if (mode !== "loader") {
        bootRomBulkWrites += 1;
        if (bootRomBulk === "stall") throw new DOMException("The transfer was stalled.", "NetworkError");
        if (bootRomBulk === "hang") { await waitFor(() => !onBus, 60_000, signal); if (!onBus) throw gone(); }
        return;
      }
      receive(bytes);
    },
    async controlOut(setup, bytes) {
      if (!onBus) throw gone();
      const data = Buffer.from(bytes);
      controlLog.push({ ...setup, length: data.length });
      if (mode !== "maskrom" || setup.requestType !== "vendor" || setup.request !== 0x0c) { forbidden.push("control transfer"); return; }
      const key = setup.index;
      if (key !== 0x471 && key !== 0x472) { forbidden.push(`control index 0x${key.toString(16)}`); return; }
      stages[key].push(data);
      if (key === 0x472 && data.length < 4096) {
        if (acceptLoader) { mode = "loader"; bcdInLoader = usbplugBcd; busConnection = {}; }
      }
    },
    connected: () => onBus,
    get connection() { return busConnection; },
  };

  return {
    transport,
    leave,
    forbidden,
    writes,
    reads,
    opcodes,
    controlLog,
    descriptorReads,
    resets,
    stages: { ddr: () => Buffer.concat(stages[0x471]), usbplug: () => Buffer.concat(stages[0x472]) },
    get disk() { return store; },
    get mode() { return mode; },
    get onBus() { return onBus; },
    get uidReads() { return uidReads; },
    get bootRomBulkWrites() { return bootRomBulkWrites; },
    get pending() { return outbox.length; },
    uid,
    usbSerial,
    chipInfo: chipInfo.toString("hex"),
    flashId: flashId.toString("hex"),
    sector: SECTOR,
  };
}

export const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");
