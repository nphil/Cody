import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { LATCH_BRIDGE, androidClaimHint, isAndroidBrowser, selectUsbHint } = await jiti.import("./android-hints.ts");
const { UsbInterfaceClaimError } = await jiti.import("./usb-acquisition.ts");

test("Android is detected from client hints first, then the user agent", () => {
  assert.equal(isAndroidBrowser({ userAgentData: { platform: "Android" } }), true);
  assert.equal(isAndroidBrowser({ userAgentData: { platform: "Linux" }, userAgent: "Mozilla/5.0 (Linux; Android 16)" }), false, "client hints win");
  assert.equal(isAndroidBrowser({ userAgent: "Mozilla/5.0 (Linux; Android 16; Pad) Chrome/150" }), true);
  assert.equal(isAndroidBrowser({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/150", platform: "Linux x86_64" }), false);
  assert.equal(isAndroidBrowser(undefined), false);
});

test("hint selection: a refused claim beats a missing serial number; off Android there is none", () => {
  assert.equal(selectUsbHint({ android: false, claimRefused: true, serialNumber: "" }), undefined);
  assert.equal(selectUsbHint({ android: true, claimRefused: true, serialNumber: "" }), "claim-busy");
  assert.equal(selectUsbHint({ android: true, claimRefused: true, serialNumber: "ABC" }), "claim-busy");
  assert.equal(selectUsbHint({ android: true, serialNumber: undefined }), "no-serial");
  assert.equal(selectUsbHint({ android: true, serialNumber: "   " }), "no-serial");
  assert.equal(selectUsbHint({ android: true, serialNumber: "A50285BI" }), undefined);
});

test("a refused claim on Android names the kernel drivers and Latch's Hardware bridge; elsewhere the generic guidance stays", () => {
  const cause = new DOMException("Unable to claim interface.", "NetworkError");
  const android = new UsbInterfaceClaimError({ interfaceNumber: 1, classCode: 0x0a, android: true }, cause);
  assert.match(android.message, /cdc_acm or ftdi_sio/);
  assert.ok(android.message.includes(LATCH_BRIDGE));
  assert.match(android.message, /will not retry/);
  assert.equal(android.message.includes("WinUSB"), false);
  assert.ok(android.message.includes(androidClaimHint()));
  const desktop = new UsbInterfaceClaimError({ interfaceNumber: 1, classCode: 0x0a, android: false }, cause);
  assert.match(desktop.message, /WinUSB/);
  assert.equal(desktop.message.includes(LATCH_BRIDGE), false);
  assert.equal(desktop.name, "NetworkError");
});
