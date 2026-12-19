import { EdlError } from "./edl-link";
import type { HardwareTransport } from "./flasher";
import { BOOT_RC4_KEY, crc16, rc4, type LoaderEntry } from "./rockchip-loader-file";

/**
 * Rockchip MaskROM boot over USB: how the boot ROM is given the user's loader. The ROM takes two stages through vendor
 * control transfers (request 0x0C, index 0x0471 for the memory initialisation and 0x0472 for the USB loader), each as
 * 4096-byte chunks of the code, RC4-encoded with the ROM's published fixed key unless the loader file says otherwise,
 * followed by a CRC-16 of what was sent. After the second stage the ROM jumps into the loader, which re-enumerates as the
 * Loader-mode device (same USB ids, a different descriptor).
 *
 * This is the vendor's documented boot path for a loader the user supplies. It sends no exploit and bypasses nothing: a
 * unit whose ROM only runs a signed loader needs the signed one, and the ROM refuses anything else itself. Whether the
 * stage's checksum covers the encoded or the plain bytes, and the delay after each stage, are UNVERIFIED on hardware.
 */

export const STAGE_REQUEST = 0x0c;
export const STAGE_INDEX = { ddr: 0x0471, usbplug: 0x0472 } as const;
export const STAGE_CHUNK_BYTES = 4096;

export const maskromTimeouts = {
  /** The most a stage's per-entry delay may stretch. */
  maxDelay: 10_000,
};

/** The bytes the ROM receives for one entry: encoded, then CRC-16 (big-endian), padded by one zero byte when the last chunk would be exactly full. */
export function encodeStage(entry: LoaderEntry, rc4Disabled: boolean): Uint8Array {
  const body = rc4Disabled ? entry.data : rc4(BOOT_RC4_KEY, entry.data);
  const crc = crc16(body);
  const withCrc = body.byteLength + 2;
  const out = new Uint8Array(withCrc + (withCrc % STAGE_CHUNK_BYTES === 0 ? 1 : 0));
  out.set(body, 0);
  out[body.byteLength] = (crc >>> 8) & 0xff;
  out[body.byteLength + 1] = crc & 0xff;
  return out;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const cancelled = (): Error => (signal.reason instanceof Error ? signal.reason : new DOMException("Cancelled", "AbortError"));
  if (signal.aborted) {
    reject(cancelled());
    return promise;
  }
  const onAbort = (): void => {
    clearTimeout(timer);
    reject(cancelled());
  };
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  signal.addEventListener("abort", onAbort, { once: true });
  return promise;
}

/** Sends one stage to the boot ROM and waits the entry's own delay. `onSent` reports bytes handed over. */
export async function sendStage(transport: HardwareTransport, signal: AbortSignal, index: number, entry: LoaderEntry, rc4Disabled: boolean, onSent: (bytes: number, total: number) => void): Promise<void> {
  if (index !== STAGE_INDEX.ddr && index !== STAGE_INDEX.usbplug) throw new EdlError("Only the two boot-ROM stages (0x471, 0x472) can be sent.", "refused");
  if (!transport.controlOut) throw new EdlError("This connection cannot make USB control transfers, which the boot ROM needs to be given a loader.", "refused");
  const payload = encodeStage(entry, rc4Disabled);
  for (let at = 0; at < payload.byteLength; at += STAGE_CHUNK_BYTES) {
    const chunk = payload.subarray(at, Math.min(at + STAGE_CHUNK_BYTES, payload.byteLength));
    await transport.controlOut({ requestType: "vendor", recipient: "device", request: STAGE_REQUEST, value: 0, index }, chunk, signal);
    onSent(at + chunk.byteLength, payload.byteLength);
  }
  if (entry.delayMs > 0) await sleep(Math.min(entry.delayMs, maskromTimeouts.maxDelay), signal);
}
