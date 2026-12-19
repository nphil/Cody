/**
 * A WebUSB device as a MediaTek BootROM (0e8d:0003) or Preloader (0e8d:2000) presents itself: a CDC-ACM pair, one
 * communications interface (class 02/02, an interrupt endpoint) and one data interface (class 0a, one bulk IN and one
 * bulk OUT), in front of `fakeMtkDevice()`'s boot stages and download agent. `controlTransferOut` records the CDC
 * class requests (line coding, control-line state) the page's CDC wrap sends. A BootROM has no serial number.
 *
 * It drives the REAL page code (`DeviceBridgeConnection`, lease book, lifecycle listeners) with `fakeBrowser()` from
 * usb-adb.test-helper.mjs. `bulkOutLog` lists every bulk OUT transfer in order, so a test can say what was the first.
 */
/**
 * `busyClaims`: how many claims of EACH interface are refused with NetworkError first, the way Chrome on Android refuses while
 * the system's cdc_acm still holds a device Latch's Hardware bridge is about to free (Infinity: never freed).
 */
export function fakeUsbMtkDevice({ mtk, serial = "", vendorId = 0x0e8d, productId = 0x2000, busyClaims = 0 }) {
  const dataAlternate = {
    alternateSetting: 0,
    interfaceClass: 0x0a,
    interfaceSubclass: 0,
    interfaceProtocol: 0,
    endpoints: [
      { endpointNumber: 1, direction: "in", type: "bulk", packetSize: 512 },
      { endpointNumber: 1, direction: "out", type: "bulk", packetSize: 512 },
    ],
  };
  const commAlternate = {
    alternateSetting: 0,
    interfaceClass: 0x02,
    interfaceSubclass: 0x02,
    interfaceProtocol: 0x01,
    endpoints: [{ endpointNumber: 2, direction: "in", type: "interrupt", packetSize: 16 }],
  };
  const comm = { interfaceNumber: 0, claimed: false, alternate: commAlternate, alternates: [commAlternate] };
  const data = { interfaceNumber: 1, claimed: false, alternate: dataAlternate, alternates: [dataAlternate] };
  const configuration = { configurationValue: 1, interfaces: [comm, data] };
  const pending = new Set();
  const gone = () => new DOMException("The device was disconnected.", "NotFoundError");
  const device = {
    vendorId,
    productId,
    serialNumber: serial,
    productName: productId === 0x0003 ? "MT65xx USB Port" : "MT65xx Preloader",
    manufacturerName: "MediaTek",
    opened: false,
    onBus: true,
    configuration,
    configurations: [configuration],
    opens: 0,
    claimAttempts: [],
    mtk,
    bulkOutLog: [],
    controlLog: [],
    async open() {
      if (!device.onBus) throw gone();
      device.opened = true;
      device.opens += 1;
    },
    async close() {
      device.opened = false;
      comm.claimed = false;
      data.claimed = false;
      for (const controller of pending) controller.abort(new DOMException("The device was closed.", "AbortError"));
    },
    async forget() {},
    async selectConfiguration() {},
    async selectAlternateInterface() {},
    async claimInterface(number) {
      if (!device.onBus) throw gone();
      device.claimAttempts.push(number);
      if (device.claimAttempts.filter((attempt) => attempt === number).length <= busyClaims) {
        throw new DOMException("Unable to claim interface.", "NetworkError");
      }
      (number === 0 ? comm : data).claimed = true;
    },
    async releaseInterface(number) { (number === 0 ? comm : data).claimed = false; },
    async controlTransferOut(setup, bytes) {
      if (!device.onBus) throw gone();
      device.controlLog.push({ ...setup, bytes: bytes ? [...new Uint8Array(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength)] : [] });
      return { status: "ok", bytesWritten: bytes?.byteLength ?? 0 };
    },
    async transferIn(_endpoint, length) {
      if (!device.onBus) throw gone();
      const controller = new AbortController();
      pending.add(controller);
      try {
        const chunk = await mtk.bulkIn(length, controller.signal);
        if (!device.onBus) throw gone();
        return { status: "ok", data: new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength) };
      } catch (error) {
        throw device.onBus ? error : gone();
      } finally {
        pending.delete(controller);
      }
    },
    async transferOut(_endpoint, bytes) {
      if (!device.onBus) throw gone();
      const copy = Uint8Array.from(bytes);
      device.bulkOutLog.push(copy);
      await mtk.bulkOut(copy);
      return { status: "ok", bytesWritten: bytes.byteLength };
    },
    joinBus() { device.onBus = true; },
    /**
     * With `keepAgent` set, the USB interface goes away and comes back (a re-enumeration: the speed switch) while the
     * device behind it keeps running. Without it the whole device is gone.
     */
    keepAgent: false,
    leaveBus() {
      device.onBus = false;
      device.opened = false;
      comm.claimed = false;
      data.claimed = false;
      for (const controller of pending) controller.abort(gone());
      if (!device.keepAgent) mtk.leave();
    },
  };
  return device;
}
