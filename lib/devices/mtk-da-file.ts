import { MT6768, MtkError } from "./mtk-brom";

/**
 * The vendor's all-in-one MediaTek download-agent file, and the DRAM settings inside a preloader image. Both are public
 * layouts that the vendor's own flashing tools read; the user supplies both files, and Cody never bundles one.
 *
 * File layout (little-endian): a 0x68-byte header that starts with the text "MTK_" (e.g. `MTK_AllInOne_DA_v3`), a 32-bit
 * count of chip entries at 0x68, then the entries from 0x6C. An entry is 0xDC bytes (0xD8 in the older layout, which has no
 * software-version field and marks itself with 0xDADA in the position the newer layout's entry would start at):
 *
 *   u16 magic (0xDADA)  u16 hwCode  u16 hwSubCode  u16 hwVersion  [u16 swVersion  u16 reserved]
 *   u16 pageSize  u16 reserved  u16 firstRegion  u16 regionCount   then regionCount x 20-byte regions
 *
 * A region is five u32: file offset, length, load address, start offset, signature length. The first-stage agent is region
 * 1 and the second-stage agent region 2; region 0 is something else and is not used.
 */

const HEADER_BYTES = 0x68;
const ENTRIES_AT = 0x6c;
const ENTRY_BYTES = 0xdc;
const OLD_ENTRY_BYTES = 0xd8;
const ENTRY_MAGIC = 0xdada;
const REGION_BYTES = 20;
const MAX_ENTRIES = 64;
const MAX_REGIONS = 10;

export interface DaRegion {
  /** The bytes as they are in the file, signature included. */
  readonly data: Uint8Array;
  readonly loadAddress: number;
  readonly signatureLength: number;
}

export interface DaEntry {
  readonly hwCode: number;
  readonly hwSubCode: number;
  readonly hwVersion: number;
  /** Null in the older layout, which has no software-version field. */
  readonly swVersion: number | null;
  /** Region 1 and region 2. */
  readonly stage1: DaRegion;
  readonly stage2: DaRegion;
}

export interface DaFile {
  /** The header text, for the declaration. */
  readonly label: string;
  readonly entries: readonly DaEntry[];
  /** True for the XML-based "v6" agent format, which uses another protocol; Cody speaks only the earlier one. */
  readonly xml: boolean;
}

function u16(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8);
}

function u32(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
}

function refuse(message: string): never {
  throw new MtkError(message, "refused");
}

/** Reads the file's structure. It refuses a file that is not this layout, or whose offsets leave the file. */
export function parseDaFile(bytes: Uint8Array): DaFile {
  if (bytes.byteLength < ENTRIES_AT + OLD_ENTRY_BYTES) refuse("The file is too small to be a MediaTek download-agent package. Nothing was sent.");
  const label = new TextDecoder("ascii").decode(bytes.subarray(0, 0x20)).replace(/\0[\s\S]*$/, "").replace(/[^\x20-\x7e]/g, "?");
  if (!label.startsWith("MTK_")) refuse("The file does not start with a MediaTek download-agent header (MTK_...). It is not an all-in-one DA package. Nothing was sent.");
  const xml = new TextDecoder("ascii").decode(bytes.subarray(0, HEADER_BYTES)).includes("MTK_DA_v6");
  const count = u32(bytes, HEADER_BYTES);
  if (count === 0 || count > MAX_ENTRIES) refuse(`The package lists ${count} chip entries; 1 to ${MAX_ENTRIES} are expected, so it is not this layout. Nothing was sent.`);
  const old = u16(bytes, ENTRIES_AT + OLD_ENTRY_BYTES) === ENTRY_MAGIC;
  const stride = old ? OLD_ENTRY_BYTES : ENTRY_BYTES;
  if (ENTRIES_AT + count * stride > bytes.byteLength) refuse("The package's entry table runs past the end of the file. Nothing was sent.");
  const entries: DaEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const base = ENTRIES_AT + index * stride;
    if (u16(bytes, base) !== ENTRY_MAGIC) refuse(`Entry ${index + 1} of the package does not start with the expected marker, so the file is not this layout. Nothing was sent.`);
    let at = base + 2;
    const hwCode = u16(bytes, at);
    const hwSubCode = u16(bytes, at + 2);
    const hwVersion = u16(bytes, at + 4);
    at += 6;
    let swVersion: number | null = null;
    if (!old) {
      swVersion = u16(bytes, at);
      at += 4;
    }
    // Page size and a reserved field, then the index of the first region and the number of regions.
    const regionCount = u16(bytes, at + 6);
    at += 8;
    if (regionCount < 3 || regionCount > MAX_REGIONS) refuse(`Entry ${index + 1} (chip 0x${hwCode.toString(16)}) has ${regionCount} regions; the two agent stages need at least three, so it is not this layout. Nothing was sent.`);
    const regions: DaRegion[] = [];
    for (let region = 0; region < regionCount; region += 1) {
      const where = at + region * REGION_BYTES;
      const offset = u32(bytes, where);
      const length = u32(bytes, where + 4);
      const loadAddress = u32(bytes, where + 8);
      const signatureLength = u32(bytes, where + 16);
      if (offset > bytes.byteLength || length > bytes.byteLength - offset) refuse(`Region ${region} of the entry for chip 0x${hwCode.toString(16)} lies outside the file. Nothing was sent.`);
      if (signatureLength > length) refuse(`Region ${region} of the entry for chip 0x${hwCode.toString(16)} claims a signature longer than itself. Nothing was sent.`);
      regions.push({ data: bytes.subarray(offset, offset + length), loadAddress, signatureLength });
    }
    entries.push({ hwCode, hwSubCode, hwVersion, swVersion, stage1: regions[1]!, stage2: regions[2]! });
  }
  return { label, entries, xml };
}

export interface DaSelection {
  readonly entry: DaEntry;
  /** Which of the entries' hardware codes matched: the vendor's 0x6768 or the boot ROM's own 0x0707. */
  readonly matchedHwCode: number;
}

/** The chips a package covers, for the declaration ("MT6768: yes"). */
export function containsMt6768(file: DaFile): boolean {
  return file.entries.some((entry) => MT6768.daHwCodes.includes(entry.hwCode));
}

export function listChips(file: DaFile): string {
  const codes = [...new Set(file.entries.map((entry) => `0x${entry.hwCode.toString(16).padStart(4, "0")}`))];
  return codes.length > 12 ? `${codes.slice(0, 12).join(", ")} and ${codes.length - 12} more` : codes.join(", ");
}

/**
 * The entry for this chip. When a package has several for the chip (one per silicon revision) the one whose hardware and
 * software versions match the device's is taken, otherwise the newest that is not newer than the device.
 */
export function selectEntry(file: DaFile, device: { readonly hwVersion: number | null; readonly swVersion: number | null }): DaSelection {
  if (file.xml) refuse("This package is the XML-based download-agent format (\"v6\"), which uses a different protocol from the one Cody speaks. Use the older all-in-one DA package for this chip. Nothing was sent.");
  const candidates = file.entries.filter((entry) => MT6768.daHwCodes.includes(entry.hwCode));
  if (candidates.length === 0) {
    refuse(`This package has no entry for ${MT6768.name} (hardware code 0x6768 or 0x0707); it covers ${listChips(file)}. Nothing was sent.`);
  }
  const hw = device.hwVersion;
  const sw = device.swVersion;
  const exact = candidates.find((entry) => entry.hwVersion === hw && (entry.swVersion === null || entry.swVersion === sw));
  const notNewer = candidates
    .filter((entry) => hw === null || entry.hwVersion <= hw)
    .sort((left, right) => right.hwVersion - left.hwVersion || (right.swVersion ?? 0) - (left.swVersion ?? 0))[0];
  const entry = exact ?? notNewer;
  if (!entry) refuse(`This package's entries for ${MT6768.name} are all for newer silicon than this device (hardware version 0x${(hw ?? 0).toString(16)}). Nothing was sent.`);
  return { entry, matchedHwCode: entry.hwCode };
}

// ---- the DRAM settings inside a preloader --------------------------------------------------------------------------

/** The marker of the preloader's file header (a three-letter tag, a version byte and the header size 0x38). */
const PRELOADER_MARKER = [0x4d, 0x4d, 0x4d, 0x01, 0x38, 0x00, 0x00, 0x00];
const EMI_TAG = "MTK_BLOADER_INFO_v";

function indexOfSequence(haystack: Uint8Array, needle: readonly number[]): number {
  const last = haystack.byteLength - needle.length;
  outer: for (let at = 0; at <= last; at += 1) {
    for (let step = 0; step < needle.length; step += 1) {
      if (haystack[at + step] !== needle[step]) continue outer;
    }
    return at;
  }
  return -1;
}

/**
 * The memory-controller settings a boot ROM needs before the first-stage agent can use DRAM (a unit booted straight into the
 * boot ROM has not trained it): the block the preloader carries at the end of its image, found through its file header. A
 * file that does not have that structure is refused rather than guessed at.
 */
export function extractDramSettings(preloader: Uint8Array): Uint8Array {
  const at = indexOfSequence(preloader, PRELOADER_MARKER);
  if (at < 0 || at + 0x30 > preloader.byteLength) refuse("The preloader file has no MediaTek file header, so its memory settings cannot be found. Choose the preloader image from the device's own firmware. Nothing was sent.");
  const length = u32(preloader, at + 0x20);
  const signatureLength = u32(preloader, at + 0x2c);
  if (length <= signatureLength || at + length - signatureLength > preloader.byteLength) refuse("The preloader's header describes an image that does not fit in the file. Nothing was sent.");
  let body = preloader.subarray(at, at + length - signatureLength);
  let dramSize = u32(body, body.byteLength - 4);
  if (dramSize === 0 && body.byteLength > 0x800 + 4) {
    body = body.subarray(0, body.byteLength - 0x800);
    dramSize = u32(body, body.byteLength - 4);
  }
  if (dramSize === 0 || dramSize + 4 > body.byteLength) refuse("The preloader does not carry a usable block of memory settings. Nothing was sent.");
  const settings = body.subarray(body.byteLength - dramSize - 4, body.byteLength - 4);
  if (new TextDecoder("ascii").decode(settings.subarray(0, EMI_TAG.length)) !== EMI_TAG) refuse("The preloader's memory-settings block is not in a layout Cody recognises. Nothing was sent.");
  return settings;
}
