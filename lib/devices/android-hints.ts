/**
 * What to tell a person on Chrome for Android when USB hardware will not behave.
 *
 * Android's kernel binds its own drivers (`cdc_acm` for CDC-ACM serial devices, `ftdi_sio` for FTDI adapters) before
 * Chrome can claim an interface, asks for USB permission per plug, and gives a device with no USB serial number no
 * identity that survives an unplug. Nitin's rooted tablet has Latch's "Hardware bridge", which auto-grants Chrome
 * the listed devices, unbinds those kernel drivers, gives no-serial devices a stable synthetic serial inside Chrome
 * and disables USB autosuspend. These pure helpers pick the message; they run in the page and in tests.
 */

export const LATCH_BRIDGE = "Latch \u203a Hardware bridge";

export interface PlatformSource {
  userAgentData?: { platform?: string };
  userAgent?: string;
  platform?: string;
}

/** True on Chrome for Android: UA client hints first, the user-agent string as the fallback. */
export function isAndroidBrowser(source: PlatformSource | undefined = typeof navigator === "undefined" ? undefined : navigator as PlatformSource): boolean {
  if (!source) return false;
  const hinted = source.userAgentData?.platform;
  if (hinted) return hinted.toLowerCase() === "android";
  return /\bAndroid\b/i.test(source.userAgent ?? "") || /\bAndroid\b/i.test(source.platform ?? "");
}

export type UsbHintKind = "claim-busy" | "no-serial";

/** Why the interface could not be claimed, in words for the error message (English, like the other acquisition errors). */
export function androidClaimHint(): string {
  return `On Android this usually means the system's own USB driver (cdc_acm or ftdi_sio) already holds the interface. Turn on ${LATCH_BRIDGE} for this device: it hands the device to Chrome (unbinds that driver and grants USB permission). Then unplug and reconnect the device and try again.`;
}

/**
 * The one hint that applies, or none. A refused claim wins over the missing serial number: it is what stops the work now.
 * Outside Android nothing here applies, so the generic guidance stays. The no-serial wording lives in the locale files
 * (`devices.hintNoSerial`), because the Devices panel shows it.
 */
export function selectUsbHint(input: { android: boolean; claimRefused?: boolean; serialNumber?: string | null }): UsbHintKind | undefined {
  if (!input.android) return undefined;
  if (input.claimRefused) return "claim-busy";
  if (!input.serialNumber?.trim()) return "no-serial";
  return undefined;
}
