import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fakeBrowser } from "./usb-adb.test-helper.mjs";
import { fakeUsbDfuDevice } from "./usb-dfu.test-helper.mjs";
import { fakeDfuDevice } from "./dfu.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createPageOperationDelegate } = await jiti.import("./operations.ts");
const { DeviceBridgeConnection, forgetDevice } = await jiti.import("./client.ts");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, ms = 5_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) {
    const value = check();
    if (value) return value;
  }
  throw new Error("Expected state was not reached");
};

/**
 * A Rockchip boot-ROM-like USB device: vendor 2207, the RockUSB interface (ff/06/05 with a bulk pair), no serial number. The
 * MaskROM has no product string; the loader that replaces it (a NEW device on the bus, same ids) has one.
 */
function rockchipLike({ productName }) {
  const device = fakeUsbDfuDevice({ dfu: fakeDfuDevice({}), serial: "", vendorId: 0x2207, productId: 0x350e });
  const alternate = device.configuration.interfaces[0].alternate;
  Object.assign(alternate, {
    interfaceClass: 0xff, interfaceSubclass: 0x06, interfaceProtocol: 0x05,
    endpoints: [{ endpointNumber: 1, direction: "in", type: "bulk", packetSize: 512 }, { endpointNumber: 1, direction: "out", type: "bulk", packetSize: 512 }],
  });
  device.productName = productName;
  device.serialNumber = null;
  return device;
}

/** An operation that announces a restart of its device (as the loader start of a download mode does) and then waits for the test. */
function restartingFlasher(announce) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return {
    release,
    flasher: {
      protocol: "dfu",
      actions: ["exec"],
      async run(_request, context) {
        if (announce) context.expectDeviceRestart?.(60_000);
        await gate;
        return { summary: "restarted", verified: false };
      },
    },
  };
}

async function page(sessionId, { announce = true } = {}) {
  const browser = fakeBrowser();
  const { flasher, release } = restartingFlasher(announce);
  const connection = new DeviceBridgeConnection(sessionId);
  connection.setOperationDelegate(createPageOperationDelegate(sessionId, connection, { async getInput() { return new Blob([]); }, async save() { return ""; } }, [flasher]));
  return {
    browser, connection, release,
    names: () => connection.getSnapshot().devices.map((device) => `${device.label}${device.gone ? `:${device.gone}` : ""}`),
    async close() {
      for (const device of connection.getSnapshot().devices) await forgetDevice(device.id).catch(() => {});
      connection.destroy();
      browser.restore();
    },
  };
}

test("a boot ROM with no product string is named for its chip, and a unit Cody restarted leaves ONE card: the dead one goes once the operation is over", async () => {
  const p = await page("restart-handoff");
  try {
    const maskrom = rockchipLike({ productName: null });
    p.browser.plug(maskrom);
    const old = await p.connection.requestDevice("usb");
    assert.equal(old.label, "Rockchip RK3576", "no product string: the download mode's chip, not 'USB 2207:350e'");
    assert.equal(old.gone, undefined);

    const started = p.connection.operationManager.startUser({ deviceId: old.id, protocol: "dfu", action: "exec", command: "go", interfaceNumber: 0, alternateSetting: 0 });
    await until(() => p.connection.operationManager.status(started.id).state === "running");

    // The unit re-enumerates: the old device leaves, a new one (now with a product string) is granted.
    p.browser.unplug(maskrom);
    const loader = rockchipLike({ productName: "USB download gadget" });
    p.browser.plug(loader);
    const fresh = await p.connection.requestDevice("usb");
    assert.notEqual(fresh.id, old.id, "a different USB device is a different entry");
    // While the operation still runs on the old entry both are listed, the old one marked restarted.
    assert.deepEqual(p.names(), ["Rockchip RK3576:restarted", "USB download gadget"]);

    p.release();
    await until(() => p.connection.operationManager.status(started.id).state === "succeeded");
    await until(() => p.names().length === 1);
    assert.deepEqual(p.names(), ["USB download gadget"], "the live card is the only one left");
    assert.equal(p.connection.getSnapshot().devices[0].id, fresh.id);
  } finally {
    await p.close();
  }
});

test("a plain unplug (Cody restarted nothing) keeps the card, marked unplugged, even when another device of the same maker is plugged in", async () => {
  const p = await page("plain-unplug", { announce: false });
  try {
    const first = rockchipLike({ productName: "Tablet one" });
    p.browser.plug(first);
    const info = await p.connection.requestDevice("usb");
    const started = p.connection.operationManager.startUser({ deviceId: info.id, protocol: "dfu", action: "exec", command: "go", interfaceNumber: 0, alternateSetting: 0 });
    await until(() => p.connection.operationManager.status(started.id).state === "running");
    // The device leaves while the operation holds it, and nothing announced a restart.
    p.browser.unplug(first);
    p.release();
    const second = rockchipLike({ productName: "Tablet two" });
    p.browser.plug(second);
    await p.connection.requestDevice("usb");
    await until(() => ["cancelled", "failed", "succeeded"].includes(p.connection.operationManager.status(started.id).state));
    assert.equal(p.names().length, 2, `kept: ${p.names()}`);
    assert.ok(p.names().includes("Tablet one:unplugged"), p.names().join());
  } finally {
    await p.close();
  }
});
