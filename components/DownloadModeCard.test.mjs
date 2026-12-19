import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

/**
 * The one download-mode card (Qualcomm EDL, MediaTek, Rockchip): what it shows in each state and every language, when its
 * buttons may be pressed, and the decisions it makes as the pure functions it calls (what a backup asks for, whether an
 * image fits, where the Connect button is). The card is rendered for real (its first state); a sheet is rendered by itself.
 */

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { adviseFlash, planBackup, readTable, connectStage, chainStep, lastBackupSet, lastCheck } = await jiti.import("./devices/download-plan.ts");
const { DOWNLOAD_SPECS, DOWNLOAD_PROTOCOLS, downloadTextKey } = await jiti.import("./devices/download-spec.ts");
const { DownloadModeCard } = await jiti.import("./devices/DownloadModeCard.tsx");
const { WriteSheet, EraseSheet, RestoreSheet, WholeDiskSheet } = await jiti.import("./devices/DownloadModeSheets.tsx");
const { deviceArtifacts } = await jiti.import("../lib/devices/artifacts.ts");
const { setLocale } = await jiti.import("../lib/i18n/index.tsx");
const { FILTER_FROM, ROW_CAP } = await jiti.import("./devices/list-view.ts");

const locales = Object.fromEntries(
  await Promise.all(["en", "ja", "zh-CN"].map(async (name) => [name, JSON.parse(await readFile(new URL(`../lib/i18n/locales/${name}.json`, import.meta.url), "utf8"))])),
);
const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
const BOOT = { name: "boot_a", bytes: 64 * 512 };
const PERSIST = { name: "persist", bytes: 40 * 512 };

const manager = { startUser() { throw new Error("rendering never starts an operation"); } };
const noop = () => {};
const props = (extra = {}) => ({ protocol: "edl", manager, sessionId: "panel-session", deviceId: "device-1", operations: [], input: undefined, onChooseFile: noop, ...extra });
const image = (extra = {}) => ({ id: "file-1", name: "boot.img", size: 32768, mime: "application/octet-stream", sha256: "c".repeat(64), kind: "input", source: "picker", createdAt: 1, ...extra });
const snapshot = (command, details, { action = "exec", protocol = "edl", state = "succeeded" } = {}) => ({ id: `op-${command}-${state}`, state, request: { protocol, action, command }, result: state === "succeeded" ? { summary: "ok", details } : undefined });
const gpt = (count, protocol = "edl") => snapshot("printgpt", { partitions: Array.from({ length: count }, (_, index) => ({ index: index + 1, name: `part${index}`, bytes: (index + 1) * 1024 * 1024 })) }, { protocol });
const card = (extra = {}) => renderToStaticMarkup(React.createElement(DownloadModeCard, props(extra)));
const buttonOf = (html, label) => {
  const match = new RegExp(`<button[^>]*>(?:(?!</button>).)*${escape(label)}`, "s").exec(html);
  assert.ok(match, `no button called ${label}`);
  return /\sdisabled(=|\s|>)/.test(match[0].slice(0, match[0].indexOf(">") + 1));
};
const boxesOf = (markup) => [...markup.matchAll(/<button[^>]*role="checkbox"[^>]*>/g)].map((match) => /aria-checked="true"/.test(match[0]));

test("the write sheet knows when an image may be written: the partition, its size, the pad and the protected and refused names", () => {
  const advise = (name, image, pad = "none", busy = false, partitions = [BOOT, PERSIST]) => adviseFlash(name, partitions, image, pad, busy);
  assert.deepEqual(advise("", 32768), { level: "none", fit: "unknown", canFlash: false });
  assert.deepEqual(advise("boot_a", 32768), { level: "ordinary", fit: "exact", canFlash: true });
  assert.deepEqual(advise("boot_a", 32769, "ff"), { level: "ordinary", fit: "tooBig", canFlash: false }, "too big for the partition, whatever the pad");
  assert.deepEqual(advise("boot_a", 100), { level: "ordinary", fit: "needsPad", canFlash: false }, "smaller needs a choice of what fills the rest");
  assert.equal(advise("boot_a", 100, "zero").canFlash, true);
  assert.equal(advise("boot_a", 100, "ff").canFlash, true);
  assert.deepEqual(advise("persist", 20480), { level: "protected", fit: "exact", canFlash: true }, "protected: allowed, the flasher only logs a note");
  assert.deepEqual(advise("boot0", 32768), { level: "refused", fit: "unknown", canFlash: false });
  assert.equal(advise("rpmb", 32768, "zero").canFlash, false);
  assert.equal(advise("boot_a", undefined).canFlash, false, "no image chosen");
  assert.equal(advise("boot_a", 32768, "none", true).canFlash, false, "another operation is running");
  assert.deepEqual(advise("userdata", 1000, "none", false, []), { level: "ordinary", fit: "unknown", canFlash: true }, "a name typed without a partition table: the flasher decides");
});

test("each protocol classifies by its own list: MediaTek refuses nvram, Rockchip refuses guarded partitions until that exact one is allowed", () => {
  const mtk = (name) => adviseFlash(name, [{ name, bytes: 32768 }], 32768, "none", false, "mtk");
  assert.equal(mtk("nvram").level, "refused");
  assert.equal(mtk("persist").level, "refused");
  assert.equal(mtk("lk_a").level, "protected");
  assert.deepEqual(mtk("system_a"), { level: "ordinary", fit: "exact", canFlash: true });
  const rockchip = (name, allowed = []) => adviseFlash(name, [{ name, bytes: 32768 }], 32768, "none", false, "rockchip", allowed);
  assert.equal(rockchip("uboot").level, "refused");
  assert.equal(rockchip("uboot").canFlash, false);
  assert.equal(rockchip("uboot", ["uboot"]).level, "protected");
  assert.equal(rockchip("uboot", ["misc"]).level, "refused", "allowing one partition allows no other");
  assert.equal(rockchip("security", ["security"]).level, "refused", "identity data has no override");
  assert.equal(rockchip("userdata").level, "ordinary");
});

test("every download-mode protocol has a spec, and what differs between them is data, not a branch in the card", () => {
  assert.deepEqual([...DOWNLOAD_PROTOCOLS].sort(), Object.keys(DOWNLOAD_SPECS).sort());
  for (const protocol of DOWNLOAD_PROTOCOLS) {
    const spec = DOWNLOAD_SPECS[protocol];
    assert.equal(spec.protocol, protocol);
    assert.equal(spec.parseCommand("connect"), "connect");
    assert.throws(() => spec.parseCommand("format-everything"));
    for (const name of ["loaderTitle", "untested", "flashIntro", "eraseHint", "restoreIntro", "classRefused", "classProtected"]) {
      for (const locale of Object.keys(locales)) assert.equal(typeof locales[locale][downloadTextKey(spec, name)], "string", `${protocol}/${name} in ${locale}`);
    }
  }
  assert.equal(DOWNLOAD_SPECS.mtk.secondFile?.option, "preloaderSha256");
  assert.equal(DOWNLOAD_SPECS.edl.secondFile, null);
  assert.equal(DOWNLOAD_SPECS.rockchip.guarded?.option, "allowGuarded");
});

test("Connect is one button for two steps: idle, connecting, reading the partitions, connected; a restart leaves nothing to act on", () => {
  const connect = (state) => snapshot("connect", undefined, { state });
  assert.equal(connectStage([], "edl"), "idle");
  assert.equal(connectStage([connect("running")], "edl"), "connecting");
  assert.equal(connectStage([connect("succeeded"), snapshot("printgpt", undefined, { state: "running" })], "edl"), "reading");
  assert.equal(connectStage([connect("succeeded"), gpt(2)], "edl"), "connected");
  assert.equal(connectStage([connect("succeeded"), gpt(2), snapshot("reset", {})], "edl"), "idle", "the table of a device that left download mode is a table of nothing");
  assert.equal(connectStage([connect("failed")], "edl"), "idle");
  assert.equal(connectStage([gpt(2, "mtk")], "edl"), "idle", "another protocol's table is not this one's");
  assert.equal(readTable([gpt(5)], "edl").count, 5);
  assert.equal(readTable([snapshot("printgpt", { partitions: [BOOT], partitionCount: 9 })], "edl").count, 9, "a long table says its real length");
});

test("after Connect succeeds the partition table is read; a connect that failed or was cancelled stops there", () => {
  const connect = (state) => ({ ...snapshot("connect", undefined, { state }), id: "c1" });
  assert.equal(chainStep(null, [connect("succeeded")]), "none", "a connect nobody started from this button");
  assert.equal(chainStep("c1", []), "wait", "not in the list yet");
  assert.equal(chainStep("c1", [connect("running")]), "wait");
  assert.equal(chainStep("c1", [connect("awaiting-trust")]), "wait");
  assert.equal(chainStep("c1", [connect("succeeded")]), "read");
  assert.equal(chainStep("c1", [connect("failed")]), "stop");
  assert.equal(chainStep("c1", [connect("cancelled")]), "stop");
});

test("what the backup asks for: everything sends no partition list, only a subset names its partitions, in the order the table lists them", () => {
  const table = ["gpt-a", "boot_a", "system_a", "userdata"];
  const everything = { action: "exec", command: "backup" };
  assert.deepEqual(planBackup(table, null).request, everything, "untouched: every partition");
  assert.deepEqual(planBackup(table, new Set(table)).request, everything, "everything ticked by hand is the same request");
  assert.equal("options" in planBackup(table, new Set(table)).request, false);
  const some = planBackup(table, new Set(["userdata", "boot_a"]));
  assert.deepEqual(some.request, { action: "exec", command: "backup", options: { partitions: ["boot_a", "userdata"] } }, "table order, not tick order");
  assert.deepEqual([some.kind, some.chosen, some.total], ["some", ["boot_a", "userdata"], 4]);
  const none = planBackup(table, new Set());
  assert.deepEqual([none.kind, none.request], ["none", undefined], "nothing chosen starts nothing");
  assert.equal(planBackup(table, new Set(["not-in-the-table"])).kind, "none");
});

test("the last backup set and the last disk check are read from what the operations said", () => {
  const set = (restorable) => snapshot("backup", { manifest: { sha256: "ab12cd34".padEnd(64, "0") }, partitions: [{}, {}], restorable, notRestorableBecause: ["The key hash was not read.", "Another reason."] });
  assert.deepEqual(lastBackupSet([set(true)], "edl"), { id: "ab12cd34", partitions: 2, restorable: true, reason: "The key hash was not read. Another reason." });
  assert.equal(lastBackupSet([set(true)], "mtk"), undefined);
  const check = (ok) => snapshot("check", { check: { ok, measuredSectors: 100, sectorSize: 512, reasons: ok ? [] : ["The backup table is missing."] } });
  assert.deepEqual(lastCheck([check(true)], "edl"), { ok: true, sectors: 100, bytes: 51200, reason: "" });
  assert.equal(lastCheck([check(false)], "edl").reason, "The backup table is missing.");
});

test("before Connect: the loader row asks for a file, Connect is the one primary button, and no partition list or action bar yet", () => {
  const html = card();
  assert.match(html, /Loader \(programmer\) file/);
  assert.equal(buttonOf(html, "Choose a file"), false);
  assert.equal(buttonOf(html, "Connect"), false);
  assert.doesNotMatch(html, /Partitions ·|Back up all|Restore…/);
  const connecting = card({ operations: [snapshot("connect", undefined, { state: "running" })] });
  assert.match(connecting, /role="status"[^>]*>(?:(?!<\/div>).)*Connecting…/s);
  assert.doesNotMatch(connecting, />Connect</);
  const reading = card({ operations: [snapshot("connect", {}), snapshot("printgpt", undefined, { state: "running" })] });
  assert.match(reading, /Reading the partitions…/);
});

test("the MediaTek card also asks for the preloader; the other protocols do not", () => {
  assert.match(card({ protocol: "mtk" }), /Preloader/);
  assert.doesNotMatch(card({ protocol: "edl" }), /Preloader/);
  assert.doesNotMatch(card({ protocol: "rockchip" }), /Preloader/);
});

test("once connected: the status line, every partition a checkbox with its size, all ticked, and one action bar", () => {
  const markup = card({ operations: [snapshot("connect", {}), gpt(3)], input: image({ name: "loader.mbn" }) });
  assert.match(markup, /Connected · 3 partitions · 6\.0 MiB/);
  assert.deepEqual(boxesOf(markup), [true, true, true]);
  assert.match(markup, /part0<\/span><span class="dv-file__size">1\.0 MiB</);
  assert.match(markup, /3 of 3 selected · 6\.0 MiB/);
  assert.match(markup, />All<\/span>/);
  assert.match(markup, />None<\/span>/);
  assert.equal(buttonOf(markup, "Back up all"), false);
  assert.equal(buttonOf(markup, "Restore…"), false);
  assert.doesNotMatch(markup, /Back up \d+</);
  assert.doesNotMatch(markup, /Find a partition/, "a short table needs no filter box");
  assert.match(markup, /Whole disk image…/, "in the bar's menu");
  assert.match(markup, /Read the partitions again/);
  const busy = card({ operations: [snapshot("connect", {}), gpt(3), { id: "op", state: "running", request: { protocol: "edl", action: "exec", command: "check" } }], input: image() });
  assert.equal(buttonOf(busy, "Back up all"), true, "not while another operation runs");
});

test("each partition has a menu: write an image, erase, back up this one; protected and read-only ones say so", () => {
  const table = snapshot("printgpt", { partitions: [{ index: 1, name: "boot_a", bytes: 4096 }, { index: 2, name: "persist", bytes: 4096 }, { index: 3, name: "boot0", bytes: 4096 }] });
  const markup = card({ operations: [snapshot("connect", {}), table] });
  assert.equal([...markup.matchAll(/Write an image…/g)].length, 3);
  assert.equal([...markup.matchAll(/Back up this one/g)].length, 3);
  assert.match(markup, /Protected/);
  assert.match(markup, /Read only/);
  const rock = card({ protocol: "rockchip", operations: [snapshot("connect", {}, { protocol: "rockchip" }), snapshot("printgpt", { partitions: [{ index: 1, name: "uboot", bytes: 4096 }] }, { protocol: "rockchip" })] });
  assert.match(rock, /Protected/, "a guarded partition can be written once allowed, so it is not marked read only");
  assert.doesNotMatch(rock, /Read only/);
});

test("choosing some partitions names how many on the button; choosing none leaves it disabled", () => {
  const ops = [snapshot("connect", {}), gpt(3)];
  const some = card({ operations: ops, defaultPicked: ["part2", "part0"] });
  assert.deepEqual(boxesOf(some), [true, false, true]);
  assert.match(some, /2 of 3 selected · 4\.0 MiB/);
  assert.equal(buttonOf(some, "Back up 2"), false);
  assert.doesNotMatch(some, />Back up all</);
  const none = card({ operations: ops, defaultPicked: [] });
  assert.deepEqual(boxesOf(none), [false, false, false]);
  assert.match(none, /0 of 3 selected · 0 B/);
  assert.equal(buttonOf(none, "Back up all"), true, "nothing chosen starts nothing");
});

test("a long partition table stays usable: a filter box, a first page and Show all, while All, None and the count are about every partition", () => {
  const many = FILTER_FROM + ROW_CAP + 34;
  const ops = [snapshot("connect", {}), gpt(many)];
  const markup = card({ operations: ops });
  assert.equal(boxesOf(markup).length, ROW_CAP);
  assert.match(markup, new RegExp(`Show all ${many}`));
  assert.match(markup, /<label[^>]*>Find a partition<\/label>/);
  assert.match(markup, new RegExp(`${many} of ${many} selected`), "the count is of the whole table, not the rows on screen");
  const one = card({ operations: ops, defaultPicked: ["part55"] });
  assert.match(one, new RegExp(`1 of ${many} selected`), "a partition off the first page is still ticked");
});

test("a table cut short by the server offers only a full backup, and says why", () => {
  const cut = snapshot("printgpt", { partitions: [BOOT, PERSIST], partitionCount: 130 });
  const markup = card({ operations: [snapshot("connect", {}), cut] });
  assert.match(markup, /The disk has 130 partitions and the last read lists only the first 2/);
  assert.deepEqual(boxesOf(markup), []);
  assert.equal(buttonOf(markup, "Back up all"), false);
});

test("a partition with no name is listed and chosen as partition N, the way the backup's own record names it", () => {
  const table = snapshot("printgpt", { partitions: [{ index: 7, name: "", bytes: 512 }, { index: 8, name: "boot_a", bytes: 1024 }] });
  const markup = card({ operations: [snapshot("connect", {}), table], defaultPicked: ["partition 7"] });
  assert.match(markup, /partition 7<\/span>/);
  assert.deepEqual(boxesOf(markup), [true, false]);
  assert.match(markup, /Back up 1/);
});

test("a set that cannot be restored says why, under the partitions", () => {
  const set = snapshot("backup", { manifest: { sha256: "ab12cd34".padEnd(64, "0") }, partitions: [{}], restorable: false, notRestorableBecause: ["The boot ROM's public-key hash was not read."] });
  const html = card({ operations: [snapshot("connect", {}), gpt(2), set] });
  assert.match(html, /That set cannot be restored by Cody: The boot ROM&#x27;s public-key hash was not read\./);
});

test("the write sheet names the partition, shows how the image fits and what fills the rest, and its button says what it will do", () => {
  const spec = DOWNLOAD_SPECS.edl;
  const sheet = (extra = {}) => renderToStaticMarkup(React.createElement(WriteSheet, { spec, name: "boot_a", partitions: [BOOT, PERSIST], input: undefined, busy: false, onChooseFile: noop, onStart: noop, onClose: noop, ...extra }));
  const none = sheet();
  assert.match(none, /Write to boot_a/);
  assert.match(none, /Choose the image to write/);
  assert.equal(buttonOf(none, "Write boot_a"), true, "no image yet");
  const exact = sheet({ input: image() });
  assert.equal(buttonOf(exact, "Write boot_a"), false);
  assert.match(exact, /exactly the size of boot_a/);
  const small = sheet({ input: image({ size: 100 }) });
  assert.equal(buttonOf(small, "Write boot_a"), true, "a smaller image needs a choice of what fills the rest");
  assert.match(small, /Fill with 0xFF/);
  assert.match(sheet({ input: image({ size: 99999 }) }), /It cannot be written\./);
  const refused = sheet({ name: "boot0", partitions: [{ name: "boot0", bytes: 32768 }], input: image() });
  assert.equal(buttonOf(refused, "Write boot0"), true);
  assert.match(refused, /role="alert"/);
  const rock = renderToStaticMarkup(React.createElement(WriteSheet, { spec: DOWNLOAD_SPECS.rockchip, name: "uboot", partitions: [{ name: "uboot", bytes: 32768 }], input: image(), busy: false, onChooseFile: noop, onStart: noop, onClose: noop }));
  assert.equal(buttonOf(rock, "Write uboot"), true, "a guarded partition waits for its own tick");
  assert.match(rock, /I allow writing uboot/);
});

test("the erase sheet says what an erase does, keeps the button red and last, and refuses what the flasher refuses", () => {
  const erase = (name, spec = DOWNLOAD_SPECS.edl) => renderToStaticMarkup(React.createElement(EraseSheet, { spec, name, busy: false, onStart: noop, onClose: noop }));
  const ordinary = erase("userdata");
  assert.match(ordinary, /saves the partition first/);
  assert.equal(buttonOf(ordinary, "Erase userdata"), false);
  assert.match(ordinary, /dv-btn--danger/);
  assert.equal(buttonOf(erase("rpmb"), "Erase rpmb"), true);
  assert.equal(buttonOf(erase("misc", DOWNLOAD_SPECS.rockchip), "Erase misc"), true, "guarded until allowed");
});

test("the restore sheet needs the loader and a whole backup set from this session, and offers the newest", () => {
  const sessionId = "panel-restore-session";
  const entries = deviceArtifacts.entries(sessionId);
  const manifest = (id, createdAt, sha, scope) => ({ id, name: `edl-1a2b3c4d-set-${sha.slice(0, 8)}.manifest.json`, size: 10, mime: "application/json", sha256: sha, kind: "output", source: "device", createdAt, provenance: scope ? { scope } : undefined });
  const sheet = (sets, input) => renderToStaticMarkup(React.createElement(RestoreSheet, { spec: DOWNLOAD_SPECS.edl, sets, input, busy: false, onChooseFile: noop, onStart: noop, onClose: noop }));
  const none = sheet([], image({ name: "loader.mbn" }));
  assert.match(none, /No backup set in this session/);
  assert.equal(buttonOf(none, "Restore this set"), true);
  const sets = [manifest("new", 2, "22".repeat(32)), manifest("old", 1, "11".repeat(32))];
  const ready = sheet(sets, image({ name: "loader.mbn" }));
  assert.equal(buttonOf(ready, "Restore this set"), false);
  assert.ok(ready.includes(`SHA-256 ${"22".repeat(32)}`), "the first set is the default");
  const noLoader = sheet(sets, undefined);
  assert.equal(buttonOf(noLoader, "Restore this set"), true, "a restore always needs the loader");
  assert.match(noLoader, /A restore always starts from the boot ROM, so choose the loader below\./);
  const partial = sheet([manifest("p", 3, "33".repeat(32), { chosen: ["a"], all: ["a", "b"] })], image());
  assert.equal(buttonOf(partial, "Restore this set"), true, "Cody restores only a whole set");
  assert.match(partial, /holds only some of the disk&#x27;s partitions/);
  entries.clear();
});

test("the whole-disk sheet offers the copy only after a disk check passed", () => {
  const sheet = (check) => renderToStaticMarkup(React.createElement(WholeDiskSheet, { spec: DOWNLOAD_SPECS.edl, check, busy: false, onCheck: noop, onStart: noop, onClose: noop }));
  const unchecked = sheet(undefined);
  assert.match(unchecked, /Run “Check the disk” first/);
  assert.equal(buttonOf(unchecked, "Back up the whole user area"), true);
  assert.equal(buttonOf(unchecked, "Check the disk"), false);
  const passed = sheet({ ok: true, sectors: 100, bytes: 51200, reason: "" });
  assert.equal(buttonOf(passed, "Back up the whole user area"), false);
  assert.match(passed, /The last check passed: 100 sectors \(50\.0 KiB\)/);
  const failed = sheet({ ok: false, sectors: 100, bytes: 51200, reason: "The backup table is missing." });
  assert.equal(buttonOf(failed, "Back up the whole user area"), true);
  assert.match(failed, /not offered: The backup table is missing\./);
});

test("the card and its sheets read in English, Japanese and Chinese with real words: no key left bare, no placeholder unfilled", () => {
  globalThis.document = { documentElement: {} };
  try {
    for (const locale of Object.keys(locales)) {
      setLocale(locale);
      const say = (key, vars = {}) => escape(locales[locale][key].replace(/\{(\w+)\}/g, (_, variable) => String(vars[variable])));
      for (const protocol of DOWNLOAD_PROTOCOLS) {
        const spec = DOWNLOAD_SPECS[protocol];
        const ops = [snapshot("connect", {}, { protocol }), gpt(3, protocol)];
        const views = {
          idle: card({ protocol }),
          connected: card({ protocol, operations: ops, input: image({ name: "loader.mbn" }), defaultPicked: ["part0"] }),
          write: renderToStaticMarkup(React.createElement(WriteSheet, { spec, name: "part0", partitions: [{ name: "part0", bytes: 1024 * 1024 }], input: image({ size: 100 }), busy: false, onChooseFile: noop, onStart: noop, onClose: noop })),
          erase: renderToStaticMarkup(React.createElement(EraseSheet, { spec, name: "part0", busy: false, onStart: noop, onClose: noop })),
          restore: renderToStaticMarkup(React.createElement(RestoreSheet, { spec, sets: [], input: undefined, busy: false, onChooseFile: noop, onStart: noop, onClose: noop })),
          disk: renderToStaticMarkup(React.createElement(WholeDiskSheet, { spec, check: undefined, busy: false, onCheck: noop, onStart: noop, onClose: noop })),
        };
        for (const [name, html] of Object.entries(views)) {
          assert.doesNotMatch(html, /devices\.(edl|mtk|rockchip|dl)\.|devices\.[a-zA-Z]+\./, `${locale}/${protocol}/${name}: a translation key shows`);
          assert.doesNotMatch(html, /\{[a-zA-Z]+\}/, `${locale}/${protocol}/${name}: a placeholder was not filled`);
        }
        assert.ok(views.idle.includes(say("devices.dl.connect")), `${locale}/${protocol}: Connect`);
        assert.ok(views.connected.includes(say("devices.dl.connected", { count: 3, size: "6.0 MiB" })), `${locale}/${protocol}: the connected line`);
        assert.ok(views.connected.includes(say("devices.dl.backupSome", { count: 1 })), `${locale}/${protocol}: the button for some partitions`);
        assert.ok(views.connected.includes(say("devices.files.selectAll")) && views.connected.includes(say("devices.files.selectNone")), `${locale}/${protocol}: All and None`);
        assert.ok(views.write.includes(escape(locales[locale][downloadTextKey(spec, "flashIntro")])), `${locale}/${protocol}: flash intro`);
        assert.ok(views.erase.includes(escape(locales[locale][downloadTextKey(spec, "eraseHint")])), `${locale}/${protocol}: erase hint`);
        assert.ok(views.restore.includes(escape(locales[locale][downloadTextKey(spec, "restoreIntro")])), `${locale}/${protocol}: restore intro`);
        assert.ok(views.write.includes(say("devices.edl.padFf")), `${locale}/${protocol}: pad choice`);
      }
    }
  } finally {
    setLocale("en");
    delete globalThis.document;
  }
});
