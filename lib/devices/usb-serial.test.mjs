import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createUsbSerialDriver, usbSerialFamilyFor, usbSerialPickerFilters, usbSerialTransport, USB_SERIAL_WRITE_CHUNK } = await jiti.import("./usb-serial.ts");
const { ftdiBaud, ftdiChipFor, ftdiDataValue } = await jiti.import("./usb-serial-ftdi.ts");
const { ch34xBaud, ch34xLineControl, ch34xModemValue } = await jiti.import("./usb-serial-ch34x.ts");
const { cp210xLineValue, cp210xModemValue } = await jiti.import("./usb-serial-cp210x.ts");

const never = new AbortController().signal;
const bytes = (...values) => Uint8Array.from(values);

/** A borrowed raw USB transport: records every control transfer and bulk write, serves queued bulk reads. */
function rawTransport({ controlInReply = () => new Uint8Array(2) } = {}) {
  const raw = {
    kind: "usb",
    controls: [],
    writes: [],
    readRequests: [],
    incoming: [],
    async read(length) {
      raw.readRequests.push(length);
      return raw.incoming.shift() ?? null;
    },
    async write(data) { raw.writes.push(Uint8Array.from(data)); },
    async controlOut(setup, data) { raw.controls.push({ ...setup, data: [...data] }); },
    async controlIn(setup, length) {
      raw.controls.push({ ...setup, length });
      return controlInReply(setup);
    },
  };
  return raw;
}

const device = (vendorId, productId, bcd = 0x0600) => ({ vendorId, productId, deviceVersionMajor: bcd >> 8, deviceVersionMinor: (bcd >> 4) & 0xf, deviceVersionSubminor: bcd & 0xf });
const setups = (raw) => raw.controls.map(({ requestType, recipient, request, value, index, data, length }) => ({ requestType, recipient, request, value, index, ...(data ? { data } : {}), ...(length ? { length } : {}) }));

test("candidate rules: listed VID:PID pairs only, and the picker asks for each of them", () => {
  assert.equal(usbSerialFamilyFor(0x0403, 0x6001), "ftdi");
  assert.equal(usbSerialFamilyFor(0x0403, 0x601c), undefined, "FT4222 is not a UART");
  assert.equal(usbSerialFamilyFor(0x10c4, 0xea60), "cp210x");
  assert.equal(usbSerialFamilyFor(0x10c4, 0xea80), undefined, "CP2110 is HID");
  assert.equal(usbSerialFamilyFor(0x1a86, 0x7523), "ch34x");
  assert.equal(usbSerialFamilyFor(0x1a86, 0x5512), undefined, "CH341 in I2C/SPI mode");
  const filters = usbSerialPickerFilters();
  assert.ok(filters.some((filter) => filter.vendorId === 0x1a86 && filter.productId === 0x7523));
  assert.ok(filters.every((filter) => usbSerialFamilyFor(filter.vendorId, filter.productId)));
  assert.throws(() => createUsbSerialDriver(device(0x1234, 1), 0), /not a supported USB-serial adapter/);
});

// FTDI -----------------------------------------------------------------------------------------------------------

test("FTDI divisors follow AN232B-05: 3 MHz clock, eighths, special cases for 3 and 2 MBd", () => {
  const r = ftdiChipFor(device(0x0403, 0x6001, 0x0600));
  assert.deepEqual(ftdiBaud(115_200, r, 1), { value: 0x001a, index: 0, actual: 115_385 });
  assert.deepEqual(ftdiBaud(9_600, r, 1), { value: 0x4138, index: 0, actual: 9_600 }, "312.5 = integer 312 + fraction code 1 (0.5)");
  assert.deepEqual(ftdiBaud(300, r, 1), { value: 0x2710, index: 0, actual: 300 });
  assert.deepEqual(ftdiBaud(3_000_000, r, 1), { value: 0, index: 0, actual: 3_000_000 });
  assert.deepEqual(ftdiBaud(2_000_000, r, 1), { value: 1, index: 0, actual: 2_000_000 });
  assert.deepEqual(ftdiBaud(1_500_000, r, 1), { value: 2, index: 0, actual: 1_500_000 });
  // A fraction code of 4 or more lands in bit 16, which travels in the low bit of wIndex.
  assert.equal(ftdiBaud(125_000, r, 1).value, 24, "an exact integer divisor has no fraction");
  const withBit16 = ftdiBaud(Math.round(3_000_000 / 100.625), r, 1); // 100 + 5/8 -> fraction code 5 (101b) has bit 16 set
  assert.equal(withBit16.index, 1);
  assert.equal(withBit16.value, 100 | (0b01 << 14), "code 5 = 0b101: bits 14 (1) and 16 (1)");
  assert.throws(() => ftdiBaud(0, r, 1), /positive integer/);
});

test("FTDI H-series use the 120 MHz clock bit; FT2232H/FT4232H move bit 16/17 into the high byte with the port", () => {
  const ft232h = ftdiChipFor(device(0x0403, 0x6014, 0x0900));
  assert.deepEqual(ftdiBaud(115_200, ft232h, 1), { value: 0xc068, index: 0x0002, actual: 115_246 });
  const ft2232h = ftdiChipFor(device(0x0403, 0x6010, 0x0700));
  assert.deepEqual(ftdiBaud(115_200, ft2232h, 1), { value: 0xc068, index: 0x0201, actual: 115_246 }, "port A");
  assert.deepEqual(ftdiBaud(115_200, ft2232h, 2), { value: 0xc068, index: 0x0202, actual: 115_246 }, "port B");
  assert.equal(ftdiChipFor(device(0x0403, 0x6011, 0x0800)).multiPortHighSpeed, true);
  assert.equal(ftdiChipFor(device(0x0403, 0x6015, 0x1000)).chip, "x");
});

test("FTDI line value: 8N1 is 0x0008, parity and stop bits sit at bits 8 and 11, break is 0x4000", () => {
  assert.equal(ftdiDataValue({ dataBits: 8, stopBits: 1, parity: "none" }, false), 0x0008);
  assert.equal(ftdiDataValue({ dataBits: 7, stopBits: 2, parity: "even" }, false), 0x1207);
  assert.equal(ftdiDataValue({ dataBits: 8, stopBits: 1, parity: "none" }, true), 0x4008);
});

test("FTDI open and signal packets are exact, for the port the interface selects", async () => {
  const raw = rawTransport();
  const serial = usbSerialTransport(raw, createUsbSerialDriver(device(0x0403, 0x6010, 0x0700), 1), 512);
  await serial.setSignals({ dtr: true, rts: false }, never);
  const vendor = { requestType: "vendor", recipient: "device" };
  assert.deepEqual(setups(raw), [
    { ...vendor, request: 0x00, value: 0, index: 2 },
    { ...vendor, request: 0x00, value: 1, index: 2 },
    { ...vendor, request: 0x00, value: 2, index: 2 },
    { ...vendor, request: 0x09, value: 1, index: 2 },
    { ...vendor, request: 0x02, value: 0, index: 2 },
    { ...vendor, request: 0x04, value: 0x0008, index: 2 },
    { ...vendor, request: 0x03, value: 0xc068, index: 0x0202 },
    { ...vendor, request: 0x01, value: 0x0301, index: 2 }, // DTR on, RTS off, both named
  ].map((packet) => ({ ...packet, data: [] })));
  raw.controls.length = 0;
  await serial.setSignals({ dtr: false, rts: true }, never);
  await serial.setSignals({ dtr: true, rts: true }, never);
  await serial.setSignals({ rts: false }, never);
  await serial.setSignals({ brk: true }, never);
  await serial.setSignals({ brk: false }, never);
  await serial.setBaudRate(9_600, never);
  assert.deepEqual(raw.controls.map(({ request, value, index }) => [request, value, index]), [
    [0x01, 0x0302, 2], // DTR off + RTS on in ONE request
    [0x01, 0x0303, 2],
    [0x01, 0x0200, 2], // only RTS named: DTR is not touched
    [0x04, 0x4008, 2],
    [0x04, 0x0008, 2],
    [0x03, 0x04e2, 0x0202], // 12 MHz / 9600 = 1250 exactly, high-speed bit in the high byte of wIndex, port B
  ]);
});

test("FTDI reads drop the two status bytes of every USB packet and keep surplus for the next read", async () => {
  const raw = rawTransport();
  const serial = usbSerialTransport(raw, createUsbSerialDriver(device(0x0403, 0x6001), 0), 64);
  // Two full packets (2 status + 62 data each), then a short one.
  const packet = (fill, count) => Uint8Array.from([0x01, 0x60, ...new Array(count).fill(fill)]);
  raw.incoming.push(Uint8Array.from([...packet(0xaa, 62), ...packet(0xbb, 62)]));
  const first = await serial.read(70, 100, never);
  assert.equal(first.byteLength, 70, "never more than asked for");
  assert.deepEqual([...first.subarray(0, 62)], new Array(62).fill(0xaa));
  assert.deepEqual([...first.subarray(62)], new Array(8).fill(0xbb));
  assert.ok(raw.readRequests.every((length) => length % 64 === 0 && length >= 64 && length <= 16 * 1024));
  const calls = raw.readRequests.length;
  const rest = await serial.read(1000, 100, never);
  assert.equal(rest.byteLength, 54);
  assert.equal(raw.readRequests.length, calls, "served from the carried bytes, no new transfer");
});

test("FTDI: idle status-only packets are not data and not a result; a quiet line is null", async () => {
  const raw = rawTransport();
  const serial = usbSerialTransport(raw, createUsbSerialDriver(device(0x0403, 0x6001), 0), 64);
  raw.incoming.push(bytes(0x01, 0x60), bytes(0x01, 0x60), bytes(0x01, 0x60, 0x41, 0x42));
  assert.deepEqual([...await serial.read(8, 100, never)], [0x41, 0x42]);
  raw.incoming.length = 0;
  const started = Date.now();
  // The raw transport keeps answering with a bare status packet until the deadline passes.
  raw.read = async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return bytes(0x01, 0x60); };
  assert.equal(await serial.read(8, 40, never), null);
  assert.ok(Date.now() - started >= 40 && Date.now() - started < 500);
});

// CP210x ---------------------------------------------------------------------------------------------------------

test("CP210x line and handshake values follow AN571", () => {
  assert.equal(cp210xLineValue({ dataBits: 8, stopBits: 1, parity: "none" }), 0x0800);
  assert.equal(cp210xLineValue({ dataBits: 7, stopBits: 2, parity: "odd" }), 0x0712);
  assert.equal(cp210xModemValue({ dtr: true, rts: true }), 0x0303);
  assert.equal(cp210xModemValue({ dtr: false }), 0x0100);
  assert.equal(cp210xModemValue({ rts: true }), 0x0202);
  assert.equal(cp210xModemValue({ dtr: false, rts: true }), 0x0302);
});

test("CP210x: enable, 8N1, baud as a 32-bit little-endian payload, then signals and break, on the interface's wIndex", async () => {
  const raw = rawTransport();
  const serial = usbSerialTransport(raw, createUsbSerialDriver(device(0x10c4, 0xea71), 2), 64);
  await serial.setSignals({ dtr: true, rts: true }, never);
  const iface = { requestType: "vendor", recipient: "interface", index: 2 };
  assert.deepEqual(setups(raw), [
    { ...iface, request: 0x00, value: 1, data: [] },
    { ...iface, request: 0x03, value: 0x0800, data: [] },
    { ...iface, request: 0x1e, value: 0, data: [0x00, 0xc2, 0x01, 0x00] },
    { ...iface, request: 0x07, value: 0x0303, data: [] },
  ]);
  raw.controls.length = 0;
  await serial.setBaudRate(921_600, never);
  await serial.setSignals({ dtr: false, rts: false }, never);
  await serial.setSignals({ brk: true }, never);
  await serial.setSignals({ brk: false }, never);
  assert.deepEqual(setups(raw), [
    { ...iface, request: 0x1e, value: 0, data: [0x00, 0x10, 0x0e, 0x00] },
    { ...iface, request: 0x07, value: 0x0300, data: [] },
    { ...iface, request: 0x05, value: 1, data: [] },
    { ...iface, request: 0x05, value: 0, data: [] },
  ]);
});

test("CP210x data is plain bulk, unframed, and a long write is chunked", async () => {
  const raw = rawTransport();
  const serial = usbSerialTransport(raw, createUsbSerialDriver(device(0x10c4, 0xea60), 0), 64);
  raw.incoming.push(bytes(1, 2, 3));
  assert.deepEqual([...await serial.read(2, 50, never)], [1, 2]);
  assert.deepEqual([...await serial.read(2, 50, never)], [3]);
  await serial.write(new Uint8Array(USB_SERIAL_WRITE_CHUNK * 2 + 10).fill(7), never);
  assert.deepEqual(raw.writes.map((write) => write.byteLength), [USB_SERIAL_WRITE_CHUNK, USB_SERIAL_WRITE_CHUNK, 10]);
  assert.ok(raw.controls.length >= 3, "the adapter was brought up before the first byte went out");
});

// CH340 / CH341 --------------------------------------------------------------------------------------------------

test("CH34x divisors reproduce the vendor's table and refuse a rate the chip cannot make", () => {
  const regs = (baud) => { const b = ch34xBaud(baud); return (b.divisorRegister << 8) | b.prescalerRegister; };
  assert.equal(regs(115_200), 0xcc83);
  assert.equal(regs(9_600), 0xb282);
  assert.equal(regs(2_400), 0xd981);
  assert.equal(ch34xBaud(2_000_000).actual, 2_000_000);
  assert.equal(ch34xBaud(3_000_000).actual, 3_000_000);
  assert.throws(() => ch34xBaud(1), /cannot generate/);
  assert.throws(() => ch34xBaud(50_000_000), /cannot generate/);
});

test("CH34x line control and modem lines", () => {
  assert.equal(ch34xLineControl({ dataBits: 8, stopBits: 1, parity: "none" }), 0xc3);
  assert.equal(ch34xLineControl({ dataBits: 7, stopBits: 2, parity: "even" }), 0xc0 | 0x02 | 0x04 | 0x08 | 0x10);
  assert.equal(ch34xModemValue(false, false), 0xffff);
  assert.equal(ch34xModemValue(true, true), 0xff9f);
  assert.equal(ch34xModemValue(true, false), 0xffdf);
  assert.equal(ch34xModemValue(false, true), 0xffbf);
});

test("CH34x: version read, init, baud and line registers, signals that keep each other, and break as read-modify-write", async () => {
  const raw = rawTransport({ controlInReply: (setup) => (setup.request === 0x95 ? bytes(0x01, 0x4b) : bytes(0x30, 0x00)) });
  const serial = usbSerialTransport(raw, createUsbSerialDriver(device(0x1a86, 0x7523, 0x0254), 0), 32);
  await serial.setSignals({ dtr: true }, never);
  const vendor = { requestType: "vendor", recipient: "device" };
  assert.deepEqual(setups(raw), [
    { ...vendor, request: 0x5f, value: 0, index: 0, length: 2 },
    { ...vendor, request: 0xa1, value: 0, index: 0, data: [] },
    { ...vendor, request: 0x9a, value: 0x1312, index: 0xcc83, data: [] },
    { ...vendor, request: 0x9a, value: 0x2518, index: 0x00c3, data: [] },
    { ...vendor, request: 0xa4, value: 0xffff, index: 0, data: [] },
    { ...vendor, request: 0xa4, value: 0xffdf, index: 0, data: [] },
  ]);
  raw.controls.length = 0;
  await serial.setSignals({ rts: true }, never);
  await serial.setSignals({ dtr: false }, never);
  await serial.setSignals({ brk: true }, never);
  await serial.setSignals({ brk: false }, never);
  await serial.setBaudRate(9_600, never);
  assert.deepEqual(setups(raw), [
    { ...vendor, request: 0xa4, value: 0xff9f, index: 0, data: [] }, // DTR kept on while RTS goes on
    { ...vendor, request: 0xa4, value: 0xffbf, index: 0, data: [] }, // RTS kept on while DTR goes off
    { ...vendor, request: 0x95, value: 0x1805, index: 0, length: 2 },
    { ...vendor, request: 0x9a, value: 0x1805, index: (0x4b & ~0x40) << 8 | (0x01 & ~0x01), data: [] },
    { ...vendor, request: 0x95, value: 0x1805, index: 0, length: 2 },
    { ...vendor, request: 0x9a, value: 0x1805, index: (0x4b | 0x40) << 8 | (0x01 | 0x01), data: [] },
    { ...vendor, request: 0x9a, value: 0x1312, index: 0xb282, data: [] },
  ]);
});

// The transport wrapper ----------------------------------------------------------------------------------------

test("a baud rate set before the first byte is the one the adapter opens with, and a failed open is retried", async () => {
  const raw = rawTransport();
  const serial = usbSerialTransport(raw, createUsbSerialDriver(device(0x10c4, 0xea60), 0), 64);
  await serial.setBaudRate(9_600, never);
  assert.deepEqual(raw.controls.filter((control) => control.request === 0x1e).map((control) => control.data), [[0x80, 0x25, 0x00, 0x00]]);

  const failing = rawTransport();
  let failures = 1;
  const out = failing.controlOut;
  failing.controlOut = async (setup, data) => { if (failures-- > 0) throw new Error("stall"); return out(setup, data); };
  const retry = usbSerialTransport(failing, createUsbSerialDriver(device(0x10c4, 0xea60), 0), 64);
  await assert.rejects(retry.write(bytes(1), never), /stall/);
  await retry.write(bytes(1), never);
  assert.equal(failing.writes.length, 1);
});

test("the wrapper refuses a bulk endpoint that cannot carry the adapter's framing", () => {
  assert.throws(() => usbSerialTransport(rawTransport(), createUsbSerialDriver(device(0x0403, 0x6001), 0), 2), /no usable packet size/);
});

test("a cancelled write stops between chunks", async () => {
  const raw = rawTransport();
  const serial = usbSerialTransport(raw, createUsbSerialDriver(device(0x10c4, 0xea60), 0), 64);
  const controller = new AbortController();
  raw.write = async (data) => { raw.writes.push(Uint8Array.from(data)); controller.abort(new DOMException("stop", "AbortError")); };
  await assert.rejects(serial.write(new Uint8Array(USB_SERIAL_WRITE_CHUNK * 3), controller.signal));
  assert.equal(raw.writes.length, 1);
});
