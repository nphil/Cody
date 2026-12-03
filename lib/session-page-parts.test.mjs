import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const root = mkdtempSync(join(tmpdir(), "cody-page-parts-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const reader = await jiti.import("./session-reader.ts");

const entry = (id, parentId, text) =>
  JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-08-01T00:00:01.000Z",
    message: { role: "user", content: text, timestamp: 1 },
  }) + "\n";

function makeSession(name, count) {
  const dir = join(root, "agent", "sessions", "--proj--");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `2026-08-01T00-00-00-000Z_${name}.jsonl`);
  let text = JSON.stringify({ type: "session", version: 3, id: name, timestamp: "2026-08-01T00:00:00.000Z", cwd: "/tmp/proj" }) + "\n";
  for (let i = 0; i < count; i += 1) text += entry(`e${i}`, i === 0 ? null : `e${i - 1}`, `turn ${i}`);
  writeFileSync(file, text);
  return file;
}

function memo(file, name, onBuild) {
  const loaded = reader.loadSessionForHistoryPage(file);
  return reader.memoizeForHistoryPage(
    file,
    loaded,
    name,
    () => {
      onBuild();
      return { count: reader.buildSessionContext(loaded.entries, undefined, {}).messages.length };
    },
    () => 1024,
  ).count;
}

test("a built page result is reused while the file is unchanged", () => {
  const file = makeSession("reuse", 5);
  let builds = 0;
  assert.equal(memo(file, "page", () => (builds += 1)), 5);
  assert.equal(memo(file, "page", () => (builds += 1)), 5);
  assert.equal(builds, 1);
  // A different variant of the same parse is its own result.
  memo(file, "other", () => (builds += 1));
  assert.equal(builds, 2);
});

test("an append drops the built result, so the new turn shows", () => {
  const file = makeSession("append", 5);
  let builds = 0;
  assert.equal(memo(file, "page", () => (builds += 1)), 5);
  appendFileSync(file, entry("e5", "e4", "turn 5"));
  assert.equal(memo(file, "page", () => (builds += 1)), 6);
  assert.equal(builds, 2);
});

test("a rewritten file (new inode, same length) is rebuilt, not served from the old result", () => {
  const file = makeSession("rewrite", 5);
  let builds = 0;
  assert.equal(memo(file, "page", () => (builds += 1)), 5);
  const replacement = makeSession("rewrite-next", 3);
  renameSync(replacement, file);
  assert.equal(memo(file, "page", () => (builds += 1)), 3);
  assert.equal(builds, 2);
});

test("results are charged to the shared parse budget: a big result evicts older parses instead of growing past it", () => {
  const small = makeSession("budget-a", 3);
  const big = makeSession("budget-b", 3);
  memo(small, "page", () => {});
  const loaded = reader.loadSessionForHistoryPage(big);
  // One result that alone fills the whole budget.
  reader.memoizeForHistoryPage(big, loaded, "huge", () => ({}), () => reader.SESSION_PARSE_CACHE_BYTES);
  let builds = 0;
  memo(small, "page", () => (builds += 1));
  assert.equal(builds, 1, "the older parse (and its result) was evicted to make room");
});
