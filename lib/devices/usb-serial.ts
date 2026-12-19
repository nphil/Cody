/**
 * WebUSB serial for the USB-to-UART adapters Android cannot reach any other way.
 *
 * Chrome on Android has no Web Serial, and `web-serial-polyfill` (`cdc.ts`) speaks CDC-ACM only. The three chip
 * families that cover almost every cheap adapter and dev board are vendor-class devices with their own control
 * requests, so each one gets a small driver here, written from the vendors' public documents (Silicon Labs AN571,
 * FTDI AN232B-05 and the FT232/FT2232 datasheets, the WCH CH340/CH341 datasheets), not from any Linux driver:
 *
 * - `usb-serial-ftdi.ts`   FT232R / FT232H / FT2232 / FT4232 / FT-X
 * - `usb-serial-cp210x.ts` CP2102/2104/2105/2108/2102N
 * - `usb-serial-ch34x.ts`  CH340 / CH341 (UART mode)
 *
 * A driver only knows control requests and how the adapter frames its bulk-IN data. `usbSerialTransport` puts it
 * on top of the raw USB transport a borrowed lease already provides and returns the same `kind: "serial"` shape
 * `cdcSerialTransport` does, so the terminal, esptool-style ROM loaders and the STM32/STK500/Gecko bootloaders use it
 * unchanged. Everything here is pure (no browser objects) and covered by fake-transport tests; none of it has run
 * against real silicon (see docs/hardware-checklist.md).
 */
import type { HardwareTransport } from "./flasher";
import { ch34xDriver } from "./usb-serial-ch34x";
import { cp210xDriver } from "./usb-serial-cp210x";
import { ftdiDriver } from "./usb-serial-ftdi";

export type UsbSerialFamily = "ftdi" | "cp210x" | "ch34x";

export interface UsbSerialLineCoding {
  dataBits: 5 | 6 | 7 | 8;
  stopBits: 1 | 2;
  parity: "none" | "odd" | "even" | "mark" | "space";
}

export const LINE_8N1: UsbSerialLineCoding = { dataBits: 8, stopBits: 1, parity: "none" };

/** The control pipe of the claimed adapter. Every request carries the caller's abort signal. */
export interface UsbSerialControl {
  out(setup: USBControlTransferParameters, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  in(setup: USBControlTransferParameters, length: number, signal: AbortSignal): Promise<Uint8Array>;
}

export interface UsbSerialSignals { dtr?: boolean; rts?: boolean; brk?: boolean }

export interface UsbSerialDriver {
  readonly family: UsbSerialFamily;
  /** Bytes the adapter puts in front of every bulk-IN USB packet (FTDI: two modem/line status bytes). */
  readonly rxHeaderBytes: number;
  /** Brings the UART up as 8N1 at `baudRate`. Runs once, before the first transfer. */
  open(io: UsbSerialControl, baudRate: number, signal: AbortSignal): Promise<void>;
  setBaudRate(io: UsbSerialControl, baudRate: number, signal: AbortSignal): Promise<void>;
  setSignals(io: UsbSerialControl, signals: UsbSerialSignals, signal: AbortSignal): Promise<void>;
}

/** What the descriptors say about the adapter, as far as drivers need it. */
export interface UsbSerialDeviceInfo {
  vendorId: number;
  productId: number;
  /** `bcdDevice` as WebUSB reports it: 0x0600 is major 6, minor 0, subminor 0. */
  deviceVersionMajor: number;
  deviceVersionMinor: number;
  deviceVersionSubminor: number;
}

export const DEFAULT_USB_SERIAL_BAUD = 115_200;

interface AdapterRule {
  family: UsbSerialFamily;
  vendorId: number;
  productIds: readonly number[];
  /** Name for messages and the checklist. */
  name: string;
}

/**
 * Candidate rules: a device is an adapter of a family only for a listed VID:PID that also exposes a vendor-class
 * (0xff) interface with a bulk IN/OUT pair. Product ids that share a vendor id but speak something else (FTDI FT4222
 * 0x601c, Silicon Labs CP2110 HID 0xea80, CH341 in I2C/SPI mode 0x5512) are deliberately not listed.
 */
export const USB_SERIAL_RULES: readonly AdapterRule[] = [
  { family: "ftdi", vendorId: 0x0403, productIds: [0x6001, 0x6010, 0x6011, 0x6014, 0x6015], name: "FTDI FT232/FT2232/FT4232/FT-X" },
  { family: "cp210x", vendorId: 0x10c4, productIds: [0xea60, 0xea70, 0xea71], name: "Silicon Labs CP210x" },
  { family: "ch34x", vendorId: 0x1a86, productIds: [0x7523, 0x7522, 0x5523], name: "WCH CH340/CH341" },
];

export const USB_VENDOR_CLASS = 0xff;

export function usbSerialFamilyFor(vendorId: number, productId: number): UsbSerialFamily | undefined {
  return USB_SERIAL_RULES.find((rule) => rule.vendorId === vendorId && rule.productIds.includes(productId))?.family;
}

/** Picker filters for the Serial button on a browser without Web Serial: CDC-ACM plus every listed adapter. */
export function usbSerialPickerFilters(): USBDeviceFilter[] {
  return USB_SERIAL_RULES.flatMap((rule) => rule.productIds.map((productId) => ({ vendorId: rule.vendorId, productId })));
}

/** The driver for one claimed vendor interface. Throws for a device that is not a listed adapter. */
export function createUsbSerialDriver(device: UsbSerialDeviceInfo, interfaceNumber: number): UsbSerialDriver {
  switch (usbSerialFamilyFor(device.vendorId, device.productId)) {
    case "ftdi": return ftdiDriver(device, interfaceNumber);
    case "cp210x": return cp210xDriver(interfaceNumber);
    case "ch34x": return ch34xDriver();
    default: throw new Error(`USB ${device.vendorId.toString(16)}:${device.productId.toString(16)} is not a supported USB-serial adapter.`);
  }
}

/** Bytes of one adapter write that go in a single bulk-OUT transfer, so a long write stays cancellable between chunks. */
export const USB_SERIAL_WRITE_CHUNK = 16 * 1024;
/** Upper bound of one bulk-IN transfer the adapter transport asks for. */
export const USB_SERIAL_READ_MAX = 16 * 1024;

/**
 * `raw` is a borrowed USB transport already bound to the adapter's claimed interface (bulk IN/OUT endpoints
 * resolved by the caller); `packetSize` is that bulk-IN endpoint's wMaxPacketSize. Reads are always requested in whole
 * packets (a transfer shorter than one packet can overflow) and any surplus is kept for the next read, so `read`
 * never returns more than asked.
 */
export function usbSerialTransport(raw: HardwareTransport, driver: UsbSerialDriver, packetSize: number): HardwareTransport {
  if (!raw.controlOut || !raw.controlIn) throw new Error("USB serial adapters require USB control transfers.");
  if (!Number.isInteger(packetSize) || packetSize <= driver.rxHeaderBytes) throw new Error("The adapter's bulk IN endpoint has no usable packet size.");
  const controlOut = raw.controlOut.bind(raw), controlIn = raw.controlIn.bind(raw);
  const io: UsbSerialControl = { out: controlOut, in: controlIn };
  const payloadPerPacket = packetSize - driver.rxHeaderBytes;
  let baudRate = DEFAULT_USB_SERIAL_BAUD;
  let opening: Promise<void> | undefined;
  let pending: Uint8Array = new Uint8Array(0);

  const ready = (signal: AbortSignal): Promise<void> => {
    opening ??= driver.open(io, baudRate, signal).catch((error: unknown) => { opening = undefined; throw error; });
    return opening;
  };
  /** Strip the adapter framing from one bulk-IN transfer, which always starts on a packet boundary. */
  const unframe = (chunk: Uint8Array): Uint8Array => {
    if (driver.rxHeaderBytes === 0) return chunk;
    const out = new Uint8Array(chunk.byteLength);
    let length = 0;
    for (let offset = 0; offset < chunk.byteLength; offset += packetSize) {
      const end = Math.min(offset + packetSize, chunk.byteLength);
      if (end - offset <= driver.rxHeaderBytes) continue;
      out.set(chunk.subarray(offset + driver.rxHeaderBytes, end), length);
      length += end - offset - driver.rxHeaderBytes;
    }
    return out.subarray(0, length);
  };
  const take = (length: number): Uint8Array => {
    const result = pending.subarray(0, length);
    pending = pending.subarray(result.byteLength);
    return result.slice();
  };

  return {
    ...raw,
    kind: "serial",
    async read(length, timeoutMs, signal) {
      if (!Number.isInteger(length) || length <= 0) throw new Error("Serial read length must be a positive integer.");
      await ready(signal);
      const endsAt = Date.now() + timeoutMs;
      for (;;) {
        if (pending.byteLength > 0) return take(length);
        const packets = Math.min(Math.max(1, Math.ceil(length / payloadPerPacket)), Math.floor(USB_SERIAL_READ_MAX / packetSize) || 1);
        const remaining = Math.max(1, endsAt - Date.now());
        const chunk = await raw.read(packets * packetSize, remaining, signal);
        if (chunk === null) return null;
        pending = unframe(chunk);
        // An idle FTDI sends status-only packets every latency period; that is not data and not a timeout.
        if (pending.byteLength === 0 && Date.now() >= endsAt) return null;
      }
    },
    async write(bytes, signal) {
      await ready(signal);
      for (let offset = 0; offset < bytes.byteLength; offset += USB_SERIAL_WRITE_CHUNK) {
        if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException("Operation aborted.", "AbortError");
        await raw.write(bytes.subarray(offset, offset + USB_SERIAL_WRITE_CHUNK), signal);
      }
    },
    async setBaudRate(next, signal = new AbortController().signal) {
      if (!Number.isInteger(next) || next < 1) throw new Error("The serial baud rate must be a positive integer.");
      if (!opening) { baudRate = next; await ready(signal); return; }
      await ready(signal);
      await driver.setBaudRate(io, next, signal);
      baudRate = next;
    },
    async setSignals(signals, signal = new AbortController().signal) {
      await ready(signal);
      await driver.setSignals(io, signals, signal);
    },
  };
}
