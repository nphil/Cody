import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/**
 * What the next server can tell about how the last one ended. A chat is told
 * this reason, and only a server that failed on its own counts against it, so
 * each ending must be read for what it was.
 */
const root = mkdtempSync(join(tmpdir(), "cody-server-life-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
after(() => rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const life = await jiti.import("./server-life.ts");
const { noteMemoryEvent } = await jiti.import("../machines/memory-store.ts");

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-28T19:28:00Z");
const notes = { startedAt: T0 - 600 * MINUTE, aliveAt: T0, version: "0.109.1", machine: "boot-1", memory: 0.4 };
const now = { version: "0.109.1", machine: "boot-1", memoryShortAt: null };

test("each way a server can end is told apart", () => {
  const cases = [
    ["told to stop", { stoppedAt: T0 + 30_000 }, {}, { why: "restart", at: T0 + 30_000 }],
    ["told to stop with its memory full: it was still answering, so memory is not why", { stoppedAt: T0 + 30_000, memory: 0.97 }, {}, { why: "restart", at: T0 + 30_000 }],
    ["a new version", { stoppedAt: T0 + 30_000 }, { version: "0.110.0" }, { why: "update", at: T0 + 30_000, from: "0.109.1", to: "0.110.0" }],
    ["gone without a word", {}, {}, { why: "crash", at: T0 }],
    ["gone without a word, its memory full", { memory: 0.96 }, {}, { why: "memory", at: T0 }],
    ["gone within the minute in which memory ran short", {}, { memoryShortAt: T0 + 20_000 }, { why: "memory", at: T0 }],
    ["memory ran short an hour earlier and recovered", {}, { memoryShortAt: T0 - 60 * MINUTE }, { why: "crash", at: T0 }],
    ["silent for a quarter of an hour before somebody stopped it", { stoppedAt: T0 + 15 * MINUTE }, {}, { why: "frozen", at: T0 + 15 * MINUTE }],
    ["the same with its memory full: the freeze of 28 December", { stoppedAt: T0 + 15 * MINUTE, memory: 1 }, {}, { why: "memory", at: T0 + 15 * MINUTE }],
    ["a power cut", { memory: 0.96 }, { machine: "boot-2" }, { why: "machine", at: T0 }],
    ["a system that does not say when it booted", { machine: null }, {}, { why: "crash", at: T0 }],
  ];
  for (const [what, left, found, expected] of cases) assert.deepEqual(life.classifyStop({ ...notes, ...left }, { ...now, ...found }), expected, what);
  assert.deepEqual(
    ["update", "restart", "machine", "crash", "memory", "frozen"].filter((why) => life.isServerFailure({ why, at: T0 })),
    ["crash", "memory", "frozen"],
    "only these can be a chat's doing",
  );
});

test("a server's notes reach the next one through the disk", () => {
  assert.equal(life.beginServerLife(T0), null, "the first server ever finds none");
  life.noteServerAlive(T0 + MINUTE);
  const file = JSON.parse(readFileSync(life.serverLifePath(), "utf8"));
  assert.equal(file.aliveAt, T0 + MINUTE);
  assert.equal(file.startedAt, T0);

  // Killed: nothing more is written.
  const crash = life.beginServerLife(T0 + 5 * MINUTE);
  assert.ok(crash.why === "crash" || crash.why === "memory", crash.why); // by how full the machine that runs this test is
  assert.equal(crash.at, T0 + MINUTE);

  life.noteServerStopping(T0 + 6 * MINUTE);
  life.noteServerAlive(T0 + 7 * MINUTE);
  assert.deepEqual(life.beginServerLife(T0 + 8 * MINUTE), { why: "restart", at: T0 + 6 * MINUTE }, "a last tick after the signal does not undo it");

  noteMemoryEvent({ at: T0 + 8 * MINUTE + 5_000, machine: "local", kind: "high", text: "Cody's server is using 20 of 21 GB" });
  noteMemoryEvent({ at: T0 + 8 * MINUTE + 6_000, machine: "proxmox", kind: "high", text: "another machine" });
  assert.equal(life.beginServerLife(T0 + 9 * MINUTE).why, "memory", "the guard saw memory run short in the last minute");
});

test("damaged notes are no notes", () => {
  for (const text of ["", "{", "[]", JSON.stringify({ aliveAt: "x" }), JSON.stringify({ startedAt: 1, aliveAt: 2 })]) {
    writeFileSync(life.serverLifePath(), text);
    assert.equal(life.beginServerLife(T0), null, text);
  }
});
