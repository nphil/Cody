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
import { rockchipBackupSet, rockchipRestoreSet } from "./rockchip-backup";
import { RESERVED_SECTORS } from "./rockchip-protect";
import {
  currentMode,
  inspectRockchip,
  openLoaderSession,
  openRockchip,
  ROCKCHIP_BACKEND,
  RockchipError,
  startLoader,
  type OpenedRockchip,
} from "./rockchip-session";
import { RESET_SUBCODE, RockUsb } from "./rockchip-usb";
import { throwIfAborted } from "./serial";
import { transferLogOf, withThroughput } from "./transfer-throughput";

/**
 * Rockchip (RK3576) through its boot ROM (MaskROM) and a user-supplied loader that speaks RockUSB, as Cody speaks it.
 *
 *   detect        MaskROM or Loader mode (from the USB descriptor); in Loader mode also the chip, flash and unique-ID reads. Read-only.
 *   exec connect  in MaskROM: send the user's loader file (declared first) through the boot ROM and open the Loader-mode device;
 *                 in Loader mode: read the storage (a running loader is used as it is)
 *   exec printgpt the primary AND the real tail (backup) partition table
 *   exec check    does the table's span agree with the flash's capacity
 *   exec backup   every partition (or options.partitions) and both partition tables as session files and a manifest (rockchip-backup.ts)
 *   exec restore  put such a set back on the same unit (chip ID or the recorded fallback identity), partition tables last, every region read back
 *   exec erase    zero one GPT partition (edl-write.ts)
 *   exec reset    restart the device normally through the loader
 *   exec reset-maskrom   restart it into MaskROM (UNVERIFIED on hardware)
 *   dump NAME     one GPT partition into a session file; boot-area (sectors 0-16383, read-only); user-area with options.sectors
 *   flash NAME    write an image into one GPT partition (edl-write.ts); guarded partitions need options.allowGuarded
 *
 * Sectors 0-16383 (the partition table, the idbloader and the vendor storage), the security and vendor-storage partitions and
 * anything named like a fuse are read but never written. Nothing here sends an exploit payload, bypasses the boot ROM's security,
 * unlocks a bootloader or touches eFuses: the only fuse-related command Cody can send is the read of the chip's unique ID.
 */

const USER_AREA = "user-area";
const BOOT_AREA = "boot-area";
const MAX_LISTED_PARTITIONS = 256;

function requireUsb(transport: HardwareTransport): void {
  if (transport.kind !== "usb") throw new EdlError("Rockchip needs a USB bulk transport.", "refused");
}

function partitionLines(table: GptTable): string[] {
  return table.partitions.slice(0, MAX_LISTED_PARTITIONS).map((part) => `${String(part.index).padStart(3)}  ${part.name.padEnd(24)} sectors ${part.firstLba}-${part.lastLba}  ${formatBytes(part.bytes)}`);
}

function describePartitions(parts: readonly GptPartition[]): Record<string, unknown>[] {
  return parts.slice(0, MAX_LISTED_PARTITIONS).map((part) => ({ index: part.index, name: part.name, bytes: part.bytes, firstLba: part.firstLba, lastLba: part.lastLba, sectors: part.sectors, typeGuid: part.typeGuid, uniqueGuid: part.uniqueGuid }));
}

/** Said after an operation if a transfer was cut off: the loader is waiting for bytes that will not come. */
function noteDesync(run: EdlRun, opened: OpenedRockchip): void {
  if (opened.usb.desynchronised) run.say("A transfer was cut off, so the loader is out of step. Power the device off and put it into MaskROM again, then run Connect before anything else.");
}

// ---- detect ----------------------------------------------------------------

async function detect(run: EdlRun): Promise<HardwareResult> {
  const found = await inspectRockchip(run);
  if (found.mode === "maskrom") {
    run.say("The device is in MaskROM: the boot ROM is waiting for a loader. Cody sent nothing to it.");
    return {
      summary: "Rockchip MaskROM: the boot ROM is waiting for a loader file. Run Connect with the loader for this device.",
      details: { mode: "maskrom" },
    };
  }
  const { flash, identity } = found.session!;
  return {
    summary: `Rockchip loader running: flash ${identity.flashId}, ${flash.sectors} sectors (${formatBytes(flash.sectors * 512)}); ${identity.kind === "chip-uid" ? `chip ID ${identity.uid}` : "no chip unique ID (fallback identity)"}.`,
    details: { mode: "loader", identity: identity.kind, identityNote: identity.note, unit: identity, flash: { ...flash } },
  };
}

// ---- exec ------------------------------------------------------------------

type RockchipCommand = "connect" | "printgpt" | "check" | "reset" | "reset-maskrom" | "erase" | "backup" | "restore";

const COMMAND_NAMES: Readonly<Record<string, RockchipCommand>> = {
  connect: "connect",
  load: "connect",
  printgpt: "printgpt",
  gpt: "printgpt",
  check: "check",
  span: "check",
  reset: "reset",
  reboot: "reset",
  "reset-maskrom": "reset-maskrom",
  maskrom: "reset-maskrom",
  erase: "erase",
  backup: "backup",
  restore: "restore",
};

export function parseRockchipCommand(command: string | undefined): RockchipCommand {
  const word = (command ?? "").trim().replace(/^rockchip\s+/i, "").toLowerCase();
  const found = Object.hasOwn(COMMAND_NAMES, word) ? COMMAND_NAMES[word] : undefined;
  if (!found) throw new RockchipError(`"${(command ?? "").trim().slice(0, 40)}" is not a Rockchip command Cody offers. Use connect, printgpt, check, erase (the partition name goes in target), backup (options.partitions optionally lists the partitions to back up), restore (options.manifestSha256 names the set), reset or reset-maskrom.`, "refused");
  return found;
}

async function connect(run: EdlRun): Promise<HardwareResult> {
  const { context, say } = run;
  let opened: OpenedRockchip;
  if ((await currentMode(context, run.say)) === "maskrom") {
    const started = await startLoader(run, { loader: context.input });
    if (started.state === "regrant") {
      say(`The loader was sent and is running, but ${started.reason}`);
      return {
        summary: `The loader was sent and started on the device. ${started.reason} Choose the device again in the device list (it appears in Loader mode), then run Connect again: the running loader is used as it is, and no file is sent a second time.`,
        verified: false,
        details: { mode: "loader-started", loaded: { sha256: started.loader.sha256, bytes: started.loader.bytes }, regrantNeeded: true },
      };
    }
    opened = await openLoaderSession(run, new EdlLink(started.transport, context.signal), started.transport, started.loader);
  } else {
    if (context.input) say("A loader is already running on the device, so the chosen file was not sent.");
    opened = await openRockchip(run, {});
  }
  say(describeStorage(opened));
  const { identity, flash, transfer } = opened;
  return {
    summary: `Loader ready. ${describeStorage(opened)}. ${identity.kind === "chip-uid" ? `Chip ID ${identity.uid}.` : "No chip unique ID: the fallback identity is used."}`,
    details: {
      mode: "loader",
      loaded: opened.loaded ? { sha256: opened.loaded.sha256, bytes: opened.loaded.bytes } : null,
      identity: identity.kind,
      identityNote: identity.note,
      unit: identity,
      flash: { ...flash },
      storage: opened.storage,
      usbSpeed: transfer.usbSpeed,
    },
  };
}

async function printGpt(run: EdlRun): Promise<HardwareResult> {
  const opened = await openRockchip(run, { connect: "never" });
  const { primary, backup } = await examineDisk(opened, run);
  const { header } = primary.table;
  run.say(describeStorage(opened));
  run.say(`Disk GUID ${header.diskGuid}; the table describes ${header.alternateLba + 1} sectors; ${primary.table.partitions.length} partition(s):`);
  for (const line of partitionLines(primary.table)) run.say(line);
  for (const warning of primary.table.warnings) run.say(`Warning: ${warning}`);
  const tag = unitTag(opened);
  const saved: Record<string, { fileId: string; sha256: string }> = {};
  saved.primary = await saveSmall(run.context, `rockchip-${tag}-gpt-primary.bin`, primary.region);
  run.say(`Saved the primary table (sectors 0-${primary.regionSectors - 1}) as ${saved.primary.fileId}, SHA-256 ${saved.primary.sha256}.`);
  const backupIntact = Boolean(backup.header?.headerCrcValid && backup.table?.entriesCrcValid);
  if (backup.region && backup.firstLba !== null) {
    saved.backup = await saveSmall(run.context, `rockchip-${tag}-gpt-backup.bin`, backup.region);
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
  const opened = await openRockchip(run, { connect: "never" });
  const { span } = await examineDisk(opened, run);
  run.say(describeStorage(opened));
  for (const check of span.checks) run.say(`${check.passed ? "PASS" : "FAIL"}  ${check.detail}`);
  return {
    summary: span.ok
      ? `Span check passed: the partition table, the flash's capacity (${span.measuredSectors} sectors) and the end of the disk agree. A whole-user-area read of ${span.measuredSectors} sectors is allowed.`
      : `Span check FAILED: ${span.reasons.join(" ")} A whole-user-area read is not offered; back up the partitions one by one instead.`,
    verified: span.ok,
    details: { check: span },
  };
}

function deviceLeftBus(context: HardwareContext): boolean {
  return context.transport.connected?.() === false;
}

async function reset(run: EdlRun, toMaskrom: boolean): Promise<HardwareResult> {
  const { context, say } = run;
  if ((await currentMode(context, run.say)) === "maskrom") {
    throw new RockchipError("The device is in MaskROM; Cody has no reset command for the boot ROM. Unplug it (or hold its power key) to leave it. Nothing was sent.", "refused");
  }
  await context.confirm({
    action: toMaskrom ? "rockchip reset to maskrom" : "rockchip reset",
    target: run.request.target ?? "device",
    backup: "Not applicable: nothing is read or written. The device restarts; it will boot whatever its storage holds, or wait in MaskROM, the next time it starts.",
    details: toMaskrom
      ? "Ask the loader to restart the device into MaskROM mode (reset subcode 3, UNVERIFIED on this chip). The USB connection will drop."
      : "Ask the loader to restart the device normally (reset subcode 0). The USB connection will drop.",
  });
  throwIfAborted(context.signal);
  // The device is about to leave the bus on purpose; that disconnect is not a reason to cancel this operation.
  context.expectDeviceRestart?.(30_000);
  const usb = new RockUsb(new EdlLink(context.transport, context.signal));
  try {
    await usb.reset(toMaskrom ? RESET_SUBCODE.maskrom : RESET_SUBCODE.normal);
  } catch (error) {
    if (!deviceLeftBus(context) && !(error instanceof DOMException && /disconnect|NotFound|Network/i.test(`${error.name} ${error.message}`)) && !(error instanceof EdlError && error.kind === "timeout")) throw error;
    say("The device dropped off the USB bus (or stopped answering) while restarting, as expected.");
  }
  return {
    summary: toMaskrom ? "Restart into MaskROM requested. Cody cannot see whether the device did it (UNVERIFIED on this chip); check what it shows on USB." : "Restart requested: the device should reboot. Cody cannot see what it does next.",
    verified: false,
    details: { via: "loader", subcode: toMaskrom ? RESET_SUBCODE.maskrom : RESET_SUBCODE.normal },
  };
}

async function exec(run: EdlRun): Promise<HardwareResult> {
  switch (parseRockchipCommand(run.request.command)) {
    case "connect": return connect(run);
    case "printgpt": return printGpt(run);
    case "check": return checkDisk(run);
    case "reset": return reset(run, false);
    case "reset-maskrom": return reset(run, true);
    case "erase": return eraseNamed(run, ROCKCHIP_BACKEND);
    case "backup": return rockchipBackupSet(run);
    case "restore": return rockchipRestoreSet(run);
  }
}

// ---- dump ------------------------------------------------------------------

async function dumpPartition(run: EdlRun, name: string): Promise<HardwareResult> {
  const { context, request } = run;
  const opened = await openRockchip(run, { connect: "never" });
  const sectorSize = opened.storage.sectorSize;
  const { part } = await locatePartition(opened, name, "read");
  const byteOffset = request.offset ?? 0;
  const byteLength = request.length ?? part.bytes - byteOffset;
  if (byteOffset % sectorSize !== 0 || byteLength % sectorSize !== 0) throw new RockchipError(`offset and length must be multiples of the ${sectorSize}-byte sector.`, "refused");
  if (byteLength <= 0 || byteOffset + byteLength > part.bytes) throw new RockchipError(`The range ${byteOffset}+${byteLength} does not lie within ${part.name} (${part.bytes} bytes).`, "refused");
  const first = part.firstLba + byteOffset / sectorSize;
  const sectors = byteLength / sectorSize;
  await context.confirm({
    action: "rockchip dump",
    target: name,
    offset: byteOffset,
    length: byteLength,
    backup: "Not applicable: read-only. Nothing is written to the device; the bytes become a session file with a SHA-256.",
    details: `Read ${describeRange(first, sectors, sectorSize)} of the partition ${part.name} from the flash into a session file. ${describeStorage(opened)}.`,
  });
  const fileName = `rockchip-${unitTag(opened)}-${fileNamePart(part.name)}${byteOffset || byteLength !== part.bytes ? `-${byteOffset}+${byteLength}` : ""}.bin`;
  const { saved } = await streamToArtifact(run, opened, first, sectors, fileName);
  run.say(`Saved ${byteLength} bytes as ${saved.fileId}, SHA-256 ${saved.sha256}.`);
  noteDesync(run, opened);
  return {
    summary: `Read ${byteLength} bytes of ${part.name} (${describeRange(first, sectors, sectorSize)}).`,
    verified: true,
    sha256: saved.sha256,
    fileId: saved.fileId,
    details: { partition: part.name, firstSector: first, sectors, sectorSize, offset: byteOffset, length: byteLength, deviceHash: "not available: the loader has no digest command", wireSha256: saved.sha256 },
  };
}

async function dumpBootArea(run: EdlRun): Promise<HardwareResult> {
  const { context, request } = run;
  if (request.offset !== undefined || request.length !== undefined) {
    throw new RockchipError("A boot-area read is always the whole area; offset and length are not accepted. Nothing was read.", "refused");
  }
  const opened = await openRockchip(run, { connect: "never" });
  const area = opened.bootArea();
  const sectors = area.storage.totalSectors;
  const total = sectors * area.storage.sectorSize;
  await context.confirm({
    action: "rockchip dump",
    target: BOOT_AREA,
    offset: 0,
    length: total,
    backup: `Not applicable: read-only. Sectors 0-${RESERVED_SECTORS - 1} are never written by Cody (they hold the partition table, the idbloader and the vendor storage).`,
    details: `Read sectors 0-${sectors - 1} of the flash (${formatBytes(total)}) into a session file. They hold the idbloader and the vendor storage; Cody only reads them. ${describeStorage(opened)}.`,
  });
  const { saved } = await streamToArtifact(run, area, 0, sectors, `rockchip-${unitTag(opened)}-${BOOT_AREA}.bin`);
  run.say(`Saved ${total} bytes as ${saved.fileId}, SHA-256 ${saved.sha256}.`);
  noteDesync(run, opened);
  return {
    summary: `Read the first ${sectors} sectors (${formatBytes(total)}). Cody never writes them.`,
    verified: true,
    sha256: saved.sha256,
    fileId: saved.fileId,
    details: { area: BOOT_AREA, sectors, sectorSize: area.storage.sectorSize, length: total, wireSha256: saved.sha256 },
  };
}

async function dumpUserArea(run: EdlRun): Promise<HardwareResult> {
  const { context, request } = run;
  if (request.offset !== undefined || request.length !== undefined) {
    throw new RockchipError("A whole-user-area read takes its size only from options.sectors, the sector count the span check verified; offset and length are not accepted here.", "refused");
  }
  const wanted = request.options?.sectors;
  const opened = await openRockchip(run, { connect: "never" });
  const { storage } = opened;
  const { span } = await examineDisk(opened, run);
  for (const check of span.checks) run.say(`${check.passed ? "PASS" : "FAIL"}  ${check.detail}`);
  if (!span.ok) {
    throw new RockchipError(`Refusing the whole-user-area read: the span check failed. ${span.reasons.join(" ")} Nothing was read. Back up the partitions one by one instead.`, "refused");
  }
  if (typeof wanted !== "number" || !Number.isSafeInteger(wanted) || wanted <= 0) {
    throw new RockchipError(`A whole-user-area read needs an explicit sector count: pass options.sectors = ${span.measuredSectors} (the count the check just verified). Nothing was read.`, "refused");
  }
  if (wanted !== span.measuredSectors) {
    throw new RockchipError(`options.sectors is ${wanted}, but the verified user area is ${span.measuredSectors} sectors. Pass exactly ${span.measuredSectors}. Nothing was read.`, "refused");
  }
  const total = span.measuredSectors * storage.sectorSize;
  const note = await storageNote(total);
  await context.confirm({
    action: "rockchip dump",
    target: USER_AREA,
    offset: 0,
    length: total,
    backup: "Not applicable: read-only. Nothing is written to the device; the bytes become one large session file with a SHA-256.",
    details: [
      `Read ALL ${span.measuredSectors} sectors (${formatBytes(total)}) of the flash, from sector 0 to sector ${span.lastSectorLba}.`,
      `The span check passed: the partition table, the capacity ${describeStorage(opened)} and the backup table in the last sector agree.`,
      "It can take a long time and needs a lot of browser storage.",
      note,
    ].filter(Boolean).join("\n"),
  });
  const { saved } = await streamToArtifact(run, opened, 0, span.measuredSectors, `rockchip-${unitTag(opened)}-user-area.bin`);
  run.say(`Saved ${total} bytes as ${saved.fileId}, SHA-256 ${saved.sha256}.`);
  noteDesync(run, opened);
  return {
    summary: `Read the whole user area: ${span.measuredSectors} sectors (${formatBytes(total)}).`,
    verified: true,
    sha256: saved.sha256,
    fileId: saved.fileId,
    details: { sectors: span.measuredSectors, sectorSize: storage.sectorSize, length: total, check: span },
  };
}

async function dump(run: EdlRun): Promise<HardwareResult> {
  const target = run.request.target?.trim();
  if (!target || target.length > 64 || /[\u0000-\u001f]/.test(target)) {
    throw new RockchipError(`A dump needs the exact name of a GPT partition, "${BOOT_AREA}", or "${USER_AREA}" with options.sectors.`, "refused");
  }
  if (target === USER_AREA) return dumpUserArea(run);
  if (target === BOOT_AREA) return dumpBootArea(run);
  return dumpPartition(run, target);
}

// ---- entry -----------------------------------------------------------------

/** What the user is told when the operation ended because the device went away, rather than because they cancelled. */
function describeFailure(error: unknown, context: HardwareContext, say: (line: string) => void): unknown {
  if (error instanceof EdlError) return error;
  const aborted = context.signal.aborted || (error instanceof Error && error.name === "AbortError");
  if (deviceLeftBus(context)) {
    say("The device left the USB bus. It was unplugged, reset, or re-enumerated (a MaskROM device hands over to its loader that way); grant it again and run Connect.");
    if (aborted) return error;
    return new RockchipError("The device left the USB bus during the operation. Nothing it had not finished was kept.", "protocol");
  }
  if (aborted) return error;
  if (error instanceof DOMException && /NotFound|Network|disconnect/i.test(`${error.name} ${error.message}`)) {
    return new RockchipError(`The USB transfer failed (${error.name}: ${error.message}). The device was probably unplugged.`, "protocol");
  }
  return error;
}

function runAction(run: EdlRun): Promise<HardwareResult> {
  switch (run.request.action) {
    case "detect": return detect(run);
    case "dump": return dump(run);
    case "exec": return exec(run);
    case "flash": return flashNamed(run, ROCKCHIP_BACKEND);
    default: throw new RockchipError(`Rockchip does not support ${run.request.action}.`, "refused");
  }
}

async function runRockchip(request: HardwareRequest, context: HardwareContext): Promise<HardwareResult> {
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

export const rockchipFlasher: Flasher = {
  protocol: "rockchip",
  actions: ["detect", "dump", "exec", "flash"],
  run: runRockchip,
};
