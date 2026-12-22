// Settings › Storage promises an amount and then deletes things, so: the button must say exactly what is ticked and the
// request must hold exactly that; nothing that costs something starts ticked; and every state the page can be in
// (never measured, running, finished with something kept, an empty disk) says so in words.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const selection = await jiti.import("./selection.ts");
const { StorageView } = await jiti.import("../panels/StoragePanel.tsx");
const { HOME_CACHES } = await jiti.import("../../../lib/disk/usage-rules.ts");

const GB = 1024 ** 3;
const DAY = 86_400_000;
const item = (path, gb, rule = "cargo-target", days = 20) => ({ path, name: path.replace("/data/home/", ""), rule, bytes: gb * GB, changedMs: Date.now() - days * DAY });
const group = (id, items, extra = {}) => ({ id, items, bytes: items.reduce((sum, entry) => sum + entry.bytes, 0), count: items.length, ...extra });
const GROUPS = [
  group("downloads", [item("/data/home/.cache/uv", 20, "uv"), item("/data/home/.gradle/caches", 5, "gradle")]),
  group("build", [item("/data/home/Marquee/target", 3), item("/data/home/Flow/node_modules", 1, "node-modules")]),
  group("build-recent", [item("/data/home/Cody/.next", 7, "web-build", 0)]),
  group("pictures", [], { bytes: GB, count: 17_578 }),
  group("trash", [], { bytes: 2 * GB, count: 3 }),
];

function overview(changes = {}) {
  return {
    disk: { id: "data", path: "/data", totalBytes: 189 * GB, usedBytes: 173 * GB, availableBytes: 16 * GB, freeFraction: 16 / 189, level: "low" },
    temp: null,
    measuredAt: Date.now() - 2 * 3_600_000,
    complete: true,
    scan: { running: false, volume: null, startedAt: null, entries: 0, scannedBytes: 0 },
    parts: [{ id: "projects", bytes: 70 * GB }, { id: "downloads", bytes: 25 * GB }],
    groups: GROUPS,
    quiet: [{ path: "/data/home/Kestrel/eval", name: "eval", project: "Kestrel", bytes: 18 * GB, changedMs: Date.now() - 81 * DAY }],
    projects: [{ path: "/data/home/Kestrel", name: "Kestrel", bytes: 21 * GB, buildBytes: GB, changedMs: Date.now() - 2 * DAY, folders: [] }],
    run: null,
    cacheDisk: null,
    archive: null,
    buildQuietDays: 14,
    quietDays: 30,
    ...changes,
  };
}
const render = (data, tab = "free") => renderToStaticMarkup(React.createElement(StorageView, { tab, onTab: () => {}, initial: data })).replace(/<!-- -->/g, "");

test("the page starts with everything ticked that comes back by itself, and nothing that costs something", () => {
  assert.equal(selection.totalTicked(GROUPS, {}), 30 * GB);
  assert.deepEqual(selection.freeRequest(GROUPS, {}), {
    paths: ["/data/home/.cache/uv", "/data/home/.gradle/caches", "/data/home/Marquee/target", "/data/home/Flow/node_modules"],
    groups: ["pictures"],
  });
});

test("the amount on the button is what the request holds, whatever is ticked", () => {
  let ticks = selection.toggleItem(GROUPS[0], GROUPS[0].items[0], {});
  assert.equal(selection.groupState(GROUPS[0], ticks), "some");
  ticks = selection.toggleGroup(GROUPS[4], selection.toggleGroup(GROUPS[2], ticks));
  const request = selection.freeRequest(GROUPS, ticks);
  const byPath = new Map(GROUPS.flatMap((entry) => entry.items).map((entry) => [entry.path, entry.bytes]));
  const byGroup = new Map(GROUPS.map((entry) => [entry.id, entry.bytes]));
  const asked = request.paths.reduce((sum, path) => sum + byPath.get(path), 0) + request.groups.reduce((sum, id) => sum + byGroup.get(id), 0);
  assert.equal(selection.totalTicked(GROUPS, ticks), asked);
  assert.deepEqual([request.paths.includes("/data/home/.cache/uv"), request.paths.includes("/data/home/Cody/.next"), request.groups.includes("trash")], [false, true, true]);
  // A group that is partly ticked goes fully on, then fully off.
  ticks = selection.toggleGroup(GROUPS[0], ticks);
  assert.equal(selection.groupState(GROUPS[0], ticks), "all");
  assert.equal(selection.groupState(GROUPS[0], selection.toggleGroup(GROUPS[0], ticks)), "none");
});

test("a choice survives a refreshed list, and a folder that is new in it starts with its group's default", () => {
  const ticks = selection.toggleItem(GROUPS[0], GROUPS[0].items[1], {});
  const refreshed = group("downloads", [...GROUPS[0].items, item("/data/home/.cache/pip", 1, "pip")]);
  assert.deepEqual(refreshed.items.map((entry) => selection.itemTicked(refreshed, entry, ticks)), [true, false, true]);
});

test("a project's button takes the build output beneath it and not that of a project whose name starts the same", () => {
  const groups = [group("build", [item("/data/home/Marquee/target", 3), item("/data/home/Marquee-subs/target", 1)])];
  assert.deepEqual(selection.projectBuildItems({ path: "/data/home/Marquee" }, groups).map((entry) => entry.path), ["/data/home/Marquee/target"]);
});

test("the free up tab says how full the disk is, what can go and what the button will do", () => {
  const html = render(overview());
  assert.match(html, /16 GB free/);
  assert.match(html, /173 GB of 189 GB used/);
  assert.match(html, /Getting full/);
  assert.match(html, /Python packages \(uv\), Gradle/);
  assert.match(html, /Free up 30 GB</);
  assert.match(html, /17578 left over from deleted chats/);
  assert.match(html, /eval<\/span><\/b><span>Kestrel · last changed/);
});

test("while a clean-up runs the button is gone and the bar names what is being cleared", () => {
  const run = { startedAt: 1, finishedAt: null, total: 4, done: 1, plannedBytes: 30 * GB, freedBytes: 12 * GB, current: ".gradle/caches", refused: [], availableBefore: 16 * GB };
  const html = render(overview({ run }));
  assert.match(html, /Clearing Gradle/);
  assert.match(html, /aria-valuenow="40"/);
  assert.match(html, /12 GB of 30 GB/);
  assert.doesNotMatch(html, /Free up 30 GB</);
});

test("a finished clean-up says what it freed, what it kept and why, and that the space comes later when the disk still holds it", () => {
  const run = { startedAt: 1, finishedAt: 2, total: 4, done: 4, plannedBytes: 30 * GB, freedBytes: 25 * GB, current: null, refused: [{ target: "/data/home/.gradle/caches", name: ".gradle/caches", code: "in-use" }], availableBefore: 16 * GB };
  const html = render(overview({ run }));
  assert.match(html, /Freed 25 GB/);
  assert.match(html, /1 thing was left alone/);
  assert.match(html, /is being used by a running program/);
  assert.match(html, /free space grows over the next day or two/);
  const given = render(overview({ run, disk: { ...overview().disk, availableBytes: 40 * GB } }));
  assert.doesNotMatch(given, /free space grows/, "the space is there: nothing to explain");
});

test("a disk nobody measured, one being measured for the first time and a tidy one each say so", () => {
  assert.match(render(overview({ measuredAt: null, groups: [], parts: [] })), /has not been measured yet/);
  assert.match(render(overview({ measuredAt: null, groups: [], parts: [], scan: { running: true, volume: "data", startedAt: 1, entries: 1200, scannedBytes: 0 } })), /Measuring, 1,200 files so far/);
  assert.match(render(overview({ groups: [], quiet: [] })), /This disk is tidy/);
});

test("projects show their size and when somebody last worked in them", () => {
  const html = render(overview(), "projects");
  assert.match(html, /<b title="\/data\/home\/Kestrel">Kestrel<\/b>/);
  assert.match(html, /21 GB/);
});

test("every download the scanner knows has a name in every language", () => {
  for (const locale of ["en", "ja", "zh-CN"]) {
    const strings = JSON.parse(readFileSync(new URL(`../../../lib/i18n/locales/${locale}.json`, import.meta.url), "utf8"));
    assert.deepEqual(HOME_CACHES.map((cache) => cache.id).filter((id) => !strings[`storage.rule.${id}`]), [], `${locale}: caches without a name`);
  }
});
