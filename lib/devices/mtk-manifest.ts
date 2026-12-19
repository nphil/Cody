import {
  GUID,
  MAX_MANIFEST_BYTES,
  SHA256_HEX,
  bad,
  fields,
  maybeText,
  parseTables,
  refuse,
  textField,
  wholeField,
  MAX_SECTOR,
  type PlannedSet,
  type RestorePolicy,
  type SetPartition,
  type SetRegion,
} from "./edl-manifest";
import { classifyMtkPartition } from "./mtk-protect";

/**
 * The manifest of a MediaTek backup set. The tables, partitions, plan and restore ordering are the EDL set's own
 * (`edl-manifest.ts`); what differs is which unit the files came from: the chip's hardware code and ME_ID (read from the boot
 * stage, so only a set taken from a freshly connected device can be restored), the eMMC's CID, and the disk GUID.
 */

export const MTK_SET_FORMAT = "cody-mtk-backup-set";
export const MTK_SET_VERSION = 1;

/**
 * Partitions on the permanent-refusal list are still read and saved in a set (they are part of the record), but a restore never
 * writes them: it leaves them as they are and says so. Their entries in the live partition table must be the set's.
 */
export const MTK_POLICY: RestorePolicy = { classify: classifyMtkPartition, refused: "skip" };

export interface MtkSetUnit {
  /** The chip's hardware code, from the boot stage. */
  readonly hwCode: number;
  /** The 16-byte ME_ID in hex: readable only from the boot ROM or preloader, before an agent runs. */
  readonly meId: string | null;
  readonly socId: string | null;
  /** The agent's own unit id; informational. */
  readonly hrid: string | null;
  /** The eMMC's raw 16-byte CID in hex. */
  readonly emmcCid: string | null;
  readonly emmcProduct: string | null;
  readonly diskGuid: string;
}

export interface MtkSetManifest extends PlannedSet {
  readonly format: typeof MTK_SET_FORMAT;
  readonly version: typeof MTK_SET_VERSION;
  readonly createdAt: string;
  readonly unit: MtkSetUnit;
  readonly geometry: { readonly sectorSize: number; readonly measuredSectors: number };
  /** The download agent package that was used: informational. */
  readonly agent: { readonly packageSha256: string | null };
  readonly gpt: { readonly primary: SetRegion; readonly backup: SetRegion };
  readonly partitions: readonly SetPartition[];
  readonly restorable: boolean;
  readonly notRestorableBecause: readonly string[];
}

export interface MtkManifestInput {
  readonly createdAt: string;
  readonly unit: MtkSetUnit;
  readonly measuredSectors: number;
  readonly packageSha256: string | null;
  readonly primary: SetRegion;
  readonly backup: SetRegion;
  readonly partitions: readonly SetPartition[];
  readonly problems: readonly string[];
}

export function buildMtkManifest(input: MtkManifestInput): MtkSetManifest {
  const reasons: string[] = [...input.problems];
  if (input.unit.meId === null) {
    reasons.push("The boot stage's ME_ID was not read: a download agent was already running when this set was taken. Take it again from a device freshly powered on into BROM or preloader mode, with the package chosen.");
  }
  if (input.unit.emmcCid === null) reasons.push("The agent did not report the eMMC's CID.");
  return {
    format: MTK_SET_FORMAT,
    version: MTK_SET_VERSION,
    createdAt: input.createdAt,
    unit: input.unit,
    geometry: { sectorSize: 512, measuredSectors: input.measuredSectors },
    agent: { packageSha256: input.packageSha256 },
    gpt: { primary: input.primary, backup: input.backup },
    partitions: input.partitions,
    restorable: reasons.length === 0,
    notRestorableBecause: reasons,
  };
}

export function encodeMtkManifest(manifest: MtkSetManifest): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
}

function hexField(source: Readonly<Record<string, unknown>>, key: string, path: string, bytes: number): string | null {
  const text = maybeText(source, key, path, bytes * 2);
  if (text === null) return null;
  if (!new RegExp(`^[0-9a-f]{${bytes * 2}}$`, "i").test(text)) bad(`${path}.${key}`, `${bytes} bytes as ${bytes * 2} hex digits`);
  return text.toLowerCase();
}

/** Parses and checks a manifest's own fields. It says nothing yet about whether the saved files agree with it. */
export function parseMtkManifest(text: string): MtkSetManifest {
  if (text.length > MAX_MANIFEST_BYTES) refuse(`The manifest is ${text.length} characters long; a backup set's manifest is far smaller. Nothing was written.`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return refuse("The file is not valid JSON, so it is not a Cody backup set manifest. Nothing was written.");
  }
  const root = fields(raw, "the manifest");
  if (root.format !== MTK_SET_FORMAT) refuse("The file is not a Cody MediaTek backup set manifest. Nothing was written.");
  if (root.version !== MTK_SET_VERSION) refuse(`The manifest is version ${String(root.version).slice(0, 12)}, which this Cody does not understand. Nothing was written.`);

  const unit = fields(root.unit, "unit");
  const diskGuid = textField(unit, "diskGuid", "unit", 36).toUpperCase();
  if (!GUID.test(diskGuid)) bad("unit.diskGuid", "a GUID");
  const hrid = maybeText(unit, "hrid", "unit", 64);
  if (hrid !== null && !/^(?:[0-9a-f]{2}){1,32}$/i.test(hrid)) bad("unit.hrid", "hex digits");
  const geometry = fields(root.geometry, "geometry");
  if (geometry.sectorSize !== 512) bad("geometry.sectorSize", "512 (an eMMC's sector size)");
  const measuredSectors = wholeField(geometry, "measuredSectors", "geometry", 1, MAX_SECTOR);
  const agent = fields(root.agent, "agent");
  const packageSha256 = maybeText(agent, "packageSha256", "agent", 64);
  if (packageSha256 !== null && !SHA256_HEX.test(packageSha256)) bad("agent.packageSha256", "a SHA-256 in lower-case hex");

  const { gpt, partitions } = parseTables(root, measuredSectors);
  const reasons = Array.isArray(root.notRestorableBecause) ? root.notRestorableBecause.filter((item): item is string => typeof item === "string").slice(0, 32) : [];
  return {
    format: MTK_SET_FORMAT,
    version: MTK_SET_VERSION,
    createdAt: textField(root, "createdAt", "the manifest", 40),
    unit: {
      hwCode: wholeField(unit, "hwCode", "unit", 0, 0xffff),
      meId: hexField(unit, "meId", "unit", 16),
      socId: hexField(unit, "socId", "unit", 32) ?? hexField(unit, "socId", "unit", 16),
      hrid,
      emmcCid: hexField(unit, "emmcCid", "unit", 16),
      emmcProduct: maybeText(unit, "emmcProduct", "unit", 64),
      diskGuid,
    },
    geometry: { sectorSize: 512, measuredSectors },
    agent: { packageSha256 },
    gpt,
    partitions,
    restorable: root.restorable === true,
    notRestorableBecause: reasons,
  };
}

/** What a restore cannot do without: the set must name the unit well enough to be compared. Empty when it does. */
export function mtkIdentityGaps(manifest: MtkSetManifest): string[] {
  const gaps: string[] = [];
  if (manifest.unit.meId === null) gaps.push("the boot stage's ME_ID");
  if (manifest.unit.emmcCid === null) gaps.push("the eMMC's CID");
  return gaps;
}

/** The boot stage's account of the chip against the set's. Empty when they agree. */
export function mtkBootMismatches(manifest: MtkSetManifest, identity: { readonly hwCode: number; readonly meId: string | null }): string[] {
  const problems: string[] = [];
  if (manifest.unit.hwCode !== identity.hwCode) problems.push(`hardware code: the set is from 0x${manifest.unit.hwCode.toString(16)}, this device reports 0x${identity.hwCode.toString(16)}`);
  if (identity.meId === null) problems.push("ME_ID: the boot stage did not report one, so it cannot be compared");
  else if (manifest.unit.meId !== identity.meId.toLowerCase()) problems.push(`ME_ID: the set is from ${manifest.unit.meId ?? "an unknown unit"}, this device reports ${identity.meId.toLowerCase()}`);
  return problems;
}

/** The agent's account of the storage against the set's. Empty when they agree. */
export function mtkStorageMismatches(manifest: MtkSetManifest, emmc: { readonly cid: string; readonly productName: string | null }, totalSectors: number): string[] {
  const problems: string[] = [];
  if (manifest.unit.emmcCid !== emmc.cid.toLowerCase()) problems.push(`eMMC CID: the set is from ${manifest.unit.emmcCid ?? "an unknown part"}, this device reports ${emmc.cid.toLowerCase()}`);
  if (manifest.unit.emmcProduct !== null && emmc.productName !== null && manifest.unit.emmcProduct !== emmc.productName) {
    problems.push(`eMMC product name: the set is from ${manifest.unit.emmcProduct}, this device reports ${emmc.productName}`);
  }
  if (manifest.geometry.measuredSectors !== totalSectors) problems.push(`capacity: the set is from a disk of ${manifest.geometry.measuredSectors} sectors, this device reports ${totalSectors}`);
  return problems;
}
