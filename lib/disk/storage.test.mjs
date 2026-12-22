import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildStorageOverview, scanDue } = await jiti.import("./storage.ts");

const MB = 1024 ** 2;
const DAY = 86_400_000;
const NOW = Date.now();
const OLD = NOW - 40 * DAY;
const RECENT = NOW - DAY;
const context = { home: "/h", agentDir: "/data/agent", tmpDir: "/t" };

/** A folder node: sizes in MB; `changed` is the newest change of its own files. */
function dir(name, mb, changed = OLD, children = []) {
  return { name, bytes: mb * MB, changedMs: changed, ownChangedMs: changed, dir: true, children };
}

/** A cargo build folder as the scanner lists it. */
function target(folder, mb, changed = OLD) {
  return { path: folder, bytes: mb * MB, changedMs: changed, marks: [], parentMarks: ["Cargo.toml"] };
}

function overview({ projects, candidates = [], watched = {}, usedMb = 10_000, ...over }) {
  const home = dir("home", projects.reduce((sum, node) => sum + node.bytes, 0) / MB, RECENT, projects);
  return buildStorageOverview({
    scan: {
      version: 2,
      startedAt: NOW - 60_000,
      finishedAt: NOW,
      complete: true,
      entries: 1,
      scannedBytes: home.bytes,
      roots: [{ path: context.home, label: "home", node: home }],
      candidates,
      watched: Object.fromEntries(Object.entries(watched).map(([folder, value]) => [folder, typeof value === "number" ? { bytes: value * MB, changedMs: OLD } : value])),
    },
    context,
    chatFolders: ["/data/agent/sessions", "/data/agent/blobs"],
    keep: [],
    disk: { id: "data", path: "/data/agent", totalBytes: 20_000 * MB, usedBytes: usedMb * MB, availableBytes: (20_000 - usedMb) * MB, freeFraction: 0.5, level: "ok" },
    temp: null,
    scanState: { running: false, volume: null, startedAt: null, entries: 0, scannedBytes: 0 },
    unavailable: false,
    sweeps: null,
    trash: { count: 0, bytes: 0 },
    run: null,
    cacheSpace: null,
    archive: null,
    now: NOW,
    ...over,
  });
}

const measured = {
  projects: [
    dir("proj", 1000, OLD, [dir("src", 300), dir("target", 600), dir(".git", 100)]),
    dir(".cache", 500, OLD, [dir("uv", 200), dir("jdk", 300)]),
    dir("toolchains", 250),
    dir("go", 150),
    dir("tmp", 70),
    { name: "notes.txt", bytes: 30 * MB, changedMs: OLD, dir: false },
  ],
  candidates: [target("/h/proj/target", 600)],
  watched: { "/h/.cache/uv": 200, "/h/go/pkg/mod": 100, "/data/agent": 400, "/data/agent/sessions": 120, "/data/agent/blobs": 80 },
};

const partsMb = (result) => Object.fromEntries(result.parts.map((part) => [part.id, part.bytes / MB]));

test("the parts name what holds the space and add up to what is used", () => {
  const result = overview({ ...measured, usedMb: 3000 });
  assert.deepEqual(partsMb(result), { projects: 400, downloads: 300, build: 600, programs: 600, chats: 200, cody: 200, other: 700 });
  assert.equal(result.parts.reduce((sum, part) => sum + part.bytes, 0), 3000 * MB);
});

test("parts measured larger than what is now used still add up, with nothing negative", () => {
  const result = overview({ ...measured, usedMb: 1150 });
  assert.equal(result.parts.reduce((sum, part) => sum + part.bytes, 0), 1150 * MB);
  assert.ok(result.parts.every((part) => part.bytes >= 0));
});

test("a cache with a disk of its own is not in the bar or the groups", () => {
  const result = overview({
    ...measured,
    watched: { ...measured.watched, "/h/.cache/uv": { bytes: 200 * MB, changedMs: OLD, mount: true } },
    cacheSpace: { totalBytes: 1000 * MB, usedBytes: 200 * MB, availableBytes: 800 * MB },
  });
  assert.equal(partsMb(result).downloads, 100);
  assert.deepEqual(result.groups.find((group) => group.id === "downloads").items.map((item) => item.path), ["/h/go/pkg/mod"]);
  assert.deepEqual(result.cacheDisk.items.map((item) => item.path), ["/h/.cache/uv"]);
});

test("build output is offered ticked only when its project has been quiet for 14 days", () => {
  const result = overview({
    projects: [dir("old", 100), dir("busy", 100, RECENT)],
    candidates: [target("/h/old/target", 80), target("/h/busy/target", 90)],
    trash: { count: 2, bytes: 5 * MB },
    sweeps: { scanFinishedAt: NOW, pictures: { count: 0, bytes: 0 }, replay: null },
  });
  const items = (id) => result.groups.find((group) => group.id === id)?.items.map((item) => item.name);
  assert.deepEqual(items("build"), ["old/target"]);
  assert.deepEqual(items("build-recent"), ["busy/target"]);
  assert.deepEqual(result.groups.map((group) => group.id), ["build", "build-recent", "trash"], "a group with nothing in it is left out");
});

test("quiet folders are the biggest untouched ones of the person's own, listed once", () => {
  const result = overview({
    projects: [
      dir("a", 420, RECENT, [dir("media", 400), dir("src", 20, RECENT)]),
      dir("b", 500, OLD, [dir("footage", 450)]),
      dir("small", 220, RECENT, [dir("old", 200)]),
      dir("built", 950, OLD, [dir("target", 900)]),
      dir("history", 700, RECENT, [dir(".git", 600)]),
    ],
    candidates: [target("/h/built/target", 900)],
  });
  assert.deepEqual(
    result.quiet.map((folder) => [folder.name, folder.project, folder.bytes / MB]),
    [["b", null, 500], [path.join("a", "media"), "a", 400]],
  );
});

test("a folder that must stay is never listed, nor a folder around it", () => {
  const result = overview({ projects: [dir("e", 900, OLD, [dir("kept", 400), dir("other", 450)])], keep: ["/h/e/kept"] });
  assert.deepEqual(result.quiet.map((folder) => folder.name), ["e/other"]);
});

test("each project shows its size, its build output and its biggest folders", () => {
  const [project] = overview({ projects: measured.projects, candidates: measured.candidates }).projects;
  assert.deepEqual([project.name, project.bytes / MB, project.buildBytes / MB], ["proj", 1000, 600]);
  assert.deepEqual(project.folders.map((folder) => [folder.name, folder.kind]), [["target", "build"], ["src", "own"], [".git", "history"]]);
});

test("before the first scan there is a disk and nothing else", () => {
  const result = overview({ projects: [], scan: null });
  assert.deepEqual([result.measuredAt, result.parts, result.groups, result.quiet, result.projects], [null, [], [], [], []]);
});

test("the daily scan waits for calm, but not for ever", () => {
  const HOUR = 3_600_000;
  assert.equal(scanDue(null, NOW, "memory pressure"), true, "never scanned");
  assert.equal(scanDue(NOW - 19 * HOUR, NOW, null), false);
  assert.equal(scanDue(NOW - 21 * HOUR, NOW, null), true);
  assert.equal(scanDue(NOW - 21 * HOUR, NOW, "memory pressure"), false);
  assert.equal(scanDue(NOW - 49 * HOUR, NOW, "memory pressure"), true);
});
