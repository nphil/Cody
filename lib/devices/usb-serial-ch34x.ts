/**
 * WCH CH340 / CH341 (UART mode) over WebUSB, from WCH's CH340/CH341 datasheets and vendor request description.
 * Vendor requests, device recipient. The baud generator is `48 MHz / (2^(12 - 3*ps - fact) * div)` with a
 * 2-bit prescaler `ps`, a halving bit `fact` and an 8-bit divisor written as `256 - div`. Bulk data is not framed.
 *
 * Register writes go through request 0x9A (`wValue` = two register numbers, `wIndex` = their two values).
 * UNVERIFIED on real hardware.
 */
import type { UsbSerialControl, UsbSerialDriver, UsbSerialLineCoding } from "./usb-serial";
import { LINE_8N1 } from "./usb-serial";

export const CH34X_REQUEST = { readVersion: 0x5f, readReg: 0x95, writeReg: 0x9a, serialInit: 0xa1, modemCtrl: 0xa4 } as const;
/** Register numbers: prescaler 0x12, divisor 0x13, break 0x05, line control 0x18 (LCR2 0x25 is written 0). */
export const CH34X_REG = { break: 0x05, prescaler: 0x12, divisor: 0x13, lcr: 0x18, lcr2: 0x25 } as const;

const CLOCK = 48_000_000;
/** Largest baud-rate error the divisor may have before the rate counts as unsupported. */
export const CH34X_MAX_BAUD_ERROR = 0.03;

export interface Ch34xBaud {
  prescaler: number;
  halve: number;
  divisor: number;
  actual: number;
  /** Prescaler register value; bit 7 asks the chip to send short packets at once instead of filling a 32-byte one. */
  prescalerRegister: number;
  /** Divisor register value (`256 - div`). */
  divisorRegister: number;
}

/** The divisor closest to `baudRate`; equal rates prefer the lower base clock (`fact` 0), which tolerates errors better. */
export function ch34xBaud(baudRate: number): Ch34xBaud {
  if (!Number.isInteger(baudRate) || baudRate < 1) throw new Error("The CH340 baud rate must be a positive integer.");
  let best: Ch34xBaud | undefined;
  let bestError = Infinity;
  for (let halve = 0; halve <= 1; halve++) {
    for (let prescaler = 3; prescaler >= 0; prescaler--) {
      const clockDivide = 2 ** (12 - 3 * prescaler - halve);
      const divisor = Math.round(CLOCK / (clockDivide * baudRate));
      // With the halving bit set the chip needs a divisor of at least 9.
      if (divisor < (halve === 1 ? 9 : 2) || divisor > 255) continue;
      const actual = CLOCK / (clockDivide * divisor);
      const error = Math.abs(actual - baudRate) / baudRate;
      if (error < bestError - 1e-9) {
        bestError = error;
        best = { prescaler, halve, divisor, actual: Math.round(actual), prescalerRegister: prescaler | (halve << 2) | 0x80, divisorRegister: 256 - divisor };
      }
    }
  }
  if (!best || bestError > CH34X_MAX_BAUD_ERROR) throw new Error(`The CH340/CH341 cannot generate ${baudRate} baud within ${CH34X_MAX_BAUD_ERROR * 100}%.`);
  return best;
}

/** LCR: bit 7 RX enable, bit 6 TX enable, bit 5 mark/space, bit 4 even, bit 3 parity enable, bit 2 two stop bits, bits 1..0 data bits - 5. */
export function ch34xLineControl(line: UsbSerialLineCoding): number {
  let lcr = 0xc0 | (line.dataBits - 5);
  if (line.stopBits === 2) lcr |= 0x04;
  if (line.parity !== "none") lcr |= 0x08;
  if (line.parity === "even" || line.parity === "space") lcr |= 0x10;
  if (line.parity === "mark" || line.parity === "space") lcr |= 0x20;
  return lcr;
}

/** MODEM_CTRL takes the lines active-low: DTR is bit 5, RTS is bit 6, and `wValue` is the complement. */
export function ch34xModemValue(dtr: boolean, rts: boolean): number {
  return (~((dtr ? 0x20 : 0) | (rts ? 0x40 : 0))) & 0xffff;
}

export function ch34xDriver(): UsbSerialDriver {
  const line = LINE_8N1;
  let dtr = false, rts = false;
  const writeRegs = (io: UsbSerialControl, registers: number, values: number, signal: AbortSignal) =>
    io.out({ requestType: "vendor", recipient: "device", request: CH34X_REQUEST.writeReg, value: registers, index: values }, new Uint8Array(0), signal);
  const setBaud = async (io: UsbSerialControl, baudRate: number, signal: AbortSignal) => {
    const baud = ch34xBaud(baudRate);
    await writeRegs(io, (CH34X_REG.divisor << 8) | CH34X_REG.prescaler, (baud.divisorRegister << 8) | baud.prescalerRegister, signal);
  };
  const modem = (io: UsbSerialControl, signal: AbortSignal) =>
    io.out({ requestType: "vendor", recipient: "device", request: CH34X_REQUEST.modemCtrl, value: ch34xModemValue(dtr, rts), index: 0 }, new Uint8Array(0), signal);
  return {
    family: "ch34x",
    rxHeaderBytes: 0,
    async open(io, baudRate, signal) {
      const version = await io.in({ requestType: "vendor", recipient: "device", request: CH34X_REQUEST.readVersion, value: 0, index: 0 }, 2, signal);
      if (version.byteLength < 1) throw new Error("The CH340/CH341 did not report its chip version.");
      await io.out({ requestType: "vendor", recipient: "device", request: CH34X_REQUEST.serialInit, value: 0, index: 0 }, new Uint8Array(0), signal);
      await setBaud(io, baudRate, signal);
      await writeRegs(io, (CH34X_REG.lcr2 << 8) | CH34X_REG.lcr, ch34xLineControl(line), signal);
      dtr = false; rts = false;
      await modem(io, signal);
    },
    setBaudRate: setBaud,
    async setSignals(io, signals, signal) {
      if (signals.dtr !== undefined || signals.rts !== undefined) {
        dtr = signals.dtr ?? dtr; rts = signals.rts ?? rts;
        await modem(io, signal);
      }
      if (signals.brk !== undefined) {
        // Break is two bits in two registers (break register bit 0 and LCR bit 6, both active-low): read, change, write back.
        const current = await io.in({ requestType: "vendor", recipient: "device", request: CH34X_REQUEST.readReg, value: (CH34X_REG.lcr << 8) | CH34X_REG.break, index: 0 }, 2, signal);
        if (current.byteLength < 2) throw new Error("The CH340/CH341 did not return its break registers.");
        let breakReg = current[0]!, lcr = current[1]!;
        if (signals.brk) { breakReg &= ~0x01; lcr &= ~0x40; } else { breakReg |= 0x01; lcr |= 0x40; }
        await writeRegs(io, (CH34X_REG.lcr << 8) | CH34X_REG.break, (lcr << 8) | breakReg, signal);
      }
    },
  };
}
