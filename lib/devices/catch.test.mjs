import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fakeBrowser, fakeUsbAdbDevice } from "./usb-adb.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { CATCH_DEFAULT_MS, CATCH_MAX_MS, CATCH_TARGETS, CatchController, catchTarget, matchesCatchTarget } = await jiti.import("./catch.ts");
const { DeviceBridgeConnection, forgetDevice } = await jiti.import("./client.ts");
const { createPageOperationDelegate } = await jiti.import("./operations.ts");

const BROM = { vendorId: 0x0e8d, productId: 0x0003 };
const PRELOADER = { vendorId: 0x0e8d, productId: 0x2000 };
const ADB_PHONE = { vendorId: 0x18d1, productId: 0x4ee7 };

/** A clock and timer set the test moves by hand, and a USB event source that records its listeners. */
function harness() {
  let wall = 1_000_000, mono = 5;
  const timers = new Map();
  let nextTimer = 1;
  const listeners = new Set();
  const started = [];
  const controller = new CatchController({
    usb: { addEventListener: (_type, listener) => listeners.add(listener), removeEventListener: (_type, listener) => listeners.delete(listener) },
    now: () => wall,
    tick: () => mono,
    setTimer: (callback, ms) => { const id = nextTimer++; timers.set(id, { callback, at: wall + ms }); return id; },
    clearTimer: (id) => timers.delete(id),
    start: (device, target, arrival) => { started.push({ device, target, arrival }); mono += 7; },
  });
  return {
    controller, listeners, started, timers,
    advance(ms) {
      wall += ms; mono += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= wall) { timers.delete(id); timer.callback(); }
    },
    connect(device) { for (const listener of [...listeners]) listener({ device }); },
  };
}

test("the MediaTek target catches BootROM and Preloader, and nothing else", () => {
  const mtk = catchTarget("mtk");
  assert.equal(mtk.protocol, "mtk");
  assert.deepEqual(mtk.options, { catch: true });
  assert.ok(matchesCatchTarget(BROM, mtk) && matchesCatchTarget(PRELOADER, mtk));
  assert.ok(!matchesCatchTarget(ADB_PHONE, mtk));
  assert.ok(!matchesCatchTarget({ vendorId: 0x0e8d, productId: 0x201c }, mtk), "MediaTek's ADB mode is not a catch");
  assert.deepEqual(Object.keys(CATCH_TARGETS), ["mtk"]);
  assert.throws(() => catchTarget("nope"), /Unknown catch target/);
});

test("nothing listens until it is armed; arming listens, expiry and cancel stop listening", () => {
  const h = harness();
  assert.equal(h.listeners.size, 0);
  h.connect(BROM);
  assert.equal(h.started.length, 0, "a connect before arming starts nothing");

  const armed = h.controller.arm("mtk");
  assert.equal(armed.phase, "armed");
  assert.equal(armed.expiresAt, 1_000_000 + CATCH_DEFAULT_MS);
  assert.equal(h.listeners.size, 1);

  h.advance(CATCH_DEFAULT_MS - 1);
  assert.equal(h.controller.armed, true, "still open one millisecond before the end");
  h.advance(1);
  assert.equal(h.controller.getState().phase, "idle");
  assert.equal(h.controller.getState().ended, "expired");
  assert.equal(h.listeners.size, 0);
  h.connect(BROM);
  assert.equal(h.started.length, 0, "a device after expiry is left alone");

  h.controller.arm("mtk", 5_000);
  h.controller.cancel();
  assert.equal(h.controller.getState().ended, "cancelled");
  assert.equal(h.listeners.size, 0);
  assert.equal(h.timers.size, 0, "cancel clears the expiry timer");
  h.connect(PRELOADER);
  assert.equal(h.started.length, 0);
});

test("arming again restarts the window and never doubles the listener", () => {
  const h = harness();
  h.controller.arm("mtk", 10_000);
  h.advance(9_000);
  h.controller.arm("mtk", 10_000);
  assert.equal(h.listeners.size, 1);
  assert.equal(h.timers.size, 1);
  h.advance(5_000);
  assert.equal(h.controller.armed, true, "the first window's timer was replaced");
});

test("window bounds: at least a second, at most ten minutes", () => {
  const h = harness();
  assert.throws(() => h.controller.arm("mtk", 500), /1 s to 10 min/);
  assert.throws(() => h.controller.arm("mtk", CATCH_MAX_MS + 1), /1 s to 10 min/);
  assert.throws(() => h.controller.arm("mtk", Number.NaN), /1 s to 10 min/);
  assert.equal(h.controller.armed, false);
});

test("a matching connect starts the detect inside the event, records the dispatch time, and the window stays open", () => {
  const h = harness();
  h.controller.arm("mtk");
  h.connect(ADB_PHONE);
  assert.equal(h.started.length, 0, "a device that is not the target is ignored while armed");
  h.connect(BROM);
  assert.equal(h.started.length, 1);
  assert.equal(h.started[0].device, BROM);
  assert.equal(h.started[0].target.id, "mtk");
  const state = h.controller.getState();
  assert.equal(state.catches, 1);
  assert.deepEqual({ ids: [state.last.vendorId, state.last.productId], ms: state.last.dispatchMs, error: state.last.error }, { ids: [0x0e8d, 0x0003], ms: 7, error: undefined });
  assert.equal(state.phase, "armed", "BootROM then Preloader can both show up in one window");
  h.advance(1_000);
  h.connect(PRELOADER);
  assert.equal(h.started.length, 2);
  assert.equal(h.controller.getState().catches, 2);
});

test("the same event raised twice within a moment is one catch; a later one is another", () => {
  const h = harness();
  h.controller.arm("mtk");
  h.connect(BROM);
  h.advance(50);
  h.connect(BROM);
  assert.equal(h.started.length, 1);
  h.advance(300);
  h.connect(BROM);
  assert.equal(h.started.length, 2);
});

test("a start that throws is recorded on the card and does not stop the window", () => {
  const h = harness();
  const failing = new CatchController({
    usb: { addEventListener: (_t, l) => h.listeners.add(l), removeEventListener: (_t, l) => h.listeners.delete(l) },
    now: () => 1, tick: () => 1, setTimer: () => 1, clearTimer: () => {},
    start: () => { throw new Error("Device operations are not ready on this page yet."); },
  });
  failing.arm("mtk");
  h.connect(BROM);
  assert.match(failing.getState().last.error, /not ready/);
  assert.equal(failing.armed, true);
});

test("a device the person grants while armed counts as an arrival, because Chrome raises no connect for it", () => {
  const h = harness();
  h.controller.arm("mtk");
  assert.equal(h.controller.arrived(BROM), true);
  assert.equal(h.started.length, 1);
  h.controller.cancel();
  assert.equal(h.controller.arrived(BROM), false);
});

test("subscribers hear every state change and can leave", () => {
  const h = harness();
  const seen = [];
  const off = h.controller.subscribe(() => seen.push(h.controller.getState().phase));
  h.controller.arm("mtk");
  h.connect(BROM);
  h.controller.cancel();
  off();
  h.controller.arm("mtk");
  assert.deepEqual(seen, ["armed", "armed", "idle"]);
});

// The real page bridge: DeviceBridgeConnection + operation manager, with only the browser and the protocol faked. ----

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) {
    const value = check();
    if (value) return value;
  }
  assert.fail("Expected state was not reached");
}

/** A BootROM-like device: no serial number, one bulk pair. Writes are time-stamped to measure the first transfer. */
function bromDevice({ vendorId = 0x0e8d, productId = 0x0003 } = {}) {
  const writes = [];
  const adbd = { transport: {
    async read(_length, _timeout, signal) { await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })); },
    async write(bytes) { writes.push({ at: performance.now(), bytes: [...bytes] }); },
    close() {},
  } };
  const device = fakeUsbAdbDevice({ adbd, serial: "", vendorId, productId });
  device.productName = "MT65xx Preloader";
  return { device, writes };
}

async function catchPage(sessionId) {
  const browser = fakeBrowser();
  const runs = [];
  const handshake = [0xa0, 0x0a, 0x50, 0x05];
  const mtk = {
    protocol: "mtk",
    actions: ["detect"],
    async run(request, context) {
      runs.push(request);
      await context.transport.write(Uint8Array.from(handshake), context.signal);
      return { summary: "handshake sent" };
    },
  };
  const artifacts = { async getInput() { return new Blob([]); }, async save() { return "x"; } };
  const priorSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  const connection = new DeviceBridgeConnection(sessionId);
  connection.setOperationDelegate(createPageOperationDelegate(sessionId, connection, artifacts, [mtk]));
  const infos = [];
  return {
    browser, connection, runs, handshake, infos,
    async close() {
      connection.cancelCatch();
      for (const info of connection.getSnapshot().devices) await forgetDevice(info.id);
      connection.destroy();
      browser.restore();
      if (priorSocket) Object.defineProperty(globalThis, "WebSocket", priorSocket);
    },
  };
}

test("armed: a BootROM that appears gets its handshake as the first bulk write within 100 ms of the event, as a normal user detect job", async () => {
  const page = await catchPage("catch-timing");
  const { device, writes } = bromDevice();
  try {
    page.connection.armCatch("mtk");
    assert.equal(page.connection.getSnapshot().catchState.phase, "armed");
    assert.equal(page.connection.isIdle(), false, "an armed window keeps the connection alive");
    const eventAt = performance.now();
    page.browser.plug(device);
    const operation = await until(() => page.connection.operationManager.snapshots().find((snapshot) => snapshot.state === "succeeded"));
    assert.equal(operation.origin, "user");
    assert.equal(operation.request.protocol, "mtk");
    assert.equal(operation.request.action, "detect");
    assert.deepEqual(operation.request.options, { catch: true });
    assert.equal(operation.request.interfaceNumber, undefined, "the protocol borrows the one data interface itself");
    assert.deepEqual(writes.map((write) => write.bytes), [page.handshake]);
    assert.ok(writes[0].at - eventAt < 100, `first bulk write ${Math.round(writes[0].at - eventAt)} ms after the event`);
    const state = page.connection.getSnapshot().catchState;
    assert.equal(state.catches, 1);
    assert.ok(state.last.dispatchMs < 50, `start took ${state.last.dispatchMs} ms`);
    assert.equal(page.connection.getSnapshot().devices.length, 1, "the device is a card: BootROM has no serial and still gets one");
  } finally {
    await page.close();
  }
});

test("a device that is not a catch target, or a connect before arming or after cancel, starts nothing", async () => {
  const page = await catchPage("catch-quiet");
  const phone = bromDevice({ vendorId: 0x18d1, productId: 0x4ee7 });
  const early = bromDevice();
  const late = bromDevice({ productId: 0x2000 });
  try {
    page.browser.plug(early.device);
    page.connection.armCatch("mtk");
    page.browser.plug(phone.device);
    page.connection.cancelCatch();
    page.browser.plug(late.device);
    await sleep(80);
    assert.equal(page.connection.operationManager.snapshots().length, 0);
    assert.equal(page.runs.length, 0);
    assert.equal(page.connection.getSnapshot().catchState.ended, "cancelled");
  } finally {
    await page.close();
  }
});

test("arming authorizes the detect only: the operation is a user detect, so it never reaches the write gates", async () => {
  const page = await catchPage("catch-scope");
  const { device } = bromDevice({ productId: 0x2000 });
  try {
    page.connection.armCatch("mtk");
    page.browser.plug(device);
    const operation = await until(() => page.connection.operationManager.snapshots()[0]);
    assert.equal(operation.request.action, "detect");
    assert.equal(page.connection.operationManager.snapshots().length, 1, "one catch starts one operation, not a follow-up");
    await until(() => page.connection.operationManager.snapshots().every((snapshot) => snapshot.state === "succeeded"));
    assert.equal(page.runs.every((request) => request.action === "detect"), true);
  } finally {
    await page.close();
  }
});

test("the first-time grant: the chooser is asked for both MediaTek ids, and a device chosen while armed is caught", async () => {
  const page = await catchPage("catch-grant");
  const { device, writes } = bromDevice();
  try {
    let filters;
    navigator.usb.requestDevice = async (options) => { filters = options.filters; return device; };
    page.connection.armCatch("mtk");
    await page.connection.grantCatchDevice("mtk");
    assert.deepEqual(filters, [{ vendorId: 0x0e8d, productId: 0x0003 }, { vendorId: 0x0e8d, productId: 0x2000 }]);
    await until(() => writes.length === 1);
    assert.equal(page.connection.getSnapshot().catchState.catches, 1);
  } finally {
    await page.close();
  }
});

test("granting while not armed only adds the device; nothing is sent", async () => {
  const page = await catchPage("catch-grant-idle");
  const { device, writes } = bromDevice();
  try {
    navigator.usb.requestDevice = async () => device;
    const info = await page.connection.grantCatchDevice("mtk");
    await sleep(60);
    assert.ok(info.id);
    assert.equal(writes.length, 0);
    assert.equal(page.connection.operationManager.snapshots().length, 0);
  } finally {
    await page.close();
  }
});
