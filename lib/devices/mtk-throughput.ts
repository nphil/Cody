import type { HardwareProgress } from "./flasher";
import type { EdlLink } from "./edl-link";
import type { UsbSpeed } from "./mtk-xflash";

/**
 * How big the transfers of a MediaTek session are, and the ladder it steps down when one fails. The default is the fastest
 * step the link supports: nothing about the speed is conservative unless a transfer actually fails. A transfer is one
 * command to the agent (read or write of `*Sectors` sectors) carried in USB requests of `requestBytes`.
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

export const TRANSFER_PROFILES: readonly TransferProfile[] = [
  // 16 MiB reads and 8 MiB writes in 512 KiB USB requests: a cancel still lands within about a second at high speed.
  { name: "fast", readSectors: 32768, writeSectors: 16384, requestBytes: 512 * 1024 },
  // The sizes the first MediaTek release used for every link (4 MiB reads, 2 MiB writes), with 256 KiB requests.
  { name: "medium", readSectors: 8192, writeSectors: 4096, requestBytes: 256 * 1024 },
  { name: "safe", readSectors: 1024, writeSectors: 512, requestBytes: 64 * 1024 },
];

/** The first step for a link: a full-speed link (about 1 MB/s) starts one step lower so that a cancel never waits for many seconds. */
export function firstProfileIndex(speed: UsbSpeed): number {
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
  constructor(private readonly link: EdlLink) {}

  get profile(): TransferProfile { return TRANSFER_PROFILES[this.index]!; }

  /** Takes the first step for `speed` (the link has just been looked at, or has just come back at a new speed). */
  setSpeed(speed: UsbSpeed): void {
    this.usbSpeed = speed;
    if (this.stepDowns.length === 0) this.index = firstProfileIndex(speed);
    this.apply();
  }

  private apply(): void {
    this.link.readRequestBytes = this.profile.requestBytes;
    this.link.writeChunkBytes = this.profile.requestBytes;
  }

  /** One step down for a failed read. False when this is already the last step. */
  stepDown(reason: string, where: string): TransferProfile | undefined {
    const next = TRANSFER_PROFILES[this.index + 1];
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
