import { classifyProtectedRegionName } from "./hardware-safety";
import type { PartitionClass } from "./edl-protect";

/**
 * Which MediaTek partitions a write may name, and what it takes. The same three levels as `classifyEdlPartition`
 * (edl-protect.ts), with the identity and calibration data of a MediaTek phone in the refused level.
 *
 *   refused     NEVER written, by flash, erase or restore, with no override: the eMMC boot areas and RPMB (where the
 *               preloader lives), and the partitions that hold what a unit cannot be rebuilt from and that a flash
 *               package does not contain - radio calibration and IMEI (`nvram`, `nvdata`, `nvcfg`), the copies of them
 *               (`protect1`, `protect2`), `persist`, `proinfo`, the one-time-programmable `otp`, the secure-boot
 *               configuration `seccfg`, and anything named like an eFuse. They are READ and backed up like any other
 *               partition; Cody just never writes them back.
 *   protected   the boot chain and signed firmware blobs: allowed, and noted as PROTECTED in the log.
 *   ordinary    everything else.
 *
 * Names are compared lower-case with an A/B slot suffix (`_a`, `_b`) removed. The partition names are the ones the
 * vendors' public scatter files and partition tables use; nothing here is copied from another tool's table.
 */

const REFUSED_NAMES: Readonly<Record<string, string>> = {
  nvram: "the radio calibration and IMEI data",
  nvdata: "the radio calibration and IMEI data",
  nvcfg: "the radio calibration and IMEI data",
  protect1: "a protected copy of the radio and identity data",
  protect2: "a protected copy of the radio and identity data",
  persist: "per-unit calibration and sensor data",
  proinfo: "per-unit identity data (serial numbers, MAC addresses)",
  otp: "one-time-programmable data",
  seccfg: "the secure-boot lock state",
};

/** `boot0`, `boot1`, `boot2`, `rpmb`, the preloader, and the kernel's names for them. */
const BOOT_AREA_OR_RPMB = /^(?:rpmb|boot[012]|preloader|mmcblk\d+(?:boot\d*|rpmb))(?:[_:-].*)?$/i;
const EFUSE = /^e?-?fuse/i;

const SIGNED_FIRMWARE: Readonly<Record<string, true>> = {
  lk: true, lk2: true, tee: true, tee1: true, tee2: true, sspm: true, scp: true, scp1: true, scp2: true, spmfw: true, mcupmfw: true,
  gz: true, gz1: true, gz2: true, dpm: true, pi_img: true, md1img: true, md1dsp: true, md3img: true, cam_vpu1: true, cam_vpu2: true,
  cam_vpu3: true, sec1: true, vbmeta: true, vbmeta_system: true, vbmeta_vendor: true, para: true, boot_para: true, expdb: true, frp: true,
};
const PARTITION_TABLE: Readonly<Record<string, true>> = { pgpt: true, sgpt: true, gpt: true, primarygpt: true, backupgpt: true };

export function classifyMtkPartition(name: string): PartitionClass {
  const trimmed = name.trim();
  const base = trimmed.toLowerCase().replace(/[_-][ab]$/, "");
  if (BOOT_AREA_OR_RPMB.test(trimmed)) {
    return { level: "refused", reason: `"${name}" is named like an eMMC boot area, RPMB or the preloader. Those are not part of the user area Cody writes by partition name, and there is no override for them.` };
  }
  if (Object.hasOwn(REFUSED_NAMES, base)) {
    return { level: "refused", reason: `"${name}" holds ${REFUSED_NAMES[base]}. A unit cannot be rebuilt from a firmware package without it; Cody reads and backs it up but never writes it, and there is no override.` };
  }
  if (EFUSE.test(base)) {
    return { level: "refused", reason: `"${name}" is named like an eFuse. Cody never touches fuses, and there is no override.` };
  }
  if (Object.hasOwn(PARTITION_TABLE, base)) {
    return { level: "protected", reason: `"${name}" is a partition table. Rewriting it changes where every partition is; restoring a whole backup set is the way to replace it.` };
  }
  if (Object.hasOwn(SIGNED_FIRMWARE, base) || classifyProtectedRegionName(name) !== undefined) {
    return { level: "protected", reason: `"${name}" is part of the boot chain or signed firmware. A bad write can leave the device unable to start; a MediaTek unit that does not start can usually still be reached through BROM, but not always.` };
  }
  return { level: "ordinary" };
}
