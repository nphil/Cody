import {
  describeRange,
  describeStorage,
  examineDisk,
  fileNamePart,
  formatBytes,
  locatePartition,
  saveSmall,
  storageNote,
  streamToArtifact,
  unitTag,
} from "./edl-disk";
import type { GptPartition, GptTable } from "./edl-gpt";
import { EdlError, EdlLink } from "./edl-link";
import type { EdlRun } from "./edl-session";
import { eraseNamed, flashNamed } from "./edl-write";
import type { Flasher, HardwareContext, HardwareRequest, HardwareResult, HardwareTransport } from "./flasher";
import { mtkBackupSet, mtkRestoreSet } from "./mtk-backup";
import { MtkError } from "./mtk-brom";
import { describeIdentity, findPreloader, inspectDevice, MTK_BACKEND, openAgent, raiseUsbSpeed, type MtkInputs } from "./mtk-session";
import { transferLogOf, withThroughput } from "./transfer-throughput";
import { Xflash } from "./mtk-xflash";
import { throwIfAborted } from "./serial";

/**
 * MediaTek (MT6768 / hardware code 0x0707) through its boot ROM or preloader and the XFLASH download agent, as Cody speaks it.
 *
 *   detect        the boot stage's identity (handshake, hardware code, security flags, ME_ID / SOC_ID), or the chip a running
 *                 agent reports. Read-only. With options.catch the handshake is the first transfer after the claim.
 *   exec connect  send the user's download agent (an all-in-one package, chosen as the file) after declaring it; in boot-ROM mode
 *                 also the user's preloader image (options.preloaderSha256) for the memory settings; read the storage; then raise a
 *                 full-speed link to high speed (the device re-enumerates and is reopened; options.usbSpeed "full" opts out)
 *   exec printgpt the primary AND the real tail (backup) partition table
 *   exec check    does the table's span agree with the eMMC's capacity
 *   exec backup   every partition (or options.partitions) and both partition tables as session files and a manifest (mtk-backup.ts)
 *   exec restore  put such a set back on the same unit (ME_ID, eMMC CID, disk GUID), partition tables last, every region read back
 *   exec erase    zero one GPT partition (edl-write.ts)
 *   exec reset    power the device off through the agent
 *   dump NAME     one GPT partition into a session file; boot1 / boot2 (read-only); user-area with options.sectors
 *   flash NAME    write an image into one GPT partition (edl-write.ts)
 *
 * Nothing here sends an exploit payload, bypasses the boot ROM's security, unlocks a bootloader or touches eFuses. A device that
 * only runs a signed download agent needs the user's signed one.
 */

const USER_AREA = "user-area";
const BOOT_AREAS: Readonly<Record<string, "boot1" | "boot2">> = { boot1: "boot1", boot2: "boot2" };
const MAX_LISTED_PARTITIONS = 256;

function requireUsb(transport: HardwareTransport): void {
  if (transport.kind !== "usb" && transport.kind !== "serial") throw new EdlError("MediaTek needs a USB bulk transport.", "refused");
}

function partitionLines(table: GptTable): string[] {
  return table.partitions.slice(0, MAX_LISTED_PARTITIONS).map((part) => `${String(part.index).padStart(3)}  ${part.name.padEnd(24)} sectors ${part.firstLba}-${part.lastLba}  ${formatBytes(part.bytes)}`);
}

function describePartitions(parts: readonly GptPartition[]): Record<string, unknown>[] {
  return parts.slice(0, MAX_LISTED_PARTITIONS).map((part) => ({ index: part.index, name: part.name, firstLba: part.firstLba, lastLba: part.lastLba, sectors: part.sectors, bytes: part.bytes, typeGuid: part.typeGuid, uniqueGuid: part.uniqueGuid }));
}

async function inputsFor(run: EdlRun): Promise<MtkInputs> {
  return { da: run.context.input, preloader: await findPreloader(run) };
}

/** Said after an operation if a transfer was cut off: the agent is waiting for bytes that will not come. */
function noteDesync(run: EdlRun, opened: { readonly xflash: { readonly desynchronised: boolean } }): void {
  if (opened.xflash.desynchronised) run.say("A transfer was cut off, so the download agent is out of step. Power the device off and on again and run Connect before anything else.");
}

// ---- detect ----------------------------------------------------------------

async function detect(run: EdlRun): Promise<HardwareResult> {
  const catching = run.request.options?.catch === true;
  const found = await inspectDevice(run.context, catching);
  if (found.kind === "agent") {
    const { chip } = found;
    run.say(`A download agent is already running (hardware code 0x${chip.hwCode.toString(16).padStart(4, "0")}), so the boot stage's identity (ME_ID, security flags) cannot be read; power the device off and on into BROM or preloader mode for that.`);
    return {
      summary: `A MediaTek download agent is running (hardware code 0x${chip.hwCode.toString(16).padStart(4, "0")}). Connect to read its storage.`,
      details: { mode: "download-agent", chip },
    };
  }
  const { identity } = found;
  for (const line of describeIdentity(identity)) run.say(line);
  for (const warning of identity.warnings) run.say(`Note: ${warning}`);
  const needsSigned = Boolean(identity.targetConfig?.secureBoot || identity.targetConfig?.daAuth);
  const stage = identity.mode === "brom" ? "boot ROM" : "preloader";
  const chipText = `0x${identity.hwCode.toString(16).padStart(4, "0")}`;
  return {
    summary: `MediaTek ${stage}, hardware code ${chipText}${identity.hwCode === 0x0707 ? " (MT6768, supported)" : " (not supported by Cody)"}${identity.meId ? `, ME_ID ${identity.meId}` : ""}.${needsSigned ? " Its security configuration needs a signed download agent." : ""}`,
    details: { mode: identity.mode, identity },
  };
}

// ---- exec ------------------------------------------------------------------

type MtkCommand = "connect" | "printgpt" | "check" | "reset" | "erase" | "backup" | "restore";

const COMMAND_NAMES: Readonly<Record<string, MtkCommand>> = {
  connect: "connect",
  load: "connect",
  printgpt: "printgpt",
  gpt: "printgpt",
  check: "check",
  span: "check",
  reset: "reset",
  reboot: "reset",
  shutdown: "reset",
  erase: "erase",
  backup: "backup",
  restore: "restore",
};

export function parseMtkCommand(command: string | undefined): MtkCommand {
  const word = (command ?? "").trim().replace(/^mtk\s+/i, "").toLowerCase();
  const found = Object.hasOwn(COMMAND_NAMES, word) ? COMMAND_NAMES[word] : undefined;
  if (!found) throw new MtkError(`"${(command ?? "").trim().slice(0, 40)}" is not a MediaTek command Cody offers. Use connect, printgpt, check, erase (the partition name goes in target), backup (options.partitions optionally lists the partitions to back up), restore (options.manifestSha256 names the set) or reset.`, "refused");
  return found;
}

async function connect(run: EdlRun): Promise<HardwareResult> {
  const opened = await openAgent(run, { identity: "try" }, await inputsFor(run));
  run.say(describeStorage(opened));
  await raiseUsbSpeed(run, opened);
  const { emmc, chip, transfer } = opened;
  const stranded = transfer.speedSwitch.state === "not-reopened";
  return {
    summary: stranded
      ? `Download agent running, but Cody lost the connection when the device switched USB speed. ${transfer.speedSwitch.detail}`
      : `Download agent ready. ${describeStorage(opened)}. USB link: ${transfer.usbSpeed} speed.`,
    details: {
      chip,
      agentSent: opened.loaded ?? null,
      identity: opened.identity ?? null,
      hrid: opened.hrid,
      emmc: { ...emmc },
      storage: opened.storage,
    },
  };
}

async function printGpt(run: EdlRun): Promise<HardwareResult> {
  const opened = await openAgent(run, { identity: "try" }, await inputsFor(run));
  const { primary, backup } = await examineDisk(opened, run);
  const { header } = primary.table;
  run.say(describeStorage(opened));
  run.say(`Disk GUID ${header.diskGuid}; the table describes ${header.alternateLba + 1} sectors; ${primary.table.partitions.length} partition(s):`);
  for (const line of partitionLines(primary.table)) run.say(line);
  for (const warning of primary.table.warnings) run.say(`Warning: ${warning}`);
  const tag = unitTag(opened);
  const saved: Record<string, { fileId: string; sha256: string }> = {};
  saved.primary = await saveSmall(run.context, `mtk-${tag}-gpt-primary.bin`, primary.region);
  run.say(`Saved the primary table (sectors 0-${primary.regionSectors - 1}) as ${saved.primary.fileId}, SHA-256 ${saved.primary.sha256}.`);
  const backupIntact = Boolean(backup.header?.headerCrcValid && backup.table?.entriesCrcValid);
  if (backup.region && backup.firstLba !== null) {
    saved.backup = await saveSmall(run.context, `mtk-${tag}-gpt-backup.bin`, backup.region);
    run.say(`Saved the backup table at the end of the disk (sectors ${backup.firstLba}-${backup.atLba}) as ${saved.backup.fileId}, SHA-256 ${saved.backup.sha256}.`);
    if (!backupIntact) run.say("Warning: the backup table at the end of the disk is damaged (its checksums do not match); it is saved as it was read.");
  } else {
    run.say(`The backup table at the end of the disk could not be read: ${backup.problem}`);
  }
  if (!backup.pointer.agrees) run.say(`Note: the primary header puts its backup table at sector ${backup.pointer.lba}, not at the last sector (${backup.atLba}). ${backup.pointer.there}`);
  noteDesync(run, opened);
  const intact = header.headerCrcValid && primary.table.entriesCrcValid;
  return {
    summary: `${primary.table.partitions.length} partition(s); primary table ${intact ? "intact" : "DAMAGED"}; backup table ${backup.region ? (backupIntact ? "read" : "DAMAGED") : "not readable"}${backup.pointer.agrees ? "" : `; the primary header points its backup at sector ${backup.pointer.lba}, not at the last sector`}.`,
    verified: intact,
    details: {
      diskGuid: header.diskGuid,
      sectorSize: opened.storage.sectorSize,
      measuredSectors: opened.storage.totalSectors,
      gptSpanSectors: header.alternateLba + 1,
      primaryIntact: intact,
      warnings: primary.table.warnings,
      partitions: describePartitions(primary.table.partitions),
      partitionCount: primary.table.partitions.length,
      backup: { read: Boolean(backup.region), intact: backupIntact, problem: backup.problem, firstLba: backup.firstLba, sectors: backup.sectors, atLba: backup.atLba, pointer: backup.pointer },
      files: saved,
    },
  };
}

async function checkDisk(run: EdlRun): Promise<HardwareResult> {
  const opened = await openAgent(run, { identity: "try" }, await inputsFor(run));
  const { span } = await examineDisk(opened, run);
  run.say(describeStorage(opened));
  for (const check of span.checks) run.say(`${check.passed ? "PASS" : "FAIL"}  ${check.detail}`);
  return {
    summary: span.ok
      ? `Span check passed: the partition table, the eMMC's capacity (${span.measuredSectors} sectors) and the end of the disk agree. A whole-user-area read of ${span.measuredSectors} sectors is allowed.`
      : `Span check FAILED: ${span.reasons.join(" ")} A whole-user-area read is not offered; back up the partitions one by one instead.`,
    verified: span.ok,
    details: { check: span },
  };
}

function deviceLeftBus(context: HardwareContext): boolean {
  return context.transport.connected?.() === false;
}

async function reset(run: EdlRun): Promise<HardwareResult> {
  const { context, say } = run;
  const found = await inspectDevice(context, false);
  if (found.kind === "boot") {
    throw new MtkError(`The device is still in its ${found.identity.mode === "brom" ? "boot ROM" : "preloader"}; Cody has no reset command for that stage. Unplug it (or hold its power key) to leave it. Nothing was sent.`, "refused");
  }
  await context.confirm({
    action: "mtk reset",
    target: run.request.target ?? "device",
    backup: "Not applicable: nothing is read or written. The device powers off; it will boot whatever its storage holds the next time it is started.",
    details: "Ask the download agent to power the device off. The USB connection will drop.",
  });
  throwIfAborted(context.signal);
  // The device is about to leave the bus on purpose; that disconnect is not a reason to cancel this operation.
  context.expectDeviceRestart?.(30_000);
  const xflash = new Xflash(new EdlLink(context.transport, context.signal));
  try {
    await xflash.shutdown();
  } catch (error) {
    if (!deviceLeftBus(context) && !(error instanceof DOMException && /disconnect|NotFound|Network/i.test(`${error.name} ${error.message}`)) && !(error instanceof EdlError && error.kind === "timeout")) throw error;
    say("The device dropped off the USB bus (or stopped answering) while powering off, as expected.");
  }
  return {
    summary: "Power-off requested: the device should switch off. Cody cannot see what it does next.",
    verified: false,
    details: { via: "download-agent" },
  };
}

async function exec(run: EdlRun): Promise<HardwareResult> {
  switch (parseMtkCommand(run.request.command)) {
    case "connect": return connect(run);
    case "printgpt": return printGpt(run);
    case "check": return checkDisk(run);
    case "reset": return reset(run);
    case "erase": return eraseNamed(run, MTK_BACKEND);
    case "backup": return mtkBackupSet(run, await inputsFor(run));
    case "restore": return mtkRestoreSet(run, await inputsFor(run));
  }
}

// ---- dump ------------------------------------------------------------------

async function dumpPartition(run: EdlRun, name: string): Promise<HardwareResult> {
  const { context, request } = run;
  const opened = await openAgent(run, { identity: "try" }, await inputsFor(run));
  const sectorSize = opened.storage.sectorSize;
  const { part } = await locatePartition(opened, name, "read");
  const byteOffset = request.offset ?? 0;
  const byteLength = request.length ?? part.bytes - byteOffset;
  if (byteOffset % sectorSize !== 0 || byteLength % sectorSize !== 0) throw new MtkError(`offset and length must be multiples of the ${sectorSize}-byte sector.`, "refused");
  if (byteLength <= 0 || byteOffset + byteLength > part.bytes) throw new MtkError(`The range ${byteOffset}+${byteLength} does not lie within ${part.name} (${part.bytes} bytes).`, "refused");
  const first = part.firstLba + byteOffset / sectorSize;
  const sectors = byteLength / sectorSize;
  await context.confirm({
    action: "mtk dump",
    target: name,
    offset: byteOffset,
    length: byteLength,
    backup: "Not applicable: read-only. Nothing is written to the device; the bytes become a session file with a SHA-256.",
    details: `Read ${describeRange(first, sectors, sectorSize)} of the partition ${part.name} from the eMMC user area (physical partition 0) into a session file. ${describeStorage(opened)}.`,
  });
  const fileName = `mtk-${unitTag(opened)}-${fileNamePart(part.name)}${byteOffset || byteLength !== part.bytes ? `-${byteOffset}+${byteLength}` : ""}.bin`;
  const { saved } = await streamToArtifact(run, opened, first, sectors, fileName);
  run.say(`Saved ${byteLength} bytes as ${saved.fileId}, SHA-256 ${saved.sha256}.`);
  noteDesync(run, opened);
  return {
    summary: `Read ${byteLength} bytes of ${part.name} (${describeRange(first, sectors, sectorSize)}).`,
    verified: true,
    sha256: saved.sha256,
    fileId: saved.fileId,
    details: { partition: part.name, firstSector: first, sectors, sectorSize, offset: byteOffset, length: byteLength, deviceHash: "not available: Cody does not ask the download agent for a digest", wireSha256: saved.sha256 },
  };
}

async function dumpBootArea(run: EdlRun, which: "boot1" | "boot2"): Promise<HardwareResult> {
  const { context, request } = run;
  if (request.offset !== undefined || request.length !== undefined) {
    throw new MtkError("A boot-area read is always the whole area; offset and length are not accepted. Nothing was read.", "refused");
  }
  const opened = await openAgent(run, { identity: "try" }, await inputsFor(run));
  const area = opened.bootArea(which);
  if (!area) throw new MtkError(`The eMMC reports no ${which} area. Nothing was read.`, "refused");
  const sectors = area.storage.totalSectors;
  const total = sectors * area.storage.sectorSize;
  await context.confirm({
    action: "mtk dump",
    target: which,
    offset: 0,
    length: total,
    backup: "Not applicable: read-only. The eMMC boot areas are never written by Cody (they hold the preloader).",
    details: `Read the whole eMMC ${which} area (${formatBytes(total)}, ${sectors} sectors) into a session file. It holds the preloader; Cody only reads it. ${describeStorage(opened)}.`,
  });
  const fileName = `mtk-${unitTag(opened)}-${which}.bin`;
  const { saved } = await streamToArtifact(run, area, 0, sectors, fileName);
  run.say(`Saved ${total} bytes as ${saved.fileId}, SHA-256 ${saved.sha256}.`);
  noteDesync(run, opened);
  return {
    summary: `Read the eMMC ${which} area: ${formatBytes(total)}. Cody never writes it.`,
    verified: true,
    sha256: saved.sha256,
    fileId: saved.fileId,
    details: { area: which, sectors, sectorSize: area.storage.sectorSize, length: total, wireSha256: saved.sha256 },
  };
}

async function dumpUserArea(run: EdlRun): Promise<HardwareResult> {
  const { context, request } = run;
  if (request.offset !== undefined || request.length !== undefined) {
    throw new MtkError("A whole-user-area read takes its size only from options.sectors, the sector count the span check verified; offset and length are not accepted here.", "refused");
  }
  const wanted = request.options?.sectors;
  const opened = await openAgent(run, { identity: "try" }, await inputsFor(run));
  const { storage } = opened;
  const { span } = await examineDisk(opened, run);
  for (const check of span.checks) run.say(`${check.passed ? "PASS" : "FAIL"}  ${check.detail}`);
  if (!span.ok) {
    throw new MtkError(`Refusing the whole-user-area read: the span check failed. ${span.reasons.join(" ")} Nothing was read. Back up the partitions one by one instead.`, "refused");
  }
  if (typeof wanted !== "number" || !Number.isSafeInteger(wanted) || wanted <= 0) {
    throw new MtkError(`A whole-user-area read needs an explicit sector count: pass options.sectors = ${span.measuredSectors} (the count the check just verified). Nothing was read.`, "refused");
  }
  if (wanted !== span.measuredSectors) {
    throw new MtkError(`options.sectors is ${wanted}, but the verified user area is ${span.measuredSectors} sectors. Pass exactly ${span.measuredSectors}. Nothing was read.`, "refused");
  }
  const total = span.measuredSectors * storage.sectorSize;
  const note = await storageNote(total);
  await context.confirm({
    action: "mtk dump",
    target: USER_AREA,
    offset: 0,
    length: total,
    backup: "Not applicable: read-only. Nothing is written to the device; the bytes become one large session file with a SHA-256.",
    details: [
      `Read ALL ${span.measuredSectors} sectors (${formatBytes(total)}) of the eMMC user area (physical partition 0), from sector 0 to sector ${span.lastSectorLba}.`,
      `The span check passed: the partition table, the capacity ${describeStorage(opened)} and the backup table in the last sector agree.`,
      "This does not include the eMMC boot areas or RPMB. It can take a long time and needs a lot of browser storage.",
      note,
    ].filter(Boolean).join("\n"),
  });
  const fileName = `mtk-${unitTag(opened)}-user-area.bin`;
  const { saved } = await streamToArtifact(run, opened, 0, span.measuredSectors, fileName);
  run.say(`Saved ${total} bytes as ${saved.fileId}, SHA-256 ${saved.sha256}.`);
  noteDesync(run, opened);
  return {
    summary: `Read the whole user area: ${span.measuredSectors} sectors (${formatBytes(total)}). It does not include the eMMC boot areas or RPMB.`,
    verified: true,
    sha256: saved.sha256,
    fileId: saved.fileId,
    details: { sectors: span.measuredSectors, sectorSize: storage.sectorSize, length: total, check: span },
  };
}

async function dump(run: EdlRun): Promise<HardwareResult> {
  const target = run.request.target?.trim();
  if (!target || target.length > 64 || /[\u0000-\u001f]/.test(target)) {
    throw new MtkError(`A dump needs the exact name of a GPT partition, "boot1" or "boot2", or "${USER_AREA}" with options.sectors.`, "refused");
  }
  if (target === USER_AREA) return dumpUserArea(run);
  const area = Object.hasOwn(BOOT_AREAS, target) ? BOOT_AREAS[target] : undefined;
  return area ? dumpBootArea(run, area) : dumpPartition(run, target);
}

// ---- entry -----------------------------------------------------------------

/** What the user is told when the operation ended because the device went away, rather than because they cancelled. */
function describeFailure(error: unknown, context: HardwareContext, say: (line: string) => void): unknown {
  if (error instanceof EdlError) return error;
  const aborted = context.signal.aborted || (error instanceof Error && error.name === "AbortError");
  if (deviceLeftBus(context)) {
    say("The device left the USB bus. It was unplugged, reset, or switched USB mode (a preloader hands over to its download agent that way); grant it again and run Connect.");
    if (aborted) return error;
    return new MtkError("The device left the USB bus during the operation. Nothing it had not finished was kept.", "protocol");
  }
  if (aborted) return error;
  if (error instanceof DOMException && /NotFound|Network|disconnect/i.test(`${error.name} ${error.message}`)) {
    return new MtkError(`The USB transfer failed (${error.name}: ${error.message}). The device was probably unplugged.`, "protocol");
  }
  return error;
}

function runAction(run: EdlRun): Promise<HardwareResult> {
  switch (run.request.action) {
    case "detect": return detect(run);
    case "dump": return dump(run);
    case "exec": return exec(run);
    case "flash": return flashNamed(run, MTK_BACKEND);
    default: throw new MtkError(`MediaTek does not support ${run.request.action}.`, "refused");
  }
}

async function runMtk(request: HardwareRequest, context: HardwareContext): Promise<HardwareResult> {
  requireUsb(context.transport);
  context.progress = withThroughput(context.progress);
  const run: EdlRun = { context, request, say: (line) => context.output?.(line) };
  try {
    const result = await runAction(run);
    const transfer = transferLogOf(context);
    return transfer ? { ...result, details: { ...result.details, transfer: transfer.report() } } : result;
  } catch (error) {
    throw describeFailure(error, context, run.say);
  }
}

export const mtkFlasher: Flasher = {
  protocol: "mtk",
  actions: ["detect", "dump", "exec", "flash"],
  run: runMtk,
};
