import { assertGrantCovers, type WriteGrant } from "./edl-firehose";
import { DeviceRejection, EdlError, type EdlLink } from "./edl-link";
import { reservedRangeProblem } from "./rockchip-protect";
import { isTransferFault, ReadFault } from "./transfer-throughput";

/**
 * RockUSB: the command protocol a Rockchip loader (and, for a few commands, the boot ROM) speaks over one bulk IN and one
 * bulk OUT endpoint. Every command is a 31-byte command block wrapper ("USBC", like a USB mass-storage command), an
 * optional data stage in the direction the command says, and a 13-byte status wrapper ("USBS") that echoes the tag.
 *
 * The command table below is CLOSED. `frameCommand` builds a command block only for an opcode in it and refuses every
 * other number, so the commands that write fuses or one-time-programmable memory, erase flash by the vendor's own
 * command, read or write memory or execute code, write SPI flash, set the reset flag or switch storage cannot be sent by
 * any path, however they are asked for. What changes the disk is only WRITE_LBA, under a `WriteGrant`; "erase" is a
 * zero-fill through WRITE_LBA, read back afterwards.
 *
 * Written from the public descriptions of the protocol (Rockchip's own wiki and the documented command numbers). The sizes
 * of the small information replies, the unique-ID read and the reset subcodes are UNVERIFIED on hardware (docs/hardware-checklist.md).
 */

export const ROCKCHIP_VENDOR_ID = 0x2207;
/** The RK3576's USB product id (MaskROM and Loader mode both). */
export const RK3576_PRODUCT_ID = 0x350e;
/** The vendor interface a Rockchip device exposes its bulk pair on: class 0xff, subclass 0x06, protocol 0x05. */
export const ROCKUSB_INTERFACE = { class: 0xff, subclass: 0x06, protocol: 0x05 } as const;
export const SECTOR_BYTES = 512;

export const rockTimeouts = {
  /** A command with no data stage, and its status. */
  command: 10_000,
  /** Silence in the middle of a data stage. */
  dataInactivity: 20_000,
  /** The status after a write's data (the loader programs the flash before it answers). */
  writeAck: 60_000,
  /** Quiet needed to believe the loader sent nothing more, and the longest wait for the probe after a cut-off read. */
  resyncQuiet: 300,
  resync: 3_000,
  /** How long Cody waits for the status of a reset (the device may be gone before it is sent). */
  resetStatus: 1_000,
};

export type RockDirection = "none" | "in" | "out";

export interface RockCommand {
  readonly name: string;
  readonly direction: RockDirection;
  /** Bytes of the command block's command part that carry meaning: 6 for the short form, 10 for the form with a sector address. */
  readonly cdbLength: 6 | 10;
}

/** The unique-ID read: ONE read opcode, at ONE fixed place of the one-time-programmable area, of ONE fixed length. UNVERIFIED on hardware. */
export const CHIP_UID = { offset: 0x0a, bytes: 16 } as const;

export const OPCODE = {
  testUnitReady: 0x00,
  readFlashId: 0x01,
  readLba: 0x14,
  writeLba: 0x15,
  readFlashInfo: 0x1a,
  readChipInfo: 0x1b,
  /** The vendor's "read new eFuse" command; the only fuse-related opcode in the table, and it only reads. */
  readUniqueId: 0x24,
  readCapability: 0xaa,
  deviceReset: 0xff,
} as const;

export const ROCKUSB_COMMANDS: Readonly<Record<number, RockCommand>> = Object.freeze({
  [OPCODE.testUnitReady]: Object.freeze({ name: "TEST_UNIT_READY", direction: "none", cdbLength: 6 }),
  [OPCODE.readFlashId]: Object.freeze({ name: "READ_FLASH_ID", direction: "in", cdbLength: 6 }),
  [OPCODE.readLba]: Object.freeze({ name: "READ_LBA", direction: "in", cdbLength: 10 }),
  [OPCODE.writeLba]: Object.freeze({ name: "WRITE_LBA", direction: "out", cdbLength: 10 }),
  [OPCODE.readFlashInfo]: Object.freeze({ name: "READ_FLASH_INFO", direction: "in", cdbLength: 6 }),
  [OPCODE.readChipInfo]: Object.freeze({ name: "READ_CHIP_INFO", direction: "in", cdbLength: 6 }),
  [OPCODE.readUniqueId]: Object.freeze({ name: "READ_UNIQUE_ID", direction: "in", cdbLength: 10 }),
  [OPCODE.readCapability]: Object.freeze({ name: "READ_CAPABILITY", direction: "in", cdbLength: 6 }),
  [OPCODE.deviceReset]: Object.freeze({ name: "DEVICE_RESET", direction: "none", cdbLength: 6 }),
} satisfies Record<number, RockCommand>);

/** What DEVICE_RESET's subcode asks for. The maskrom subcode is UNVERIFIED on hardware. */
export const RESET_SUBCODE = { normal: 0, maskrom: 3 } as const;

const CBW_SIGNATURE = 0x43425355; // "USBC"
const CSW_SIGNATURE = 0x53425355; // "USBS"
export const CBW_BYTES = 31;
export const CSW_BYTES = 13;
/** The largest sector count one READ_LBA or WRITE_LBA can carry: the count field is 16 bits. */
export const MAX_LBA_SECTORS = 0xffff;

export interface CommandFields {
  /** The command block's tag, echoed in the status. */
  readonly tag: number;
  /** Bytes of the data stage (zero for a command without one). */
  readonly length: number;
  readonly subcode?: number;
  /** The sector address (LBA commands) or the byte offset (the unique-ID read), as a 32-bit big-endian field. */
  readonly address?: number;
  /** The sector count (LBA commands) or the byte count (the unique-ID read), as a 16-bit big-endian field. */
  readonly count?: number;
}

/** The command the table holds for `opcode`, or a refusal: nothing outside the table is ever framed. */
export function commandFor(opcode: number): RockCommand {
  if (!Number.isInteger(opcode) || !Object.hasOwn(ROCKUSB_COMMANDS, opcode)) {
    throw new EdlError(`RockUSB opcode 0x${Number.isInteger(opcode) ? opcode.toString(16) : String(opcode)} is not one of the commands Cody sends. Nothing was sent.`, "refused");
  }
  return ROCKUSB_COMMANDS[opcode]!;
}

/** Builds the 31-byte command block for `opcode`, which must be in the closed table. */
export function frameCommand(opcode: number, fields: CommandFields): Uint8Array {
  const command = commandFor(opcode);
  const { tag, length, subcode = 0, address = 0, count = 0 } = fields;
  if (!Number.isInteger(length) || length < 0 || length > 0xffffffff) throw new EdlError("A RockUSB data stage has an invalid length.", "refused");
  if (command.direction === "none" && length !== 0) throw new EdlError(`${command.name} has no data stage.`, "refused");
  if (command.direction !== "none" && length === 0) throw new EdlError(`${command.name} needs a data stage.`, "refused");
  if (!Number.isInteger(address) || address < 0 || address > 0xffffffff) throw new EdlError(`${command.name} has an invalid address.`, "refused");
  if (!Number.isInteger(count) || count < 0 || count > MAX_LBA_SECTORS) throw new EdlError(`${command.name} has an invalid count.`, "refused");
  if (!Number.isInteger(subcode) || subcode < 0 || subcode > 0xff) throw new EdlError(`${command.name} has an invalid subcode.`, "refused");
  const out = new Uint8Array(CBW_BYTES);
  const view = new DataView(out.buffer);
  view.setUint32(0, CBW_SIGNATURE, true);
  view.setUint32(4, tag >>> 0, true);
  view.setUint32(8, length, true);
  out[12] = command.direction === "in" ? 0x80 : 0x00;
  out[13] = 0; // LUN
  out[14] = command.cdbLength;
  out[15] = opcode;
  out[16] = subcode;
  view.setUint32(17, address, false);
  view.setUint16(22, count, false);
  return out;
}

export interface Status {
  readonly tag: number;
  readonly residue: number;
  /** 0 good, 1 failed, 2 phase error. */
  readonly status: number;
}

export function parseStatus(bytes: Uint8Array): Status {
  if (bytes.byteLength !== CSW_BYTES) throw new EdlError(`A RockUSB status is ${CSW_BYTES} bytes; ${bytes.byteLength} arrived.`, "protocol");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== CSW_SIGNATURE) throw new EdlError("The device answered with something that is not a RockUSB status.", "protocol");
  return { tag: view.getUint32(4, true), residue: view.getUint32(8, true), status: bytes[12]! };
}

/** The loader answered a command with a failed status of its own. */
export class RockRejection extends DeviceRejection {
  constructor(readonly command: string) {
    super(`The loader refused ${command}.`);
    this.name = "RockRejection";
  }
}

export interface FlashInfo {
  /** Flash size in 512-byte sectors. */
  readonly sectors: number;
  readonly blockSectors: number;
  readonly pageSectors: number;
  readonly eccBits: number;
  readonly accessTime: number;
  readonly manufacturerCode: number;
  readonly chipSelect: number;
}

export const FLASH_INFO_BYTES = 11;
export const FLASH_ID_BYTES = 5;
export const CHIP_INFO_BYTES = 16;
export const CAPABILITY_BYTES = 8;

export function parseFlashInfo(bytes: Uint8Array): FlashInfo {
  if (bytes.byteLength < FLASH_INFO_BYTES) throw new EdlError(`The flash information is ${bytes.byteLength} bytes; ${FLASH_INFO_BYTES} are expected.`, "protocol");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    sectors: view.getUint32(0, true),
    blockSectors: view.getUint16(4, true),
    pageSectors: bytes[6]!,
    eccBits: bytes[7]!,
    accessTime: bytes[8]!,
    manufacturerCode: bytes[9]!,
    chipSelect: bytes[10]!,
  };
}

export const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** One RockUSB session on a link: one command at a time. */
export class RockUsb {
  private tag = 0;
  /**
   * Set when a transfer was left half done and the loader could not be brought back to idle (a cancel or a fault in the middle
   * of a write, a read whose resynchronisation failed): the next command would be taken for data. The session is not usable
   * again until the device is powered on afresh.
   */
  desynchronised = false;

  constructor(readonly link: EdlLink) {}

  private nextTag(): number {
    this.tag = (this.tag + 1) >>> 0;
    return this.tag;
  }

  /**
   * Reads and checks a command's status. `expectedResidue` is checked only for a command with a data stage (`null` = none):
   * there the residue is a byte count. A command without data may carry something else in that field: the RK3576 loader
   * (Rockchip's U-Boot RockUSB) answers TEST_UNIT_READY with residue 0x06000000 and status 0 (verified 2026-12-20), so the
   * status byte and the tag decide alone.
   */
  private async finish(command: RockCommand, tag: number, expectedResidue: number | null, waitMs: number): Promise<void> {
    const status = parseStatus(await this.link.read(CSW_BYTES, waitMs, `The status of ${command.name}`));
    if (status.tag !== tag) {
      this.desynchronised = true;
      throw new EdlError(`The status of ${command.name} answers another command (tag ${status.tag}, expected ${tag}).`, "protocol");
    }
    if (status.status === 2) {
      this.desynchronised = true;
      throw new EdlError(`The loader reported a phase error for ${command.name}; it is out of step with Cody. Power the device on again and run Connect.`, "protocol");
    }
    if (status.status !== 0) throw new RockRejection(command.name);
    if (expectedResidue !== null && status.residue !== expectedResidue) throw new EdlError(`${command.name} came back with ${status.residue} bytes unaccounted for (expected ${expectedResidue}).`, "protocol");
  }

  /** A command without a data stage. */
  private async simple(opcode: number, fields: Omit<CommandFields, "tag" | "length">, waitMs: number = rockTimeouts.command): Promise<void> {
    const command = commandFor(opcode);
    const tag = this.nextTag();
    await this.link.write(frameCommand(opcode, { ...fields, tag, length: 0 }));
    await this.finish(command, tag, null, waitMs);
  }

  /** A command with a data stage coming in: `length` bytes, handed to `sink` as they arrive. */
  private async receive(opcode: number, fields: Omit<CommandFields, "tag" | "length">, length: number, sink: (piece: Uint8Array) => void): Promise<void> {
    const command = commandFor(opcode);
    const tag = this.nextTag();
    await this.link.write(frameCommand(opcode, { ...fields, tag, length }));
    let waiting: number = rockTimeouts.command;
    for (let got = 0; got < length;) {
      const piece = await this.link.readSome(length - got, waiting, `The data of ${command.name}`);
      waiting = rockTimeouts.dataInactivity;
      got += piece.byteLength;
      sink(piece);
    }
    await this.finish(command, tag, 0, rockTimeouts.dataInactivity);
  }

  private async small(opcode: number, length: number, fields: Omit<CommandFields, "tag" | "length"> = {}): Promise<Uint8Array> {
    const pieces: Uint8Array[] = [];
    try {
      await this.receive(opcode, fields, length, (piece) => pieces.push(piece));
    } catch (error) {
      if (!(error instanceof DeviceRejection)) this.desynchronised = true;
      throw error;
    }
    const out = new Uint8Array(length);
    let at = 0;
    for (const piece of pieces) {
      out.set(piece, at);
      at += piece.byteLength;
    }
    return out;
  }

  /** Whether the device answers at all: a command with no data stage. */
  testUnitReady(waitMs?: number): Promise<void> {
    return this.simple(OPCODE.testUnitReady, {}, waitMs);
  }

  readFlashId(): Promise<Uint8Array> {
    return this.small(OPCODE.readFlashId, FLASH_ID_BYTES);
  }

  async readFlashInfo(): Promise<FlashInfo> {
    return parseFlashInfo(await this.small(OPCODE.readFlashInfo, FLASH_INFO_BYTES));
  }

  readChipInfo(): Promise<Uint8Array> {
    return this.small(OPCODE.readChipInfo, CHIP_INFO_BYTES);
  }

  readCapability(): Promise<Uint8Array> {
    return this.small(OPCODE.readCapability, CAPABILITY_BYTES);
  }

  /**
   * The chip's unique ID: the one fixed place of the one-time-programmable area, read-only. A loader that does not know the
   * opcode may refuse it or fall silent; either way the answer is "no ID" once the loader is idle again, and only a loader
   * that cannot be brought back leaves the session desynchronised. A reply that is empty, all zero or all 0xFF is no ID either.
   */
  async readUniqueId(): Promise<Uint8Array | null> {
    let bytes: Uint8Array;
    try {
      bytes = await this.small(OPCODE.readUniqueId, CHIP_UID.bytes, { address: CHIP_UID.offset, count: CHIP_UID.bytes });
    } catch (error) {
      if (error instanceof DeviceRejection) return null;
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (!(await this.resynchronise())) throw error;
      this.desynchronised = false;
      return null;
    }
    return bytes.every((byte) => byte === 0) || bytes.every((byte) => byte === 0xff) ? null : bytes;
  }

  /**
   * Reads `sectors` sectors from `lba`, handing each piece to `sink`. A fault in the middle of the data stage (a timeout or
   * a failed USB transfer) leaves the loader either idle or lost: Cody drains the wire and asks it a question; if it answers,
   * the read can be repeated (`ReadFault`), if not the session is `desynchronised`.
   */
  async readLba(lba: number, sectors: number, sink: (piece: Uint8Array) => void): Promise<void> {
    if (!Number.isSafeInteger(lba) || lba < 0 || lba > 0xffffffff || !Number.isSafeInteger(sectors) || sectors <= 0 || sectors > MAX_LBA_SECTORS) {
      throw new EdlError("A read must be a whole number of 512-byte sectors, 1 to 65535, at a 32-bit address.", "refused");
    }
    try {
      await this.receive(OPCODE.readLba, { address: lba, count: sectors }, sectors * SECTOR_BYTES, sink);
    } catch (error) {
      if (error instanceof DeviceRejection) throw error;
      if (isTransferFault(error, this.link.transport) && await this.resynchronise()) {
        throw new ReadFault(`A read was cut off (${error instanceof Error ? error.message : String(error)}). The loader is idle again; the read can be repeated.`, error);
      }
      this.desynchronised = true;
      throw error;
    }
  }

  /** Throws away what the loader had in flight and checks that it answers a command again. Only after reads, whose data is thrown away anyway. */
  private async resynchronise(): Promise<boolean> {
    try {
      await this.link.drain(rockTimeouts.resyncQuiet, 64 * 1024 * 1024);
      await this.simple(OPCODE.testUnitReady, {}, rockTimeouts.resync);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * One WRITE_LBA of `data` at `lba`. `kind` says what the caller declared (a write or an erase); the grant must cover exactly
   * these sectors of that kind or nothing is sent, and the reserved area is refused again here whatever the grant says.
   * Never repeated: a fault leaves the session out of step and the sectors possibly modified.
   */
  async writeLba(grant: WriteGrant, kind: "program" | "erase", lba: number, data: Uint8Array, onPayload?: () => void): Promise<void> {
    if (!Number.isSafeInteger(lba) || lba < 0 || data.byteLength === 0 || data.byteLength % SECTOR_BYTES !== 0) throw new EdlError("A write must be a whole number of 512-byte sectors.", "refused");
    const sectors = data.byteLength / SECTOR_BYTES;
    if (sectors > MAX_LBA_SECTORS || lba + sectors > 0xffffffff) throw new EdlError("A write is 1 to 65535 sectors at a 32-bit address.", "refused");
    assertGrantCovers("WRITE_LBA", kind, lba, sectors, SECTOR_BYTES, grant);
    const reserved = reservedRangeProblem(lba, sectors);
    if (reserved) throw new EdlError(`${reserved} Nothing was sent.`, "refused");
    const command = commandFor(OPCODE.writeLba);
    const tag = this.nextTag();
    let completed = false;
    try {
      await this.link.write(frameCommand(OPCODE.writeLba, { tag, length: data.byteLength, address: lba, count: sectors }));
      onPayload?.();
      await this.link.write(data);
      await this.finish(command, tag, 0, rockTimeouts.writeAck);
      completed = true;
    } catch (error) {
      if (error instanceof RockRejection) completed = true;
      throw error;
    } finally {
      if (!completed) this.desynchronised = true;
    }
  }

  /**
   * DEVICE_RESET: the device restarts, so its status may never come. `maskrom` is the subcode that restarts into MaskROM
   * (UNVERIFIED on hardware).
   */
  async reset(subcode: number): Promise<void> {
    if (subcode !== RESET_SUBCODE.normal && subcode !== RESET_SUBCODE.maskrom) throw new EdlError("Unknown reset subcode.", "refused");
    const command = commandFor(OPCODE.deviceReset);
    const tag = this.nextTag();
    await this.link.write(frameCommand(OPCODE.deviceReset, { tag, length: 0, subcode }));
    try {
      await this.finish(command, tag, null, rockTimeouts.resetStatus);
    } catch (error) {
      // The device restarts: a status that never comes, or a link that has gone, is the expected end. Only a refusal and a cancel are not.
      if (error instanceof DeviceRejection || (error instanceof Error && error.name === "AbortError")) throw error;
    }
  }
}
