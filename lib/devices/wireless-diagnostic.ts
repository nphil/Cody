// Why a wireless ADB connect failed, in a fixed vocabulary that is safe to show and log: no addresses, keys, GUIDs,
// pairing codes, paths or native output ever leave this module. The native `adb` writes its own reason to stderr
// (INFO/ERROR lines plus the `adb,transport,auth` trace); `NativeLog` reads it line by line, keeps only a few
// booleans and short allow-listed tokens, and forgets the text. Memory is bounded: one partial line (≤ 2 KiB) and
// the first 1 MiB of output.

/** Where Cody's connect sequence stood. Only these values are ever reported. */
export type WirelessStage = "daemon_start" | "host_connect" | "devices" | "features" | "guid_probe";

/** What the native ADB itself said went wrong. A fixed set; the wording lives in `nativeReasonText`. */
export type WirelessNativeReason =
  | "connection_refused"
  | "host_unreachable"
  | "closed_before_upgrade"
  | "unexpected_plaintext"
  | "no_reply"
  | "tls_failed"
  | "closed_in_tls"
  | "key_not_recognized"
  | "no_key_offered"
  | "tls_stalled"
  | "rejected_after_tls"
  | "no_device_hello"
  | "closed_after_online"
  | "native_fatal";

export interface WirelessDiagnostic {
  readonly stage: WirelessStage;
  /** The underlying failure: a transport code (`timeout`, `connection_lost`, ...), an errno name, or `error`. */
  readonly cause: string;
  readonly native?: WirelessNativeReason;
  /** How the ADB program ended, when it had: `code 134` or `SIGABRT`. */
  readonly exit?: string;
  readonly elapsedMs: number;
  /** The bound that expired, when `cause` is `timeout`. */
  readonly limitMs?: number;
}

const MAX_LINE = 2048;
const MAX_BYTES = 1024 * 1024;
const TOKEN = /^[A-Za-z0-9_ ()]{1,64}$/;

/** Reads the daemon's stderr incrementally. Feed chunks to `write`; ask `reason()` when the connect failed. */
export class NativeLog {
  private partial = "";
  private skipping = false;
  private seen = 0;
  private stopped = false;
  private cnxnSent = false;
  private stlsReceived = false;
  private tlsStarted = false;
  private keySelected = false;
  private keyNoMatch = false;
  private online = false;
  private eof = false;
  private terminated = false;
  private fatal = false;
  private handshakeError?: string;
  private peekError?: string;
  private tcpError?: "connection_refused" | "host_unreachable";

  write(chunk: Buffer): void {
    if (this.stopped) return;
    this.seen += chunk.length;
    if (this.seen > MAX_BYTES) {
      this.stop();
      return;
    }
    // latin1 never splits a character; the parser only compares ASCII.
    const parts = (this.partial + chunk.toString("latin1")).split("\n");
    this.partial = "";
    const last = parts.pop() ?? "";
    for (const part of parts) {
      if (this.skipping) this.skipping = false;
      else this.line(part);
    }
    if (this.skipping) return;
    if (last.length > MAX_LINE) this.skipping = true;
    else this.partial = last;
  }

  /** Stop reading: the connection came up, or the budget is spent. Already learned facts stay. */
  stop(): void {
    this.stopped = true;
    this.partial = "";
  }

  private line(text: string): void {
    if (text.includes("Calling send_connect")) this.cnxnSent = true;
    else if (text.includes("Received STLS packet")) this.stlsReceived = true;
    else if (text.includes("Starting adbwifi tls handshake")) this.tlsStarted = true;
    else if (text.includes("Got SHA256 match on a key")) this.keySelected = true;
    else if (text.includes("No match for [")) this.keyNoMatch = true;
    else if (text.includes("adb: online")) this.online = true;
    else if (text.includes("read terminated (message)")) this.eof = true;
    else if (text.includes("connection terminated:")) this.terminated = true;
    else if (text.includes(" F adb-wireless: ")) this.fatal = true;
    else {
      const handshake = bracketed(text, "Handshake failed in SSL_accept/SSL_connect [");
      if (handshake) this.handshakeError ??= handshake;
      const peek = bracketed(text, "Post-handshake SSL_peek failed [");
      if (peek) this.peekError ??= peek;
      const tcp = / W adb-wireless: network\.cpp:\d+ failed to connect to '[^']*': (.{1,80})$/.exec(text);
      if (tcp) this.tcpError ??= /refused/i.test(tcp[1]) ? "connection_refused" : "host_unreachable";
    }
  }

  /** The most specific thing the native program reported, or undefined when it said nothing useful. */
  reason(): WirelessNativeReason | undefined {
    if (this.fatal) return "native_fatal";
    if (this.tcpError) return this.tcpError;
    if (this.online) return this.terminated ? "closed_after_online" : undefined;
    if (this.peekError) return "rejected_after_tls";
    if (this.handshakeError) {
      const error = this.handshakeError;
      if (error === "CERT_CB_ERROR") return this.keyNoMatch ? "key_not_recognized" : "no_key_offered";
      if (/^invalid library/.test(error)) return "closed_in_tls";
      if (/ALERT_(?:\w*CERT\w*|UNKNOWN_CA|ACCESS_DENIED)$/.test(error)) return "key_not_recognized";
      return "tls_failed";
    }
    if (this.terminated) return this.stlsReceived ? "closed_in_tls" : this.eof ? "closed_before_upgrade" : "unexpected_plaintext";
    if (this.keySelected) return "no_device_hello";
    if (this.tlsStarted) return "tls_stalled";
    if (this.cnxnSent) return "no_reply";
    return undefined;
  }
}

function bracketed(text: string, marker: string): string | undefined {
  const start = text.indexOf(marker);
  if (start < 0) return;
  const from = start + marker.length;
  const end = text.indexOf("]", from);
  if (end < 0) return;
  const token = text.slice(from, end);
  return TOKEN.test(token) ? token : "other";
}

const SAFE_CAUSE = /^(?:[a-z][a-z_]{1,39}|E[A-Z0-9]{2,15})$/;

/** `cause` comes from our own error codes or a Node errno name; anything else is reported as `error`. */
export function diagnosticCause(error: unknown, timedOut: boolean): string {
  if (timedOut) return "timeout";
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && SAFE_CAUSE.test(code) ? code : "error";
}

export function exitText(code: number | null, signal: NodeJS.Signals | null): string | undefined {
  if (signal && /^SIG[A-Z0-9]{2,12}$/.test(signal)) return signal;
  if (typeof code === "number" && Number.isInteger(code)) return `code ${code}`;
}

/** One log line. Fixed tokens only, never an address, key, GUID or native text. */
export function diagnosticLogLine(diagnostic: WirelessDiagnostic): string {
  const exit = diagnostic.exit ? ` exit="${diagnostic.exit}"` : "";
  return `[wireless-adb] connect failed stage=${diagnostic.stage} cause=${diagnostic.cause} native=${diagnostic.native ?? "none"}${exit} elapsed_ms=${Math.round(diagnostic.elapsedMs)}`;
}

const STAGE_ACTION: Record<WirelessStage, string> = {
  daemon_start: "starting Cody’s ADB program",
  host_connect: "opening the encrypted connection to the tablet",
  devices: "confirming the connection",
  features: "reading what the tablet supports",
  guid_probe: "checking the tablet’s identity",
};

const NATIVE_TEXT: Record<WirelessNativeReason, string> = {
  connection_refused: "The tablet refused the connection. Keep Wireless debugging on and use the port on its main Wireless debugging screen.",
  host_unreachable: "The tablet could not be reached on the network.",
  closed_before_upgrade: "The tablet closed the connection before encryption started.",
  unexpected_plaintext: "The tablet sent an unencrypted ADB message instead of switching to encryption, and Cody refuses that.",
  no_reply: "The tablet accepted the connection but never answered.",
  tls_failed: "The encrypted handshake with the tablet failed.",
  closed_in_tls: "The tablet closed the connection during the encrypted handshake.",
  key_not_recognized: "The tablet did not recognise Cody’s pairing key. Forget Cody under Paired devices on the tablet and pair again.",
  no_key_offered: "The tablet’s encryption request listed no key Cody could answer with. Forget Cody under Paired devices and pair again.",
  tls_stalled: "The encrypted handshake started but the tablet never finished it.",
  rejected_after_tls: "The tablet finished the encrypted handshake and then closed the connection, which is how it refuses a key it does not trust.",
  no_device_hello: "The tablet accepted Cody’s key but never sent its ADB hello.",
  closed_after_online: "The tablet closed the connection right after it came online.",
  native_fatal: "Cody’s ADB program hit an internal error.",
};

export function nativeReasonText(reason: WirelessNativeReason): string {
  return NATIVE_TEXT[reason];
}

function seconds(ms: number): string {
  return `${Math.max(1, Math.round(ms / 1000))} s`;
}

/** One or two plain sentences for a connect that failed with no transport-specific explanation of its own. */
export function describeStageFailure(diagnostic: WirelessDiagnostic): string {
  const { stage, cause, native } = diagnostic;
  const limitMs = diagnostic.limitMs ?? diagnostic.elapsedMs;
  const base = cause === "timeout"
    ? stage === "daemon_start"
      ? `Cody’s ADB program did not start within ${seconds(limitMs)}.`
      : stage === "host_connect"
        ? `The tablet did not finish opening an encrypted connection within ${seconds(limitMs)}.`
        : `The tablet connected but did not answer while Cody was ${STAGE_ACTION[stage]} within ${seconds(limitMs)}.`
    : cause === "connection_lost" || cause === "unavailable"
      ? `Cody’s ADB program stopped while ${STAGE_ACTION[stage]}${diagnostic.exit ? ` (${diagnostic.exit})` : ""}.`
      : `Cody hit a server error while ${STAGE_ACTION[stage]}${cause === "error" ? "" : ` (${cause})`}.`;
  return native ? `${base} ${NATIVE_TEXT[native]}` : base;
}
