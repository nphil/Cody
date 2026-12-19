import { EdlError, type EdlLink } from "./edl-link";

/**
 * The MediaTek boot ROM (BROM) and the preloader, as Cody speaks them over the CDC data pipe (USB 0e8d:0003 and 0e8d:2000).
 *
 * Written from the wire protocol: the byte sequences and framing below are the publicly documented behaviour of these two
 * boot stages (a one-byte command, echoed back, then fixed-width big-endian fields), not code or tables taken from another
 * tool. Everything that is only known from a reference and has not been seen on a real unit is marked UNVERIFIED in
 * docs/hardware-checklist.md.
 *
 * Only reads and the three commands a connect needs are here: the watchdog write, the download-agent upload and the jump.
 * There is no memory-read or memory-write command in this module that takes an address from a caller, no exploit payload, no
 * authentication bypass: a device that wants a signed download agent is told so and left alone.
 */

export const MTK_VENDOR_ID = 0x0e8d;
export const MTK_BROM_PRODUCT_ID = 0x0003;
export const MTK_PRELOADER_PRODUCT_ID = 0x2000;
/** The product id a download agent's USB interface is believed to show after the high-speed switch (UNVERIFIED on hardware). */
export const MTK_AGENT_PRODUCT_ID = 0x2001;

/** What Cody supports: one chip. Its constants are listed here, with where each comes from. */
export const MT6768 = {
  /** The hardware code the boot ROM reports for MT6768 / MT6769 (hwcode 0x0707). */
  hwCode: 0x0707,
  name: "MT6768 / MT6769",
  /**
   * The hardware code the vendor's all-in-one download-agent file labels this chip's entry with. It is the chip's marketing
   * number written as hex digits, so an MT6768 entry carries 0x6768; 0x0707 is accepted too, since a file may label either.
   */
  daHwCodes: [0x6768, 0x0707] as readonly number[],
  /**
   * The watchdog (TOPRGU) mode register and the value that turns the watchdog off: key 0x22 in bits 31..24 (the register
   * ignores a write without the key) and the enable bit (bit 0) clear. Public MediaTek register documentation; the address is
   * the one the chip's own DA/preloader sources use. A boot ROM resets the device after a few seconds without it.
   */
  watchdogRegister: 0x10007000,
  watchdogDisable: 0x22000000,
} as const;

/** The 4-byte handshake: Cody sends each byte and the device answers with it inverted. */
const HANDSHAKE = [0xa0, 0x0a, 0x50, 0x05] as const;

const CMD = {
  write32: 0xd4,
  jumpDa: 0xd5,
  sendDa: 0xd7,
  getTargetConfig: 0xd8,
  getMeId: 0xe1,
  getSocId: 0xe7,
  getHwSwVer: 0xfc,
  getHwCode: 0xfd,
  getBlVer: 0xfe,
} as const;

/**
 * Every wait in the MediaTek layer, in milliseconds. A mutable object only so tests can shorten the waits of the failure
 * paths; nothing else writes to it.
 */
export const mtkTimeouts = {
  /** How long the first handshake byte is retried before the device is called silent. A preloader listens for well under two seconds. */
  handshakeWindow: 2_000,
  /** The gap between repeats of the first handshake byte while no answer comes. */
  handshakeRepeat: 40,
  /** The answer to a later handshake byte, or to a boot-ROM command. */
  command: 3_000,
  /** The boot ROM checks a download agent's checksum (and signature) before it answers. */
  authenticate: 20_000,
  /** The download agent's first byte after the jump: it trains the DRAM first. */
  agentStart: 15_000,
  /** The first answer to a look for an already-running download agent. */
  agentProbe: 400,
  /** Once something came back to the look for a running agent: the rest of a real agent's answer arrives within this. */
  agentProbeAnswer: 1_500,
  /** One download-agent command that only reports. */
  agentCommand: 15_000,
  /** The second stage is received, started and trains its own memory before it answers. */
  stage2: 20_000,
  /** The pause after the second stage is handed over, before its first message is waited for. */
  stage2Settle: 500,
  /** The first answer to a read. */
  firstAnswer: 30_000,
  /** The longest quiet stretch in the middle of data. */
  dataInactivity: 20_000,
  /** The download agent programs flash before it answers a block. */
  writeAck: 60_000,
  /** After a read fault: how long the link must be quiet before what the agent still had in flight is taken as thrown away. */
  resyncQuiet: 500,
  /** After a read fault: one packet of the rest of the cut-off read, discarded. */
  resync: 8_000,
  /** How long the device may take to come back after the USB speed switch. */
  usbReturn: 15_000,
};

export type MtkErrorKind = EdlError["kind"];

/** A Cody refusal, a timeout or a protocol fault in the MediaTek layer. It is an `EdlError`, so the shared layers treat it as one. */
export class MtkError extends EdlError {
  constructor(message: string, kind: MtkErrorKind = "protocol") {
    super(message, kind);
    this.name = "MtkError";
  }
}

/** The boot ROM or preloader refused a command with a status of its own. */
export class BromRejection extends MtkError {
  constructor(readonly command: string, readonly status: number, message?: string) {
    super(message ?? `The device refused ${command} (status 0x${status.toString(16)}).`, "rejected");
    this.name = "BromRejection";
  }
}

export interface TargetConfig {
  readonly raw: number;
  /** Secure boot: the boot ROM only runs a signed download agent. */
  readonly secureBoot: boolean;
  /** Serial link authorisation: the download agent asks the host for a signed answer. */
  readonly serialLinkAuth: boolean;
  /** Download-agent authorisation: the boot ROM verifies the download agent's signature. */
  readonly daAuth: boolean;
  readonly jtag: boolean;
}

export type BromMode = "brom" | "preloader";

export interface BromIdentity {
  readonly mode: BromMode;
  /** The version byte a preloader returns; null for the boot ROM. */
  readonly blVersion: number | null;
  readonly hwCode: number;
  readonly hwSubCode: number | null;
  readonly hwVersion: number | null;
  readonly swVersion: number | null;
  readonly targetConfig: TargetConfig | null;
  /** 16 bytes, hex. Null when the device did not report one. */
  readonly meId: string | null;
  readonly socId: string | null;
  /** Anything a query could not do, said plainly; the identity is still what was read. */
  readonly warnings: readonly string[];
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function describeTargetConfig(config: TargetConfig): string {
  const flags = [config.secureBoot ? "secure boot (SBC)" : "", config.serialLinkAuth ? "serial link authorisation (SLA)" : "", config.daAuth ? "download-agent authorisation (DAA)" : "", config.jtag ? "JTAG enabled" : ""].filter(Boolean);
  return flags.length > 0 ? flags.join(", ") : "no security flags set";
}

/** The target-config bits, as the boot ROM reports them (low byte of a 32-bit big-endian word). */
function parseTargetConfig(raw: number): TargetConfig {
  return { raw, secureBoot: (raw & 0x1) !== 0, serialLinkAuth: (raw & 0x2) !== 0, daAuth: (raw & 0x4) !== 0, jtag: (raw & 0x8) !== 0 };
}

function u16(bytes: Uint8Array, at: number): number {
  return (bytes[at]! << 8) | bytes[at + 1]!;
}

function u32(bytes: Uint8Array, at: number): number {
  return ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
}

function be32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

/** The handshake's outcome: the device answered, or stayed silent for the whole window. */
export type HandshakeResult = "ok" | "silent";

/**
 * The first thing Cody sends a BROM or preloader. It sends 0xA0 again every few milliseconds until the device answers 0x5F
 * (a preloader listens for only a short window after power-on, so there is no time for anything else first), then the other
 * three bytes, each answered with its complement. A device that stays silent for `window` is reported as such: it may not
 * be in BROM or preloader mode at all.
 */
export async function handshake(link: EdlLink, window: number = mtkTimeouts.handshakeWindow): Promise<HandshakeResult> {
  const until = Date.now() + window;
  const first = HANDSHAKE[0];
  // Repeats of the first byte may each be answered; every answer after the first is a stale duplicate and is dropped below.
  for (;;) {
    await link.write(new Uint8Array([first]));
    const wait = Math.max(1, Math.min(mtkTimeouts.handshakeRepeat, until - Date.now()));
    const added = await link.pull(wait);
    if (added !== null && added > 0) break;
    if (Date.now() >= until) return "silent";
  }
  let reply = link.view()[0]!;
  link.consume(1);
  if (reply !== (~first & 0xff)) {
    // Something else was sitting in the pipe (a previous session's leftovers). Clear it and try the whole sequence once more.
    await link.drain(80, 4096);
    return handshakeAgain(link, until);
  }
  // Duplicates of the answer to repeated first bytes arrive within a few milliseconds; they are not part of the dialogue.
  await link.drain(25, 256);
  for (const byte of HANDSHAKE.slice(1)) {
    await link.write(new Uint8Array([byte]));
    reply = (await link.read(1, mtkTimeouts.command, "The handshake answer"))[0]!;
    if (reply !== (~byte & 0xff)) {
      throw new MtkError(`The device answered the handshake byte 0x${byte.toString(16)} with 0x${reply.toString(16)}, not 0x${(~byte & 0xff).toString(16)}. It is not talking to a MediaTek BROM or preloader, or the previous conversation was cut off: unplug it and power it on into BROM or preloader mode again.`, "protocol");
    }
  }
  return "ok";
}

async function handshakeAgain(link: EdlLink, until: number): Promise<HandshakeResult> {
  const remaining = until - Date.now();
  if (remaining <= 0) throw new MtkError("The device sent something other than the handshake answer and the handshake window then ended.", "protocol");
  return handshake(link, remaining);
}

/** Writes one command byte and checks the device echoes it. */
async function sendCommand(link: EdlLink, command: number, label: string): Promise<void> {
  await link.write(new Uint8Array([command]));
  const echoed = (await link.read(1, mtkTimeouts.command, `${label} (echo)`))[0]!;
  if (echoed !== command) throw new MtkError(`${label}: the device answered 0x${echoed.toString(16)} where it should echo 0x${command.toString(16)}.`, "protocol");
}

/** Which boot stage answers: the boot ROM echoes the version command back, a preloader returns a version number. */
export async function readMode(link: EdlLink): Promise<{ readonly mode: BromMode; readonly blVersion: number | null }> {
  await link.write(new Uint8Array([CMD.getBlVer]));
  const reply = (await link.read(1, mtkTimeouts.command, "The boot-stage query"))[0]!;
  return reply === CMD.getBlVer ? { mode: "brom", blVersion: null } : { mode: "preloader", blVersion: reply };
}

export async function readHwCode(link: EdlLink): Promise<number> {
  await sendCommand(link, CMD.getHwCode, "Reading the hardware code");
  const data = await link.read(4, mtkTimeouts.command, "The hardware code");
  return u16(data, 0);
}

export async function readHwSwVersion(link: EdlLink): Promise<{ readonly hwSubCode: number; readonly hwVersion: number; readonly swVersion: number }> {
  await sendCommand(link, CMD.getHwSwVer, "Reading the hardware and software version");
  const data = await link.read(8, mtkTimeouts.command, "The hardware and software version");
  return { hwSubCode: u16(data, 0), hwVersion: u16(data, 2), swVersion: u16(data, 4) };
}

export async function readTargetConfig(link: EdlLink): Promise<TargetConfig> {
  await sendCommand(link, CMD.getTargetConfig, "Reading the target configuration");
  const data = await link.read(6, mtkTimeouts.command, "The target configuration");
  const status = u16(data, 4);
  if (status > 0xff) throw new BromRejection("the target-configuration query", status);
  return parseTargetConfig(u32(data, 0));
}

async function readIdentifier(link: EdlLink, command: number, label: string): Promise<string> {
  await sendCommand(link, command, `Reading the ${label}`);
  const length = u32(await link.read(4, mtkTimeouts.command, `The ${label} length`), 0);
  if (length === 0 || length > 64) throw new MtkError(`The device reported a ${label} of ${length} bytes; 1 to 64 are expected.`, "protocol");
  const value = await link.read(length, mtkTimeouts.command, `The ${label}`);
  const status = await link.read(2, mtkTimeouts.command, `The ${label} status`);
  // The status of these two queries is little-endian, unlike the rest of the boot ROM's fields.
  const code = status[0]! | (status[1]! << 8);
  if (code !== 0) throw new BromRejection(`the ${label} query`, code);
  return hex(value);
}

export const readMeId = (link: EdlLink): Promise<string> => readIdentifier(link, CMD.getMeId, "ME_ID");
export const readSocId = (link: EdlLink): Promise<string> => readIdentifier(link, CMD.getSocId, "SOC_ID");

/**
 * Everything the device will say about itself, read-only. `optional` queries (target configuration, ME_ID, SOC_ID) that the
 * device refuses are noted in `warnings` instead of ending the read; the hardware code must come back.
 */
export async function readIdentity(link: EdlLink): Promise<BromIdentity> {
  const warnings: string[] = [];
  const { mode, blVersion } = await readMode(link);
  const hwCode = await readHwCode(link);
  const optional = async <T>(label: string, query: () => Promise<T>): Promise<T | null> => {
    try {
      return await query();
    } catch (error) {
      if (!(error instanceof EdlError)) throw error;
      warnings.push(`${label} could not be read (${error.message.replace(/[.\s]+$/, "")}).`);
      // A refused or garbled answer may leave bytes in the pipe; clear them so the next query starts clean.
      await link.drain(60, 4096).catch(() => 0);
      return null;
    }
  };
  const version = await optional("The hardware and software version", () => readHwSwVersion(link));
  const targetConfig = await optional("The target configuration", () => readTargetConfig(link));
  const meId = await optional("The ME_ID", () => readMeId(link));
  const socId = await optional("The SOC_ID", () => readSocId(link));
  return {
    mode,
    blVersion,
    hwCode,
    hwSubCode: version?.hwSubCode ?? null,
    hwVersion: version?.hwVersion ?? null,
    swVersion: version?.swVersion ?? null,
    targetConfig,
    meId,
    socId,
    warnings,
  };
}

/**
 * Turns the chip's watchdog off, so the boot ROM does not reset the device a few seconds into the session. This is the one
 * write to chip memory Cody makes at this stage, to one register of one chip (see `MT6768`).
 */
export async function disableWatchdog(link: EdlLink): Promise<void> {
  await sendCommand(link, CMD.write32, "Disabling the watchdog");
  await link.write(be32(MT6768.watchdogRegister));
  const addr = u32(await link.read(4, mtkTimeouts.command, "The watchdog register echo"), 0);
  if (addr !== MT6768.watchdogRegister) throw new MtkError("The device echoed a different register address than the watchdog's. Nothing more was sent.", "protocol");
  await link.write(be32(1));
  const count = u32(await link.read(4, mtkTimeouts.command, "The watchdog write count"), 0);
  if (count !== 1) throw new MtkError("The device echoed a different write count than the watchdog's one value.", "protocol");
  const first = u16(await link.read(2, mtkTimeouts.command, "The watchdog write status"), 0);
  if (first > 3) throw new BromRejection("the watchdog write", first);
  await link.write(be32(MT6768.watchdogDisable));
  const value = u32(await link.read(4, mtkTimeouts.command, "The watchdog value echo"), 0);
  if (value !== MT6768.watchdogDisable) throw new MtkError("The device echoed a different watchdog value than the one sent.", "protocol");
  const second = u16(await link.read(2, mtkTimeouts.command, "The watchdog final status"), 0);
  if (second > 0xff) throw new BromRejection("the watchdog write", second);
}

/** The XOR of the 16-bit little-endian words of the data (padded with a zero byte to an even length): the boot ROM's check on an upload. */
export function wordChecksum(data: Uint8Array): number {
  let sum = 0;
  const even = data.byteLength & ~1;
  for (let index = 0; index < even; index += 2) sum ^= data[index]! | (data[index + 1]! << 8);
  if (data.byteLength !== even) sum ^= data[even]!;
  return sum & 0xffff;
}

/** The status a boot ROM answers when it wants the download agent signed by the vendor. */
const SLA_REQUIRED = 0x1d0d;

/**
 * Uploads a download agent to `address` and checks the boot ROM's checksum of it. The whole region goes, signature included
 * (`signatureLength` says how much of the end is signature; the boot ROM verifies it on a chip with secure boot).
 */
export async function sendDownloadAgent(link: EdlLink, address: number, data: Uint8Array, signatureLength: number, onProgress?: (sent: number) => void): Promise<void> {
  await sendCommand(link, CMD.sendDa, "Sending the download agent");
  for (const value of [address, data.byteLength, signatureLength]) {
    await link.write(be32(value));
    const echoed = u32(await link.read(4, mtkTimeouts.command, "The download-agent header echo"), 0);
    if (echoed !== value) throw new MtkError(`The device echoed 0x${echoed.toString(16)} where it should echo 0x${value.toString(16)} while the download agent was announced. Nothing was sent.`, "protocol");
  }
  const status = u16(await link.read(2, mtkTimeouts.command, "The download-agent status"), 0);
  if (status === SLA_REQUIRED) {
    throw new MtkError("This device wants a download agent that is authorised by its vendor (serial link authorisation) before it will take one. Cody does not bypass that, and a file from this DA package cannot satisfy it. Nothing was sent.", "refused");
  }
  if (status > 0xff) throw new BromRejection("the download-agent upload", status);
  const piece = 0x1000;
  for (let offset = 0; offset < data.byteLength; offset += piece) {
    await link.write(data.subarray(offset, Math.min(data.byteLength, offset + piece)));
    onProgress?.(Math.min(data.byteLength, offset + piece));
  }
  // The boot ROM takes the upload as one USB transfer; a length that is a multiple of the packet size has no short packet to end it.
  await link.writeZlp();
  const checksum = u16(await link.read(2, mtkTimeouts.authenticate, "The download-agent checksum"), 0);
  const final = u16(await link.read(2, mtkTimeouts.authenticate, "The download-agent verdict"), 0);
  if (final > 0xff) throw new BromRejection("the download agent", final, `The device refused the download agent (status 0x${final.toString(16)}). On a chip with secure boot that usually means the agent is not signed for this device; Cody does not bypass that.`);
  const expected = wordChecksum(data);
  if (checksum !== 0 && checksum !== expected) throw new MtkError(`The device's checksum of the download agent (0x${checksum.toString(16)}) is not the one Cody computed (0x${expected.toString(16)}): the upload was damaged. Nothing was started.`, "protocol");
}

/** Starts the uploaded agent at `address` (the 32-bit jump). The agent's first byte follows. */
export async function jumpToDownloadAgent(link: EdlLink, address: number): Promise<void> {
  await sendCommand(link, CMD.jumpDa, "Starting the download agent");
  await link.write(be32(address));
  const echoed = u32(await link.read(4, mtkTimeouts.command, "The jump address echo"), 0);
  if (echoed !== address) throw new MtkError(`The device echoed 0x${echoed.toString(16)} where it should echo the agent's address 0x${address.toString(16)}.`, "protocol");
  const status = u16(await link.read(2, mtkTimeouts.command, "The jump status"), 0);
  if (status !== 0) throw new BromRejection("the jump to the download agent", status);
}
