import { hashBlob } from "./blob-stream";
import type { BlockHooks, WriteGrant, WriteSource } from "./edl-firehose";
import type { WritableDisk } from "./edl-disk";
import { EdlError, EdlLink } from "./edl-link";
import type { EdlRun } from "./edl-session";
import { duringWrites, type WriteBackend } from "./edl-write";
import type { HardwareContext, HardwareRisk, HardwareTransport } from "./flasher";
import { describeLoaderFile, parseLoaderFile, RK3576, type RockchipLoaderFile } from "./rockchip-loader-file";
import { sendStage, STAGE_INDEX } from "./rockchip-maskrom";
import { ALLOW_GUARDED_OPTION, allowedGuarded, classifyRockchipPartition, reservedRangeProblem, RESERVED_SECTORS } from "./rockchip-protect";
import { hex, RockUsb, SECTOR_BYTES, type FlashInfo } from "./rockchip-usb";
import { throwIfAborted } from "./serial";
import { rememberTransfer, startLowerOnFullSpeed, steppedReader, TransferLog, type TransferLadder } from "./transfer-throughput";

/**
 * Getting a talking Rockchip loader out of whatever state the device is in.
 *
 * A Rockchip unit that is not running its own system shows up on USB in one of two modes, told apart by the USB version in
 * its device descriptor: MaskROM (the boot ROM, waiting to be given a loader; it answers no storage command) or Loader (a
 * loader runs in RAM and speaks RockUSB). Connect sends the user's loader file through the boot ROM, after declaring it; the
 * loader then re-enumerates as the Loader-mode device and is used as it is by every later operation, until power is lost.
 */

export class RockchipError extends EdlError {}

/** The Rockchip ladder: sectors per READ_LBA / WRITE_LBA, and the USB requests that carry them. The block sizes are UNVERIFIED on hardware. */
export const ROCKCHIP_TRANSFER_LADDER: TransferLadder = {
  profiles: [
    // 1 MiB reads and 512 KiB writes in 512 KiB USB requests.
    { name: "fast", readSectors: 2048, writeSectors: 1024, requestBytes: 512 * 1024 },
    { name: "medium", readSectors: 512, writeSectors: 256, requestBytes: 128 * 1024 },
    { name: "safe", readSectors: 128, writeSectors: 64, requestBytes: 64 * 1024 },
  ],
  firstIndex: startLowerOnFullSpeed,
};

export type RockchipMode = "maskrom" | "loader";

/**
 * The mode a USB descriptor says: an ODD bcdUSB is proof of a loader (U-Boot's RockUSB reports 0x0201, verified). An even,
 * zero or absent one is not proof of MaskROM: a bridge can drop bcdUSB's subminor (verified: Android WebUSB), and Rockchip's
 * RAM-loaded USB loader (rk3576_usbplug, what Connect starts) reports 0x0200 itself (verified). Use `verifiedMode` for a decision.
 */
export function modeFromDescriptor(transport: HardwareTransport): RockchipMode | undefined {
  const version = transport.usbVersion;
  return version !== undefined && (version & 1) === 1 ? "loader" : undefined;
}

/** Connections already proven to run a loader (the same USBDevice object stays until the unit re-enumerates). */
const proven = new WeakSet<object>();

const DESCRIPTOR_TIMEOUT_MS = 2_000;
const PROBE_TIMEOUT_MS = 1_500;
/** The whole probe, write included: a boot ROM that never takes the bulk command must not hold detection for ever. */
const PROBE_BUDGET_MS = PROBE_TIMEOUT_MS + 1_000;

/**
 * The mode of a connected unit, never guessed from a bridge-reported bcdUSB alone. An odd bcdUSB is Loader. Otherwise (even,
 * zero, absent) read the real device descriptor with a standard GET_DESCRIPTOR control transfer, which the boot ROM answers
 * too; an odd value there is Loader. An even one (the boot ROM, or Rockchip's usbplug loader, which reports 0x0200), or no
 * descriptor at all, is decided by one read-only TEST_UNIT_READY, bounded in time: status 0 means a loader answers, no
 * answer means MaskROM. Every step is said.
 */
export async function verifiedMode(transport: HardwareTransport, signal: AbortSignal, say: (line: string) => void = () => {}): Promise<RockchipMode> {
  if (modeFromDescriptor(transport) === "loader") return "loader";
  const key = transport.connection;
  if (key && proven.has(key)) return "loader";
  const remember = (): RockchipMode => { if (key) proven.add(key); return "loader"; };
  let descriptorRead = false;
  if (transport.controlIn) {
    try {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(DESCRIPTOR_TIMEOUT_MS)]);
      const bytes = await transport.controlIn({ requestType: "standard", recipient: "device", request: 0x06, value: 0x0100, index: 0 }, 18, timeout);
      if (bytes.length >= 4 && bytes[0]! >= 4) {
        const bcd = bytes[2]! | (bytes[3]! << 8);
        say(`Read the USB device descriptor (1 read-only control transfer): bcdUSB 0x${bcd.toString(16).padStart(4, "0")}.`);
        if ((bcd & 1) === 1) return remember();
        descriptorRead = true;
      }
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }
  const before = descriptorRead
    ? "bcdUSB is even, which both the boot ROM and Rockchip's RAM-loaded USB loader (usbplug) report, so"
    : "The USB descriptor could not be read, so";
  const usb = new RockUsb(new EdlLink(transport, AbortSignal.any([signal, AbortSignal.timeout(PROBE_BUDGET_MS)])));
  try {
    await usb.testUnitReady(PROBE_TIMEOUT_MS);
    say(`${before} one read-only TEST_UNIT_READY (1 bulk command) was sent: it was answered, a loader is running.`);
    return remember();
  } catch (error) {
    if (signal.aborted) throw error;
    say(`${before} one read-only TEST_UNIT_READY (1 bulk command) was sent: no answer, so the boot ROM is waiting (MaskROM).`);
    return "maskrom";
  }
}

/** How a unit is told apart from another: the chip's unique ID when it could be read, or (the fallback) what the loader reports about the chip and the flash. */
export interface RockchipIdentity {
  readonly kind: "chip-uid" | "fallback";
  /** The 16-byte unique ID in hex, or null when the loader refused the read or returned nothing usable. */
  readonly uid: string | null;
  readonly chipInfo: string;
  readonly flashId: string;
  readonly flashSectors: number;
  readonly usbSerial: string | null;
  /** Said in every restore summary and recorded in the manifest. */
  readonly note: string; // empty for a chip unique ID; the plain-words warning for the fallback
}

export const FALLBACK_NOTE = "The chip's unique ID could not be read from this loader, so the unit is identified by its chip information, flash ID, capacity, disk GUID and USB serial number. Cody cannot prove it is the same physical unit.";

export interface LoadedLoader {
  readonly sha256: string;
  readonly bytes: number;
  readonly file: RockchipLoaderFile;
}

export interface OpenedRockchip extends WritableDisk {
  readonly usb: RockUsb;
  readonly flash: FlashInfo;
  readonly identity: RockchipIdentity;
  /** The loader that was sent in this operation, when one was. */
  readonly loaded: LoadedLoader | undefined;
  /** Sectors 0-16383 as a read-only disk (the partition table, idbloader and vendor storage). */
  bootArea(): WritableDisk;
  readonly transfer: TransferLog;
}

export interface RockchipOpenSpec {
  /** This operation sends no loader itself: a device still in MaskROM is refused, with the way to start a loader (Connect). */
  readonly connect?: "never";
}

export interface RockchipInputs {
  /** The user's loader file. */
  readonly loader: Blob | undefined;
}

const MAX_LOADER_READ = 16 * 1024 * 1024;
export const ROCKCHIP_TIMEOUTS = { loaderReturn: 30_000 };

/**
 * The chip's text out of the 16-byte chip information. Its first four bytes are a little-endian word: the RK3576 answers
 * `36 37 35 33` ("6753"), which reads "3576" (verified 2026-12-20). Both byte orders are readings (a loader that sends the
 * digits in reading order is not refused); the one naming `expected` wins, otherwise the little-endian one. Undefined when
 * neither order is four letters or digits with at least one digit.
 */
export function chipDigits(info: Uint8Array, expected: string = "3576"): string | undefined {
  const forward = String.fromCharCode(...info.subarray(0, 4));
  const littleEndian = [...forward].reverse().join("");
  const readings = [littleEndian, forward].filter((text) => /^[0-9A-Za-z]{4}$/.test(text) && /\d/.test(text));
  return readings.find((text) => text.includes(expected)) ?? readings[0];
}

function describeIdentity(identity: RockchipIdentity): string[] {
  return [
    `Chip information: ${identity.chipInfo}.`,
    `Flash ID: ${identity.flashId}, ${identity.flashSectors} sectors of ${SECTOR_BYTES} bytes.`,
    identity.uid ? `Chip unique ID: ${identity.uid}.` : `Chip unique ID: not available. ${FALLBACK_NOTE}`,
    identity.usbSerial ? `USB serial number: ${identity.usbSerial}.` : "USB serial number: not reported.",
  ];
}

async function readIdentity(run: EdlRun, usb: RockUsb, transport: HardwareTransport): Promise<{ flash: FlashInfo; identity: RockchipIdentity }> {
  const { say } = run;
  await usb.testUnitReady();
  const flash = await usb.readFlashInfo();
  const chip = await usb.readChipInfo();
  const flashId = await usb.readFlashId();
  const digits = chipDigits(chip);
  if (digits !== undefined && !digits.includes("3576")) {
    throw new RockchipError(`The loader reports the chip "${digits}". Cody supports only ${RK3576.name}. Nothing was read or changed.`, "refused");
  }
  if (digits === undefined) say("Note: the chip information is not in a form Cody recognises, so the chip is taken from the USB product only.");
  const uidBytes = await usb.readUniqueId();
  const identity: RockchipIdentity = {
    kind: uidBytes ? "chip-uid" : "fallback",
    uid: uidBytes ? hex(uidBytes) : null,
    chipInfo: hex(chip),
    flashId: hex(flashId),
    flashSectors: flash.sectors,
    usbSerial: transport.usbSerial ?? null,
    note: uidBytes ? "" : FALLBACK_NOTE,
  };
  return { flash, identity };
}

/** The loader file a request supplies, parsed and hashed. Nothing is sent yet. */
export async function inspectLoader(blob: Blob): Promise<LoadedLoader> {
  if (blob.size === 0) throw new RockchipError("The loader file is empty. Nothing was sent.", "refused");
  if (blob.size > MAX_LOADER_READ) throw new RockchipError(`The loader file is ${blob.size} bytes; Cody reads loader files up to ${MAX_LOADER_READ}. Nothing was sent.`, "refused");
  const file = parseLoaderFile(new Uint8Array(await blob.arrayBuffer()));
  return { file, sha256: await hashBlob(blob), bytes: blob.size };
}

function loaderRisk(run: EdlRun, loader: LoadedLoader): HardwareRisk {
  const { request } = run;
  return {
    action: "rockchip load loader",
    target: request.target ?? "loader",
    sha256: loader.sha256,
    backup: "Not applicable: the loader runs from the device's RAM and Cody writes nothing to storage in this step. The loader is unrestricted code once it runs - load only a file you trust.",
    details: [
      `Send the memory-initialisation and USB-loader stages of the ${loader.bytes}-byte loader file with SHA-256 ${loader.sha256} to the Rockchip boot ROM, which runs them from RAM.`,
      ...describeLoaderFile(loader.file, loader.sha256),
      "The boot ROM checks the loader itself; a file it does not accept is refused and nothing runs. Cody never bypasses a signature check or the boot ROM's security.",
    ].join("\n"),
  };
}

export type LoaderStart =
  | { readonly state: "reopened"; readonly transport: HardwareTransport; readonly loader: LoadedLoader }
  | { readonly state: "regrant"; readonly loader: LoadedLoader; readonly reason: string };

/**
 * Sends the loader through the boot ROM and waits for the Loader-mode device. The departure is announced to the runner (it is
 * not a cancel). A unit with no USB serial number cannot be found again by identity: the loader is then running but Cody
 * cannot reopen it, and the user is asked to choose the device again.
 */
export async function startLoader(run: EdlRun, inputs: RockchipInputs): Promise<LoaderStart> {
  const { context, say } = run;
  const { transport } = context;
  if (!inputs.loader) throw new RockchipError("The device is waiting in MaskROM and needs a loader file. Choose the loader for the RK3576 in Files & backups, then run Connect again. Nothing was sent.", "refused");
  const loader = await inspectLoader(inputs.loader);
  await context.confirm(loaderRisk(run, loader));
  throwIfAborted(context.signal);
  const stages = [
    ...loader.file.ddr.map((entry) => ({ index: STAGE_INDEX.ddr, entry, label: "memory initialisation" })),
    ...loader.file.usbplug.map((entry) => ({ index: STAGE_INDEX.usbplug, entry, label: "USB loader" })),
  ];
  const canReopen = transport.usbSerial !== undefined && context.reacquireTransport !== undefined && context.expectDeviceRestart !== undefined;
  context.expectDeviceRestart?.(60_000);
  for (const stage of stages) {
    await sendStage(transport, context.signal, stage.index, stage.entry, loader.file.rc4Disabled, (sent, total) =>
      context.progress({ phase: "loader", completed: sent, total, message: `Sending the ${stage.label} stage (${stage.entry.name})` }));
    say(`Sent the ${stage.label} stage "${stage.entry.name}" (${stage.entry.data.byteLength} bytes).`);
  }
  if (!canReopen) {
    return {
      state: "regrant",
      loader,
      reason: transport.usbSerial === undefined
        ? "This unit reports no USB serial number, so Cody cannot tell the Loader-mode device that comes back from any other Rockchip device."
        : "This client cannot reopen the device after it re-enumerates.",
    };
  }
  try {
    const reopened = await context.reacquireTransport!({ deadline: Date.now() + ROCKCHIP_TIMEOUTS.loaderReturn });
    if ((await verifiedMode(reopened, context.signal, run.say)) === "maskrom") {
      throw new RockchipError("The device came back still reporting MaskROM: the boot ROM did not accept the loader. Check that the loader file is the one for this device, then power it into MaskROM again.", "protocol");
    }
    return { state: "reopened", transport: reopened, loader };
  } catch (error) {
    if (error instanceof RockchipError) throw error;
    return { state: "regrant", loader, reason: `Cody could not reopen the device within ${ROCKCHIP_TIMEOUTS.loaderReturn / 1000} s (${error instanceof Error ? error.message : String(error)}).` };
  }
}

function disk(run: EdlRun, usb: RockUsb, flash: FlashInfo, identity: RockchipIdentity, transfer: TransferLog, totalSectors: number): WritableDisk {
  const { link } = usb;
  const guardInStep = (): void => {
    if (usb.desynchronised) throw new RockchipError("An earlier transfer was cut off, so the loader is out of step. Power the device off and on into MaskROM again and run Connect.", "protocol");
  };
  const reader = steppedReader({
    transfer,
    sectorBytes: SECTOR_BYTES,
    signal: run.context.signal,
    say: run.say,
    assertInStep: guardInStep,
    // One block is one command; a cancel waits for it to finish so the loader is left idle.
    readBlock: (start, count, sink) => duringWrites(run, { link }, () => usb.readLba(start, count, sink)),
    where: (start, count) => `sectors ${start}-${start + count - 1}`,
    exhausted: (where, step, message) => new RockchipError(`The read of ${where} failed even at the smallest transfer size (${step}): ${message} The loader is idle; nothing was changed. Check the cable and port.`, "timeout"),
  });
  const serial = identity.uid ?? identity.usbSerial;
  return {
    link,
    storage: { sectorSize: SECTOR_BYTES, totalSectors, productName: `flash ${identity.flashId}`, serialNumber: serial ?? identity.flashId },
    agent: "loader",
    unitSerial: serial,
    readSectors: (start, sectors) => reader(start, sectors),
    writeSectors: async (grant: WriteGrant, startSector: number, sectors: number, source: WriteSource, hooks: BlockHooks) => {
      for (let done = 0; done < sectors;) {
        guardInStep();
        const count = Math.min(transfer.profile.writeSectors, sectors - done);
        hooks.beforeBlock(done, count);
        const data = await source.read(done * SECTOR_BYTES, count * SECTOR_BYTES);
        if (data.byteLength !== count * SECTOR_BYTES) throw new RockchipError(`The data source gave ${data.byteLength} bytes for a block of ${count * SECTOR_BYTES}. Nothing more was sent.`, "protocol");
        await usb.writeLba(grant, "program", startSector + done, data, () => hooks.payloadAttempted?.(done, count));
        hooks.afterBlock(done, count);
        done += count;
      }
    },
    eraseSectors: async (grant: WriteGrant, startSector: number, sectors: number, hooks: BlockHooks) => {
      for (let done = 0; done < sectors;) {
        guardInStep();
        const count = Math.min(transfer.profile.writeSectors, sectors - done);
        hooks.beforeBlock(done, count);
        await usb.writeLba(grant, "erase", startSector + done, new Uint8Array(count * SECTOR_BYTES), () => hooks.commandAttempted?.(done, count));
        hooks.afterBlock(done, count);
        done += count;
      }
    },
  };
}

/** The loader running on `transport`'s device, queried and ready to read and write. */
export async function openLoaderSession(run: EdlRun, link: EdlLink, transport: HardwareTransport, loaded: LoadedLoader | undefined): Promise<OpenedRockchip> {
  const usb = new RockUsb(link);
  const { flash, identity } = await readIdentity(run, usb, transport);
  if (flash.sectors <= 0) throw new RockchipError("The loader reports no flash storage. Cody supports eMMC only. Nothing was read or changed.", "refused");
  const transfer = new TransferLog(link, ROCKCHIP_TRANSFER_LADDER);
  transfer.setSpeed("unknown");
  rememberTransfer(run.context, transfer);
  for (const line of describeIdentity(identity)) run.say(line);
  const base = disk(run, usb, flash, identity, transfer, flash.sectors);
  const area = Math.min(RESERVED_SECTORS, flash.sectors);
  const refuseWrite = (): never => {
    throw new RockchipError("The first 16384 sectors are read-only in Cody.", "refused");
  };
  return {
    ...base,
    usb,
    flash,
    identity,
    loaded,
    transfer,
    bootArea: () => ({ ...base, storage: { ...base.storage, totalSectors: area }, writeSectors: refuseWrite, eraseSectors: refuseWrite }),
  };
}

/**
 * Opens a loader session for an operation. A device already in Loader mode is used as it is (no file is sent). A device in
 * MaskROM is refused unless the operation is Connect, which sends the user's loader (`startLoader`).
 */
export async function openRockchip(run: EdlRun, spec: RockchipOpenSpec): Promise<OpenedRockchip> {
  const { context } = run;
  const { transport } = context;
  const mode = await currentMode(context, run.say);
  if (mode === "maskrom") {
    throw new RockchipError(`The device is in MaskROM. ${spec.connect === "never" ? "This operation never sends a loader itself: run Connect with the loader file first, then repeat this. " : ""}Nothing was changed.`, "refused");
  }
  context.progress({ phase: "identify", message: "Reading the loader's identity" });
  return openLoaderSession(run, new EdlLink(transport, context.signal), transport, undefined);
}

/** The mode of the connected device (see `verifiedMode`). */
export function currentMode(context: HardwareContext, say?: (line: string) => void): Promise<RockchipMode> {
  return verifiedMode(context.transport, context.signal, say);
}

/** Flash and erase of a named partition (edl-write.ts), as the loader does them. It never sends a loader itself: Connect does. */
export const ROCKCHIP_BACKEND: WriteBackend = {
  protocol: "rockchip",
  label: "Rockchip",
  agent: "loader",
  recovery: "power it off and put it into MaskROM mode again, then run Connect",
  classify: (name, run) => {
    const allowed = allowedGuarded(run.request.options);
    const stray = allowed.filter((item) => item.trim() !== name.trim());
    if (stray.length > 0) throw new RockchipError(`options.${ALLOW_GUARDED_OPTION} names ${stray.slice(0, 3).join(", ")}, but this request targets "${name}". It may name only the partition it writes. Nothing was written.`, "refused");
    return classifyRockchipPartition(name, allowed);
  },
  allowOption: ALLOW_GUARDED_OPTION,
  rangeProblem: reservedRangeProblem,
  open: (run) => openRockchip(run, { connect: "never" }),
  grant: { recipient: "The Rockchip loader" },
  eraseHow: "by writing zero bytes over it through the loader's write command",
  eraseResult: "The loader's own erase command is never used: the partition is overwritten with zeros, so the result can be read back and checked. After the erase Cody reads the partition back and reports what it actually reads as.",
};

export interface RockchipInspection {
  readonly mode: RockchipMode;
  /** Present in Loader mode: what a read-only query of the running loader found. */
  readonly session?: { readonly flash: FlashInfo; readonly identity: RockchipIdentity };
}

/** Looks at the device without loading anything: its mode from the descriptor and, when a loader runs, its read-only identity. */
export async function inspectRockchip(run: EdlRun): Promise<RockchipInspection> {
  const { context } = run;
  const mode = await currentMode(context, run.say);
  if (mode === "maskrom") return { mode };
  const usb = new RockUsb(new EdlLink(context.transport, context.signal));
  return { mode, session: await readIdentity(run, usb, context.transport) };
}
