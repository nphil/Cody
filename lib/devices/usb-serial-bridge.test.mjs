import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fakeBrowser, fakeUsbAdbDevice } from "./usb-adb.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { DeviceBridgeConnection, forgetDevice } = await jiti.import("./client.ts");
const { deviceMode, offeredProtocols } = await jiti.import("./ui-model.ts");

const never = new AbortController().signal;

/** A vendor-class USB device with one bulk pair and a control pipe that logs every transfer, as an FTDI FT232R. */
function adapterDevice({ vendorId = 0x0403, productId = 0x6001, bcd = 0x0600 } = {}) {
  const incoming = [];
  const written = [];
  const adbd = { transport: {
    async read(_length, _timeout, signal) {
      const chunk = incoming.shift();
      if (chunk) return chunk;
      await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    async write(bytes) { written.push([...bytes]); },
    close() {},
  } };
  const device = fakeUsbAdbDevice({ adbd, serial: "A50285BI", vendorId, productId });
  const alternate = device.configuration.interfaces[0].alternate;
  alternate.interfaceSubclass = 0xff;
  alternate.interfaceProtocol = 0xff;
  alternate.endpoints[0].packetSize = 64;
  alternate.endpoints[1].packetSize = 64;
  Object.assign(device, { deviceVersionMajor: bcd >> 8, deviceVersionMinor: (bcd >> 4) & 0xf, deviceVersionSubminor: bcd & 0xf });
  const controls = [];
  device.controlTransferOut = async (setup, data) => { controls.push({ ...setup, data: data ? [...new Uint8Array(data.buffer ?? data)] : [] }); return { status: "ok", bytesWritten: data?.byteLength ?? 0 }; };
  device.controlTransferIn = async (setup) => { controls.push({ ...setup }); return { status: "ok", data: new DataView(new ArrayBuffer(2)) }; };
  return { device, controls, incoming, written };
}

test("an FTDI adapter shows up as a serial device and its borrowed transport speaks the FTDI protocol", async () => {
  const browser = fakeBrowser();
  const adapter = adapterDevice();
  browser.plug(adapter.device);
  const connection = new DeviceBridgeConnection("adapter-ftdi");
  try {
    const info = await connection.requestDevice("usb");
    assert.ok(info.protocolCandidates.some((candidate) => candidate.protocol === "serial" && candidate.interfaceNumber === 0));
    assert.equal(info.protocolCandidates.some((candidate) => candidate.protocol === "adb"), false, "vendor class ff/ff/ff is not ADB");
    assert.equal(deviceMode(info).id, "serial");
    assert.ok(offeredProtocols(deviceMode(info), false).includes("esp"), "the ROM loaders ride on the serial path");

    const lease = await connection.borrowHardwareTransport(info.id, { interfaceNumber: 0, alternateSetting: 0 });
    try {
      assert.equal(lease.transport.kind, "serial");
      await lease.transport.setSignals({ dtr: false, rts: true }, never);
      assert.deepEqual(adapter.controls.map(({ request, value, index }) => [request, value, index]), [
        [0x00, 0, 1], [0x00, 1, 1], [0x00, 2, 1], [0x09, 1, 1], [0x02, 0, 1], [0x04, 0x0008, 1], [0x03, 0x001a, 0], [0x01, 0x0302, 1],
      ]);
      assert.ok(adapter.controls.every((control) => control.requestType === "vendor" && control.recipient === "device"));
      adapter.incoming.push(Uint8Array.from([0x01, 0x60, 0x4f, 0x4b]));
      assert.deepEqual([...await lease.transport.read(16, 200, never)], [0x4f, 0x4b]);
      await lease.transport.write(Uint8Array.from([1, 2, 3]), never);
      assert.deepEqual(adapter.written, [[1, 2, 3]]);
    } finally {
      await lease.release();
    }
  } finally {
    await forgetDevice((connection.getSnapshot().devices[0] ?? {}).id ?? "none").catch(() => {});
    connection.destroy();
    browser.restore();
  }
});

test("a CP210x and a CH340 get their own drivers through the same path", async () => {
  for (const [vendorId, productId, expectFirst] of [[0x10c4, 0xea60, { request: 0x00, value: 1, recipient: "interface" }], [0x1a86, 0x7523, { request: 0x5f, recipient: "device" }]]) {
    const browser = fakeBrowser();
    const adapter = adapterDevice({ vendorId, productId });
    browser.plug(adapter.device);
    const connection = new DeviceBridgeConnection(`adapter-${productId}`);
    try {
      const info = await connection.requestDevice("usb");
      assert.equal(deviceMode(info).id, "serial");
      const lease = await connection.borrowHardwareTransport(info.id, { interfaceNumber: 0, alternateSetting: 0 });
      try {
        await lease.transport.setBaudRate(115_200, never);
        const first = adapter.controls[0];
        for (const [key, value] of Object.entries(expectFirst)) assert.equal(first[key], value, key);
      } finally {
        await lease.release();
      }
    } finally {
      await forgetDevice(connection.getSnapshot().devices[0]?.id ?? "none").catch(() => {});
      connection.destroy();
      browser.restore();
    }
  }
});

test("without Web Serial (Chrome on Android) the Serial picker also offers the adapters, and a pick becomes a USB device with a serial path", async () => {
  const browser = fakeBrowser();
  const adapter = adapterDevice({ vendorId: 0x1a86, productId: 0x7523 });
  browser.plug(adapter.device);
  const connection = new DeviceBridgeConnection("adapter-picker");
  try {
    let filters;
    navigator.usb.requestDevice = async (options) => { filters = options.filters; return adapter.device; };
    const info = await connection.requestDevice("serial");
    assert.ok(filters.some((filter) => filter.classCode === 2), "CDC-ACM stays in the picker");
    for (const ids of [[0x0403, 0x6001], [0x10c4, 0xea60], [0x1a86, 0x7523]]) assert.ok(filters.some((filter) => filter.vendorId === ids[0] && filter.productId === ids[1]));
    assert.equal(info.kind, "usb");
    assert.ok(info.protocolCandidates.some((candidate) => candidate.protocol === "serial"));
  } finally {
    await forgetDevice(connection.getSnapshot().devices[0]?.id ?? "none").catch(() => {});
    connection.destroy();
    browser.restore();
  }
});
