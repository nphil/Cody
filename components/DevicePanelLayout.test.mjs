process.env.TZ = "UTC";
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import puppeteer from "puppeteer-core";
import { createJiti } from "jiti";

/**
 * The Devices panel at the widths it really has (a 300 px panel, a 320 px phone, the 360 px sidebar, 480 px, a 600 px tablet and a 1000 px
 * desktop, where the panel is two columns): the server-rendered markup of
 * the activity and the files (a named partial backup the server holds, in the mode where its files are checkboxes, the
 * question before two backups are combined, and a 56-partition list to choose from), laid out by a real browser with the
 * app's own stylesheet. Nothing may scroll sideways and every control must be a full-size target, with every disclosure
 * open. Skipped where there is no Chromium.
 */

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { NeedsYou, LiveJobs } = await jiti.import("./devices/ActivityFeed.tsx");
const { HistoryJobRow } = await jiti.import("./devices/JobCard.tsx");
const { ArtifactPanel } = await jiti.import("./devices/ArtifactPanel.tsx");
const { SetCard, CombineConfirm } = await jiti.import("./devices/ArtifactSetCard.tsx");
const { WriteSheet, EraseSheet, RestoreSheet } = await jiti.import("./devices/DownloadModeSheets.tsx");
const { DOWNLOAD_SPECS } = await jiti.import("./devices/download-spec.ts");
const { DeviceCard } = await jiti.import("./devices/DeviceCard.tsx");
const { DevicesSection } = await jiti.import("./devices/DevicesSection.tsx");
const { AddDevice } = await jiti.import("./devices/AddDevice.tsx");
const { Sheet } = await jiti.import("./devices/PanelSheet.tsx");
const { groupActivity, activityView } = await jiti.import("../lib/devices/activity-groups.ts");
const { groupArtifactSets } = await jiti.import("../lib/devices/artifact-sets.ts");
const { CatchOption } = await jiti.import("./devices/CatchOption.tsx");
const { WirelessDeviceCard, WirelessPairSheet, RemoveConfirm, ForgetGuide } = await jiti.import("./devices/WirelessCard.tsx");
const { WirelessRootRequests } = await jiti.import("./devices/WirelessRootRequests.tsx");
const { WirelessShellOutput, WirelessShellReview } = await jiti.import("./devices/WirelessShell.tsx");
const { states: wirelessStates, rootRequests: wirelessRootRequests, shellResult } = await import("./devices/wireless-fixtures.mjs");

const MB = 1024 * 1024;
const NOW = Date.UTC(2026, 9, 6, 12, 0, 0);
let counter = 0;
function operation(over = {}) {
  counter += 1;
  const { request, ...rest } = over;
  const createdAt = over.createdAt ?? NOW - 400_000 + counter * 1_000;
  return { id: `op-${counter}`, sessionId: "s", origin: "agent", state: "succeeded", createdAt, updatedAt: createdAt + 800, output: [], events: [], result: { summary: "ok" }, request: { protocol: "edl", action: "dump", deviceId: "usb-1", target: `partition_with_a_rather_long_name_${counter}`, ...request }, ...rest };
}
const dumped = (index) => operation({ request: { target: `vendor_boot_${index}` }, progress: { phase: "read", completed: 8 * MB, total: 8 * MB, at: NOW } });
const context = { manager: { cancel() {} }, now: NOW, locale: "en", showDevice: true, deviceLabel: () => "Lenovo QUSB__BULK (a long device name)", connected: () => true, planFor: () => undefined, filesOf: () => ({ setId: "set:x", count: 58, bytes: 3.5 * 1024 * MB }), openDetails() {}, showFiles() {}, acknowledge() {} };

const MANAGER = { trustLevel: () => "remembered", subscribeTrust: () => () => {}, snapshots: () => [], subscribe: () => () => {}, status() { return undefined; }, startUser() {} };
const usbDevice = (over = {}) => ({ id: "usb-1", kind: "usb", label: "Lenovo Smart Display (a long device name)", vendorId: 0x17ef, productId: 0x7435, serialNumber: "UNIT1", open: false, protocolCandidates: [{ protocol: "adb", interfaceNumber: 0, alternateSetting: 0 }, { protocol: "fastboot", interfaceNumber: 1, alternateSetting: 0 }], ...over });
const downloadDevice = (protocol) => usbDevice({ id: `usb-${protocol}`, label: `Download-mode device (${protocol})`, protocolCandidates: [{ protocol, interfaceNumber: 0, alternateSetting: 0 }] });
const partitions = (protocol) => ({ id: `gpt-${protocol}`, state: "succeeded", request: { protocol, action: "exec", command: "printgpt", deviceId: `usb-${protocol}` }, result: { summary: "ok", details: { partitions: [{ index: 1, name: "boot_a", bytes: 64 * MB }, { index: 2, name: "persist", bytes: 32 * MB }, { index: 3, name: "boot0", bytes: MB }, ...Array.from({ length: 56 }, (_, index) => ({ index: index + 4, name: `partition_with_a_rather_long_name_${index}`, bytes: (index + 1) * 8 * MB }))] } } });
const connectedOps = (protocol) => [{ id: `c-${protocol}`, state: "succeeded", request: { protocol, action: "exec", command: "connect", deviceId: `usb-${protocol}` }, result: { summary: "ok" } }, partitions(protocol)];

/** A sheet open over the panel, in the box a real one fills (the panel), so what is inside is laid out as it will be. */
const inSheet = (key, title, child) => React.createElement("div", { key, style: { position: "relative", height: 560, overflow: "hidden", border: "1px solid var(--border)" } }, React.createElement(Sheet, { title, onClose() {} }, child));

/** Adding a device, the way it reads now: the one Add card and its sheet (USB, serial, Bluetooth and Wi-Fi tiles, the catch row, the Bluetooth details), with and without everything the browser can do, and the catch in each state. */
function addMarkup() {
  const idle = { phase: "idle", targetId: null, expiresAt: null, catches: 0, last: null, ended: null };
  const armed = { ...idle, phase: "armed", targetId: "mtk", expiresAt: Date.now() + 171_000 };
  const failed = { ...armed, phase: "idle", expiresAt: null, catches: 1, last: { targetId: "mtk", at: NOW, dispatchMs: 4, vendorId: 0x0e8d, productId: 0x2000, error: "Device operations are not ready on this page yet." } };
  const states = [idle, armed, failed, { ...idle, ended: "expired" }];
  const full = { secureContext: true, serial: true, usb: true, bluetooth: true, serialViaUsb: false, platform: "Linux" };
  const phone = { secureContext: true, serial: false, usb: true, bluetooth: false, serialViaUsb: true, platform: "Android" };
  const insecure = { secureContext: false, serial: false, usb: false, bluetooth: false, serialViaUsb: false, platform: "Linux" };
  const catching = (state) => ({ state, onArm() {}, onCancel() {}, onGrant: async () => {} });
  return renderToStaticMarkup(React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 14 } },
    ...[full, phone, insecure].map((capabilities, index) => React.createElement(AddDevice, { key: `a${index}`, capabilities, connect: async () => {}, onWifi() {}, catching: catching(idle) })),
    ...states.flatMap((state, index) => [
      React.createElement(AddDevice, { key: `c${index}`, capabilities: phone, connect: async () => {}, catching: catching(state) }),
      React.createElement(CatchOption, { key: `o${index}`, catching: catching(state), label: "Catch the next power-on", defaultOpen: index === 0 }),
    ]),
    React.createElement(DevicesSection, { key: "empty", sessionId: "s", capabilities: full, devices: [], activity: {}, manager: MANAGER, byDevice: new Map(), connect: async () => {}, disconnect: async () => {}, catching: catching(idle), wireless: wirelessStates.unpaired, selectedInputId: null, input: undefined, onChooseFile() {} }),
  ));
}

/** The devices themselves: a USB device with its tabs, a download-mode device of each protocol connected with a long partition list, the paired Wi-Fi tablet in every state, and the sheets they open. */
function devicesMarkup() {
  const input = { id: "in-1", name: "prog_emmc_firehose_8953_ddr_with_a_long_name.mbn", size: 1_258_291, mime: "x", sha256: "ee".repeat(32), kind: "input", source: "picker", createdAt: NOW };
  const noop = () => {};
  const cards = ["edl", "mtk", "rockchip"].map((protocol) => React.createElement(DeviceCard, { key: protocol, sessionId: "s", manager: MANAGER, device: downloadDevice(protocol), activity: undefined, operations: connectedOps(protocol), selectedInputId: input.id, input, onChooseFile: noop, onDisconnect: noop, defaultOpen: true }));
  const sheets = [
    inSheet("w", "Write to a_long_partition_name", React.createElement(WriteSheet, { spec: DOWNLOAD_SPECS.rockchip, name: "uboot", partitions: [{ name: "uboot", bytes: 8 * MB }], input: { ...input, size: 100 }, busy: false, onChooseFile: noop, onStart: noop, onClose: noop })),
    inSheet("e", "Erase", React.createElement(EraseSheet, { spec: DOWNLOAD_SPECS.mtk, name: "nvram", busy: false, onStart: noop, onClose: noop })),
    inSheet("r", "Restore a backup", React.createElement(RestoreSheet, { spec: DOWNLOAD_SPECS.edl, sets: [], input: undefined, busy: false, onChooseFile: noop, onStart: noop, onClose: noop })),
    inSheet("p", "Pair", React.createElement(WirelessPairSheet, { wireless: wirelessStates.unpaired, onClose: noop })),
  ];
  const tablets = ["connected", "offline", "disconnected", "needsPairing", "connecting", "stale"].map((name) => React.createElement(WirelessDeviceCard, { key: name, wireless: wirelessStates[name], onRemoved: noop }));
  return renderToStaticMarkup(React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 14 } },
    React.createElement(DeviceCard, { key: "usb", sessionId: "s", manager: MANAGER, device: usbDevice(), activity: undefined, operations: [], selectedInputId: null, input: undefined, onChooseFile: noop, onDisconnect: noop, defaultOpen: true }),
    ...cards, ...tablets, ...sheets,
  ));
}

function markup() {
  const finished = Array.from({ length: 58 }, (_, index) => dumped(index));
  const broken = [...finished.slice(0, 20), operation({ request: { target: "vendor_b" }, state: "failed", error: "The device stopped answering: a read timed out after ten seconds, so nothing was saved from this partition.", result: undefined })];
  const pinned = activityView([{ deviceId: "usb-1", entries: groupActivity([...broken, operation({ state: "awaiting-trust", result: undefined })], { now: NOW }) }], { now: NOW, acknowledged: new Set() }).needsYou;
  const running = [dumped(100), dumped(101), { ...operation({ request: { target: "system_a" }, state: "running", result: undefined, createdAt: NOW - 20_000, updatedAt: NOW }), progress: { phase: "read", completed: 40 * MB, total: 800 * MB, at: NOW, message: "Reading" }, events: [] }];
  const live = activityView([{ deviceId: "usb-1", entries: groupActivity(running, { now: NOW }) }], { now: NOW, acknowledged: new Set() }).live;
  const job = groupActivity(finished, { now: NOW + 60_000 }).find((entry) => entry.kind === "job");
  const artifacts = [
    ...finished.map((op, index) => ({ id: `file-${index}`, name: `edl-3989044886-vendor_boot_${index}.bin`, size: 8 * MB, mime: "x", sha256: "ab".repeat(32), kind: "output", source: "device", createdAt: NOW + index, provenance: { operationId: op.id, deviceId: "usb-1", protocol: "edl", action: "dump", target: `vendor_boot_${index}`, label: "Lenovo QUSB__BULK (a long device name)" } })),
    { id: "in-1", name: "prog_emmc_firehose_8953_ddr_with_a_long_name.mbn", size: 1_258_291, mime: "x", sha256: "ee".repeat(32), kind: "input", source: "picker", createdAt: NOW },
  ];
  const set = groupArtifactSets(artifacts)[0];
  const names = finished.map((op, index) => `vendor_boot_${index}`);
  const saved = artifacts.map((artifact) => (artifact.kind === "input" ? artifact : {
    ...artifact,
    provenance: { ...artifact.provenance, set: "tablet-2026-10-07-before-the-update", scope: { chosen: names.slice(0, 5), all: names } },
    server: { saveId: "s", archive: "/srv/cody-device-artifacts/Lenovo-QUSB__BULK-a-long-device-name-tablet-2026-10-07-before-the-update.zip", entry: "tablet/vendor_boot_0.bin", archiveBytes: 610 * MB, originalBytes: 3.8 * 1024 * MB, savedAt: NOW, verified: true },
  }));
  return renderToStaticMarkup(React.createElement("div", null,
    React.createElement(NeedsYou, { items: pinned, ctx: context }),
    React.createElement(LiveJobs, { jobs: live, ctx: context }),
    React.createElement(HistoryJobRow, { job, ctx: { ...context, now: NOW + 60_000 }, defaultOpen: true }),
    React.createElement(ArtifactPanel, {
      sessionId: "s", library: { artifacts, sets: groupArtifactSets(artifacts), inputs: artifacts.filter((a) => a.kind === "input"), transfers: [], error: null },
      selectedInputId: null, onSelectInput() {}, deviceLabel: () => "L", verifiedBy: () => true, busySetIds: new Set(), onDetails() {}, reveal: { setId: set.id, token: 1 }, acknowledged: new Set(), acknowledge() {},
    }),
    React.createElement(SetCard, {
      sessionId: "s", set: groupArtifactSets(saved)[0], older: set, artifacts: saved, transfers: [], deviceName: "L", busy: false, selectedInputId: null, onSelectInput() {}, onDetails() {}, verifiedBy: () => true,
      acknowledged: new Set(), acknowledge() {}, locale: "en", defaultSelecting: true, defaultSelected: saved.slice(0, 3).map((artifact) => artifact.id),
    }),
    React.createElement(CombineConfirm, { files: 3, older: set, olderTitle: "L · Backup set", locale: "en", locked: false, onConfirm() {}, onKeep() {} }),
    // Wireless ADB: the removal steps and the commands waiting for a root approval (the tablet's own card is in `devicesMarkup`).
    React.createElement(RemoveConfirm, { locked: false, onKeep() {}, onRemove() {} }),
    React.createElement(ForgetGuide, { name: "Cody on a rather long server name", onDone() {} }),
    React.createElement(WirelessRootRequests, { requests: wirelessRootRequests, busy: false, onAnswer() {} }),
    React.createElement(WirelessShellReview, { command: wirelessRootRequests[0].command, locked: false, onBack() {}, onRun() {} }),
    React.createElement(WirelessShellOutput, { result: shellResult }),
  ));
}

test("at 300, 320, 360, 480, 600 and 1000 px nothing scrolls sideways, nothing sticks out of the panel, and every control is a full-size target", { timeout: 120_000 }, async (t) => {
  const executablePath = process.env.CODY_CHROMIUM_BIN || (process.platform === "linux" ? "/usr/bin/chromium" : undefined);
  if (!executablePath || !existsSync(executablePath)) {
    t.skip("requires Chromium: set CODY_CHROMIUM_BIN or install /usr/bin/chromium");
    return;
  }
  const stylesheet = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  const body = markup() + addMarkup() + devicesMarkup();
  const browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"] });
  try {
    for (const width of [300, 320, 360, 480, 600, 1000]) {
      const page = await browser.newPage();
      await page.setViewport({ width: width + 16, height: 900 });
      const screen = `<!doctype html><html class="dark"><head><meta charset="utf-8"><style>${stylesheet}\n*{animation:none!important;transition:none!important}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}</style></head><body style="margin:0;background:var(--bg);color:var(--text);font:13px system-ui,sans-serif"><div id="panel" class="device-panel" style="box-sizing:border-box;width:${width}px;padding:12px;display:flex;flex-direction:column;gap:14px">${body}</div></body></html>`;
      await page.setContent(screen, { waitUntil: "domcontentloaded" });
      await page.evaluate(() => document.querySelectorAll("details").forEach((element) => { element.open = true; }));
      const report = await page.evaluate(() => {
        const panel = document.getElementById("panel");
        const edge = panel.getBoundingClientRect().right + 0.5;
        const sticking = [];
        const small = [];
        for (const element of panel.querySelectorAll("*")) {
          const box = element.getBoundingClientRect();
          if (box.width === 0 && box.height === 0) continue;
          // The tab strip is a row that scrolls sideways on purpose: only the strip itself must fit.
          if (element.closest("[popover]") || element.closest(".sr-only") || element.closest(".dv-tabs") && !element.matches(".dv-tabs")) continue;
          if (box.right > edge) sticking.push(`${element.tagName.toLowerCase()}.${String(element.className).slice(0, 30)} ends ${Math.round(box.right - edge)}px past the panel (${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40)})`);
          if (element.matches("button, summary, input:not([type=hidden]):not([hidden])") && box.height < 43.5) small.push(`${element.tagName.toLowerCase()} "${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 30)}" is ${Math.round(box.height)}px tall`);
        }
        return { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, sticking: sticking.slice(0, 5), small: small.slice(0, 5) };
      });
      assert.ok(report.scrollWidth <= report.innerWidth, `${width}px: the page scrolls sideways (${report.scrollWidth} > ${report.innerWidth})`);
      assert.deepEqual(report.sticking, [], `${width}px: something sticks out of the panel`);
      assert.deepEqual(report.small, [], `${width}px: a control is smaller than 44px`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test("the panel is one column below 720 px and two from 720 px: the devices on the left, backups and history on the right", { timeout: 60_000 }, async (t) => {
  const executablePath = process.env.CODY_CHROMIUM_BIN || (process.platform === "linux" ? "/usr/bin/chromium" : undefined);
  if (!executablePath || !existsSync(executablePath)) {
    t.skip("requires Chromium: set CODY_CHROMIUM_BIN or install /usr/bin/chromium");
    return;
  }
  const stylesheet = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  const browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"] });
  try {
    const sides = {};
    for (const width of [600, 719, 720, 1000]) {
      const page = await browser.newPage();
      await page.setViewport({ width, height: 700 });
      await page.setContent(`<!doctype html><html class="dark"><head><style>${stylesheet}</style></head><body style="margin:0"><div class="device-panel" style="width:${width}px"><div class="dv-cols"><div class="dv-col" id="a"><p>devices</p></div><div class="dv-col" id="b"><p>backups</p></div></div></div></body></html>`, { waitUntil: "domcontentloaded" });
      sides[width] = await page.evaluate(() => {
        const a = document.getElementById("a").getBoundingClientRect();
        const b = document.getElementById("b").getBoundingClientRect();
        return { sideBySide: b.left >= a.right - 0.5 && Math.abs(a.top - b.top) < 1, leftFirst: a.left < b.left || a.top < b.top };
      });
      await page.close();
    }
    assert.deepEqual([600, 719].map((width) => sides[width].sideBySide), [false, false]);
    assert.deepEqual([720, 1000].map((width) => sides[width].sideBySide), [true, true]);
    assert.ok(Object.values(sides).every((side) => side.leftFirst), "the devices always come first");
  } finally {
    await browser.close();
  }
});
