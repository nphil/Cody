import { assertGrantCovers, type BlockHooks, type WriteGrant, type WriteSource } from "./edl-firehose";
import { DeviceRejection, EdlError, type EdlLink } from "./edl-link";
import { MtkError, mtkTimeouts } from "./mtk-brom";
import { throwIfAborted } from "./serial";

/**
 * The MediaTek download agent's "XFLASH" protocol, as Cody speaks it once the user's DA package has been started.
 *
 * Every message is a 12-byte little-endian header (magic 0xFEEEEEEF, a data type, a length) followed by that many bytes.
 * The host sends a command word, reads a status, sends parameters, reads a status, and so on. The header and its body are
 * two separate bulk transfers: the agent reads the 12-byte header as one request of its own.
 *
 * Which commands exist here is a CLOSED list (`DA` and `DEVICE_CONTROL` below): the framing primitives accept only members
 * of it, so a command that does not appear in this file cannot be sent through it. In particular there is no eFuse, no
 * one-time-programmable-area, no partition-format and no security-policy command, and the only command that changes storage
 * writes the eMMC USER area (`writeBlock`), under a `WriteGrant`. Reading the boot areas is read-only.
 */

const MAGIC = 0xfeeeeeef;
const DATA_FLOW = 1;
/** Nothing the agent sends in one packet is larger than this; a header that says more is a desynchronised stream. */
const MAX_PACKET_BYTES = 64 * 1024 * 1024;
/** What the agent is believed to expect after the USB speed switch command (UNVERIFIED on hardware). */
const AGENT_HIGH_SPEED_ID = 0x0e8d2001;
/** A cut-off read is wound up in at most this many packets. */
const MAX_RESYNC_PACKETS = 4096;
/** Raw sector data arrives in pieces of at most this many bytes. */
const READ_PIECE_BYTES = 256 * 1024;

/** The agent's command words. A closed set: there is no way to build another one. */
export const DA = {
  syncSignal: 0x434e5953,
  deviceControl: 0x010009,
  readData: 0x010005,
  writeData: 0x010004,
  shutdown: 0x010007,
  bootTo: 0x010008,
  initExtRam: 0x01000a,
  setupEnvironment: 0x010100,
  setupHwInitParams: 0x010101,
  switchUsbSpeed: 0x01000b,
} as const;

/** What `deviceControl` can ask for. A closed set. */
export const DEVICE_CONTROL = {
  setChecksumLevel: 0x020003,
  setResetKey: 0x020004,
  getEmmcInfo: 0x040001,
  getExpireData: 0x040006,
  getPacketLength: 0x040007,
  getConnectionAgent: 0x04000a,
  getRamInfo: 0x04000c,
  getChipId: 0x04000d,
  getUsbSpeed: 0x04000b,
  getHrid: 0x040014,
  slaEnabledStatus: 0x040016,
  optionalDownloadAction: 0x080005,
} as const;

type DaCommand = (typeof DA)[keyof typeof DA];
type DeviceControlCode = (typeof DEVICE_CONTROL)[keyof typeof DEVICE_CONTROL];

/** The eMMC hardware partitions Cody addresses, as the agent numbers them. */
export const EMMC_PART = { boot1: 1, boot2: 2, user: 8 } as const;
export type EmmcPart = (typeof EMMC_PART)[keyof typeof EMMC_PART];
/** The agent's storage-type number for eMMC. */
const STORAGE_EMMC = 1;

export const SECTOR_BYTES = 512;

/** The USB speed the agent reports its link as running at. */
export type UsbSpeed = "full" | "high" | "super" | "unknown";

/**
 * A read was cut short by a fault in the transfer (a timeout or a transport error) and the agent was then brought back
 * to idle: the data of that block is not trustworthy, but the same read can be asked for again. It is only ever thrown
 * for reads, which change nothing.
 */
export class ReadFault extends EdlError {
  constructor(message: string, readonly cause: unknown) {
    super(message, "timeout");
    this.name = "ReadFault";
  }
}

/** True for a fault that may be a passing glitch on the wire (a timeout, a failed USB transfer), not an answer, a cancel or an unplug. */
export function isTransferFault(error: unknown, transport: { connected?(): boolean }): boolean {
  if (error instanceof DeviceRejection) return false;
  if (error instanceof EdlError) return error.kind === "timeout";
  if (!(error instanceof Error) || error.name === "AbortError" || error.name === "NotFoundError") return false;
  return transport.connected?.() !== false;
}

/** The download agent answered a command with an error status of its own. */
export class DaRejection extends DeviceRejection {
  constructor(readonly command: string, readonly code: number) {
    super(`The download agent refused ${command} (status 0x${code.toString(16)}).`);
    this.name = "DaRejection";
  }
}

function le32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function u32(bytes: Uint8Array, at = 0): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, true);
}

function u16(bytes: Uint8Array, at = 0): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(at, true);
}

function pack(parts: ReadonlyArray<{ readonly width: 4 | 8; readonly value: number }>): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.width, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const part of parts) {
    if (part.width === 4) view.setUint32(at, part.value >>> 0, true);
    else view.setBigUint64(at, BigInt(part.value), true);
    at += part.width;
  }
  return out;
}

/** The parameter block of a read or write: storage, partition, byte address, byte length, and eight zero words (the NAND-only extension). */
function transferParameters(part: EmmcPart, byteAddress: number, byteLength: number): Uint8Array {
  return pack([
    { width: 4, value: STORAGE_EMMC },
    { width: 4, value: part },
    { width: 8, value: byteAddress },
    { width: 8, value: byteLength },
    ...Array.from({ length: 8 }, () => ({ width: 4 as const, value: 0 })),
  ]);
}

export interface EmmcInfo {
  readonly present: boolean;
  readonly blockSize: number;
  readonly boot1Bytes: number;
  readonly boot2Bytes: number;
  readonly rpmbBytes: number;
  readonly userBytes: number;
  /** The raw 16-byte CID, lower-case hex. */
  readonly cid: string;
  /** The six-character product name inside the CID, when it is printable ASCII. */
  readonly productName: string | null;
  /** The product serial number inside the CID (bytes 10-13), 8 hex digits. */
  readonly serial: string;
}

export interface ChipId {
  readonly hwCode: number;
  readonly hwSubCode: number;
  readonly hwVersion: number;
  readonly swVersion: number;
}

function toNumber(value: bigint, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new MtkError(`The agent reported an impossible ${what} (${value}).`, "protocol");
  return Number(value);
}

function bytesHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function parseEmmcInfo(data: Uint8Array): EmmcInfo {
  if (data.byteLength < 8 + 64 + 16) throw new MtkError(`The eMMC report is ${data.byteLength} bytes; at least 88 are expected.`, "protocol");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sizes = Array.from({ length: 8 }, (_, index) => toNumber(view.getBigUint64(8 + index * 8, true), "eMMC size"));
  const cid = data.slice(72, 88);
  const name = new TextDecoder("ascii").decode(cid.subarray(3, 9));
  return {
    present: view.getUint32(0, true) !== 0,
    blockSize: view.getUint32(4, true),
    boot1Bytes: sizes[0]!,
    boot2Bytes: sizes[1]!,
    rpmbBytes: sizes[2]!,
    userBytes: sizes[7]!,
    cid: bytesHex(cid),
    productName: /^[\x20-\x7e]{6}$/.test(name) ? name.trim() : null,
    serial: bytesHex(cid.subarray(10, 14)),
  };
}

export async function pause(ms: number, signal: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const onAbort = (): void => {
    clearTimeout(timer);
    reject(signal.reason instanceof Error ? signal.reason : new DOMException("Operation cancelled.", "AbortError"));
  };
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  signal.addEventListener("abort", onAbort, { once: true });
  await promise;
}

/** One running download agent. */
export class Xflash {
  /** The agent's preferred sizes for one data packet each way, in bytes. */
  writePacketBytes = 0x100000;
  readPacketBytes = 0x100000;
  /**
   * Set when a transfer was left half done (a cancel or a fault in the middle of a read): the agent then waits for an
   * acknowledgement or more data, and the next command would be taken for one. The session is not usable again until the
   * device is powered on afresh.
   */
  desynchronised = false;

  constructor(readonly link: EdlLink) {}

  // ---- framing ---------------------------------------------------------------------------------------------------

  private async sendHeader(length: number): Promise<void> {
    const header = new Uint8Array(12);
    const view = new DataView(header.buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, DATA_FLOW, true);
    view.setUint32(8, length, true);
    await this.link.write(header);
  }

  /** A command word or a single value, as its own packet. */
  private async xsend(value: DaCommand | DeviceControlCode | number): Promise<void> {
    await this.sendHeader(4);
    await this.link.write(le32(value));
  }

  /** One packet: header, then the whole body as the next transfer. */
  private async sendPacket(body: Uint8Array): Promise<void> {
    await this.sendHeader(body.byteLength);
    await this.link.write(body);
  }

  /** One message from the agent: header, then its body. */
  private async xread(timeoutMs: number, label: string): Promise<Uint8Array> {
    const header = await this.link.read(12, timeoutMs, `${label} (header)`);
    const magic = u32(header, 0);
    if (magic !== MAGIC) throw new MtkError(`${label}: the download agent sent 0x${magic.toString(16)} where a packet header should begin. The conversation is out of step; power the device on again and run Connect.`, "protocol");
    const length = u32(header, 8);
    if (length > MAX_PACKET_BYTES) throw new MtkError(`${label}: the download agent announced a packet of ${length} bytes.`, "protocol");
    return length === 0 ? new Uint8Array(0) : this.link.read(length, timeoutMs, `${label} (body)`);
  }

  private async status(timeoutMs: number, label: string): Promise<number> {
    const body = await this.xread(timeoutMs, label);
    if (body.byteLength === 2) return u16(body);
    if (body.byteLength >= 4) {
      const code = u32(body);
      return code === MAGIC ? 0 : code;
    }
    throw new MtkError(`${label}: the download agent's status packet is ${body.byteLength} byte(s) long.`, "protocol");
  }

  private async expectOk(what: string, timeoutMs: number = mtkTimeouts.agentCommand): Promise<void> {
    const code = await this.status(timeoutMs, `The status of ${what}`);
    if (code !== 0) throw new DaRejection(what, code);
  }

  /** A command word and its status. */
  private async command(command: DaCommand | DeviceControlCode, what: string, timeoutMs: number = mtkTimeouts.agentCommand): Promise<void> {
    await this.xsend(command);
    await this.expectOk(what, timeoutMs);
  }

  /** Parameters, each as its own packet, then the one status that follows them. */
  private async sendParameters(parts: readonly Uint8Array[], what: string, timeoutMs: number = mtkTimeouts.agentCommand): Promise<void> {
    for (const part of parts) await this.sendPacket(part);
    await this.expectOk(what, timeoutMs);
  }

  private async acknowledge(): Promise<void> {
    await this.sendHeader(4);
    await this.link.write(le32(0));
  }

  /** A query: the control command, its code, then the agent's answer and a closing status. */
  private async query(code: DeviceControlCode, what: string): Promise<Uint8Array> {
    await this.command(DA.deviceControl, `${what} (control)`);
    await this.command(code, what);
    const answer = await this.xread(mtkTimeouts.agentCommand, `The answer to ${what}`);
    await this.expectOk(`${what} (closing status)`);
    return answer;
  }

  /** A setting: the control command, its code, then the value as a parameter. */
  private async setting(code: DeviceControlCode, value: Uint8Array, what: string): Promise<void> {
    await this.command(DA.deviceControl, `${what} (control)`);
    await this.command(code, what);
    await this.sendParameters([value], what);
  }

  // ---- bring-up --------------------------------------------------------------------------------------------------

  /**
   * Is a download agent already answering? A look that leaves the agent idle either way: it sends the first half of a
   * query, and if anything at all comes back it finishes the query. Silence means no agent (a boot ROM or preloader that
   * is waiting for its handshake ignores these bytes). Returns the chip's identity when an agent answered.
   */
  async probe(): Promise<ChipId | null> {
    await this.xsend(DA.deviceControl);
    const heard = await this.link.pull(mtkTimeouts.agentProbe);
    if (heard === null || heard === 0) return null;
    try {
      await this.link.fill(12, mtkTimeouts.agentProbeAnswer, "The probe answer");
    } catch (error) {
      if (!(error instanceof EdlError)) throw error;
      await this.link.drain(100, 4096);
      return null;
    }
    if (u32(this.link.view(), 0) !== MAGIC) {
      await this.link.drain(100, 4096);
      return null;
    }
    await this.expectOk("the probe");
    await this.command(DEVICE_CONTROL.getChipId, "the chip-identity query");
    const data = await this.xread(mtkTimeouts.agentCommand, "The chip identity");
    await this.expectOk("the chip-identity query (closing status)");
    return parseChipId(data);
  }

  /** After the first-stage agent's sync byte: the greeting exchange that leaves it ready for commands. */
  async greet(): Promise<void> {
    await this.xsend(DA.syncSignal);
    await this.xsend(DA.setupEnvironment);
    // Log level 2 (quiet), log channel 1 (UART), host OS 1, no UFS provisioning, a reserved word.
    await this.sendParameters([pack([{ width: 4, value: 2 }, { width: 4, value: 1 }, { width: 4, value: 1 }, { width: 4, value: 0 }, { width: 4, value: 0 }])], "the environment setup");
    await this.xsend(DA.setupHwInitParams);
    await this.sendParameters([le32(0)], "the hardware setup");
    const sync = await this.xread(mtkTimeouts.agentStart, "The agent's sync");
    if (sync.byteLength !== 4 || u32(sync) !== DA.syncSignal) throw new MtkError("The download agent did not answer its greeting with the expected sync word. It did not start properly.", "protocol");
  }

  async getExpireData(): Promise<void> {
    await this.query(DEVICE_CONTROL.getExpireData, "the expiry query");
  }

  async setResetKey(): Promise<void> {
    await this.setting(DEVICE_CONTROL.setResetKey, le32(0x68), "the reset-key setting");
  }

  /** Our own hashes check the data, so the agent's per-packet checksums are switched off. */
  async setChecksumLevelNone(): Promise<void> {
    await this.setting(DEVICE_CONTROL.setChecksumLevel, le32(0), "the checksum-level setting");
  }

  /** "brom" or "preloader": which stage started the agent. A first-stage agent started from the boot ROM has no memory set up yet. */
  async connectionAgent(): Promise<string> {
    const data = await this.query(DEVICE_CONTROL.getConnectionAgent, "the connection-agent query");
    return new TextDecoder("ascii").decode(data).replace(/\0[\s\S]*$/, "");
  }

  /** The memory settings a boot-ROM start needs before stage two can load. */
  async sendDramSettings(settings: Uint8Array): Promise<void> {
    await this.command(DA.initExtRam, "the memory setup");
    await this.xsend(settings.byteLength);
    await this.sendParameters([settings], "the memory settings", mtkTimeouts.stage2);
  }

  /** Stage two: hands the agent a program to load at `address` and run. */
  async bootTo(address: number, program: Uint8Array, signal: AbortSignal, onProgress?: (sent: number) => void): Promise<void> {
    await this.command(DA.bootTo, "the second-stage load");
    await this.sendPacket(pack([{ width: 8, value: address }, { width: 8, value: program.byteLength }]));
    await this.sendHeader(program.byteLength);
    const piece = 0x10000;
    for (let offset = 0; offset < program.byteLength; offset += piece) {
      await this.link.write(program.subarray(offset, Math.min(program.byteLength, offset + piece)));
      onProgress?.(Math.min(program.byteLength, offset + piece));
    }
    await this.expectOk("the second-stage upload", mtkTimeouts.stage2);
    await pause(mtkTimeouts.stage2Settle, signal);
    const code = await this.status(mtkTimeouts.stage2, "The second stage's start");
    if (code !== 0 && code !== DA.syncSignal) throw new DaRejection("starting the second stage", code);
  }

  // ---- queries ---------------------------------------------------------------------------------------------------

  async chipId(): Promise<ChipId> {
    return parseChipId(await this.query(DEVICE_CONTROL.getChipId, "the chip-identity query"));
  }

  async emmcInfo(): Promise<EmmcInfo> {
    return parseEmmcInfo(await this.query(DEVICE_CONTROL.getEmmcInfo, "the eMMC query"));
  }

  async humanReadableId(): Promise<string | null> {
    const data = await this.query(DEVICE_CONTROL.getHrid, "the unit-id query");
    return data.byteLength > 0 ? bytesHex(data) : null;
  }

  /** Whether the agent wants the host to answer a vendor authorisation challenge (serial link authorisation). */
  async authorisationRequired(): Promise<boolean> {
    const data = await this.query(DEVICE_CONTROL.slaEnabledStatus, "the authorisation query");
    return data.some((byte) => byte !== 0);
  }

  /** The USB speed the agent says its link runs at. A refusal or an answer Cody does not know is "unknown". */
  async usbSpeed(): Promise<UsbSpeed> {
    let answer: Uint8Array;
    try {
      answer = await this.query(DEVICE_CONTROL.getUsbSpeed, "the USB-speed query");
    } catch (error) {
      if (error instanceof DaRejection) return "unknown";
      throw error;
    }
    const text = new TextDecoder("latin1").decode(answer).replace(/\0+$/, "").toLowerCase();
    if (text.startsWith("full")) return "full";
    if (text.startsWith("high")) return "high";
    if (text.startsWith("hyper") || text.startsWith("super")) return "super";
    return "unknown";
  }

  /**
   * Asks the agent to re-enumerate its USB interface at high speed. The device leaves the bus afterwards and comes back
   * as a new USB device; the caller must have announced that and must reopen it. UNVERIFIED on hardware: the exact word
   * that follows the command, and what the device calls itself afterwards.
   */
  async switchUsbSpeed(): Promise<void> {
    await this.command(DA.switchUsbSpeed, "the USB speed switch");
    await this.sendParameters([le32(AGENT_HIGH_SPEED_ID)], "the USB speed switch (parameter)");
  }

  /** The agent's preferred packet sizes. A failed query leaves the defaults. */
  async negotiatePacketSizes(): Promise<void> {
    const data = await this.query(DEVICE_CONTROL.getPacketLength, "the packet-size query");
    if (data.byteLength < 8) return;
    const sized = (value: number): number => (value >= SECTOR_BYTES && value <= 0x400000 ? value - (value % SECTOR_BYTES) : 0x100000);
    this.writePacketBytes = sized(u32(data, 0));
    this.readPacketBytes = sized(u32(data, 4));
  }

  // ---- storage ---------------------------------------------------------------------------------------------------

  /**
   * Reads `byteLength` bytes of one eMMC partition from `byteAddress`, handing each piece to `sink` as it arrives. The
   * transfer is one command: if it is cut off midway the agent is left waiting, and `desynchronised` is set.
   */
  async readBlock(part: EmmcPart, byteAddress: number, byteLength: number, sink: (piece: Uint8Array) => void, firstAnswerMs: number = mtkTimeouts.firstAnswer): Promise<void> {
    if (!Number.isSafeInteger(byteAddress) || !Number.isSafeInteger(byteLength) || byteAddress < 0 || byteLength <= 0 || byteAddress % SECTOR_BYTES !== 0 || byteLength % SECTOR_BYTES !== 0) {
      throw new MtkError("A read must be a whole number of 512-byte sectors.", "refused");
    }
    let completed = false;
    let inPacket = false;
    let remaining = byteLength;
    let failure: unknown;
    try {
      await this.command(DA.readData, "the read command");
      await this.sendParameters([transferParameters(part, byteAddress, byteLength)], "the read parameters");
      await this.expectOk("the read request");
      let waiting = firstAnswerMs;
      while (remaining > 0) {
        const header = await this.link.read(12, waiting, "The data packet header");
        waiting = mtkTimeouts.dataInactivity;
        if (u32(header, 0) !== MAGIC) throw new MtkError("The download agent sent something other than a data packet while a read was running.", "protocol");
        const length = u32(header, 8);
        if (length === 4) {
          const flag = u32(await this.link.read(4, mtkTimeouts.dataInactivity, "The read's status"), 0);
          if (flag !== 0) throw new DaRejection("the read", flag);
          throw new MtkError(`The download agent ended the read early: ${remaining} of ${byteLength} bytes were not sent.`, "protocol");
        }
        if (length === 0 || length > remaining) throw new MtkError(`The download agent sent a data packet of ${length} bytes with ${remaining} still to come.`, "protocol");
        inPacket = true;
        for (let got = 0; got < length;) {
          const piece = await this.link.readSome(Math.min(length - got, READ_PIECE_BYTES), mtkTimeouts.dataInactivity, "The read data");
          got += piece.byteLength;
          sink(piece);
        }
        await this.acknowledge();
        inPacket = false;
        remaining -= length;
      }
      const ending = await this.xread(mtkTimeouts.dataInactivity, "The read's closing packet");
      if (ending.byteLength >= 4 && u32(ending) !== 0) throw new DaRejection("the read (closing status)", u32(ending));
      completed = true;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (!completed) {
        // A glitch in the middle of a data packet leaves the agent waiting for that packet's acknowledgement (it has sent
        // the whole packet). When the rest of the read can be taken off the wire and acknowledged, the agent is idle again
        // and the same read can be asked for once more. A fault anywhere else (before the first packet, between packets,
        // at the closing packet) leaves it unknown whether the agent waits for an acknowledgement, so it is not guessed.
        if (inPacket && isTransferFault(failure, this.link.transport) && await this.finishCutOffRead()) {
          throw new ReadFault(`A read was cut off after ${byteLength - remaining} of ${byteLength} bytes (${failure instanceof Error ? failure.message : String(failure)}). The agent is idle again; the read can be repeated.`, failure);
        }
        this.desynchronised = true;
      }
    }
  }

  /**
   * After a fault in the middle of a read: throws away what the agent still had in flight, then acknowledges the packet
   * it is waiting on and every one after it up to the closing packet, discarding their data. True when the agent has
   * ended the read and is idle again. Only for reads, whose data is thrown away anyway.
   */
  private async finishCutOffRead(): Promise<boolean> {
    try {
      await this.link.drain(mtkTimeouts.resyncQuiet, MAX_PACKET_BYTES);
      for (let packets = 0; packets < MAX_RESYNC_PACKETS; packets++) {
        await this.acknowledge();
        const header = await this.link.read(12, mtkTimeouts.resync, "The rest of a cut-off read (header)");
        if (u32(header, 0) !== MAGIC) return false;
        const length = u32(header, 8);
        if (length <= 4) {
          await this.link.read(length, mtkTimeouts.resync, "The rest of a cut-off read (closing packet)");
          return true;
        }
        if (length > MAX_PACKET_BYTES) return false;
        for (let got = 0; got < length;) got += (await this.link.readSome(Math.min(length - got, READ_PIECE_BYTES), mtkTimeouts.resync, "The rest of a cut-off read")).byteLength;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * One WRITE_DATA command of `data` into the USER area at `byteAddress`. `kind` says what the caller declared (a write or an
   * erase), and the grant must cover exactly these sectors of that kind or nothing is sent.
   */
  async writeBlock(grant: WriteGrant, kind: "program" | "erase", byteAddress: number, data: Uint8Array, onPayload?: () => void): Promise<void> {
    if (byteAddress % SECTOR_BYTES !== 0 || data.byteLength === 0 || data.byteLength % SECTOR_BYTES !== 0) throw new MtkError("A write must be a whole number of 512-byte sectors.", "refused");
    assertGrantCovers("WRITE_DATA", kind, byteAddress / SECTOR_BYTES, data.byteLength / SECTOR_BYTES, SECTOR_BYTES, grant);
    let completed = false;
    try {
      await this.command(DA.writeData, "the write command");
      await this.sendParameters([transferParameters(EMMC_PART.user, byteAddress, data.byteLength)], "the write parameters");
      onPayload?.();
      for (let offset = 0; offset < data.byteLength; offset += this.writePacketBytes) {
        const packet = data.subarray(offset, Math.min(data.byteLength, offset + this.writePacketBytes));
        let sum = 0;
        for (const byte of packet) sum += byte;
        await this.sendParameters([le32(0), le32(sum & 0xffff), packet], "a data packet", mtkTimeouts.writeAck);
      }
      await this.expectOk("the write", mtkTimeouts.writeAck);
      completed = true;
      // The agent's closing action after a write. The data was already acknowledged above, so an answer that does not come
      // (the reference behaviour is not fully known: UNVERIFIED) does not undo it.
      await this.query(DEVICE_CONTROL.optionalDownloadAction, "the write's closing action").catch((error: unknown) => {
        if (!(error instanceof EdlError) || error.kind !== "timeout") throw error;
      });
    } finally {
      if (!completed) this.desynchronised = true;
    }
  }

  /** Asks the agent to power the device down; the USB connection ends with it, so the closing status may never arrive. */
  async shutdown(): Promise<void> {
    await this.command(DA.shutdown, "the shutdown command");
    // hasFlags, watchdog on, async, boot mode normal, download bit, keep RTC, leave USB, reserved: all zero but the plain request.
    await this.sendPacket(new Uint8Array(32));
    await this.expectOk("the shutdown");
  }
}

function parseChipId(data: Uint8Array): ChipId {
  if (data.byteLength < 8) throw new MtkError(`The chip identity is ${data.byteLength} bytes; 8 or more are expected.`, "protocol");
  return { hwCode: u16(data, 0), hwSubCode: u16(data, 2), hwVersion: u16(data, 4), swVersion: u16(data, 6) };
}

/** Block hooks and write source, as the shared write layer uses them, for the download agent's user area. */
export async function writeUserSectors(agent: Xflash, grant: WriteGrant, startSector: number, sectors: number, source: WriteSource, hooks: BlockHooks, blockSectors: () => number): Promise<void> {
  for (let done = 0; done < sectors;) {
    const count = Math.min(blockSectors(), sectors - done);
    hooks.beforeBlock(done, count);
    const data = await source.read(done * SECTOR_BYTES, count * SECTOR_BYTES);
    if (data.byteLength !== count * SECTOR_BYTES) throw new MtkError(`The data source gave ${data.byteLength} bytes for a block of ${count * SECTOR_BYTES}. Nothing more was sent.`, "protocol");
    await agent.writeBlock(grant, "program", (startSector + done) * SECTOR_BYTES, data, () => hooks.payloadAttempted?.(done, count));
    hooks.afterBlock(done, count);
    done += count;
  }
}

/** Zeroes sectors (an "erase": the agent's own format command is not used, so the result can be read back and checked). */
export async function zeroUserSectors(agent: Xflash, grant: WriteGrant, startSector: number, sectors: number, hooks: BlockHooks, blockSectors: () => number): Promise<void> {
  for (let done = 0; done < sectors;) {
    const count = Math.min(blockSectors(), sectors - done);
    hooks.beforeBlock(done, count);
    await agent.writeBlock(grant, "erase", (startSector + done) * SECTOR_BYTES, new Uint8Array(count * SECTOR_BYTES), () => hooks.commandAttempted?.(done, count));
    hooks.afterBlock(done, count);
    done += count;
  }
}
