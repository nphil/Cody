import {
  GUID,
  MAX_MANIFEST_BYTES,
  MAX_SECTOR,
  SHA256_HEX,
  bad,
  fields,
  maybeText,
  parseTables,
  refuse,
  textField,
  wholeField,
  type PlannedSet,
  type RestorePolicy,
  type SetPartition,
  type SetRegion,
} from "./edl-manifest";
import { classifyRockchipPartition } from "./rockchip-protect";

/**
 * The manifest of a Rockchip backup set. The tables, partitions, plan and restore ordering are the EDL set's own
 * (`edl-manifest.ts`); what differs is how the unit is named. A set records WHICH identity it used:
 *
 *   chip-uid   the chip's unique ID, read from the loader through one read-only command (rockchip-usb.ts). A restore refuses a
 *              device whose ID differs or cannot be read.
 *   fallback   the loader would not give the ID, so the set names the unit by its chip information, flash ID, capacity, disk GUID
 *              and USB serial number. A restore can only check that these agree, and says so: Cody cannot prove it is the same unit.
 */

export const ROCKCHIP_SET_FORMAT = "cody-rockchip-backup-set";
export const ROCKCHIP_SET_VERSION = 1;

/**
 * Partitions that are never written (and guarded partitions the restore was not told to allow) are still read and saved in a
 * set, but a restore leaves them as they are and says so. Their entries in the live partition table must be the set's.
 * `allowed` is the request's `options.allowGuarded`.
 */
export function rockchipPolicy(allowed: readonly string[]): RestorePolicy {
  return { classify: (name) => classifyRockchipPartition(name, allowed), refused: "skip" };
}

export interface RockchipSetUnit {
  readonly identity: "chip-uid" | "fallback";
  /** The 16-byte chip unique ID in hex; null in a fallback set. */
  readonly uid: string | null;
  /** The 16-byte chip information in hex. */
  readonly chipInfo: string;
  /** The 5-byte flash ID in hex. */
  readonly flashId: string;
  readonly flashSectors: number;
  readonly usbSerial: string | null;
  readonly diskGuid: string;
}

export interface RockchipSetManifest extends PlannedSet {
  readonly format: typeof ROCKCHIP_SET_FORMAT;
  readonly version: typeof ROCKCHIP_SET_VERSION;
  readonly createdAt: string;
  readonly unit: RockchipSetUnit;
  readonly geometry: { readonly sectorSize: number; readonly measuredSectors: number };
  /** The loader file that was used: informational. */
  readonly loader: { readonly sha256: string | null };
  readonly gpt: { readonly primary: SetRegion; readonly backup: SetRegion };
  readonly partitions: readonly SetPartition[];
  readonly restorable: boolean;
  readonly notRestorableBecause: readonly string[];
}

export interface RockchipManifestInput {
  readonly createdAt: string;
  readonly unit: RockchipSetUnit;
  readonly measuredSectors: number;
  readonly loaderSha256: string | null;
  readonly primary: SetRegion;
  readonly backup: SetRegion;
  readonly partitions: readonly SetPartition[];
  readonly problems: readonly string[];
}

export function buildRockchipManifest(input: RockchipManifestInput): RockchipSetManifest {
  const reasons: string[] = [...input.problems];
  return {
    format: ROCKCHIP_SET_FORMAT,
    version: ROCKCHIP_SET_VERSION,
    createdAt: input.createdAt,
    unit: input.unit,
    geometry: { sectorSize: 512, measuredSectors: input.measuredSectors },
    loader: { sha256: input.loaderSha256 },
    gpt: { primary: input.primary, backup: input.backup },
    partitions: input.partitions,
    restorable: reasons.length === 0,
    notRestorableBecause: reasons,
  };
}

export function encodeRockchipManifest(manifest: RockchipSetManifest): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
}

function hexField(source: Readonly<Record<string, unknown>>, key: string, path: string, bytes: number): string | null {
  const text = maybeText(source, key, path, bytes * 2);
  if (text === null) return null;
  if (!new RegExp(`^[0-9a-f]{${bytes * 2}}$`, "i").test(text)) bad(`${path}.${key}`, `${bytes} bytes as ${bytes * 2} hex digits`);
  return text.toLowerCase();
}

/** Parses and checks a manifest's own fields. It says nothing yet about whether the saved files agree with it. */
export function parseRockchipManifest(text: string): RockchipSetManifest {
  if (text.length > MAX_MANIFEST_BYTES) refuse(`The manifest is ${text.length} characters long; a backup set's manifest is far smaller. Nothing was written.`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return refuse("The file is not valid JSON, so it is not a Cody backup set manifest. Nothing was written.");
  }
  const root = fields(raw, "the manifest");
  if (root.format !== ROCKCHIP_SET_FORMAT) refuse("The file is not a Cody Rockchip backup set manifest. Nothing was written.");
  if (root.version !== ROCKCHIP_SET_VERSION) refuse(`The manifest is version ${String(root.version).slice(0, 12)}, which this Cody does not understand. Nothing was written.`);

  const unit = fields(root.unit, "unit");
  const diskGuid = textField(unit, "diskGuid", "unit", 36).toUpperCase();
  if (!GUID.test(diskGuid)) bad("unit.diskGuid", "a GUID");
  const identity = unit.identity;
  if (identity !== "chip-uid" && identity !== "fallback") bad("unit.identity", '"chip-uid" or "fallback"');
  const uid = hexField(unit, "uid", "unit", 16);
  if (identity === "chip-uid" && uid === null) bad("unit.uid", "the chip's unique ID (the set says it was identified by it)");
  if (identity === "fallback" && uid !== null) bad("unit.uid", "empty (the set says it was identified without a chip ID)");
  const chipInfo = hexField(unit, "chipInfo", "unit", 16);
  const flashId = hexField(unit, "flashId", "unit", 5);
  if (chipInfo === null || flashId === null) bad("unit", "the chip information and the flash ID");
  const geometry = fields(root.geometry, "geometry");
  if (geometry.sectorSize !== 512) bad("geometry.sectorSize", "512 (an eMMC's sector size)");
  const measuredSectors = wholeField(geometry, "measuredSectors", "geometry", 1, MAX_SECTOR);
  const loader = fields(root.loader, "loader");
  const loaderSha256 = maybeText(loader, "sha256", "loader", 64);
  if (loaderSha256 !== null && !SHA256_HEX.test(loaderSha256)) bad("loader.sha256", "a SHA-256 in lower-case hex");

  const { gpt, partitions } = parseTables(root, measuredSectors);
  const reasons = Array.isArray(root.notRestorableBecause) ? root.notRestorableBecause.filter((item): item is string => typeof item === "string").slice(0, 32) : [];
  const usbSerial = maybeText(unit, "usbSerial", "unit", 64);
  return {
    format: ROCKCHIP_SET_FORMAT,
    version: ROCKCHIP_SET_VERSION,
    createdAt: textField(root, "createdAt", "the manifest", 40),
    unit: {
      identity,
      uid,
      chipInfo: chipInfo!,
      flashId: flashId!,
      flashSectors: wholeField(unit, "flashSectors", "unit", 1, MAX_SECTOR),
      usbSerial,
      diskGuid,
    },
    geometry: { sectorSize: 512, measuredSectors },
    loader: { sha256: loaderSha256 },
    gpt,
    partitions,
    restorable: root.restorable === true,
    notRestorableBecause: reasons,
  };
}

/** What a unit looks like to the loader right now, in the terms a set records. */
export interface LiveUnit {
  readonly uid: string | null;
  readonly chipInfo: string;
  readonly flashId: string;
  readonly flashSectors: number;
  readonly usbSerial: string | null;
}

/**
 * The loader's account of the unit against the set's. Empty when they agree. A set identified by the chip's unique ID needs the
 * same ID back (a loader that cannot give one is a mismatch, never a pass); a fallback set compares what it recorded.
 */
export function rockchipIdentityMismatches(manifest: RockchipSetManifest, live: LiveUnit): string[] {
  const { unit } = manifest;
  const problems: string[] = [];
  if (unit.identity === "chip-uid") {
    if (live.uid === null) problems.push(`chip unique ID: the set is from the unit with ID ${unit.uid}, but this loader gave no ID, so the unit cannot be confirmed`);
    else if (live.uid !== unit.uid) problems.push(`chip unique ID: the set is from ${unit.uid}, this device reports ${live.uid}`);
  }
  if (unit.chipInfo !== live.chipInfo) problems.push(`chip information: the set is from ${unit.chipInfo}, this device reports ${live.chipInfo}`);
  if (unit.flashId !== live.flashId) problems.push(`flash ID: the set is from ${unit.flashId}, this device reports ${live.flashId}`);
  if (unit.flashSectors !== live.flashSectors) problems.push(`flash capacity: the set is from ${unit.flashSectors} sectors, this device reports ${live.flashSectors}`);
  if (unit.identity === "fallback" && unit.usbSerial !== null && unit.usbSerial !== live.usbSerial) {
    problems.push(`USB serial number: the set is from ${unit.usbSerial}, this device reports ${live.usbSerial ?? "none"}`);
  }
  return problems;
}

/** What a restore of this set can and cannot prove about the unit, in words for the summary. */
export function identityProof(manifest: RockchipSetManifest): string {
  return manifest.unit.identity === "chip-uid"
    ? `Unit check passed: chip unique ID ${manifest.unit.uid}, flash ID ${manifest.unit.flashId}, disk GUID ${manifest.unit.diskGuid} all match the set.`
    : `Unit check passed on chip information, flash ID, capacity and disk GUID only. This set has no chip unique ID, so Cody cannot prove it is the same physical unit.`;
}
