import { EdlError } from "./edl-link";

/**
 * The Rockchip loader file ("RKBOOT" / "LDR"): the vendor's public boot-file layout, which the user supplies and Cody never
 * ships. It packs the code the boot ROM is given in two stages (the DDR initialisation, "0x471", then the USB loader,
 * "0x472") and the flash loader entries, with a header that names the chip. Written from the file layout the vendor's
 * public boot-merge tooling documents; nothing here is copied from another tool, and no Rockchip binary is embedded.
 *
 * Layout (little-endian, packed):
 *
 *   0     u32  tag: "BOOT" or "LDR "
 *   4     u16  header size (0x66)
 *   6     u32  version        10  u32  merger version
 *   14    7 bytes  release time (u16 year, then month, day, hour, minute, second)
 *   21    u32  chip tag: the chip's four ASCII digits as a little-endian word (the RK3576 file holds the bytes "6753")
 *   25    u8 count, u32 offset, u8 entry size   for the 0x471 table
 *   31    the same for the 0x472 table          37  the same for the loader table
 *   43    u8 sign flag       44  u8 RC4 flag (non-zero: the code is sent without RC4)      45  57 reserved bytes
 *
 * Each table entry is 57 bytes: u8 size, u32 type, 20 UTF-16 characters of name, u32 data offset, u32 data size, u32 delay in
 * milliseconds. The file ends with a 4-byte CRC32 of everything before it.
 *
 * Verified 2026-12-20 against a real rk3576_loader_v1.13.109.bin made by Rockchip's boot_merger v1.38 (rkbin RK3576MINIALL.ini):
 * the header and table offsets, the chip tag bytes "6753" (0x33353736), and the checksum variant (`loaderCrc32`). Still
 * UNVERIFIED on a unit: what the boot ROM does with the stages (docs/hardware-checklist.md).
 */

export const MAX_LOADER_BYTES = 16 * 1024 * 1024;
const HEADER_BYTES = 0x66;
const ENTRY_BYTES = 57;
const MAX_TABLE_ENTRIES = 8;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;

const TAG_BOOT = 0x544f4f42;
const TAG_LDR = 0x2052444c;

export interface RockchipChip {
  readonly name: string;
  /** The ASCII digits as a 32-bit number, first digit in the high byte. */
  readonly tag: number;
}

export const RK3576: RockchipChip = { name: "RK3576", tag: 0x33353736 };

/** The published key the boot ROM's RC4 stream uses for boot code. */
export const BOOT_RC4_KEY: Readonly<Uint8Array> = Uint8Array.from([124, 78, 3, 4, 85, 5, 9, 7, 45, 44, 123, 56, 23, 13, 23, 17]);

export type LoaderEntryType = "ddr" | "usbplug" | "loader";

export interface LoaderEntry {
  readonly type: LoaderEntryType;
  readonly name: string;
  readonly data: Uint8Array;
  readonly delayMs: number;
}

export interface RockchipLoaderFile {
  readonly tag: "BOOT" | "LDR ";
  readonly version: number;
  readonly releaseTime: string;
  readonly chipText: string;
  readonly signed: boolean;
  /** True when the header says the boot code is sent without RC4. */
  readonly rc4Disabled: boolean;
  /** The 0x471 entries (DDR initialisation), the 0x472 entries (USB loader), and the flash-loader entries (not sent through the boot ROM). */
  readonly ddr: readonly LoaderEntry[];
  readonly usbplug: readonly LoaderEntry[];
  readonly flash: readonly LoaderEntry[];
  readonly bytes: number;
}

function u16(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8);
}

function u32(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
}

let crcTable: Uint32Array | undefined;

/**
 * The checksum that ends a loader file: Rockchip's own CRC-32 variant, polynomial 0x04C10DB7 (NOT the IEEE 0x04C11DB7), most
 * significant bit first, start value 0, no final inversion. Verified bit for bit against a real boot_merger v1.38 file
 * (stored 0x5C0173B3); the IEEE polynomial gives 0x16E54E82 there. Check value of "123456789": 0x889A9615.
 */
export function loaderCrc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index++) {
      let value = index << 24;
      for (let bit = 0; bit < 8; bit++) value = (value & 0x80000000) !== 0 ? (value << 1) ^ 0x04c10db7 : value << 1;
      crcTable[index] = value >>> 0;
    }
  }
  let crc = 0;
  for (const byte of bytes) crc = ((crc << 8) ^ crcTable[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  return crc >>> 0;
}

/** RC4 (key schedule and stream), returning a new array. */
export function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const state = new Uint8Array(256);
  for (let index = 0; index < 256; index++) state[index] = index;
  for (let index = 0, j = 0; index < 256; index++) {
    j = (j + state[index]! + key[index % key.length]!) & 0xff;
    [state[index], state[j]] = [state[j]!, state[index]!];
  }
  const out = new Uint8Array(data.byteLength);
  for (let at = 0, i = 0, j = 0; at < data.byteLength; at++) {
    i = (i + 1) & 0xff;
    j = (j + state[i]!) & 0xff;
    [state[i], state[j]] = [state[j]!, state[i]!];
    out[at] = data[at]! ^ state[(state[i]! + state[j]!) & 0xff]!;
  }
  return out;
}

/** CRC-16/CCITT (polynomial 0x1021, start value 0xFFFF, most significant bit first) as the boot ROM's USB boot stage checks it. UNVERIFIED on hardware. */
export function crc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** The four chip characters in reading order: the file stores them as a little-endian word, so the last byte comes first ("6753" in the file reads "3576"). */
function chipText(bytes: Uint8Array, at: number): string {
  const text = String.fromCharCode(bytes[at + 3]!, bytes[at + 2]!, bytes[at + 1]!, bytes[at]!);
  return /^[\x20-\x7e]{4}$/.test(text) ? text : `0x${u32(bytes, at).toString(16).padStart(8, "0")}`;
}

/** The chip tag either way round (a file stores it little-endian): the same four digits are the same chip. */
function sameChip(tag: number, chip: RockchipChip): boolean {
  const reversed = (((tag & 0xff) << 24) | (((tag >>> 8) & 0xff) << 16) | (((tag >>> 16) & 0xff) << 8) | ((tag >>> 24) & 0xff)) >>> 0;
  return tag === chip.tag || reversed === chip.tag;
}

function readName(bytes: Uint8Array, at: number): string {
  let text = "";
  for (let index = 0; index < 20; index++) {
    const unit = u16(bytes, at + index * 2);
    if (unit === 0) break;
    text += unit >= 0x20 && unit < 0x7f ? String.fromCharCode(unit) : "?";
  }
  return text;
}

function readTable(bytes: Uint8Array, label: string, type: LoaderEntryType, count: number, offset: number, entryBytes: number, dataEnd: number): LoaderEntry[] {
  if (count === 0) return [];
  if (count > MAX_TABLE_ENTRIES) throw new EdlError(`The loader file lists ${count} ${label} entries; at most ${MAX_TABLE_ENTRIES} are accepted.`, "refused");
  if (entryBytes !== ENTRY_BYTES) throw new EdlError(`The loader file's ${label} entries are ${entryBytes} bytes each; ${ENTRY_BYTES} are expected.`, "refused");
  if (offset < HEADER_BYTES || offset + count * entryBytes > dataEnd) throw new EdlError(`The loader file's ${label} table lies outside the file.`, "refused");
  const entries: LoaderEntry[] = [];
  for (let index = 0; index < count; index++) {
    const at = offset + index * entryBytes;
    if (bytes[at] !== ENTRY_BYTES) throw new EdlError(`A ${label} entry of the loader file declares a size of ${bytes[at]}, not ${ENTRY_BYTES}.`, "refused");
    const dataOffset = u32(bytes, at + 45);
    const dataSize = u32(bytes, at + 49);
    const delayMs = u32(bytes, at + 53);
    const name = readName(bytes, at + 5);
    if (dataSize === 0 || dataSize > MAX_ENTRY_BYTES) throw new EdlError(`The ${label} entry "${name}" of the loader file is ${dataSize} bytes; 1 to ${MAX_ENTRY_BYTES} are accepted.`, "refused");
    if (dataOffset < HEADER_BYTES || dataOffset + dataSize > dataEnd) throw new EdlError(`The ${label} entry "${name}" of the loader file lies outside the file.`, "refused");
    if (delayMs > 10_000) throw new EdlError(`The ${label} entry "${name}" asks for a delay of ${delayMs} ms; at most 10000 are accepted.`, "refused");
    entries.push({ type, name, data: bytes.subarray(dataOffset, dataOffset + dataSize), delayMs });
  }
  return entries;
}

/**
 * Parses and checks a loader file for `chip`. Refuses a file that is too large, has the wrong tag, names another chip, has an
 * entry outside the file, lacks either boot stage, or whose checksum does not match: nothing is sent to a device then.
 */
export function parseLoaderFile(bytes: Uint8Array, chip: RockchipChip = RK3576): RockchipLoaderFile {
  if (bytes.byteLength > MAX_LOADER_BYTES) throw new EdlError(`The loader file is ${bytes.byteLength} bytes; Cody reads loader files up to ${MAX_LOADER_BYTES}. Nothing was sent.`, "refused");
  if (bytes.byteLength < HEADER_BYTES + 4) throw new EdlError("The file is too short to be a Rockchip loader. Nothing was sent.", "refused");
  const tagValue = u32(bytes, 0);
  const tag = tagValue === TAG_BOOT ? "BOOT" : tagValue === TAG_LDR ? "LDR " : undefined;
  if (!tag) throw new EdlError("The file does not start with a Rockchip loader tag (\"BOOT\" or \"LDR \"), so it is not a loader file. Nothing was sent.", "refused");
  const headerBytes = u16(bytes, 4);
  if (headerBytes < HEADER_BYTES || headerBytes > bytes.byteLength) throw new EdlError(`The loader file's header declares ${headerBytes} bytes; ${HEADER_BYTES} or more are expected. Nothing was sent.`, "refused");
  const dataEnd = bytes.byteLength - 4;
  const stored = u32(bytes, dataEnd);
  const actual = loaderCrc32(bytes.subarray(0, dataEnd));
  if (stored !== actual) throw new EdlError(`The loader file's checksum does not match (the file says 0x${stored.toString(16)}, its contents give 0x${actual.toString(16)}): the file is damaged or not a loader. Nothing was sent.`, "refused");
  const chipTag = u32(bytes, 21);
  if (!sameChip(chipTag, chip)) throw new EdlError(`The loader file is for the chip "${chipText(bytes, 21)}", not ${chip.name}. Nothing was sent.`, "refused");
  const ddr = readTable(bytes, "0x471", "ddr", bytes[25]!, u32(bytes, 26), bytes[30]!, dataEnd);
  const usbplug = readTable(bytes, "0x472", "usbplug", bytes[31]!, u32(bytes, 32), bytes[36]!, dataEnd);
  const flash = readTable(bytes, "loader", "loader", bytes[37]!, u32(bytes, 38), bytes[42]!, dataEnd);
  if (ddr.length === 0 || usbplug.length === 0) throw new EdlError("The loader file lacks the memory-initialisation entry (0x471) or the USB loader entry (0x472) the boot ROM is given. Nothing was sent.", "refused");
  const year = u16(bytes, 14);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return {
    tag,
    version: u32(bytes, 6),
    releaseTime: `${year}-${pad(bytes[16]!)}-${pad(bytes[17]!)} ${pad(bytes[18]!)}:${pad(bytes[19]!)}:${pad(bytes[20]!)}`,
    chipText: chipText(bytes, 21),
    signed: bytes[43] !== 0,
    rc4Disabled: bytes[44] !== 0,
    ddr,
    usbplug,
    flash,
    bytes: bytes.byteLength,
  };
}

/** The declaration lines for a loader file about to be sent: what it holds, by entry name and size. */
export function describeLoaderFile(file: RockchipLoaderFile, sha256: string, chip: RockchipChip = RK3576): string[] {
  const entry = (item: LoaderEntry): string => `${item.name} (${item.data.byteLength} bytes)`;
  return [
    `Loader file "${file.tag.trim()}", ${file.bytes} bytes, SHA-256 ${sha256}, built ${file.releaseTime}, version 0x${file.version.toString(16)}.`,
    `File contains ${chip.name}: yes (chip tag "${file.chipText}").`,
    `Sent through the boot ROM: memory initialisation ${file.ddr.map(entry).join(", ")}, then USB loader ${file.usbplug.map(entry).join(", ")}. ${file.flash.length > 0 ? `Not sent: flash loader ${file.flash.map(entry).join(", ")}.` : ""}`.trim(),
    file.rc4Disabled ? "The file says its boot code is sent without RC4." : "The file's boot code is sent RC4-encoded with the boot ROM's published fixed key, as the boot ROM expects.",
    file.signed ? "The file is marked as signed; the boot ROM checks the signature itself and refuses code it does not accept." : "The file is not marked as signed.",
  ];
}
