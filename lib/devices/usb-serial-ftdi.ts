/**
 * FTDI FT232R / FT232H / FT2232 / FT4232 / FT-X over WebUSB, from FTDI's application note AN232B-05 (baud rate
 * divisors) and the chips' vendor-request tables (SIO_RESET, SET_MODEM_CTRL, SET_FLOW_CTRL, SET_BAUD_RATE,
 * SET_DATA, SET_LATENCY_TIMER). Vendor requests, device recipient; `wIndex` carries the port (A = 1, B = 2, ...).
 *
 * Bulk-IN framing: every USB packet starts with two status bytes (modem, line) that are never data.
 * UNVERIFIED on real hardware.
 */
import type { UsbSerialControl, UsbSerialDeviceInfo, UsbSerialDriver, UsbSerialLineCoding, UsbSerialSignals } from "./usb-serial";
import { LINE_8N1 } from "./usb-serial";

export const FTDI_REQUEST = { reset: 0x00, modemCtrl: 0x01, flowCtrl: 0x02, baudRate: 0x03, data: 0x04, latencyTimer: 0x09 } as const;

/** Latency timer in ms: how long the chip waits to fill a packet before sending what it has. The default (16) makes consoles feel laggy. */
export const FTDI_LATENCY_MS = 1;

export type FtdiChip = "bm" | "r" | "h" | "x";

/** AN232B-05 chip identification by `bcdDevice`. Unknown versions are treated as the 3 MHz-clock family. */
export function ftdiChipFor(device: Pick<UsbSerialDeviceInfo, "deviceVersionMajor" | "deviceVersionMinor" | "deviceVersionSubminor">): { chip: FtdiChip; multiPortHighSpeed: boolean } {
  const bcd = (device.deviceVersionMajor << 8) | (device.deviceVersionMinor << 4) | device.deviceVersionSubminor;
  if (bcd === 0x0700 || bcd === 0x0800) return { chip: "h", multiPortHighSpeed: true }; // FT2232H, FT4232H
  if (bcd === 0x0900) return { chip: "h", multiPortHighSpeed: false }; // FT232H
  if (bcd === 0x1000) return { chip: "x", multiPortHighSpeed: false };
  if (bcd === 0x0600) return { chip: "r", multiPortHighSpeed: false };
  return { chip: "bm", multiPortHighSpeed: false };
}

/** Fraction code (bits 14..16 of the divisor) for n/8, AN232B-05 table: 0, .5, .25, .125, .375, .625, .75, .875. */
const FRACTION_CODE = [0, 3, 2, 4, 1, 5, 6, 7] as const;

export interface FtdiBaud {
  /** `wValue` of SET_BAUD_RATE. */
  value: number;
  /** `wIndex` of SET_BAUD_RATE. */
  index: number;
  /** The rate the divisor really gives. */
  actual: number;
}

/**
 * The SET_BAUD_RATE `wValue`/`wIndex` for `baudRate`. The divisor is the clock over the rate, in eighths: a 14-bit
 * integer plus a 3-bit fraction code. Clock is 3 MHz (48 MHz / 16), or 12 MHz (120 MHz / 10, selected by bit 17) on
 * the H chips. Divisor 0 means the whole clock (3 MBd) and 1 means 2 MBd; 1.5 therefore has to be written as 1.
 * `port` (1-based) joins the index for FT2232H/FT4232H only, where bits 16/17 move up a byte.
 */
export function ftdiBaud(baudRate: number, hostChip: { chip: FtdiChip; multiPortHighSpeed: boolean }, port: number): FtdiBaud {
  if (!Number.isInteger(baudRate) || baudRate < 1) throw new Error("The FTDI baud rate must be a positive integer.");
  const highSpeed = hostChip.chip === "h";
  const clock = highSpeed ? 12_000_000 : 3_000_000;
  let encoded: number;
  let actual: number;
  if (baudRate >= clock * 5 / 6) {
    encoded = 0; actual = clock;
  } else if (baudRate >= clock * 7 / 12) {
    encoded = 1; actual = clock / 1.5;
  } else {
    const eighths = Math.min(0x1ffff, Math.max(16, Math.round(clock * 8 / baudRate)));
    encoded = (eighths >> 3) | (FRACTION_CODE[eighths & 7]! << 14);
    actual = clock * 8 / eighths;
  }
  const wire = highSpeed ? encoded | 0x20000 : encoded;
  const value = wire & 0xffff;
  const index = hostChip.multiPortHighSpeed ? (((wire >> 16) << 8) & 0xff00) | port : wire >> 16;
  return { value, index, actual: Math.round(actual) };
}

export function ftdiDataValue(line: UsbSerialLineCoding, brk: boolean): number {
  const parity = { none: 0, odd: 1, even: 2, mark: 3, space: 4 }[line.parity];
  return line.dataBits | (parity << 8) | ((line.stopBits === 2 ? 2 : 0) << 11) | (brk ? 0x4000 : 0);
}

export function ftdiDriver(device: UsbSerialDeviceInfo, interfaceNumber: number): UsbSerialDriver {
  const chip = ftdiChipFor(device);
  const port = interfaceNumber + 1;
  const line = LINE_8N1;
  const send = (io: UsbSerialControl, request: number, value: number, index: number, signal: AbortSignal) =>
    io.out({ requestType: "vendor", recipient: "device", request, value, index }, new Uint8Array(0), signal);
  const setBaud = async (io: UsbSerialControl, baudRate: number, signal: AbortSignal) => {
    const divisor = ftdiBaud(baudRate, chip, port);
    await send(io, FTDI_REQUEST.baudRate, divisor.value, divisor.index, signal);
  };
  return {
    family: "ftdi",
    rxHeaderBytes: 2,
    async open(io, baudRate, signal) {
      await send(io, FTDI_REQUEST.reset, 0, port, signal); // reset the port
      await send(io, FTDI_REQUEST.reset, 1, port, signal); // purge RX
      await send(io, FTDI_REQUEST.reset, 2, port, signal); // purge TX
      await send(io, FTDI_REQUEST.latencyTimer, FTDI_LATENCY_MS, port, signal);
      await send(io, FTDI_REQUEST.flowCtrl, 0, port, signal); // no flow control (high byte of wIndex 0)
      await send(io, FTDI_REQUEST.data, ftdiDataValue(line, false), port, signal);
      await setBaud(io, baudRate, signal);
    },
    setBaudRate: setBaud,
    async setSignals(io, signals: UsbSerialSignals, signal) {
      // One request sets both lines, so a reset pulse on DTR and RTS never shows a half state.
      if (signals.dtr !== undefined || signals.rts !== undefined) {
        const mask = (signals.dtr === undefined ? 0 : 0x0100) | (signals.rts === undefined ? 0 : 0x0200);
        const bits = (signals.dtr ? 0x01 : 0) | (signals.rts ? 0x02 : 0);
        await send(io, FTDI_REQUEST.modemCtrl, mask | bits, port, signal);
      }
      if (signals.brk !== undefined) {
        await send(io, FTDI_REQUEST.data, ftdiDataValue(line, signals.brk), port, signal);
      }
    },
  };
}
