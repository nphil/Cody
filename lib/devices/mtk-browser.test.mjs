import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { buildDisk, daPackage, fakeMtkDevice, SECTOR, sha256 } from "./mtk.test-helper.mjs";
import { fakeBrowser } from "./usb-adb.test-helper.mjs";
import { fakeUsbMtkDevice } from "./usb-mtk.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { mtkFlasher } = await jiti.import("./mtk.ts");
const { mtkTimeouts } = await jiti.import("./mtk-brom.ts");
const { createPageOperationDelegate } = await jiti.import("./operations.ts");
const { DeviceBridgeConnection, forgetDevice } = await jiti.import("./client.ts");
const { getDeviceBridge } = await jiti.import("./bus.ts");
const { attachDeviceSocket } = await jiti.import("./socket.ts");
const { DEVICE_OPERATION_TOOLS } = await jiti.import("./operation-tools.ts");

Object.assign(mtkTimeouts, { handshakeWindow: 300, handshakeRepeat: 10, agentProbe: 40, agentProbeAnswer: 100, stage2Settle: 0, command: 500, authenticate: 800, agentStart: 800, agentCommand: 800, stage2: 800, firstAnswer: 800, dataInactivity: 600, writeAck: 800 });

const DA = daPackage().file;
const DISK = buildDisk({ sectors: 2048, partitions: [{ name: "boot_a", sectors: 64 }, { name: "system_a", sectors: 300 }, { name: "nvram", sectors: 40 }, { name: "userdata", sectors: 500 }] }).disk;
const imageOf = (bytes, seed = 11) => Buffer.from(Array.from({ length: bytes }, (_, index) => (index * 7 + seed) & 0xff));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) {
    const value = check();
    if (value) return value;
  }
  throw new Error("Expected state was not reached");
};
const terminal = (manager, id) => ["succeeded", "failed", "cancelled"].includes(manager.status(id).state);
const finished = (manager, id) => until(() => terminal(manager, id) && manager.status(id));

/**
 * A page with one MediaTek CDC device, driven through the shipped `DeviceBridgeConnection`: the registry, lease book, CDC
 * wrap and USB lifecycle listeners are the real ones; only the browser and the device are fakes. `plug: false` leaves the
 * device off the bus so a test can plug it after arming the catch window.
 */
async function mtkPage(sessionId, { mode = "preloader", productId = mode === "brom" ? 0x0003 : 0x2000, serial = "", plug = true, busyClaims = 0, ...deviceOptions } = {}) {
  const browser = fakeBrowser();
  const saved = [];
  const inputs = new Map([["da", new Blob([DA])]]);
  const keep = (name, bytes) => {
    const id = `saved-${saved.length + 1}`;
    saved.push({ id, name, bytes, sha256: sha256(bytes) });
    return id;
  };
  const artifacts = {
    async getInput(_session, fileId) { return inputs.get(fileId); },
    async save(_session, name, blob) { return keep(name, Buffer.from(await blob.arrayBuffer())); },
    async saveStream(_session, name, chunks, signal) {
      const parts = [];
      for await (const chunk of chunks) {
        signal.throwIfAborted();
        parts.push(Buffer.from(chunk));
      }
      const bytes = Buffer.concat(parts);
      return { fileId: keep(name, bytes), sha256: sha256(bytes), length: bytes.length };
    },
    async findBySha256(_session, digest) {
      const found = [...saved].reverse().find((entry) => entry.sha256 === digest.toLowerCase());
      return found ? new Blob([found.bytes]) : undefined;
    },
  };
  const mtk = fakeMtkDevice({ mode, disk: DISK, ...deviceOptions });
  const usb = fakeUsbMtkDevice({ mtk, productId, serial, busyClaims });
  if (plug) browser.plug(usb);
  const connection = new DeviceBridgeConnection(sessionId);
  connection.setOperationDelegate(createPageOperationDelegate(sessionId, connection, artifacts, [mtkFlasher]));
  const info = plug ? await connection.requestDevice("usb") : undefined;
  const manager = connection.operationManager;
  const run = async (request, { holdAndCancel = false, cancelWhenDeclared } = {}) => {
    const confirmations = [];
    let own;
    const unsubscribe = manager.subscribe((snapshot, event) => {
      if (event.type !== "declared" || snapshot.id !== own) return;
      confirmations.push(event.declared);
      if (event.declared.action === cancelWhenDeclared) manager.cancel(own);
    });
    try {
      const options = holdAndCancel ? { ...request.options, sendDelaySeconds: 30 } : request.options;
      const { id } = manager.startUser({ deviceId: info?.id, protocol: "mtk", ...request, ...(options ? { options } : {}) });
      own = id;
      if (holdAndCancel) {
        await until(() => manager.status(id).state === "countdown" && manager.status(id));
        manager.cancel(id);
      }
      return { id, confirmations, snapshot: await finished(manager, id) };
    } finally {
      unsubscribe();
    }
  };
  return {
    browser, connection, manager, info, mtk, usb, saved, run, inputs,
    async close() {
      connection.cancelCatch();
      for (const entry of connection.getSnapshot().devices) await forgetDevice(entry.id);
      connection.destroy();
      browser.restore();
    },
  };
}

test("a MediaTek preloader is offered as an mtk candidate, identified through the CDC wrap with nothing asked and nothing written", async () => {
  const page = await mtkPage("mtk-route-detect");
  try {
    assert.deepEqual(page.info.protocolCandidates[0], { protocol: "mtk", interfaceNumber: 1, alternateSetting: 0 });
    const detect = await page.run({ action: "detect" });
    assert.equal(detect.snapshot.state, "succeeded", detect.snapshot.error);
    assert.equal(detect.snapshot.result.details.mode, "preloader");
    assert.equal(detect.snapshot.result.details.identity.hwCode, 0x0707);
    assert.equal(detect.confirmations.length, 0);
    assert.deepEqual(page.mtk.forbidden, []);
    assert.deepEqual(page.mtk.writes, []);
    assert.equal(page.mtk.loaded.stage1, undefined, "no download agent was sent");
    assert.ok(page.usb.opens >= 1, "the CDC pair was opened and claimed through the page's route");
  } finally {
    await page.close();
  }
});

test("a BootROM without a serial number is identified the same way", async () => {
  const page = await mtkPage("mtk-route-brom", { mode: "brom" });
  try {
    const detect = await page.run({ action: "detect" });
    assert.equal(detect.snapshot.state, "succeeded", detect.snapshot.error);
    assert.equal(detect.snapshot.result.details.mode, "brom");
  } finally {
    await page.close();
  }
});

test("Catch on power-on: the page's catch path starts a user detect with catch set, and the handshake byte is the first bulk transfer", async () => {
  const page = await mtkPage("mtk-route-catch", { plug: false });
  try {
    page.connection.armCatch("mtk");
    page.browser.plug(page.usb);
    const operation = await until(() => page.connection.operationManager.snapshots().find((snapshot) => ["succeeded", "failed"].includes(snapshot.state)));
    assert.equal(operation.state, "succeeded", operation.error);
    assert.equal(operation.origin, "user");
    assert.equal(operation.request.protocol, "mtk");
    assert.deepEqual(operation.request.options, { catch: true });
    assert.equal(operation.result.details.identity.hwCode, 0x0707);
    assert.deepEqual([...page.usb.bulkOutLog[0]], [0xa0], "nothing was sent before the handshake byte");
    assert.equal(page.connection.getSnapshot().catchState.catches, 1);
    assert.deepEqual(page.mtk.forbidden, []);
  } finally {
    await page.close();
  }
});

test("Catch on power-on on Android: claims refused while the system driver still holds the device are retried, and the handshake still goes first", async () => {
  const page = await mtkPage("mtk-route-catch-busy", { plug: false, busyClaims: 3 });
  try {
    page.connection.armCatch("mtk");
    page.browser.plug(page.usb);
    const operation = await until(() => page.connection.operationManager.snapshots().find((snapshot) => ["succeeded", "failed"].includes(snapshot.state)));
    assert.equal(operation.state, "succeeded", operation.error);
    assert.equal(page.usb.claimAttempts.filter((number) => number === 1).length, 4, "three refusals, then the claim that held");
    assert.ok(page.usb.claimAttempts.includes(0), "the CDC control interface was claimed too");
    assert.deepEqual([...page.usb.bulkOutLog[0]], [0xa0], "nothing was sent before the handshake byte");
  } finally {
    await page.close();
  }
});

/**
 * The agent's side of a page: the real server bridge and socket handler joined to the page's real connection by an in-memory
 * socket, so the tool call, the command frame, the page's window, the detect and the frames back are all the shipped code.
 */
function agentOn(page, sessionId) {
  const priorSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  if (!priorSocket) Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: { OPEN: 1 } });
  const listeners = new Map();
  const toPage = (text) => { void page.connection.handleMessage({ data: text }); };
  attachDeviceSocket(sessionId, { readyState: 1, send: toPage, close() {}, on(event, listener) { listeners.set(event, listener); } });
  page.connection.socket = { readyState: 1, send: (text) => listeners.get("message")(text, false), close() {} };
  page.connection.send({ type: "hello", capabilities: page.connection.capabilities, devices: [] });
  const bridge = getDeviceBridge(sessionId);
  const detect = DEVICE_OPERATION_TOOLS.find((tool) => tool.name === "device_detect");
  return {
    bridge,
    detect: (args) => detect.handler(args, { bridge }),
    stop() {
      listeners.get("close")?.();
      page.connection.socket = null;
      if (!priorSocket) delete globalThis.WebSocket;
    },
  };
}

test("an agent arms the catch with no device: the person plugs in power, the agent's own detect runs read-only and the call returns the identity", async () => {
  const page = await mtkPage("mtk-agent-catch", { plug: false });
  const agent = agentOn(page, "mtk-agent-catch");
  try {
    const call = agent.detect({ protocol: "mtk", options: { catch: true } });
    await until(() => page.connection.getSnapshot().catchState.phase === "armed");
    assert.equal(page.connection.operationManager.snapshots().length, 0, "nothing runs until the device appears");
    assert.deepEqual(page.usb.bulkOutLog, []);
    page.browser.plug(page.usb);
    const text = await call;
    assert.match(text, /^Caught a device at power-on/);
    const id = /operation ([0-9a-f-]{36})/.exec(text)?.[1];
    assert.ok(id, text);
    const operation = page.connection.operationManager.status(id);
    assert.equal(operation.state, "succeeded", operation.error);
    assert.equal(operation.origin, "agent");
    assert.deepEqual(operation.request.options, { catch: true });
    assert.equal(operation.result.details.identity.hwCode, 0x0707);
    assert.equal(agent.bridge.operationStatus(id).state, "succeeded", "the server holds it under the same id, for device_operation_status");
    assert.match(text, /Result:/);
    assert.deepEqual([...page.usb.bulkOutLog[0]], [0xa0], "nothing was sent before the handshake byte");
    assert.deepEqual(page.mtk.forbidden, []);
    assert.deepEqual(page.mtk.writes, []);
    assert.equal(page.mtk.loaded.stage1, undefined, "no download agent was sent");
    assert.equal(page.connection.getSnapshot().catchState.phase, "idle", "the agent's window is used up by one arrival");
  } finally {
    agent.stop();
    await page.close();
  }
});

test("an agent's catch that nobody answers ends with a plain error and sends nothing", async () => {
  const page = await mtkPage("mtk-agent-catch-expiry", { plug: false });
  const agent = agentOn(page, "mtk-agent-catch-expiry");
  try {
    const text = await agent.detect({ protocol: "mtk", options: { catch: true, catchSeconds: 1 } });
    assert.equal(text, "No MediaTek device appeared in 1 s; it was not caught. Nothing was sent.");
    assert.equal(page.connection.getSnapshot().catchState.phase, "idle");
    assert.deepEqual(page.usb.bulkOutLog, []);
    assert.equal(page.connection.operationManager.snapshots().length, 0);
    assert.match(await agent.detect({ protocol: "mtk", options: { catch: true, catchSeconds: 601 } }), /catchSeconds must be a whole number of seconds from 1 to 600/);
  } finally {
    agent.stop();
    await page.close();
  }
});

test("a second arm while a window is open is refused plainly, in both directions, and the first window keeps running until it is cancelled", async () => {
  const page = await mtkPage("mtk-agent-catch-twice", { plug: false });
  const agent = agentOn(page, "mtk-agent-catch-twice");
  try {
    const first = agent.detect({ protocol: "mtk", options: { catch: true, catchSeconds: 30 } });
    await until(() => page.connection.getSnapshot().catchState.phase === "armed");
    const expiresAt = page.connection.getSnapshot().catchState.expiresAt;
    const refused = await agent.detect({ protocol: "mtk", options: { catch: true } });
    assert.match(refused, /^Could not arm the catch: A power-on catch is already armed for this chat; only one window is open at a time\..*Nothing was sent\.$/);
    assert.throws(() => page.connection.armCatch("mtk"), /already armed a power-on catch/);
    assert.equal(page.connection.getSnapshot().catchState.expiresAt, expiresAt, "the open window was not restarted");
    page.connection.cancelCatch();
    assert.equal(await first, "The catch for a MediaTek device was cancelled before one appeared. Nothing was sent.");
    // A window the person opened in the panel is just as exclusive.
    page.connection.armCatch("mtk");
    assert.match(await agent.detect({ protocol: "mtk", options: { catch: true } }), /already armed in the Devices panel/);
    assert.equal(page.connection.getSnapshot().catchState.phase, "armed");
    assert.deepEqual(page.usb.bulkOutLog, []);
  } finally {
    agent.stop();
    await page.close();
  }
});

test("a MediaTek interface that is never freed fails after the half-second settle, saying it kept trying", async () => {
  const page = await mtkPage("mtk-route-busy-forever", { busyClaims: Infinity });
  try {
    const started = Date.now();
    const detect = await page.run({ action: "detect" });
    const elapsed = Date.now() - started;
    assert.equal(detect.snapshot.state, "failed");
    assert.match(detect.snapshot.error, /kept trying for \d+ ms.*will not retry again/);
    assert.ok(elapsed >= 450 && elapsed < 3_000, `gave up after ${elapsed} ms`);
    assert.equal(page.usb.bulkOutLog.length, 0, "nothing was sent");
  } finally {
    await page.close();
  }
});

test("after a catch, Connect and Backup on the same preloader send no second handshake and no agent probe (real MT6768 takes the handshake once)", async () => {
  const page = await mtkPage("mtk-route-catch-then-connect", { plug: false });
  try {
    page.connection.armCatch("mtk");
    page.browser.plug(page.usb);
    const caught = await until(() => page.connection.operationManager.snapshots().find((snapshot) => ["succeeded", "failed"].includes(snapshot.state)));
    assert.equal(caught.state, "succeeded", caught.error);
    const handshakes = () => page.usb.bulkOutLog.filter((bytes) => bytes.length === 1 && bytes[0] === 0xa0).length;
    const afterCatch = handshakes();

    const deviceId = caught.request.deviceId;
    const connected = await page.run({ ...CONNECT, deviceId });
    assert.equal(connected.snapshot.state, "succeeded", connected.snapshot.error);
    assert.equal(handshakes(), afterCatch, "Connect sent no second 0xA0");
    assert.ok(page.mtk.loaded.stage1, "the download agent was sent from the preloader's command loop");
    assert.ok(!page.mtk.bromBytes.includes(0xef), "no agent-probe header bytes reached the preloader's command loop");

    const backup = await page.run({ action: "exec", command: "backup", deviceId });
    assert.equal(backup.snapshot.state, "succeeded", backup.snapshot.error);
    assert.equal(handshakes(), afterCatch, "Backup sent no handshake either: it found the running agent");
    assert.deepEqual(page.mtk.forbidden, []);
    assert.deepEqual(page.mtk.writes, []);
  } finally {
    await page.close();
  }
});

test("a Backup straight after a catch, with the download agent given, starts the agent from the preloader without a second handshake", async () => {
  const page = await mtkPage("mtk-route-catch-then-backup", { plug: false });
  try {
    page.connection.armCatch("mtk");
    page.browser.plug(page.usb);
    const caught = await until(() => page.connection.operationManager.snapshots().find((snapshot) => ["succeeded", "failed"].includes(snapshot.state)));
    assert.equal(caught.state, "succeeded", caught.error);
    const backup = await page.run({ action: "exec", command: "backup", fileId: "da", sha256: sha256(DA), deviceId: caught.request.deviceId });
    assert.equal(backup.snapshot.state, "succeeded", backup.snapshot.error);
    assert.equal(page.usb.bulkOutLog.filter((bytes) => bytes.length === 1 && bytes[0] === 0xa0).length, 1, "one handshake in the whole power-on");
    assert.ok(page.mtk.loaded.stage1);
    assert.deepEqual(page.mtk.writes, []);
  } finally {
    await page.close();
  }
});

test("a flash of a partition on the refused list through the real route is refused on its own: the user is never asked and nothing reaches the device", async () => {
  const page = await mtkPage("mtk-route-refused", { mode: "agent" });
  try {
    const before = Buffer.from(page.mtk.disk);
    const image = imageOf(40 * SECTOR);
    page.inputs.set("image", new Blob([image]));
    page.usb.bulkOutLog.length = 0;
    const flash = await page.run({ action: "flash", target: "nvram", fileId: "image", sha256: sha256(image) });
    assert.equal(flash.snapshot.state, "failed");
    assert.match(flash.snapshot.error, /no override/);
    assert.match(flash.snapshot.error, /Nothing was written/);
    assert.equal(flash.confirmations.length, 0);
    assert.deepEqual(page.mtk.writes, []);
    assert.ok(page.mtk.disk.equals(before));
    assert.deepEqual(page.usb.bulkOutLog, [], "not one byte went out");
  } finally {
    await page.close();
  }
});

test("a flash cancelled at its declaration writes nothing; the same flash left alone is written and read back", async () => {
  const page = await mtkPage("mtk-route-decline", { mode: "agent" });
  try {
    const image = imageOf(64 * SECTOR);
    const request = { action: "flash", target: "boot_a", fileId: "image", sha256: sha256(image) };
    page.inputs.set("image", new Blob([image]));
    const declined = await page.run(request, { cancelWhenDeclared: "mtk flash" });
    assert.equal(declined.snapshot.state, "cancelled");
    assert.deepEqual(declined.confirmations.map((entry) => entry.action), ["mtk flash"]);
    assert.deepEqual(page.mtk.writes, [], "no write reached the agent");
    assert.ok(page.mtk.disk.subarray(34 * SECTOR, 98 * SECTOR).equals(DISK.subarray(34 * SECTOR, 98 * SECTOR)));

    const written = await page.run(request);
    assert.equal(written.snapshot.state, "succeeded", written.snapshot.error);
    assert.deepEqual(written.confirmations.map((entry) => entry.action), ["mtk flash"]);
    assert.ok(page.mtk.disk.subarray(34 * SECTOR, 98 * SECTOR).equals(image), "the partition holds the image");
    assert.equal(written.snapshot.result.verified, true);
    assert.deepEqual(page.mtk.forbidden, []);
  } finally {
    await page.close();
  }
});

test("cancelling the download agent's declaration during its send countdown sends no agent", async () => {
  const page = await mtkPage("mtk-route-connect-decline");
  try {
    const declined = await page.run({ action: "exec", command: "connect", fileId: "da", sha256: sha256(DA) }, { holdAndCancel: true });
    assert.deepEqual(declined.confirmations.map((entry) => entry.action), ["mtk load download agent"]);
    assert.equal(declined.snapshot.state, "cancelled");
    assert.equal(page.mtk.loaded.stage1, undefined, "no agent was uploaded");
    assert.deepEqual(page.mtk.writes, []);
  } finally {
    await page.close();
  }
});

// ---- the USB speed switch through the real route -----------------------------------------------------------------------------

const CONNECT = { action: "exec", command: "connect", fileId: "da", sha256: sha256(DA) };

/** A full-speed agent whose USB interface leaves the bus when it accepts the speed switch, and comes back as `0e8d:2001` after `returnAfterMs` (never, when null). */
async function speedPage(sessionId, { serial, returnAfterMs }) {
  const page = { current: undefined, returned: undefined };
  const started = await mtkPage(sessionId, {
    mode: "agent",
    serial,
    usbSpeed: "full",
    onSpeedSwitch: () => {
      const old = started.usb;
      old.keepAgent = true;
      setTimeout(() => {
        started.browser.unplug(old);
        if (returnAfterMs === null) return;
        page.returned = fakeUsbMtkDevice({ mtk: started.mtk, serial, productId: 0x2001 });
        setTimeout(() => started.browser.plug(page.returned), returnAfterMs);
      }, 20);
    },
  });
  return Object.assign(started, { speed: page });
}

test("the speed switch through the real route: the interface re-enumerates and the same unit is adopted again, with no click", async () => {
  const page = await speedPage("mtk-route-speed", { serial: "MTK-SN-1", returnAfterMs: 60 });
  try {
    const connected = await page.run(CONNECT);
    assert.equal(connected.snapshot.state, "succeeded", connected.snapshot.error);
    const { transfer } = connected.snapshot.result.details;
    assert.equal(transfer.speedSwitch.state, "switched");
    assert.equal(transfer.usbSpeed, "high");
    assert.equal(transfer.profile, "fast");
    assert.deepEqual(page.mtk.speedSwitches, [0x0e8d2001]);
    assert.equal(page.usb.onBus, false, "the old interface left the bus");
    assert.ok(page.speed.returned.opens >= 1, "the re-enumerated device (0e8d:2001) was opened by the runner");
    assert.equal(page.speed.returned.productId, 0x2001);
    assert.deepEqual(page.mtk.forbidden, []);
    assert.deepEqual(page.mtk.writes, []);
  } finally {
    await page.close();
  }
});

test("when the device does not come back within the bound, it is said plainly and the agent keeps running; the session stays usable once it is chosen again", async () => {
  const before = mtkTimeouts.usbReturn;
  mtkTimeouts.usbReturn = 300;
  const page = await speedPage("mtk-route-speed-gone", { serial: "MTK-SN-2", returnAfterMs: null });
  try {
    const connected = await page.run(CONNECT);
    assert.equal(connected.snapshot.state, "succeeded", connected.snapshot.error);
    assert.equal(connected.snapshot.result.details.transfer.speedSwitch.state, "not-reopened");
    assert.match(connected.snapshot.result.summary, /lost the connection when the device switched USB speed/);
    assert.match(connected.snapshot.result.summary, /Choose the device again/);
    assert.equal(page.mtk.mode, "agent", "the agent is still running on the device");

    // The same unit shows up later; the running agent is used as it is, with no new Connect.
    const returned = fakeUsbMtkDevice({ mtk: page.mtk, serial: "MTK-SN-2", productId: 0x2001 });
    page.browser.plug(returned);
    await sleep(100);
    const { id } = page.manager.startUser({ deviceId: page.info.id, protocol: "mtk", action: "exec", command: "printgpt" });
    const gpt = await finished(page.manager, id);
    assert.equal(gpt.state, "succeeded", gpt.error);
    assert.equal(gpt.result.details.partitions.length, 4);
    assert.deepEqual(page.mtk.forbidden, []);
  } finally {
    mtkTimeouts.usbReturn = before;
    await page.close();
  }
});

test("a device without a serial number cannot be told from another when it returns: the switch is reported, not guessed", async () => {
  const page = await speedPage("mtk-route-speed-noserial", { serial: "", returnAfterMs: 60 });
  try {
    const connected = await page.run(CONNECT);
    assert.equal(connected.snapshot.state, "succeeded", connected.snapshot.error);
    assert.equal(connected.snapshot.result.details.transfer.speedSwitch.state, "not-reopened");
    assert.match(connected.snapshot.result.details.transfer.speedSwitch.detail, /no stable identity/);
    await until(() => page.speed.returned);
    await sleep(150);
    assert.equal(page.speed.returned.opens, 0, "a device that cannot be recognised is not opened");
  } finally {
    await page.close();
  }
});
