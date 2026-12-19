import type { BackupScope } from "./artifact-model";
import {
  describeRange,
  describeStorage,
  examineDisk,
  fileNamePart,
  formatBytes,
  partitionWriteProblem,
  readLiveDiskGuid,
  readPrimaryGpt,
  readTailCopy,
  readsDisagree,
  saveSmall,
  storageNote,
  streamToArtifact,
  summarizeRegion,
  unitTag,
} from "./edl-disk";
import { checkRegions, chosenNames, escrowList, fitted, listed, loadSet, refused, RESTORE_UNDO, saveDiffering, writeRegions, partitionsToSave, type SetFormat } from "./edl-backup";
import { grantWrites } from "./edl-firehose";
import { partitionLabel, type GptPartition } from "./edl-gpt";
import { EdlError } from "./edl-link";
import { manifestShort, planRestore, sha256Hex, type RestorePlan, type SetPartition } from "./edl-manifest";
import type { EdlRun } from "./edl-session";
import type { HardwareResult } from "./flasher";
import { buildRockchipManifest, encodeRockchipManifest, identityProof, parseRockchipManifest, rockchipIdentityMismatches, rockchipPolicy, type RockchipSetManifest, type RockchipSetUnit } from "./rockchip-manifest";
import { ALLOW_GUARDED_OPTION, allowedGuarded, classifyRockchipPartition, isGuardedName, reservedRangeProblem } from "./rockchip-protect";
import { openRockchip, ROCKCHIP_BACKEND, type OpenedRockchip } from "./rockchip-session";

/**
 * Backup sets and their restore for a Rockchip unit. The flow is EDL's (edl-backup.ts), over the loader: the same tables,
 * files, manifest and region-by-region write, with these differences, each deliberate.
 *
 *   - A set names the unit by the chip's unique ID when the loader gave it, and otherwise (the recorded fallback) by the chip
 *     information, flash ID, capacity, disk GUID and USB serial number. A restore of a chip-ID set refuses a device whose ID
 *     differs or cannot be read; a restore of a fallback set says plainly that Cody cannot prove it is the same unit.
 *   - Partitions that are never written (the security and vendor-storage partitions, anything in the first 16384 sectors) are
 *     still read and saved, but a restore leaves them as they are: their entries in the device's partition table must already
 *     be the set's. Guarded partitions (misc, uboot, trust, vbmeta*) are restored only when the request names them in
 *     options.allowGuarded; otherwise they are left alone the same way.
 */

function formatFor(allowed: readonly string[]): SetFormat<RockchipSetManifest> {
  return {
    parse: parseRockchipManifest,
    plan: (manifest, primaryBytes, backupBytes) => guardReserved(planRestore(manifest, primaryBytes, backupBytes, rockchipPolicy(allowed))),
  };
}

/** A partition that is written must not touch the first 16384 sectors: a set whose table puts one there is refused whole. */
function guardReserved(plan: RestorePlan<RockchipSetManifest>): RestorePlan<RockchipSetManifest> {
  for (const region of plan.regions) {
    if (region.kind !== "partition") continue;
    const problem = reservedRangeProblem(region.firstLba, region.sectors);
    if (problem) throw refused(`${region.label}: ${problem} The set cannot be restored. Nothing was written.`);
  }
  return plan;
}

function liveUnit(opened: OpenedRockchip) {
  const { identity } = opened;
  return { uid: identity.uid, chipInfo: identity.chipInfo, flashId: identity.flashId, flashSectors: identity.flashSectors, usbSerial: identity.usbSerial };
}

export async function rockchipBackupSet(run: EdlRun): Promise<HardwareResult> {
  const { context, request, say } = run;
  if (request.target !== undefined || request.offset !== undefined || request.length !== undefined) {
    throw refused("A backup set takes no target, offset or length: it covers the whole disk, or the partitions options.partitions names. Nothing was read.");
  }
  const wanted = chosenNames(run);

  const opened = await openRockchip(run, { connect: "never" });
  const { sectorSize, totalSectors } = opened.storage;
  const { primary, backup, span } = await examineDisk(opened, run);
  say(describeStorage(opened));
  for (const check of span.checks) say(`${check.passed ? "PASS" : "FAIL"}  ${check.detail}`);
  if (!span.ok) {
    throw refused(`Refusing the backup set: the span check failed. ${span.reasons.join(" ")} A set taken from tables that are damaged, or that disagree with the disk, could not be restored safely. Nothing was saved. Back up the partitions one by one instead.`);
  }
  const { region: backupRegion, firstLba: backupFirst, sectors: backupSectors } = backup;
  if (!backupRegion || backupFirst === null || backupSectors === null) throw refused("The backup partition table at the end of the disk could not be read. Nothing was saved.");
  const guid = primary.table.header.diskGuid;
  const parts = [...primary.table.partitions].sort((left, right) => left.firstLba - right.firstLba);
  if (parts.length === 0) throw refused("The partition table lists no partitions, so there is nothing to save as a set. Nothing was saved.");

  const chosenParts = partitionsToSave(parts, wanted);
  const partial = chosenParts.length < parts.length;
  const scope: BackupScope = { chosen: chosenParts.map(partitionLabel), all: primary.table.partitions.map(partitionLabel) };
  const holds = partial ? `${chosenParts.length} of ${parts.length} partitions (${listed(scope.chosen)})` : `every partition (${parts.length})`;
  const leftOut = parts.length - chosenParts.length;
  const leftOutText = `${leftOut} ${leftOut === 1 ? "partition is" : "partitions are"} not read`;
  say(`Backing up ${holds} and both partition tables${partial ? `; the other ${leftOutText}` : ""}.`);

  const problems: string[] = [];
  const leftAlone: string[] = [];
  const guarded: string[] = [];
  if (partial) problems.push(`This backup holds ${chosenParts.length} of the ${parts.length} partitions on the disk. Cody restores only a whole set; put these partitions back one at a time with device_flash from their saved files.`);
  for (const part of chosenParts) {
    const kind = part.name.trim() === "" ? undefined : classifyRockchipPartition(part.name);
    if (kind === undefined) problems.push(`Partition ${part.index} has no name, so Cody cannot tell whether it is safe to write. A restore would refuse to write it.`);
    else if (kind.level === "refused") {
      // Saved, but a restore leaves it alone unless it is a guarded partition the restore is told to allow.
      (isGuardedName(part.name) ? guarded : leftAlone).push(part.name);
      continue;
    }
    const unsafe = partitionWriteProblem(primary, part, totalSectors, sectorSize);
    if (unsafe) problems.push(`${unsafe} A restore would refuse to write it.`);
    const reserved = reservedRangeProblem(part.firstLba, part.sectors);
    if (reserved) problems.push(`${part.name}: ${reserved} A restore would refuse to write it.`);
    if (/[\u0000-\u001f\u007f]/.test(part.name)) problems.push(`The name of partition ${part.index} contains a control character, which a manifest cannot carry.`);
  }
  const { identity } = opened;
  const unit: RockchipSetUnit = {
    identity: identity.kind,
    uid: identity.uid,
    chipInfo: identity.chipInfo,
    flashId: identity.flashId,
    flashSectors: identity.flashSectors,
    usbSerial: identity.usbSerial,
    diskGuid: guid,
  };

  const totalBytes = (primary.regionSectors + backupSectors + chosenParts.reduce((sum, part) => sum + part.sectors, 0)) * sectorSize;
  await context.confirm({
    action: "rockchip backup",
    target: partial ? `backup of ${chosenParts.length} of ${parts.length} partitions of disk ${guid}` : `backup set of disk ${guid}`,
    backup: "Not applicable: read-only. Nothing is written to the device; the bytes become session files with a SHA-256 each, and a manifest that names them.",
    details: fitted([
      `Read both partition tables and ${holds} of disk ${guid}, ${formatBytes(totalBytes)} in all, from the eMMC user area, and save each as a session file.${partial ? ` The other ${leftOutText}.` : ""}`,
      `${describeStorage(opened)}. The span check passed: the tables, the capacity and the end of the disk agree.`,
      identity.kind === "chip-uid"
        ? `Unit: chip unique ID ${identity.uid}, flash ID ${identity.flashId}.`
        : `WARNING: ${identity.note} A restore of this set will say so, and Cody will not be able to prove it is the same unit.`,
      leftAlone.length > 0 ? `Saved in the set, but a restore will never write them (security and vendor-storage data): ${listed(leftAlone)}.` : "",
      guarded.length > 0 ? `Saved in the set; a restore writes them only when it is given options.${ALLOW_GUARDED_OPTION} (boot-chain partitions): ${listed(guarded)}.` : "",
      problems.length > 0 ? `NOT RESTORABLE: ${problems.slice(0, 3).join(" ")}${problems.length > 3 ? ` (and ${problems.length - 3} more)` : ""}` : "",
      "Every region is read a second time and must hash the same as the first read, or the set is refused, so reading takes about twice as long.",
      "A set holds the partitions and both partition tables. Bytes outside them (the first 16384 sectors, which hold the idbloader and the vendor storage, among them) are not part of it.",
      await storageNote(totalBytes),
    ]),
  });
  context.declareScope?.(scope);

  const tag = unitTag(opened);
  let savedCount = 0;
  const partitions: SetPartition[] = [];
  const primaryName = `rockchip-${tag}-set-gpt-primary.bin`;
  const backupName = `rockchip-${tag}-set-gpt-backup.bin`;
  const readAgain = async (what: string, first: number, sectors: number, sha256: string): Promise<void> => {
    const again = await summarizeRegion(run, opened, first, sectors, "check", `Reading ${what} a second time to compare`);
    if (again.sha256 !== sha256) throw readsDisagree(what, sha256, again.sha256, "No manifest was written, so there is no usable set.");
  };
  try {
    const primaryFile = await saveSmall(context, primaryName, primary.region);
    savedCount += 1;
    say(`Saved the primary partition table (sectors 0-${primary.regionSectors - 1}) as ${primaryFile.fileId}.`);
    await readAgain("the primary partition table", 0, primary.regionSectors, primaryFile.sha256);
    for (const [position, part] of chosenParts.entries()) {
      const fileName = `rockchip-${tag}-set-p${part.index}-${fileNamePart(part.name)}.bin`;
      const label = partitionLabel(part);
      const { saved } = await streamToArtifact(run, opened, part.firstLba, part.sectors, fileName, "read", `Reading ${label} (${position + 1} of ${chosenParts.length})`);
      savedCount += 1;
      say(`Saved ${label} (${describeRange(part.firstLba, part.sectors, sectorSize)}) as ${saved.fileId}, SHA-256 ${saved.sha256}.`);
      await readAgain(label, part.firstLba, part.sectors, saved.sha256);
      partitions.push({ index: part.index, name: part.name.replace(/[\u0000-\u001f\u007f]/g, "\uFFFD"), firstLba: part.firstLba, sectors: part.sectors, sha256: saved.sha256, fileName });
    }
    const backupFile = await saveSmall(context, backupName, backupRegion);
    savedCount += 1;
    say(`Saved the backup partition table at the end of the disk (sectors ${backupFirst}-${totalSectors - 1}) as ${backupFile.fileId}.`);
    await readAgain("the backup partition table", backupFirst, backupSectors, backupFile.sha256);
    const manifest = buildRockchipManifest({
      createdAt: new Date().toISOString(),
      unit,
      measuredSectors: totalSectors,
      loaderSha256: opened.loaded?.sha256 ?? null,
      primary: { firstLba: 0, sectors: primary.regionSectors, sha256: primaryFile.sha256, fileName: primaryName },
      backup: { firstLba: backupFirst, sectors: backupSectors, sha256: backupFile.sha256, fileName: backupName },
      partitions,
      problems,
    });
    const bytes = encodeRockchipManifest(manifest);
    const digest = sha256Hex(bytes);
    const manifestName = `rockchip-${tag}-set-${manifestShort(digest)}.manifest.json`;
    const manifestFile = await saveSmall(context, manifestName, bytes);
    savedCount += 1;
    const restorable = manifest.restorable;
    const summary = `Backup set ${manifestShort(digest)} saved: ${holds} and both partition tables of disk ${guid}, ${formatBytes(totalBytes)}. Manifest ${manifestFile.fileId}, SHA-256 ${digest}. Identified by ${identity.kind === "chip-uid" ? "the chip's unique ID" : "the fallback identity (no chip ID: a restore cannot prove it is the same unit)"}. ${restorable
      ? "To put it back on this unit, run Connect with the loader file, then exec restore with options.manifestSha256 set to that SHA-256."
      : `NOT RESTORABLE by Cody: ${manifest.notRestorableBecause.join(" ")}`}`;
    say(summary);
    return {
      summary,
      verified: true,
      sha256: digest,
      fileId: manifestFile.fileId,
      details: {
        manifest: { fileId: manifestFile.fileId, sha256: digest, name: manifestName },
        restorable,
        notRestorableBecause: manifest.notRestorableBecause,
        scope,
        partial,
        unit,
        identity: identity.kind,
        identityNote: identity.note,
        leftAloneByRestore: leftAlone,
        guardedPartitions: guarded,
        geometry: manifest.geometry,
        diskGuid: guid,
        files: {
          primary: { fileId: primaryFile.fileId, sha256: primaryFile.sha256, sectors: primary.regionSectors },
          backup: { fileId: backupFile.fileId, sha256: backupFile.sha256, sectors: backupSectors },
        },
        partitions: partitions.map((part) => ({ index: part.index, name: part.name, firstLba: part.firstLba, sectors: part.sectors, sha256: part.sha256, fileName: part.fileName })),
      },
    };
  } catch (error) {
    if (savedCount > 0) say(`Stopped after saving ${savedCount} file(s). There is no manifest, so there is no usable set; the files stay in Files & backups.`);
    throw error;
  }
}

/** The partitions of the device's primary table, or of its backup table when the primary is damaged; null when neither is intact. */
async function intactTablePartitions(opened: OpenedRockchip): Promise<readonly GptPartition[] | null> {
  try {
    const { table } = await readPrimaryGpt(opened);
    if (table.header.headerCrcValid && table.entriesCrcValid) return table.partitions;
  } catch (error) {
    if (!(error instanceof EdlError)) throw error;
  }
  const tail = await readTailCopy(opened, opened.storage.totalSectors - 1);
  return tail.table && tail.header?.headerCrcValid && tail.table.entriesCrcValid ? tail.table.partitions : null;
}

function parseRestoreRequest(run: EdlRun): { readonly digest: string; readonly allowed: readonly string[] } {
  const { context, request } = run;
  if (request.target !== undefined || request.offset !== undefined || request.length !== undefined) {
    throw refused("A restore takes no target, offset or length: the backup set names everything. Nothing was written.");
  }
  const options = request.options ?? {};
  const extra = Object.keys(options).filter((key) => key !== "manifestSha256" && key !== ALLOW_GUARDED_OPTION);
  if (extra.length > 0) {
    throw refused(`A restore takes only options.manifestSha256 (and options.${ALLOW_GUARDED_OPTION}, to restore guarded partitions); ${extra.slice(0, 3).join(", ")} ${extra.length === 1 ? "is" : "are"} not accepted. Nothing was written.`);
  }
  const digest = options.manifestSha256;
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/i.test(digest)) {
    throw refused("options.manifestSha256 must be the SHA-256 (64 hex digits) of the backup set's manifest file. Nothing was written.");
  }
  if (!context.findArtifact) throw refused("This client cannot look up the saved files of a backup set by their SHA-256. Nothing was written.");
  return { digest: digest.toLowerCase(), allowed: allowedGuarded(options) };
}

export async function rockchipRestoreSet(run: EdlRun): Promise<HardwareResult> {
  const { context, say } = run;
  const { digest: manifestSha256, allowed } = parseRestoreRequest(run);
  const { plan, blobs } = await loadSet(run, manifestSha256, formatFor(allowed));
  const { manifest } = plan;
  const short = manifestShort(manifestSha256);

  const opened = await openRockchip(run, { connect: "never" });
  const { sectorSize, totalSectors } = opened.storage;
  const identityNote = manifest.unit.identity === "chip-uid" ? "" : " Cody cannot prove it is the same physical unit.";

  const mismatches = rockchipIdentityMismatches(manifest, liveUnit(opened));
  if (totalSectors !== manifest.geometry.measuredSectors) mismatches.push(`capacity: the set is from a disk of ${manifest.geometry.measuredSectors} sectors, this device reports ${totalSectors}`);
  const live = await readLiveDiskGuid(opened);
  const guids = [live.primary, live.backup].filter((guid): guid is string => guid !== null);
  if (guids.length === 0) {
    mismatches.push(`disk GUID: neither partition table on the device is intact, so whose disk this is cannot be confirmed (${live.notes.join(" ")})`);
  } else if (new Set(guids).size > 1) {
    mismatches.push(`disk GUID: the two partition tables on the device disagree (${live.primary} and ${live.backup})`);
  } else if (guids[0] !== manifest.unit.diskGuid) {
    mismatches.push(`disk GUID: the set is from ${manifest.unit.diskGuid}, the device's partition tables say ${guids[0]}`);
  }
  if (mismatches.length > 0) {
    throw refused(`This backup set does not match the unit Cody is talking to - ${mismatches.join("; ")}. The loader is running but nothing was written. Use Reset to power the device off, or connect the right device.`);
  }
  for (const note of live.notes) say(`Note: ${note} The other table identifies the disk.`);
  if (manifest.unit.identity === "fallback") say(`Note: ${opened.identity.note}`);

  // Partitions a restore never writes must already be in the device's table exactly as the set has them: the tables are written last.
  if (plan.leftAlone.length > 0) {
    const livePartitions = await intactTablePartitions(opened);
    if (livePartitions === null) {
      throw refused("Neither partition table on the device is intact, so Cody cannot confirm where the partitions it does not write are. Nothing was written.");
    }
    const byIndex = new Map(livePartitions.map((part) => [part.index, part]));
    const moved = plan.leftAlone.filter((kept) => {
      const now = byIndex.get(kept.index);
      return now === undefined || now.name !== kept.name || now.firstLba !== kept.firstLba || now.sectors !== kept.sectors;
    });
    if (moved.length > 0) {
      throw refused(`The set would rewrite the partition table, but the device's table does not have ${listed(moved.map((kept) => kept.name))} where the set has them, and Cody does not write those partitions. Restoring the table would move them. Nothing was written.`);
    }
    say(`Left as they are (the device's table already has them where the set does): ${listed(plan.leftAlone.map((kept) => kept.name))}. Guarded partitions are restored only when the request names them in options.${ALLOW_GUARDED_OPTION}.`);
  }
  say(`${identityProof(manifest)}`);

  const tag = unitTag(opened);
  const checks = await checkRegions(run, opened, plan.regions);
  const identical = checks.filter((check) => check.identical);
  const differing = checks.filter((check) => !check.identical);
  if (differing.length === 0) {
    const summary = `Nothing to restore: all ${checks.length} region(s) the set covers already hold exactly the set's bytes, checked by reading them. The device was not changed.${identityNote}`;
    say(summary);
    return { summary, verified: true, details: { set: manifestSha256, diskGuid: manifest.unit.diskGuid, identity: manifest.unit.identity, identityNote: opened.identity.note, written: [], alreadyIdentical: identical.map((check) => check.region.label), leftAlone: plan.leftAlone.map((kept) => kept.name) } };
  }
  const toWrite = await saveDiffering(run, opened, differing, "rockchip", short);
  if (identical.length > 0) say(`Already identical, left alone: ${listed(identical.map((check) => check.region.label))}.`);

  const protectedNames = toWrite.filter((check) => check.region.protectedBecause).map((check) => check.region.label);
  const writeSectors = toWrite.reduce((sum, check) => sum + check.region.sectors, 0);
  const grant = await grantWrites(context, {
    action: "rockchip restore",
    target: `disk ${manifest.unit.diskGuid}`,
    backup: `Saved the current contents of the ${toWrite.length} region(s) it will overwrite (${formatBytes(writeSectors * sectorSize)}), each checked to hold exactly the bytes read, before any change: ${escrowList(toWrite)}. Files are named rockchip-${tag}-restore-${short}-*.pre.bin. ${RESTORE_UNDO}`,
    details: fitted([
      `Restore backup set ${short} (manifest SHA-256 ${manifestSha256}, taken ${manifest.createdAt}) onto disk ${manifest.unit.diskGuid}.`,
      `${identityProof(manifest)} ${manifest.geometry.measuredSectors} sectors of ${sectorSize} bytes. ${describeStorage(opened)}.`,
      manifest.unit.identity === "fallback" ? "WARNING: this set has no chip unique ID, so Cody cannot prove that the unit it is about to overwrite is the one the set came from." : "",
      `Cody will OVERWRITE ${toWrite.length} of ${checks.length} region(s), ${formatBytes(writeSectors * sectorSize)}: ${listed(toWrite.map((check) => check.region.label))}.`,
      identical.length > 0 ? `Already identical and left alone: ${listed(identical.map((check) => check.region.label))}.` : "",
      plan.leftAlone.length > 0 ? `NOT written by Cody, left exactly as they are on the device: ${listed(plan.leftAlone.map((kept) => kept.name))}.` : "",
      protectedNames.length > 0 ? `PROTECTED partitions among them (boot chain, allowed by name): ${listed(protectedNames)}.` : "No protected partition is among them.",
      "Order: partitions first, then the backup partition table, then the primary partition table last. Each region is read back and compared by SHA-256 before the next is started; the first mismatch stops the restore and the tables are written only if every partition read back identical.",
    ]),
  }, { label: `restore set ${short}`, sectorSize, kinds: ["program"], ranges: toWrite.map((check) => ({ startSector: check.region.firstLba, sectors: check.region.sectors })), ...ROCKCHIP_BACKEND.grant });

  await writeRegions(run, { opened, diskGuid: manifest.unit.diskGuid, short, agent: ROCKCHIP_BACKEND.agent, recovery: ROCKCHIP_BACKEND.recovery, blobs }, grant, toWrite);

  const summary = `Restored backup set ${short} to disk ${manifest.unit.diskGuid}: ${toWrite.length} region(s) written and read back identical (${listed(toWrite.map((check) => check.region.label))})${identical.length > 0 ? `, ${identical.length} already identical and left alone` : ""}${plan.leftAlone.length > 0 ? `; ${plan.leftAlone.length} partition(s) Cody did not write were left as they are (${listed(plan.leftAlone.map((kept) => kept.name))})` : ""}. The partition tables were written last. The previous contents of what was written are saved (${escrowList(toWrite)}).${identityNote} Cody cannot see whether the unit now boots: use Reset to restart it.`;
  say(summary);
  return {
    summary,
    verified: true,
    details: {
      set: manifestSha256,
      diskGuid: manifest.unit.diskGuid,
      identity: manifest.unit.identity,
      identityNote: opened.identity.note,
      written: toWrite.map((check) => ({ label: check.region.label, firstLba: check.region.firstLba, sectors: check.region.sectors, sha256: check.region.sha256, saved: { fileId: check.escrow.fileId, sha256: check.escrow.sha256 } })),
      alreadyIdentical: identical.map((check) => check.region.label),
      leftAlone: plan.leftAlone.map((kept) => kept.name),
    },
  };
}
