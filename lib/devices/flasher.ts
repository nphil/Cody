import type { BackupScope } from "./artifact-model";
import type { TunnelChannel } from "./tunnel";

/** Page-side protocol boundary. A transport is an exclusive session/device lease,
 * not a fresh connection per packet. Implementations must never retry writes
 * implicitly: a lost acknowledgement makes completion unknown. */
import type { HardwareProtocol } from "./hardware-protocols";
export type { HardwareProtocol };
export type HardwareAction = "detect" | "flash" | "dump" | "exec" | "push" | "pull" | "monitor" | "sideload" | "verify" | "forward" | "reverse" | "install";

export interface HardwareRequest {
  protocol: HardwareProtocol;
  action: HardwareAction;
  target?: string;
  offset?: number;
  length?: number;
  command?: string;
  /** Blob reference resolved by the operation owner, never base64 firmware. */
  fileId?: string;
  sha256?: string;
  baudRate?: number;
  /** Explicit protocol parameters, validated by the selected implementation. */
  options?: Record<string, unknown>;
}

export interface HardwareProgress {
  phase: string;
  completed?: number;
  total?: number;
  message?: string;
  /** Live transfer rate over the last few seconds, in bytes per second, when the protocol measures it. */
  bytesPerSecond?: number;
  /** Time left at that rate, in seconds. */
  etaSeconds?: number;
}

export interface HardwareTransport {
  kind: "serial" | "usb";
  /** A quiet read returns null. Cancellation rejects; late bytes stay owned by
   * this transport instead of an abandoned Promise.race consuming them. */
  read(length: number, timeoutMs: number, signal: AbortSignal): Promise<Uint8Array | null>;
  write(bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  setBaudRate?(baudRate: number, signal?: AbortSignal): Promise<void>;
  setSignals?(signals: { dtr?: boolean; rts?: boolean; brk?: boolean }, signal?: AbortSignal): Promise<void>;
  controlIn?(setup: USBControlTransferParameters, length: number, signal: AbortSignal): Promise<Uint8Array>;
  controlOut?(setup: USBControlTransferParameters, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  /** USB port reset (`dfu-util -R`); the device may re-enumerate. */
  reset?(signal: AbortSignal): Promise<void>;
  /** Browser bridge observation after a reset failure. False proves a disconnect. */
  connected?(): boolean;
  /**
   * The same object for as long as the device stays on the bus (for USB, Chrome's USBDevice); a device that left the bus and
   * came back (a power cycle, a re-enumeration) has a new one. Protocols use it as an opaque key for state the DEVICE keeps
   * between operations (a MediaTek preloader that already took its once-per-power-on handshake); never read it.
   */
  connection?: object;
  /** USB only: the device descriptor's bcdUSB (USB 2.0.1 is 0x0201). Absent when the bridge cannot read it. */
  usbVersion?: number;
  /** USB only: the device's USB serial-number string, when it reports one (a Rockchip unit's identity when its chip ID cannot be read). */
  usbSerial?: string;
  /** esptool-js owns the reader while borrowed; the console pump is suspended. */
  serialPort?: SerialPort;
  interfaceNumber?: number;
  /** Exact active USB alternate setting, selected from a descriptor candidate. */
  alternateSetting?: number;
  /** Descriptor-derived DFU alternate identity; never caller-provided options. */
  dfu?: {
    interfaceNumber: number;
    alternateSetting: number;
    alternateName?: string;
  };
}

export interface HardwareResult {
  summary: string;
  verified?: boolean;
  sha256?: string;
  fileId?: string;
  details?: Record<string, unknown>;
}

export interface StreamArtifact { fileId: string; sha256: string; length: number; }

export interface HardwareContext {
  transport: HardwareTransport;
  signal: AbortSignal;
  progress: (event: HardwareProgress) => void;
  output?: (text: string) => void;
  /** Installs protocol-framed input for a live terminal. */
  setTerminalInput?: (send: ((bytes: Uint8Array) => Promise<void>) | undefined) => void;
  /** Firmware resolved within this operation's session, hash-checked before use. */
  input?: Blob;
  /** Produces a session-scoped downloadable file and returns its opaque id. */
  save: (name: string, data: Blob) => Promise<string>;
  saveStream?: (name: string, chunks: AsyncIterable<Uint8Array>) => Promise<StreamArtifact>;
  /**
   * A file of this operation's session found by its SHA-256, or undefined when the session has none. For a job whose request
   * names one file but whose work needs several (a restore finds each saved part of a backup set this way). The lookup is a
   * convenience, not a proof: the caller hashes what it gets before it relies on it.
   */
  findArtifact?: (sha256: string) => Promise<Blob | undefined>;
  /**
   * Explicit recovery after the caller verified a safe resume point. It never
   * retries a write. `deadline` (an absolute time) bounds how long the same
   * device is awaited, opening it included: a provider that is slow to open the
   * device is not waited for past it. Without one the runner applies its own
   * limit. Cancelling the operation ends the wait at once.
   */
  reacquireTransport?: (options?: { deadline?: number }) => Promise<HardwareTransport>;
  /**
   * For an operation that is about to make the device leave the USB bus on
   * purpose (an adbd restart, a DFU manifestation, leave or reset): the runner
   * must not treat that one disconnect as a reason to cancel the operation.
   * Returns a function that ends the exception; it also ends by itself after
   * `windowMs`. An operation whose device may be reported gone only after the
   * operation has returned (the browser's disconnect event can trail the transfer
   * that failed) leaves the window to expire instead of closing it. The connection's
   * trust ends with the disconnect all the same, only the same device identity may
   * come back, and a disconnect the user makes on purpose still cancels.
   */
  expectDeviceRestart?: (windowMs: number) => () => void;
  /** The absolute time at which a bounded wait gives up, counted from when the operation began waiting (so it covers lease acquisition). */
  deadline?: number;
  /** The durable operation running this protocol: identity for relay rules. */
  operation?: { id: string; deviceId: string };
  /** Browser-to-server relay for port forwarding; absent when no relay is attached. */
  tunnels?: TunnelChannel;
  /**
   * A backup says which partitions it takes as soon as it knows (an EDL backup reads the partition table first). The files
   * the operation saves AFTER this call carry that scope in their provenance, so the panel can say "5 of 56 partitions"
   * and the archive's manifest can record it; files saved before it do not. Calling it again replaces the scope for the
   * files that follow. A scope that is not a list of 1 to 1024 names of 1 to 80 characters, with no more chosen than
   * listed, is a fault of the protocol and fails the operation.
   */
  declareScope?: (scope: BackupScope) => void;
  /**
   * Declare, immediately before sending it, what is about to change on the device: the exact destination and
   * digest. Protocols call this before every destructive action, including shell exec. The runner binds the
   * declaration to the request, logs it and holds for any requested countdown. For a Fastboot partition write
   * it also requires a fresh decision in the device's browser on the exact preflight plan. Device trust and a
   * countdown are not that decision. Cancellation rejects.
   */
  confirm: (risk: HardwareRisk) => Promise<void>;
}

export interface HardwareRisk {
  action: string;
  target: string;
  /** Original requested payload identity and byte range. */
  sha256?: string;
  offset?: number;
  length?: number;
  /** Full final image and erase/program footprint when read-modify-write widens it. */
  programSha256?: string;
  programOffset?: number;
  programLength?: number;
  /** Exact command, script, or protocol action about to be sent. */
  details?: string;
  /** Escrow location, or why this device cannot supply a readable backup. */
  backup: string;
}

export interface Flasher {
  protocol: HardwareProtocol;
  actions: readonly HardwareAction[];
  run: (request: HardwareRequest, context: HardwareContext) => Promise<HardwareResult>;
}
