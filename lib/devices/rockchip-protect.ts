import { classifyProtectedRegionName } from "./hardware-safety";
import type { PartitionClass } from "./edl-protect";
import { EdlError } from "./edl-link";

/**
 * Which Rockchip areas and partitions a write may name, and what it takes. The same levels as `classifyEdlPartition`
 * (edl-protect.ts), with a fourth idea built from them: a GUARDED partition is `refused` unless the request names it in
 * `options.allowGuarded`, and then it is `protected` (allowed, noted as PROTECTED in the log).
 *
 *   never written   sectors 0-16383 of the user area (the partition table at the start, the idbloader at sector 64 and the
 *                   vendor storage after it), the `security` partition, the vendor storage partition by any of its names,
 *                   and anything named like an eFuse or OTP. They are READ and backed up; Cody never writes them back.
 *   guarded         `misc`, `uboot`, `trust`, `vbmeta*`: what a Rockchip unit boots through or is told to boot by. Written only
 *                   when the request carries `options.allowGuarded` naming that exact partition.
 *   protected       the partition table names, and the rest of the boot chain a bad write could break.
 *   ordinary        everything else.
 *
 * Names are compared lower-case with an A/B slot suffix (`_a`, `_b`) removed. The names are the ones Rockchip's public
 * partition layouts use; nothing here is copied from another tool.
 */

/** Sectors of the user area Cody never writes: the partition table, the idbloader and the vendor storage. */
export const RESERVED_SECTORS = 16384;
/** The part of the reserved area that holds the partition table (protective MBR, header, entries): only a whole-set restore writes it. The idbloader starts at sector 64. */
export const TABLE_SECTORS = 64;

/** The `options` key that names the guarded partitions a request may touch. */
export const ALLOW_GUARDED_OPTION = "allowGuarded";

const GUARDED = /^(?:misc|uboot|trust|vbmeta[a-z0-9_]*)$/;
/** Names guarded partitions go by, for the card to list (the pattern above, as words). */
export const ROCKCHIP_GUARDED_NAMES: readonly string[] = ["misc", "uboot", "trust", "vbmeta*"];

const NEVER_WRITTEN: Readonly<Record<string, string>> = {
  security: "the unit's security data",
  vendor_storage: "the vendor storage (per-unit identity and calibration data)",
  vendorstorage: "the vendor storage (per-unit identity and calibration data)",
  "vendor-storage": "the vendor storage (per-unit identity and calibration data)",
  vnvm: "the vendor storage (per-unit identity and calibration data)",
  idbloader: "the idbloader, the first code the boot ROM runs",
  idblock: "the idbloader, the first code the boot ROM runs",
  loader1: "the idbloader, the first code the boot ROM runs",
};

const EFUSE_OR_OTP = /^(?:e-?fuse|otp)/i;
/** `boot0`, `boot1`, `rpmb` and the kernel's names for them. */
const BOOT_AREA_OR_RPMB = /^(?:rpmb|boot[012]|mmcblk\d+(?:boot\d*|rpmb))(?:[_:-].*)?$/i;
const PARTITION_TABLE: Readonly<Record<string, true>> = { gpt: true, pgpt: true, sgpt: true, primarygpt: true, backupgpt: true };
const BOOT_CHAIN: Readonly<Record<string, true>> = { loader2: true, resource: true, boot_para: true, baseparameter: true, dtbo: true, init_boot: true };

function baseName(name: string): string {
  return name.trim().toLowerCase().replace(/[_-][ab]$/, "");
}

/** True for a partition that is written only on an explicit `options.allowGuarded`. */
export function isGuardedName(name: string): boolean {
  return GUARDED.test(baseName(name));
}

/** True for a partition (by name) that is never written. */
export function isNeverWrittenName(name: string): boolean {
  const base = baseName(name);
  return Object.hasOwn(NEVER_WRITTEN, base) || EFUSE_OR_OTP.test(base) || BOOT_AREA_OR_RPMB.test(name.trim());
}

/**
 * The guarded names a request allows: `options.allowGuarded` as one exact partition name or a list of them. Anything else
 * in it is refused, so a typo cannot silently allow nothing or everything.
 */
export function allowedGuarded(options: Record<string, unknown> | undefined): readonly string[] {
  const raw = options?.[ALLOW_GUARDED_OPTION];
  if (raw === undefined) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0 || list.length > 64 || list.some((item) => typeof item !== "string" || item.trim() === "" || item.length > 64)) {
    throw new EdlError(`options.${ALLOW_GUARDED_OPTION} must be an exact partition name, or a list of them.`, "refused");
  }
  return list as string[];
}

/**
 * The class of a partition. `allowed` is what the request names in `options.allowGuarded`; a guarded partition is
 * `protected` only when its exact name is in it.
 */
export function classifyRockchipPartition(name: string, allowed: readonly string[] = []): PartitionClass {
  const trimmed = name.trim();
  const base = baseName(name);
  if (Object.hasOwn(NEVER_WRITTEN, base)) {
    return { level: "refused", reason: `"${name}" holds ${NEVER_WRITTEN[base]}. Cody reads and backs it up but never writes it, and there is no override.` };
  }
  if (BOOT_AREA_OR_RPMB.test(trimmed)) {
    return { level: "refused", reason: `"${name}" is named like an eMMC boot area or RPMB. Those are not part of the user area Cody writes by partition name, and there is no override for them.` };
  }
  if (EFUSE_OR_OTP.test(base)) {
    return { level: "refused", reason: `"${name}" is named like an eFuse or one-time-programmable area. Cody never touches fuses, and there is no override.` };
  }
  if (GUARDED.test(base)) {
    if (allowed.includes(trimmed)) {
      return { level: "protected", reason: `"${name}" is a guarded partition (${ROCKCHIP_GUARDED_NAMES.join(", ")}) that this request allowed by name. A bad write can leave the unit unable to start.` };
    }
    return { level: "refused", reason: `"${name}" is a guarded partition (${ROCKCHIP_GUARDED_NAMES.join(", ")}): what the unit boots through or is told to boot by. It is written only when the request carries options.${ALLOW_GUARDED_OPTION} naming exactly "${trimmed}".` };
  }
  if (Object.hasOwn(PARTITION_TABLE, base)) {
    return { level: "protected", reason: `"${name}" is a partition table. Rewriting it changes where every partition is; restoring a whole backup set is the way to replace it.` };
  }
  if (Object.hasOwn(BOOT_CHAIN, base) || classifyProtectedRegionName(name) !== undefined) {
    return { level: "protected", reason: `"${name}" is part of the boot chain. A bad write can leave the device unable to start; a Rockchip unit can usually still be reached through MaskROM, but not always.` };
  }
  return { level: "ordinary" };
}

/**
 * Why a range of the user area may not be written, or undefined. Sectors 0-16383 are never written, with one carve-out:
 * the partition table at sectors 0-63 (below the idbloader), which only a whole-set restore rewrites. A range that
 * touches the rest of the reserved area, even partly, is refused.
 */
export function reservedRangeProblem(firstSector: number, sectors: number): string | undefined {
  const end = firstSector + sectors;
  if (firstSector >= RESERVED_SECTORS) return undefined;
  if (end <= TABLE_SECTORS) return undefined;
  return `Sectors ${firstSector}-${end - 1} touch the first ${RESERVED_SECTORS} sectors of the disk, where the idbloader and the vendor storage live. Cody never writes there (only the partition table, sectors 0-${TABLE_SECTORS - 1}, is rewritten, and only by restoring a whole backup set).`;
}
