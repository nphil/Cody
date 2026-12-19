import { MTK_AGENT_PRODUCT_ID, MTK_PRELOADER_PRODUCT_ID, MTK_VENDOR_ID } from "./mtk-brom";

/** WebUSB can preserve permission across a re-enumeration, but only a full
 * vendor/product/serial identity is safe to adopt. A missing serial number is
 * deliberately not matched by VID/PID: two boards of the same model are not
 * interchangeable.
 *
 * One exception: a MediaTek unit shows up as its preloader (0e8d:2000) and, after the USB speed switch, as its download
 * agent (0e8d:2001), with the same serial number. Those two are one unit changing mode, so they share an identity. */

export interface UsbIdentitySource {
  readonly vendorId: number;
  readonly productId: number;
  readonly serialNumber: string | null;
}

export function stableUsbIdentity(device: UsbIdentitySource): string | null {
  const serialNumber = device.serialNumber?.trim();
  if (!serialNumber) return null;
  const sameUnit = device.vendorId === MTK_VENDOR_ID && (device.productId === MTK_PRELOADER_PRODUCT_ID || device.productId === MTK_AGENT_PRODUCT_ID);
  return `usb:${device.vendorId.toString(16)}:${sameUnit ? "mtk" : device.productId.toString(16)}:${serialNumber}`;
}

export const USB_REGRANT_MESSAGE = "The USB device is no longer available under its previous identity. Select it again in Devices before continuing; Cody will not guess a replacement device.";
