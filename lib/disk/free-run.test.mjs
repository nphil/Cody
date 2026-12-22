import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { readFreeRun, startFreeRun } = await jiti.import("./free-run.ts");
const { PathMentions } = await jiti.import("./mentions.ts");
const { removeTree } = await jiti.import("./walk.ts");

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cody-free-run-test-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const home = path.join(base, "home");
const context = { home, agentDir: path.join(base, "agent"), tmpDir: path.join(base, "tmp") };
process.env.PI_CODING_AGENT_DIR = context.agentDir;
for (const dir of Object.values(context)) fs.mkdirSync(dir, { recursive: true });

function project(name) {
  fs.mkdirSync(path.join(home, name, "target"), { recursive: true });
  fs.writeFileSync(path.join(home, name, "Cargo.toml"), "");
  return path.join(home, name, "target");
}

test("one refusal does not stop the run, and only one run goes at a time", async () => {
  const [first, used, last] = ["a", "b", "c"].map(project);
  const mentions = new PathMentions([{ path: home }]);
  mentions.addPath(path.join(used, "debug"));
  const gate = Promise.withResolvers();
  const seen = [];
  const deps = {
    clear: {
      context,
      liveSessions: () => ({ ids: new Set(), cwds: new Set(), dirs: new Set() }),
      processes: async () => mentions,
      measure: async (folder) => {
        await gate.promise;
        return fs.existsSync(folder)
          ? { bytes: 1000, entries: 2, files: 1, newestMs: 0, changedMs: 0, complete: true, crossedDevice: false }
          : { bytes: 0, entries: 0, files: 0, newestMs: 0, changedMs: 0, complete: true, crossedDevice: false, missing: true };
      },
      remove: removeTree,
      isMountPoint: () => false,
      uvClean: null,
      now: () => Date.now(),
    },
    sweep: async (kind) => {
      seen.push({ kind, done: readFreeRun().done, current: readFreeRun().current });
      return { count: 3, bytes: 100, errors: [] };
    },
    trashBytes: async () => 0,
    emptyTrash: async () => ({ bytes: 0 }),
    availableBytes: () => 12_345,
  };

  const started = await startFreeRun({ paths: [first, used, last], groups: ["pictures"] }, deps);
  assert.equal(started.run.total, 4);
  assert.equal(started.run.availableBefore, 12_345);
  assert.deepEqual(await startFreeRun({ paths: [first], groups: [] }, deps), { busy: true });
  gate.resolve();
  await started.done;

  const run = readFreeRun();
  assert.equal(run.done, 4);
  assert.equal(run.current, null);
  assert.ok(run.finishedAt >= run.startedAt);
  assert.equal(run.freedBytes, 2100);
  assert.deepEqual(run.refused, [{ target: used, name: path.join("b", "target"), code: "in-use" }]);
  assert.deepEqual([first, used, last].map((folder) => fs.existsSync(folder)), [false, true, false]);
  assert.deepEqual(seen, [{ kind: "pictures", done: 3, current: "pictures" }]);

  const again = await startFreeRun({ paths: [first], groups: ["trash"] }, deps);
  await again.done;
  assert.deepEqual(readFreeRun().refused, [], "what is already gone is not a refusal");
});

test("a sweep the engine fails is reported and the rest still runs", async () => {
  const deps = {
    clear: { context, now: () => Date.now(), processes: async () => null },
    sweep: async () => {
      throw new Error("omp gc returned an unreadable answer");
    },
    trashBytes: async () => 500,
    emptyTrash: async () => ({ bytes: 500 }),
    availableBytes: () => 0,
  };
  const started = await startFreeRun({ paths: [], groups: ["replay", "trash"] }, deps);
  await started.done;
  const run = readFreeRun();
  assert.equal(run.plannedBytes, 500);
  assert.equal(run.freedBytes, 500);
  assert.deepEqual(run.refused, [{ target: "replay", name: "replay", code: "failed", detail: "omp gc returned an unreadable answer" }]);
});
