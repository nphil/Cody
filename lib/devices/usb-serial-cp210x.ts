/**
 * Silicon Labs CP210x over WebUSB, from application note AN571 (CP210x USB-to-UART virtual COM port interface
 * specification). Vendor requests, interface recipient, `wIndex` = interface number. Bulk data is not framed.
 * UNVERIFIED on real hardware.
 */
import type { UsbSerialControl, UsbSerialDriver, UsbSerialLineCoding } from "./usb-serial";
import { LINE_8N1 } from "./usb-serial";

export const CP210X_REQUEST = { ifcEnable: 0x00, setLineControl: 0x03, setBreak: 0x05, setModemHandshake: 0x07, setBaudRate: 0x1e } as const;

/** AN571 SET_LINE_CTL: bits 3..0 stop (0 = 1, 2 = 2), bits 7..4 parity, bits 15..8 data bits. */
export function cp210xLineValue(line: UsbSerialLineCoding): number {
  const parity = { none: 0, odd: 1, even: 2, mark: 3, space: 4 }[line.parity];
  return (line.stopBits === 2 ? 2 : 0) | (parity << 4) | (line.dataBits << 8);
}

/** AN571 SET_MHS: bit 0 DTR value, bit 1 RTS value, bits 8/9 are the write-enable masks for each. */
export function cp210xModemValue(signals: { dtr?: boolean; rts?: boolean }): number {
  return (signals.dtr === undefined ? 0 : 0x0100 | (signals.dtr ? 0x01 : 0)) | (signals.rts === undefined ? 0 : 0x0200 | (signals.rts ? 0x02 : 0));
}

export function cp210xDriver(interfaceNumber: number): UsbSerialDriver {
  const send = (io: UsbSerialControl, request: number, value: number, bytes: Uint8Array, signal: AbortSignal) =>
    io.out({ requestType: "vendor", recipient: "interface", request, value, index: interfaceNumber }, bytes, signal);
  const setBaud = (io: UsbSerialControl, baudRate: number, signal: AbortSignal) => {
    if (!Number.isInteger(baudRate) || baudRate < 1 || baudRate > 0xffffffff) throw new Error("The CP210x baud rate must fit its unsigned 32-bit field.");
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, baudRate, true);
    return send(io, CP210X_REQUEST.setBaudRate, 0, bytes, signal);
  };
  return {
    family: "cp210x",
    rxHeaderBytes: 0,
    async open(io, baudRate, signal) {
      await send(io, CP210X_REQUEST.ifcEnable, 1, new Uint8Array(0), signal);
      await send(io, CP210X_REQUEST.setLineControl, cp210xLineValue(LINE_8N1), new Uint8Array(0), signal);
      await setBaud(io, baudRate, signal);
    },
    setBaudRate: setBaud,
    async setSignals(io, signals, signal) {
      if (signals.dtr !== undefined || signals.rts !== undefined) await send(io, CP210X_REQUEST.setModemHandshake, cp210xModemValue(signals), new Uint8Array(0), signal);
      if (signals.brk !== undefined) await send(io, CP210X_REQUEST.setBreak, signals.brk ? 1 : 0, new Uint8Array(0), signal);
    },
  };
}
