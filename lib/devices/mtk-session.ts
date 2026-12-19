import { hashBlob } from "./blob-stream";
import type { BlockHooks, WriteGrant, WriteSource } from "./edl-firehose";
import type { WritableDisk } from "./edl-disk";
import { EdlError, EdlLink } from "./edl-link";
import type { EdlRun } from "./edl-session";
import { duringWrites, type WriteBackend } from "./edl-write";
import type { HardwareContext, HardwareRisk, HardwareTransport } from "./flasher";
import {
  describeTargetConfig,
  disableWatchdog,
  handshake,
  jumpToDownloadAgent,
  MT6768,
  MtkError,
  mtkTimeouts,
  readIdentity,
  sendDownloadAgent,
  type BromIdentity,
} from "./mtk-brom";
import { containsMt6768, extractDramSettings, listChips, parseDaFile, selectEntry, type DaEntry, type DaFile } from "./mtk-da-file";
import { DaRejection, EMMC_PART, ReadFault, SECTOR_BYTES, Xflash, writeUserSectors, zeroUserSectors, type ChipId, type EmmcInfo, type EmmcPart } from "./mtk-xflash";
import { TransferLog, type SpeedSwitch } from "./mtk-throughput";
import { classifyMtkPartition } from "./mtk-protect";
import { throwIfAborted } from "./serial";

/**
 * Getting a talking MediaTek download agent out of whatever state the device is in.
 *
 * A device is in one of three states: waiting in the boot ROM or the preloader for a handshake, running a download agent
 * from an earlier operation (it stays in RAM until power is lost), or neither. The page keeps no memory of which, so every
 * operation finds out. The look for a running agent comes first because the handshake byte would be taken by an agent for the
 * start of a packet; a device being caught at power-on (`options.catch`) skips that look and handshakes first, since a
 * preloader only listens for a short window.
 */

/** Largest DA package or preloader Cody will read into memory. Packages for dozens of chips are around 1-2 MB. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** The transfer log of each running operation, so its result can carry what the transfers did (see `transferLogOf`). */
const transferLogs = new WeakMap<HardwareContext, TransferLog>();

/** What this operation's transfers did: the speeds, the sizes in use, every step down. Undefined when no agent session was opened. */
export function transferLogOf(context: HardwareContext): TransferLog | undefined {
  return transferLogs.get(context);
}

/** The byte the first-stage download agent sends once it has started. */
const AGENT_STARTED = 0xc0;

export interface MtkInputs {
  /** The user's all-in-one download-agent package. */
  readonly da: Blob | undefined;
  /** The user's preloader image (for the memory settings a boot-ROM start needs). */
  readonly preloader: Blob | undefined;
}

export interface MtkOpenSpec {
  /** `require`: the boot stage's identity (ME_ID) is part of what the operation needs, so an agent that is already running is refused. */
  readonly identity: "try" | "require";
  /**
   * `never`: this operation sends no download agent. A device still waiting in the boot ROM or preloader is refused, before
   * anything is sent, with the way to get an agent running first (Connect).
   */
  readonly connect?: "never";
  /** Called with the boot stage's identity BEFORE the agent is declared or sent; throw to stop there. */
  readonly checkIdentity?: (identity: BromIdentity) => void;
  /** The device is being caught as it powers on: the handshake is the first thing sent, and nothing looks for an agent first. */
  readonly catch?: boolean;
}

export interface LoadedAgent {
  readonly daSha256: string;
  readonly daBytes: number;
  readonly daLabel: string;
  readonly entryHwCode: number;
  readonly preloaderSha256: string | null;
  readonly containsMt6768: boolean;
}

export interface OpenedMtk extends WritableDisk {
  readonly xflash: Xflash;
  readonly chip: ChipId;
  readonly emmc: EmmcInfo;
  readonly hrid: string | null;
  /** The boot stage's identity read in this same operation; absent when an agent was already running. */
  readonly identity: BromIdentity | undefined;
  /** The agent that was sent in this operation, when one was. */
  readonly loaded: LoadedAgent | undefined;
  /** A read-only view of one boot area, for the same read code as the user area. */
  bootArea(part: "boot1" | "boot2"): WritableDisk | undefined;
  /** The USB speed, the transfer sizes in use, and the steps down this session took. */
  readonly transfer: TransferLog;
}

export function describeIdentity(identity: BromIdentity): string[] {
  return [
    `Boot stage: ${identity.mode === "brom" ? "boot ROM (BROM)" : `preloader${identity.blVersion === null ? "" : ` (version ${identity.blVersion})`}`}.`,
    `Hardware code: 0x${identity.hwCode.toString(16).padStart(4, "0")}${identity.hwCode === MT6768.hwCode ? ` (${MT6768.name})` : ""}${identity.hwSubCode === null ? "" : `, sub-code 0x${identity.hwSubCode.toString(16)}, hardware version 0x${(identity.hwVersion ?? 0).toString(16)}, software version 0x${(identity.swVersion ?? 0).toString(16)}`}.`,
    identity.targetConfig ? `Security: ${describeTargetConfig(identity.targetConfig)}${identity.targetConfig.secureBoot || identity.targetConfig.daAuth ? ". The boot ROM will only run a download agent signed for this device" : ""}.` : "Security configuration: not reported.",
    identity.meId ? `ME_ID: ${identity.meId}` : "ME_ID: not available",
    identity.socId ? `SOC_ID: ${identity.socId}` : "SOC_ID: not available",
  ];
}

/** Refuses a chip Cody does not support, before anything is sent to it. */
export function requireSupportedChip(identity: BromIdentity): void {
  if (identity.hwCode !== MT6768.hwCode) {
    throw new MtkError(`This MediaTek chip reports hardware code 0x${identity.hwCode.toString(16).padStart(4, "0")}. Cody supports only ${MT6768.name} (0x${MT6768.hwCode.toString(16).padStart(4, "0")}): its download-agent start-up and watchdog settings are chip-specific, so nothing was sent.`, "refused");
  }
}

async function readFile(blob: Blob, what: string): Promise<Uint8Array> {
  if (blob.size === 0) throw new MtkError(`The ${what} file is empty. Nothing was sent.`, "refused");
  if (blob.size > MAX_FILE_BYTES) throw new MtkError(`The ${what} file is ${blob.size} bytes; Cody reads ${what} files up to ${MAX_FILE_BYTES} bytes. Nothing was sent.`, "refused");
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Connections whose boot ROM or preloader already took the handshake and now waits in its command loop, keyed by the
 * transport's `connection` (one per stay on the bus, so a power cycle forgets it by itself). A MediaTek boot stage accepts
 * the handshake ONCE per power-on (seen on a real MT6768 preloader: a second 0xA0 is not answered with 0x5F), and the
 * agent probe's packet header would be read there as boot-stage commands (0xFE is the version query). So the next
 * operation on such a connection sends neither: it drains leftovers and goes straight to the boot-stage queries.
 * Forgotten as soon as an agent is started (the device is then in the agent, found by the probe) or the state is unknown.
 */
const bootCommandLoop = new WeakSet<object>();

function rememberBootStage(transport: HardwareTransport): void {
  if (transport.connection) bootCommandLoop.add(transport.connection);
}

function forgetBootStage(transport: HardwareTransport): void {
  if (transport.connection) bootCommandLoop.delete(transport.connection);
}

function inBootStage(transport: HardwareTransport): boolean {
  return transport.connection !== undefined && bootCommandLoop.has(transport.connection);
}

/**
 * Reads the identity of a boot stage this connection already handshook with. Stale bytes from the previous operation are
 * cleared first. A device that no longer answers there (it rebooted, or the previous operation was cut off mid-command) is
 * forgotten and reported plainly: only a power cycle brings back a boot stage that takes a handshake.
 */
async function identityAgain(link: EdlLink, transport: HardwareTransport): Promise<BromIdentity> {
  await link.drain(50, 4096).catch(() => 0);
  try {
    return await readIdentity(link);
  } catch (error) {
    forgetBootStage(transport);
    if (!(error instanceof EdlError)) throw error;
    throw new MtkError(`The device took the MediaTek handshake earlier but no longer answers the boot stage's queries (${error.message.replace(/[.\s]+$/, "")}). A boot ROM or preloader takes the handshake only once per power-on: power the device off and on into BROM or preloader mode again and repeat this. Nothing was sent to its storage.`, "protocol");
  }
}

/** Waits for the answer to the handshake. A silent device is told apart from one that is not MediaTek at all. */
async function startHandshake(link: EdlLink, run: EdlRun): Promise<void> {
  const outcome = await handshake(link);
  if (outcome === "silent") {
    run.say("The device did not answer the MediaTek handshake.");
    throw new MtkError("The device does not answer as a MediaTek boot ROM, preloader or download agent. Unplug it, power it off completely, and connect USB again while holding the key combination that starts BROM or preloader mode for this phone (usually Volume Down or Volume Up with the cable plugged in), then try again straight away: a preloader listens for only a moment.", "timeout");
  }
}

export interface PackageSummary {
  readonly file: DaFile;
  readonly entry: DaEntry;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

function agentRisk(run: EdlRun, agent: PackageSummary, identity: BromIdentity, preloader: { readonly sha256: string; readonly bytes: number } | undefined): HardwareRisk {
  const { request } = run;
  const { entry, file } = agent;
  return {
    action: "mtk load download agent",
    target: request.target ?? "download agent",
    ...(request.offset === undefined ? {} : { offset: request.offset }),
    ...(request.length === undefined ? {} : { length: request.length }),
    sha256: agent.sha256,
    backup: "Not applicable: the download agent runs from the device's RAM and Cody writes nothing to storage in this step. The agent is unrestricted code once it runs - load only a package you trust.",
    details: [
      `Send the first and second stage of the download agent from the ${agent.bytes.byteLength}-byte package with SHA-256 ${agent.sha256} to the device and run it there.`,
      `Package "${file.label}" contains MT6768: ${containsMt6768(file) ? "yes" : "no"}. Entry used: hardware code 0x${entry.hwCode.toString(16)}, hardware version 0x${entry.hwVersion.toString(16)}, first stage ${entry.stage1.data.byteLength} bytes at 0x${entry.stage1.loadAddress.toString(16)}, second stage ${entry.stage2.data.byteLength} bytes at 0x${entry.stage2.loadAddress.toString(16)}.`,
      identity.mode === "brom"
        ? preloader
          ? `The device is in the boot ROM, so its memory is not set up: the memory settings from the preloader file (${preloader.bytes} bytes, SHA-256 ${preloader.sha256}) are sent to the agent first.`
          : "The device is in the boot ROM."
        : "The device is in its preloader, which has already set up the memory.",
      `Device: ${MT6768.name}, ME_ID ${identity.meId ?? "not available"}. ${identity.targetConfig ? `Security: ${describeTargetConfig(identity.targetConfig)}.` : ""}`,
      "To switch off the chip's watchdog timer, Cody writes one register (the watchdog mode register of this chip) first. The device checks the agent's signature itself; an agent not signed for this device is refused and nothing runs. Cody never bypasses a signature check or a serial-link authorisation.",
    ].join("\n"),
  };
}

async function inspectPackage(blob: Blob, identity: BromIdentity): Promise<PackageSummary> {
  const bytes = await readFile(blob, "download-agent package");
  const file = parseDaFile(bytes);
  const { entry } = selectEntry(file, { hwVersion: identity.hwVersion, swVersion: identity.swVersion });
  return { file, entry, sha256: await hashBlob(blob), bytes };
}

async function inspectPreloader(blob: Blob): Promise<{ readonly settings: Uint8Array; readonly sha256: string; readonly bytes: number }> {
  const bytes = await readFile(blob, "preloader");
  return { settings: extractDramSettings(bytes), sha256: await hashBlob(blob), bytes: bytes.byteLength };
}

/** The preloader file is named by its SHA-256 in `options.preloaderSha256`; the page holds it as a session file. */
export async function findPreloader(run: EdlRun): Promise<Blob | undefined> {
  const wanted = run.request.options?.preloaderSha256;
  if (wanted === undefined) return undefined;
  if (typeof wanted !== "string" || !/^[0-9a-f]{64}$/i.test(wanted)) throw new MtkError("options.preloaderSha256 must be the SHA-256 (64 hex digits) of the preloader file. Nothing was sent.", "refused");
  if (!run.context.findArtifact) throw new MtkError("This client cannot look up a saved file by its SHA-256, so the preloader cannot be found. Nothing was sent.", "refused");
  const blob = await run.context.findArtifact(wanted.toLowerCase());
  if (!blob) throw new MtkError(`This session has no file with SHA-256 ${wanted.toLowerCase()}. Choose the preloader in Files & backups. Nothing was sent.`, "refused");
  if ((await hashBlob(blob)) !== wanted.toLowerCase()) throw new MtkError("The preloader file no longer has the SHA-256 it was chosen by. Nothing was sent.", "refused");
  return blob;
}

/** From the first-stage agent's first byte to commands: greeting, its own memory, the second stage, and the checks that make it safe to use. */
async function startAgent(run: EdlRun, link: EdlLink, xflash: Xflash, agent: PackageSummary, dram: Uint8Array | undefined): Promise<void> {
  const { context, say } = run;
  const { entry } = agent;
  context.progress({ phase: "agent", message: "Switching off the watchdog" });
  await disableWatchdog(link);
  context.progress({ phase: "agent", completed: 0, total: entry.stage1.data.byteLength, message: "Sending the first-stage download agent" });
  await sendDownloadAgent(link, entry.stage1.loadAddress, entry.stage1.data, entry.stage1.signatureLength, (sent) => context.progress({ phase: "agent", completed: sent, total: entry.stage1.data.byteLength, message: "Sending the first-stage download agent" }));
  throwIfAborted(context.signal);
  await jumpToDownloadAgent(link, entry.stage1.loadAddress);
  const first = (await link.read(1, mtkTimeouts.agentStart, "The download agent's first byte"))[0]!;
  if (first !== AGENT_STARTED) throw new MtkError(`The download agent started with 0x${first.toString(16)} instead of 0x${AGENT_STARTED.toString(16)}. It did not start as expected; power the device on again and retry.`, "protocol");
  say("The first-stage download agent started.");
  await xflash.greet();
  await xflash.getExpireData().catch((error: unknown) => {
    if (!(error instanceof DaRejection)) throw error;
  });
  await xflash.setResetKey();
  await xflash.setChecksumLevelNone();
  const started = await xflash.connectionAgent();
  say(`The agent was started from the ${started === "brom" ? "boot ROM" : started === "preloader" ? "preloader" : `"${started}"`}.`);
  if (started === "brom") {
    if (!dram) throw new MtkError("The agent was started from the boot ROM and needs the memory settings of the preloader, but none was given. Choose the device's preloader image and run Connect again.", "refused");
    context.progress({ phase: "agent", message: "Setting up the device's memory" });
    await xflash.sendDramSettings(dram);
  }
  const stage2 = entry.stage2;
  const program = stage2.data.subarray(0, stage2.data.byteLength - stage2.signatureLength);
  context.progress({ phase: "agent", completed: 0, total: program.byteLength, message: "Sending the second-stage download agent" });
  await xflash.bootTo(stage2.loadAddress, program, context.signal, (sent) => context.progress({ phase: "agent", completed: sent, total: program.byteLength, message: "Sending the second-stage download agent" }));
  say("The second-stage download agent started.");
}

async function describeAgent(run: EdlRun, link: EdlLink, xflash: Xflash, identity: BromIdentity | undefined, loaded: LoadedAgent | undefined): Promise<OpenedMtk> {
  const { say } = run;
  if (await xflash.authorisationRequired()) {
    throw new MtkError("This device's download agent asks for a vendor authorisation (serial link authorisation) before it will read or write. Cody does not bypass that, and has no way to answer it. Nothing was read or changed.", "refused");
  }
  await xflash.negotiatePacketSizes();
  const transfer = new TransferLog(link);
  transfer.setSpeed(await xflash.usbSpeed());
  transferLogs.set(run.context, transfer);
  const chip = await xflash.chipId();
  if (chip.hwCode !== MT6768.hwCode && !MT6768.daHwCodes.includes(chip.hwCode)) {
    throw new MtkError(`The download agent reports hardware code 0x${chip.hwCode.toString(16)}; Cody supports only ${MT6768.name}. Nothing was read or changed.`, "refused");
  }
  const emmc = await xflash.emmcInfo();
  if (!emmc.present) throw new MtkError("The download agent reports no eMMC storage. Cody supports eMMC only. Nothing was read or changed.", "refused");
  if (emmc.userBytes <= 0 || emmc.userBytes % SECTOR_BYTES !== 0) throw new MtkError(`The download agent reports an eMMC user area of ${emmc.userBytes} bytes, which is not a whole number of 512-byte sectors.`, "protocol");
  const hrid = await xflash.humanReadableId().catch((error: unknown) => {
    if (!(error instanceof DaRejection)) throw error;
    return null;
  });
  say(`Storage: eMMC ${emmc.productName ?? "unknown product"}, CID ${emmc.cid}, user area ${emmc.userBytes / SECTOR_BYTES} sectors (${emmc.userBytes} bytes), boot1 ${emmc.boot1Bytes}, boot2 ${emmc.boot2Bytes}, RPMB ${emmc.rpmbBytes} bytes.`);

  const readerFor = (part: EmmcPart): ((startSector: number, sectors: number) => AsyncGenerator<Uint8Array>) => {
    return async function* readSectors(startSector: number, sectors: number): AsyncGenerator<Uint8Array> {
      for (let done = 0; done < sectors;) {
        throwIfAborted(run.context.signal);
        if (xflash.desynchronised) throw new MtkError("An earlier transfer was cut off, so the download agent is out of step. Power the device on again and run Connect.", "protocol");
        const count = Math.min(transfer.profile.readSectors, sectors - done);
        const pieces: Uint8Array[] = [];
        const began = Date.now();
        try {
          // One block is one command; a cancel waits for it to finish so the agent is left idle.
          await duringWrites(run, { link }, () => xflash.readBlock(part, (startSector + done) * SECTOR_BYTES, count * SECTOR_BYTES, (piece) => pieces.push(piece)));
        } catch (error) {
          // A read changes nothing, so a read that failed on the wire and left the agent idle is asked for again, in smaller
          // pieces. Only reads: a write that fails is never repeated (it stays possibly modified).
          if (!(error instanceof ReadFault)) throw error;
          const where = `${EMMC_PART_NAME[part]} sectors ${startSector + done}-${startSector + done + count - 1}`;
          const before = transfer.profile;
          const next = transfer.stepDown(error.message, where);
          if (!next) throw new MtkError(`The read of ${where} failed even at the smallest transfer size (${before.name}): ${error.message} The agent is idle; nothing was changed. Check the cable and port, or connect again with options.usbSpeed "full".`, "timeout");
          run.say(`A read failed (${where}: ${error.message}). Stepping down from the ${before.name} to the ${next.name} transfer size (reads of ${next.readSectors * SECTOR_BYTES / 1024} KiB, USB requests of ${next.requestBytes / 1024} KiB) and reading the same sectors again.`);
          continue;
        }
        transfer.noteRead(count * SECTOR_BYTES, Date.now() - began);
        yield* pieces;
        done += count;
      }
    };
  };
  const storage = { sectorSize: SECTOR_BYTES, totalSectors: emmc.userBytes / SECTOR_BYTES, productName: emmc.productName, serialNumber: emmc.serial };
  const refuseWrite = (): never => {
    throw new MtkError("The boot areas are read-only in Cody.", "refused");
  };
  const bootArea = (part: "boot1" | "boot2"): WritableDisk | undefined => {
    const bytes = part === "boot1" ? emmc.boot1Bytes : emmc.boot2Bytes;
    if (bytes <= 0) return undefined;
    return {
      link,
      storage: { ...storage, totalSectors: bytes / SECTOR_BYTES },
      agent: "download agent",
      unitSerial: emmc.serial,
      readSectors: readerFor(part === "boot1" ? EMMC_PART.boot1 : EMMC_PART.boot2),
      writeSectors: refuseWrite,
      eraseSectors: refuseWrite,
    };
  };
  return {
    link,
    xflash,
    chip,
    emmc,
    hrid,
    identity,
    loaded,
    bootArea,
    storage,
    agent: "download agent",
    unitSerial: emmc.serial,
    readSectors: readerFor(EMMC_PART.user),
    transfer,
    writeSectors: (grant: WriteGrant, startSector: number, sectors: number, source: WriteSource, hooks: BlockHooks) =>
      writeUserSectors(xflash, grant, startSector, sectors, source, hooks, () => transfer.profile.writeSectors),
    eraseSectors: (grant: WriteGrant, startSector: number, sectors: number, hooks: BlockHooks) =>
      zeroUserSectors(xflash, grant, startSector, sectors, hooks, () => transfer.profile.writeSectors),
  };
}

const EMMC_PART_NAME: Readonly<Record<EmmcPart, string>> = { [EMMC_PART.boot1]: "boot1", [EMMC_PART.boot2]: "boot2", [EMMC_PART.user]: "user area" };

/**
 * Raises a full-speed link to high speed: the agent re-enumerates its USB interface, so the device leaves the bus and
 * comes back as a new USB device. The departure is announced to the runner (it is not a cancel) and the same unit is
 * reopened by its identity; then the unit is checked to be the same one (its eMMC identity) before anything else is sent.
 * It never fails the operation for a link that cannot be raised: the agent keeps running, and what happened is recorded in
 * `opened.transfer.speedSwitch`. Only a different device on the other end is an error.
 */
export async function raiseUsbSpeed(run: EdlRun, opened: OpenedMtk): Promise<void> {
  const { context, say } = run;
  const { transfer, xflash, link, emmc } = opened;
  const settle = (state: SpeedSwitch["state"], detail: string): void => {
    transfer.speedSwitch = { state, detail };
    say(detail);
  };
  if (run.request.options?.usbSpeed === "full") {
    settle("declined", "The USB link stays at its current speed because options.usbSpeed is \"full\".");
    return;
  }
  if (transfer.usbSpeed !== "full") {
    settle("not-needed", `The USB link already runs at ${transfer.usbSpeed === "unknown" ? "a speed the agent did not name (left as it is)" : `${transfer.usbSpeed} speed`}.`);
    return;
  }
  if (!context.reacquireTransport || !context.expectDeviceRestart) {
    settle("declined", "The USB link runs at full speed (about 1 MB/s). This client cannot reopen the device after a speed switch, so the link stays at full speed.");
    return;
  }
  say("The USB link runs at full speed (about 1 MB/s). Switching it to high speed: the device leaves the USB bus for a moment and Cody reopens the same device.");
  context.expectDeviceRestart(mtkTimeouts.usbReturn + 15_000);
  try {
    await xflash.switchUsbSpeed();
  } catch (error) {
    if (error instanceof DaRejection) {
      settle("declined", `The download agent refused the speed switch (status 0x${error.code.toString(16)}); the link stays at full speed.`);
      return;
    }
    // The device may drop off the bus before the agent's last answer is read: that is the switch happening.
    const left = context.transport.connected?.() === false || (error instanceof Error && error.name === "NotFoundError") || (error instanceof EdlError && error.kind === "timeout");
    if (!left) throw error;
  }
  let transport: HardwareTransport;
  try {
    transport = await context.reacquireTransport({ deadline: Date.now() + mtkTimeouts.usbReturn });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    settle("not-reopened", `The device was asked to switch to high speed and left the USB bus, but Cody could not reopen it within ${mtkTimeouts.usbReturn / 1000} s: ${reason} The download agent is still running on the device. Choose the device again in the device list (it may appear as a new entry), then run your next command: the running agent is used as it is, no new Connect is needed.`);
    return;
  }
  link.useTransport(transport);
  const reopened = await opened.xflash.emmcInfo().catch((error: unknown) => {
    if (error instanceof EdlError && error.kind === "timeout") return undefined;
    throw error;
  });
  if (!reopened) {
    settle("not-reopened", "The device came back after the speed switch but did not answer the download agent. Power it off and on into BROM or preloader mode again and run Connect (options.usbSpeed \"full\" keeps the link at full speed).");
    xflash.desynchronised = true;
    return;
  }
  if (reopened.cid !== emmc.cid || reopened.serial !== emmc.serial) {
    throw new MtkError(`The device that came back after the speed switch reports a different eMMC (CID ${reopened.cid}) from the one before it (CID ${emmc.cid}). Cody will not carry on with another unit. Nothing was read or changed.`, "refused");
  }
  await xflash.negotiatePacketSizes();
  const speed = await xflash.usbSpeed();
  transfer.setSpeed(speed);
  settle(speed === "high" || speed === "super" ? "switched" : "not-effective", speed === "high" || speed === "super"
    ? `The USB link now runs at ${speed} speed; the same device (eMMC CID ${emmc.cid}) answered.`
    : `The device came back and answered, but still reports ${speed === "unknown" ? "no known speed" : `${speed} speed`}; transfers continue at what the link gives.`);
}

/**
 * Opens a download-agent session for an operation: finds the device's state, reads its identity from the boot stage when it is
 * still there, sends the user's download agent (after the user's confirmation) when the device needs one, and reads the
 * storage. An agent that is already running is used as it is.
 */
export async function openAgent(run: EdlRun, spec: MtkOpenSpec, inputs: MtkInputs): Promise<OpenedMtk> {
  const { context, say } = run;
  const { transport } = context;
  const link = new EdlLink(transport, context.signal);
  const xflash = new Xflash(link);

  let identity: BromIdentity;
  if (inBootStage(transport)) {
    // Handshook by an earlier operation on this same connection (a catch's detect): no probe, no second handshake.
    context.progress({ phase: "identify", message: "Reading the boot ROM or preloader that already took the handshake" });
    identity = await identityAgain(link, transport);
  } else {
    if (!spec.catch) {
      context.progress({ phase: "identify", message: "Looking for a running download agent" });
      const running = await xflash.probe();
      if (running) {
        say(`A download agent is already running on the device (chip 0x${running.hwCode.toString(16)}).`);
        if (spec.identity === "require") {
          throw new MtkError("A download agent is already running, so the boot stage's identity (ME_ID) can no longer be read. Power the device off and on into BROM or preloader mode again and repeat this.", "refused");
        }
        if (inputs.da) say("A download agent is already running, so the chosen package was not sent.");
        return describeAgent(run, link, xflash, undefined, undefined);
      }
    }
    context.progress({ phase: "identify", message: "Handshaking with the boot ROM or preloader" });
    await startHandshake(link, run);
    // From here the device is in the boot stage's command loop, whatever the identity read below gives.
    rememberBootStage(transport);
    identity = await readIdentity(link);
  }
  for (const line of describeIdentity(identity)) say(line);
  for (const warning of identity.warnings) say(`Note: ${warning}`);
  requireSupportedChip(identity);
  spec.checkIdentity?.(identity);
  if (spec.connect === "never") {
    throw new MtkError("The device is waiting in the boot ROM or preloader. This operation never sends a download agent itself: run Connect with the package first so an agent is running, then repeat this. Nothing was changed.", "refused");
  }
  if (!inputs.da) throw new MtkError("The device is waiting in the boot ROM or preloader and needs a download-agent package. Choose the all-in-one DA package for this device in Files & backups, then run this again.", "refused");
  if (identity.mode === "brom" && !inputs.preloader) {
    throw new MtkError("The device is in the boot ROM, where its memory is not set up yet: the download agent needs the memory settings from the device's own preloader image. Choose the preloader (and pass its SHA-256 as options.preloaderSha256), or put the device into preloader mode instead. Nothing was sent.", "refused");
  }
  if (identity.mode === "preloader" && inputs.preloader) say("The device is in preloader mode, which has already set up its memory, so the preloader file is not needed and was not sent.");
  const agent = await inspectPackage(inputs.da, identity);
  const preloader = identity.mode === "brom" && inputs.preloader ? await inspectPreloader(inputs.preloader) : undefined;
  if (!containsMt6768(agent.file)) throw new MtkError(`This package does not contain an entry for ${MT6768.name}; it covers ${listChips(agent.file)}. Nothing was sent.`, "refused");
  await context.confirm(agentRisk(run, agent, identity, preloader));
  throwIfAborted(context.signal);
  // From the first byte of the agent upload the device leaves the boot stage's command loop (or its state is unknown).
  forgetBootStage(transport);
  await startAgent(run, link, xflash, agent, preloader?.settings);
  const loaded: LoadedAgent = {
    daSha256: agent.sha256,
    daBytes: agent.bytes.byteLength,
    daLabel: agent.file.label,
    entryHwCode: agent.entry.hwCode,
    preloaderSha256: preloader?.sha256 ?? null,
    containsMt6768: true,
  };
  return describeAgent(run, link, xflash, identity, loaded);
}

/** Flash and erase of a named partition (edl-write.ts), as the download agent does them. It never sends an agent itself: Connect does. */
export const MTK_BACKEND: WriteBackend = {
  protocol: "mtk",
  label: "MediaTek",
  agent: "download agent",
  recovery: "power it off and on into BROM or preloader mode again, then run Connect",
  classify: classifyMtkPartition,
  open: (run) => openAgent(run, { identity: "try", connect: "never" }, { da: undefined, preloader: undefined }),
  grant: { recipient: "The download agent" },
  eraseHow: "by writing zero bytes over it through the download agent's write command",
  eraseResult: "The agent's own format command is never used: the partition is overwritten with zeros, so the result can be read back and checked. After the erase Cody reads the partition back and reports what it actually reads as.",
};

export type Inspected =
  | { readonly kind: "agent"; readonly chip: ChipId }
  | { readonly kind: "boot"; readonly identity: BromIdentity };

/**
 * Looks at the device without loading anything: the boot stage's identity, or the running agent's chip. With `catching` the
 * handshake is the first transfer after the interface was claimed, with nothing sent before it.
 */
export async function inspectDevice(context: HardwareContext, catching: boolean): Promise<Inspected> {
  const { transport } = context;
  const link = new EdlLink(transport, context.signal);
  if (inBootStage(transport)) return { kind: "boot", identity: await identityAgain(link, transport) };
  if (!catching) {
    const running = await new Xflash(link).probe();
    if (running) return { kind: "agent", chip: running };
  }
  const outcome = await handshake(link);
  if (outcome === "silent") {
    throw new MtkError("The device does not answer as a MediaTek boot ROM, preloader or download agent. Unplug it, power it off completely, and connect USB again while holding the key combination that starts BROM or preloader mode for this phone, then try again straight away: a preloader listens for only a moment.", "timeout");
  }
  rememberBootStage(transport);
  return { kind: "boot", identity: await readIdentity(link) };
}
