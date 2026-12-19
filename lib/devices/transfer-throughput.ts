import { DeviceRejection, EdlError, type EdlLink } from "./edl-link";
import type { HardwareContext, HardwareProgress } from "./flasher";
import { throwIfAborted } from "./serial";

/** The USB speed a device reports its link as running at. */
export type UsbSpeed = "full" | "high" | "super" | "unknown";

/**
 * A read was cut short by a fault in the transfer (a timeout or a transport error) and the device's loader was then
 * brought back to idle: the data of that block is not trustworthy, but the same read can be asked for again. It is only
 * ever thrown for reads, which change nothing.
 */
export class ReadFault extends EdlError {
  constructor(message: string, readonly cause: unknown) {
    super(message, "timeout");
    this.name = "ReadFault";
  }
}

/** True for a fault that may be a passing glitch on the wire (a timeout, a failed USB transfer), not an answer, a cancel or an unplug. */
export function isTransferFault(error: unknown, transport: { connected?(): boolean }): boolean {
  if (error instanceof DeviceRejection) return false;
  if (error instanceof EdlError) return error.kind === "timeout";
  if (!(error instanceof Error) || error.name === "AbortError" || error.name === "NotFoundError") return false;
  return transport.connected?.() !== false;
}

/**
 * How big the transfers of a session are, and the ladder it steps down when one fails. The default is the fastest
 * step the link supports: nothing about the speed is conservative unless a transfer actually fails. A transfer is one
 * command to the device (read or write of `*Sectors` sectors) carried in USB requests of `requestBytes`.
 */
export interface TransferProfile {
  readonly name: "fast" | "medium" | "safe";
  /** Sectors (512 bytes) one read command asks for. */
  readonly readSectors: number;
  /** Sectors one write command carries. */
  readonly writeSectors: number;
  /** Bytes one USB bulk request asks for or carries. */
  readonly requestBytes: number;
}

/** A protocol's steps, fastest first, and where a link of a given speed starts. */
export interface TransferLadder {
  readonly profiles: readonly TransferProfile[];
  /** The first step for a link: a full-speed link (about 1 MB/s) starts one step lower so that a cancel never waits for many seconds. */
  firstIndex(speed: UsbSpeed): number;
}

/** The usual start: the top step, one lower on a full-speed link. */
export function startLowerOnFullSpeed(speed: UsbSpeed): number {
  return speed === "full" ? 1 : 0;
}

export interface StepDown {
  readonly from: TransferProfile["name"];
  readonly to: TransferProfile["name"];
  /** What went wrong, in the fault's own words. */
  readonly reason: string;
  /** Where in the read it happened, as the caller describes it. */
  readonly where: string;
}

export interface TransferReport {
  readonly usbSpeed: UsbSpeed;
  readonly speedSwitch: SpeedSwitch;
  readonly profile: TransferProfile["name"];
  readonly readSectors: number;
  readonly writeSectors: number;
  readonly requestBytes: number;
  readonly stepDowns: readonly StepDown[];
  readonly readBytes: number;
  readonly readMs: number;
  readonly readMBPerSecond: number | null;
}

/** What happened to the USB speed switch in this session. */
export interface SpeedSwitch {
  /**
   * not-needed: the link already ran fast (or the agent named no speed); declined: not attempted (the user's option, the client
   * cannot reopen the device, or the agent refused); switched: the device came back at high speed; not-reopened: it left the
   * bus and Cody could not reopen it; not-effective: it came back and still reports full speed.
   */
  readonly state: "not-needed" | "declined" | "switched" | "not-reopened" | "not-effective";
  readonly detail: string;
}

/**
 * The transfer settings of one session and the record of what it did. Reads that fail are retried on the next step down;
 * the log is the evidence of every step, and goes into the operation's result.
 */
export class TransferLog {
  usbSpeed: UsbSpeed = "unknown";
  speedSwitch: SpeedSwitch = { state: "not-needed", detail: "The link speed was not looked at." };
  readonly stepDowns: StepDown[] = [];
  private index = 0;
  private readBytes = 0;
  private readMs = 0;

  /** Nothing is changed on the link until the speed is known (`setSpeed`): the query that asks for it uses the link's defaults. */
  constructor(private readonly link: EdlLink, private readonly ladder: TransferLadder) {}

  get profile(): TransferProfile { return this.ladder.profiles[this.index]!; }

  /** Takes the first step for `speed` (the link has just been looked at, or has just come back at a new speed). */
  setSpeed(speed: UsbSpeed): void {
    this.usbSpeed = speed;
    if (this.stepDowns.length === 0) this.index = this.ladder.firstIndex(speed);
    this.apply();
  }

  private apply(): void {
    this.link.readRequestBytes = this.profile.requestBytes;
    this.link.writeChunkBytes = this.profile.requestBytes;
  }

  /** One step down for a failed read. False when this is already the last step. */
  stepDown(reason: string, where: string): TransferProfile | undefined {
    const next = this.ladder.profiles[this.index + 1];
    if (!next) return undefined;
    this.stepDowns.push({ from: this.profile.name, to: next.name, reason, where });
    this.index += 1;
    this.apply();
    return next;
  }

  noteRead(bytes: number, ms: number): void {
    this.readBytes += bytes;
    this.readMs += ms;
  }

  report(): TransferReport {
    return {
      usbSpeed: this.usbSpeed,
      speedSwitch: this.speedSwitch,
      profile: this.profile.name,
      readSectors: this.profile.readSectors,
      writeSectors: this.profile.writeSectors,
      requestBytes: this.profile.requestBytes,
      stepDowns: this.stepDowns,
      readBytes: this.readBytes,
      readMs: Math.round(this.readMs),
      readMBPerSecond: this.readMs > 0 ? Math.round((this.readBytes / 1e6 / (this.readMs / 1000)) * 10) / 10 : null,
    };
  }
}

/** The transfer log of each running operation, so its result can carry what the transfers did (see `transferLogOf`). */
const transferLogs = new WeakMap<HardwareContext, TransferLog>();

export function rememberTransfer(context: HardwareContext, log: TransferLog): void {
  transferLogs.set(context, log);
}

/** What this operation's transfers did: the speeds, the sizes in use, every step down. Undefined when no loader session was opened. */
export function transferLogOf(context: HardwareContext): TransferLog | undefined {
  return transferLogs.get(context);
}

/** What a stepped-down read needs from its protocol. */
export interface SteppedReads {
  readonly transfer: TransferLog;
  readonly sectorBytes: number;
  readonly signal: AbortSignal;
  readonly say: (line: string) => void;
  /** Throws when the loader is out of step and nothing more may be asked of it. */
  assertInStep(): void;
  /** One read command of `count` sectors from `start`, handing the pieces to `sink`; a cut-off the loader recovered from is a `ReadFault`. */
  readBlock(start: number, count: number, sink: (piece: Uint8Array) => void): Promise<void>;
  /** The region as the user reads it ("boot1 sectors 0-9"). */
  where(start: number, count: number): string;
  /** The error for a read that failed even at the last step. */
  exhausted(where: string, step: TransferProfile["name"], message: string): Error;
}

/**
 * The reader both download protocols use: each block is one command at the current step; a `ReadFault` (read changes
 * nothing and the loader is idle) steps down and asks for the same sectors again. Writes are never repeated.
 */
export function steppedReader(reads: SteppedReads): (start: number, sectors: number) => AsyncGenerator<Uint8Array> {
  const { transfer } = reads;
  return async function* readSectors(start: number, sectors: number): AsyncGenerator<Uint8Array> {
    for (let done = 0; done < sectors;) {
      throwIfAborted(reads.signal);
      reads.assertInStep();
      const count = Math.min(transfer.profile.readSectors, sectors - done);
      const pieces: Uint8Array[] = [];
      const began = Date.now();
      try {
        await reads.readBlock(start + done, count, (piece) => pieces.push(piece));
      } catch (error) {
        if (!(error instanceof ReadFault)) throw error;
        const where = reads.where(start + done, count);
        const before = transfer.profile;
        const next = transfer.stepDown(error.message, where);
        if (!next) throw reads.exhausted(where, before.name, error.message);
        reads.say(`A read failed (${where}: ${error.message}). Stepping down from the ${before.name} to the ${next.name} transfer size (reads of ${next.readSectors * reads.sectorBytes / 1024} KiB, USB requests of ${next.requestBytes / 1024} KiB) and reading the same sectors again.`);
        continue;
      }
      transfer.noteRead(count * reads.sectorBytes, Date.now() - began);
      yield* pieces;
      done += count;
    }
  };
}

/** Progress is a transfer in bytes only above this size; below it a rate would flicker without telling anything. */
const MIN_RATE_TOTAL_BYTES = 1024 * 1024;
/** The rate is measured over about this long, so it follows the link but does not jump with every block. */
const RATE_WINDOW_MS = 8_000;
/** No rate is shown before this much time has passed in a phase. */
const MIN_RATE_SPAN_MS = 1_000;

export function formatEta(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
  const hours = Math.floor(seconds / 3600);
  return `${hours} h ${Math.round((seconds - hours * 3600) / 60)} min`;
}

/**
 * Wraps a progress callback so that byte progress carries the live rate (MB/s, decimal) and the time left: as numbers
 * (`bytesPerSecond`, `etaSeconds`) and in the message. The rate is measured over the last few seconds of the same phase.
 */
export function withThroughput(report: (event: HardwareProgress) => void, now: () => number = Date.now): (event: HardwareProgress) => void {
  let phase: string | undefined;
  let samples: { at: number; completed: number }[] = [];
  return (event) => {
    const { completed, total } = event;
    if (completed === undefined || total === undefined || total < MIN_RATE_TOTAL_BYTES) {
      report(event);
      return;
    }
    const at = now();
    if (event.phase !== phase || (samples.length > 0 && completed < samples[samples.length - 1]!.completed)) {
      phase = event.phase;
      samples = [];
    }
    samples.push({ at, completed });
    while (samples.length > 2 && at - samples[1]!.at >= RATE_WINDOW_MS) samples.shift();
    const first = samples[0]!;
    const span = at - first.at;
    const bytes = completed - first.completed;
    if (span < MIN_RATE_SPAN_MS || bytes <= 0) {
      report(event);
      return;
    }
    const bytesPerSecond = bytes / (span / 1000);
    const etaSeconds = Math.max(0, Math.round((total - completed) / bytesPerSecond));
    const text = completed >= total ? `${(bytesPerSecond / 1e6).toFixed(1)} MB/s` : `${(bytesPerSecond / 1e6).toFixed(1)} MB/s, about ${formatEta(etaSeconds)} left`;
    report({ ...event, bytesPerSecond: Math.round(bytesPerSecond), etaSeconds, message: event.message ? `${event.message} (${text})` : text });
  };
}
