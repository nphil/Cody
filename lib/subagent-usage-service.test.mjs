import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const root = mkdtempSync(join(tmpdir(), "cody-subagent-usage-service-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const history = await jiti.import("./subagent-history.ts");
const service = await jiti.import("./subagent-usage-service.ts");

const STAMP = "2026-08-18T00:00:00.000Z";
const line = (id, input) =>
  JSON.stringify({
    type: "message",
    id,
    parentId: null,
    timestamp: STAMP,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "x".repeat(200) }],
      model: "worker",
      provider: "acme",
      usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    },
  }) + "\n";

let counter = 0;
/** A parent session file path with `count` helper transcripts of `lines` lines each beside it. */
function fixture(count, lines = 1) {
  const dir = mkdtempSync(join(root, "chat-"));
  const sessionFile = join(dir, `2026-08-18T00-00-00_parent${counter++}.jsonl`);
  writeFileSync(sessionFile, "");
  const artifacts = history.siblingDirForSession(sessionFile);
  mkdirSync(artifacts, { recursive: true });
  const files = [];
  for (let i = 0; i < count; i += 1) {
    const file = join(artifacts, `Helper${i}.jsonl`);
    writeFileSync(file, Array.from({ length: lines }, (_, n) => line(`m${i}-${n}`, 1)).join(""));
    files.push(file);
  }
  return { sessionFile, files, artifacts };
}

function reset() {
  globalThis.__ompSubagentUsageCache = undefined;
  service.__resetSubagentUsageServiceForTests();
}

/** Overwrite a file with other bytes of the same length and give it back its mtime: a rescan that re-read it would see different totals. */
function tamperKeepingStat(file) {
  const before = statSync(file);
  writeFileSync(file, readFileSync(file, "utf8").replaceAll('"input":1,', '"input":9,'));
  utimesSync(file, before.atime, before.mtime);
}

test("more helper transcripts than the old 1,024-entry cap are all kept for the next scan", () => {
  reset();
  const { sessionFile, files } = fixture(1100);
  assert.equal(history.sumSubagentTranscriptUsage(sessionFile).input, 1100);
  // The first file written is the one a 1,024-entry cache evicted first.
  tamperKeepingStat(files[0]);
  assert.equal(history.sumSubagentTranscriptUsage(sessionFile).input, 1100, "served from the cache, not re-read");
  assert.ok(history.snapshotTranscriptUsageCache().length >= 1100);
});

/** A scan the test finishes by hand. */
function manualScanner(totals) {
  const pending = [];
  service.__setSubagentUsageScannerForTests(() => {
    const scan = Promise.withResolvers();
    pending.push(scan);
    return scan.promise;
  });
  return {
    pending,
    finish(index, input) {
      pending[index].resolve({ ...totals, input, transcripts: 1 });
    },
  };
}
/** Wait until the service has asked for its `count`-th scan (it first reads the persisted file). */
async function scanRequested(scans, count) {
  while (scans.pending.length < count) await new Promise((resolve) => setImmediate(resolve));
}
const EMPTY = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unpricedModels: [] };

test("a scan hands the thread back between transcripts instead of holding it to the end", async () => {
  reset();
  const { sessionFile } = fixture(40, 3);
  let ticks = 0;
  let running = true;
  (function tick() {
    ticks += 1;
    if (running) setImmediate(tick);
  })();
  // sliceMs 0: yield after every unit of work, whatever the machine's speed.
  const usage = await history.sumSubagentTranscriptUsageAsync(sessionFile, 0);
  running = false;
  assert.equal(usage.input, 40 * 3);
  assert.ok(ticks >= 40, `only ${ticks} turns of the event loop ran during the scan`);
});

test("a chat answered before gets its previous total at once, flagged stale, while the rescan finishes", async () => {
  reset();
  const scans = manualScanner(EMPTY);
  try {
    const first = service.readSubagentUsage("/chat/a.jsonl");
    await scanRequested(scans, 1);
    scans.finish(0, 15);
    assert.equal((await first).usage.input, 15);

    // The second scan stays unfinished until the test says so.
    const quick = await service.readSubagentUsage("/chat/a.jsonl", 0);
    assert.equal(quick.stale, true);
    assert.equal(quick.usage.input, 15);
    assert.equal(scans.pending.length, 2);

    // A request now joins that scan instead of starting a third.
    const joined = service.readSubagentUsage("/chat/a.jsonl", Number.POSITIVE_INFINITY);
    let settled = false;
    void joined.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(settled, false, "an infinite wait does not answer with the previous total");
    assert.equal(scans.pending.length, 2);
    scans.finish(1, 99);
    const next = await joined;
    assert.deepEqual([next.stale, next.usage.input], [false, 99]);
  } finally {
    service.__setSubagentUsageScannerForTests(null);
  }
});

test("a rescan that fails leaves the previous total as the answer", async () => {
  reset();
  const scans = manualScanner(EMPTY);
  try {
    const first = service.readSubagentUsage("/chat/b.jsonl");
    await scanRequested(scans, 1);
    scans.finish(0, 7);
    await first;
    const again = service.readSubagentUsage("/chat/b.jsonl", 1000);
    await scanRequested(scans, 2);
    scans.pending[1].reject(new Error("disk went away"));
    const reading = await again;
    assert.deepEqual([reading.stale, reading.usage.input], [true, 7]);
  } finally {
    service.__setSubagentUsageScannerForTests(null);
  }
});

test("two requests for one chat share a single scan", async () => {
  reset();
  const { sessionFile } = fixture(2, 3);
  const [a, b] = await Promise.all([service.readSubagentUsage(sessionFile), service.readSubagentUsage(sessionFile)]);
  assert.equal(a.usage.input, 6);
  assert.equal(b.usage, a.usage, "same result object, so one scan ran");
});

test("per-file scans persist across a restart, and entries for deleted transcripts are pruned", async () => {
  reset();
  const { sessionFile, files } = fixture(4, 2);
  assert.equal((await service.readSubagentUsage(sessionFile)).usage.input, 8);
  service.__flushSubagentUsageStoreForTests();
  const store = service.subagentUsageStorePath();
  assert.ok(existsSync(store));
  assert.equal(store.startsWith(process.env.PI_CODING_AGENT_DIR), true);
  assert.equal(JSON.parse(readFileSync(store, "utf8")).entries.length, 4);

  // "Restart": every in-memory cache is gone; only the file remains.
  tamperKeepingStat(files[1]);
  reset();
  assert.equal((await service.readSubagentUsage(sessionFile)).usage.input, 8, "offsets came from disk, nothing was re-read");

  // A transcript deleted since is dropped from memory and from the next write.
  unlinkSync(files[2]);
  const after = await service.readSubagentUsage(sessionFile);
  assert.equal(after.usage.transcripts, 3);
  assert.equal(history.snapshotTranscriptUsageCache().some(([path]) => path === files[2]), false);
  service.__flushSubagentUsageStoreForTests();
  const persisted = JSON.parse(readFileSync(store, "utf8")).entries.map(([path]) => path);
  assert.equal(persisted.length, 3);
  assert.equal(persisted.includes(files[2]), false);
});

test("a damaged store file only costs a rescan", async () => {
  reset();
  const { sessionFile } = fixture(2, 2);
  mkdirSync(join(root, "agent"), { recursive: true });
  writeFileSync(service.subagentUsageStorePath(), "{not json");
  assert.equal((await service.readSubagentUsage(sessionFile)).usage.input, 4);
});
