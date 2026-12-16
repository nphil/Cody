import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * A chat that moves between engines in place is one thread of segments. These
 * pin the record (what it stores and when), how one transcript is laid out from
 * the segments (including a chat that comes back to an engine it left), and how
 * the sidebar list folds a thread into one row. Nothing here starts an engine.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cody-threads-"));
const agentDir = path.join(root, "agent");
fs.mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const store = await jiti.import("./store.ts");
const compose = await jiti.import("./compose.ts");
const list = await jiti.import("./list.ts");

const info = (id, extra = {}) => ({ id, path: "", cwd: "/w", name: `name-${id}`, created: `created-${id}`, modified: "m", messageCount: 1, firstMessage: `first-${id}`, ...extra });

// Behaviour 3: zero footprint until a chat switches.
test("a chat that never switched costs one failed stat and leaves no file", () => {
  assert.equal(store.getThreadOf("a"), null);
  assert.equal(store.currentSegmentId("a"), "a");
  assert.equal(store.isSupersededSegment("a"), false);
  assert.deepEqual(store.threadSessionIds("a"), []);
  assert.equal(fs.existsSync(store.getThreadsPath()), false);
  const rows = [info("a")];
  assert.equal(list.collapseThreadSessions(rows), rows, "the same array: nothing is copied");
});

test("the first switch creates the thread under the chat's own id; later ones extend it", () => {
  store.commitSwitch({ fromId: "a", fromEngine: "omp", title: "Plan", to: { sessionId: "b", engine: "antigravity", model: "Flash", clientMessageId: "c1" }, at: 100 });
  const thread = store.getThreadOf("b");
  assert.equal(thread.id, "a");
  assert.equal(thread.title, "Plan");
  assert.deepEqual(thread.segments.map((s) => [s.sessionId, s.engine, s.endedAt ?? null, s.clientMessageId ?? null]), [["a", "omp", 100, null], ["b", "antigravity", null, "c1"]]);
  assert.equal(store.getThreadOf("a"), thread, "either id finds the thread");
  assert.equal(store.currentSegmentId("a"), "b");
  assert.equal(store.isSupersededSegment("a"), true);
  assert.equal(store.isSupersededSegment("b"), false);
  assert.equal(fs.statSync(store.getThreadsPath()).mode & 0o777, 0o600);

  assert.throws(() => store.commitSwitch({ fromId: "a", fromEngine: "omp", title: "x", to: { sessionId: "z", engine: "omp", model: "" } }), /not the current segment/);
  store.commitSwitch({ fromId: "b", fromEngine: "antigravity", title: "ignored", to: { sessionId: "a", engine: "omp", model: "Opus" }, at: 200 });
  const back = store.getThreadOf("a");
  assert.deepEqual(back.segments.map((s) => [s.sessionId, s.endedAt ?? null]), [["a", 100], ["b", 200], ["a", null]]);
  assert.equal(back.title, "Plan", "the thread keeps its first name");
  assert.deepEqual(store.threadSessionIds("a"), ["a", "b"], "each session once");
  assert.equal(store.currentSegmentId("b"), "a");
});

test("the record survives a restart, and a rename or a delete is the thread's too", () => {
  store.clearThreadsCache();
  assert.equal(store.getThreadOf("b").segments.length, 3);
  assert.equal(store.renameThread("b", "Moving house"), true);
  assert.equal(store.getThreadOf("a").title, "Moving house");
  assert.equal(store.renameThread("never-switched", "x"), false);
  assert.deepEqual(store.removeThread("b").sort(), ["a", "b"]);
  assert.equal(store.getThreadOf("a"), null);
  assert.equal(store.getThreadOf("b"), null);
});

test("pruning drops a thread only when none of its sessions exist any more", async () => {
  store.commitSwitch({ fromId: "p", fromEngine: "omp", title: "t", to: { sessionId: "q", engine: "antigravity", model: "" } });
  assert.equal(await store.pruneThreads((id) => id === "q"), 0, "one live session keeps the whole chat");
  assert.equal(await store.pruneThreads(() => false), 1);
  assert.equal(store.getThreadOf("p"), null);
});

// Behaviour 2: A, B, A: each message lands under the stretch it was said in.
test("a chat that left an engine and came back splits that engine's one session by time", () => {
  const segments = [
    { sessionId: "A", engine: "omp", model: "", startedAt: 0, endedAt: 100 },
    { sessionId: "B", engine: "antigravity", model: "Flash", startedAt: 100, endedAt: 200 },
    { sessionId: "A", engine: "omp", model: "Opus", startedAt: 200 },
  ];
  const aOwn = [{ id: "a1", timestamp: 10 }, { id: "a2", timestamp: 50 }, { id: "a3", timestamp: 250 }, { id: "a4", timestamp: 260 }];
  const bOwn = [{ id: "b1", timestamp: 120 }, { id: "b2", timestamp: 150 }];
  const out = compose.composeSegments({
    segments,
    currentSessionId: "A",
    currentMessages: aOwn,
    currentIds: ["ea1", "ea2", "ea3", "ea4"],
    messagesOf: (id) => (id === "B" ? bOwn : []),
    divider: (segment, index) => ({ id: `divider-${index}`, timestamp: segment.startedAt }),
    withIds: true,
    replaysHistory: (engine) => engine === "antigravity",
  });
  assert.deepEqual(out.messages.map((m) => m.id), ["a1", "a2", "divider-1", "b1", "b2", "divider-2", "a3", "a4"]);
  assert.deepEqual(out.entryIds.slice(0, 2), ["ea1", "ea2"], "the current session's own entries keep their real ids");
  assert.ok(out.entryIds[3].startsWith("thread:"), "another segment's rows name no entry of this session");
  assert.ok(out.entryIds.every((id, at) => out.entryIds.indexOf(id) === at), "ids are unique");
  assert.deepEqual(out.parts.map((p) => p.end - p.start), [2, 2, 2], "the range each segment owns, dividers excluded");
});

test("a message with no timestamp stays with the one before it", () => {
  const owners = compose.segmentOwners(
    [{ sessionId: "A", engine: "omp", model: "", startedAt: 0, endedAt: 100 }, { sessionId: "A", engine: "omp", model: "", startedAt: 200 }],
    "A",
    [{ timestamp: 5 }, {}, { timestamp: 300 }, {}],
    () => false,
  );
  assert.deepEqual(owners, [0, 0, 1, 1]);
});

test("a resumed session whose replayed history carries replay-time stamps is split by count", () => {
  // Antigravity replays its history on resume and stamps all of it with that moment: the first stretch (2 messages) ended at 100.
  const segments = [
    { sessionId: "A", engine: "antigravity", model: "Alpha", startedAt: 0, endedAt: 100, endedCount: 2 },
    { sessionId: "O", engine: "omp", model: "", startedAt: 100, endedAt: 200 },
    { sessionId: "A", engine: "antigravity", model: "Beta", startedAt: 200 },
  ];
  const replayed = [{ timestamp: 900 }, { timestamp: 901 }, { timestamp: 902 }, { timestamp: 903 }];
  const replays = (engine) => engine === "antigravity";
  assert.deepEqual(compose.segmentOwners(segments, "A", replayed, replays), [0, 0, 2, 2]);
  // Honest stamps still decide by time, whatever the counts say.
  assert.deepEqual(compose.segmentOwners(segments, "A", [{ timestamp: 10 }, { timestamp: 20 }, { timestamp: 250 }], replays), [0, 0, 2]);
});

test("an omp session compacted after the chat came back keeps its newest replies after the last divider", () => {
  // CatMat Hax, 2026-12-16: omp (795 messages) -> Antigravity -> omp. omp then compacted, so its list began with the
  // summary and held only the newest messages, every one stamped after the move back. Counting handed all of them to
  // the FIRST stretch: the replies showed above the Antigravity part and nothing followed "Continued on omp".
  const segments = [
    { sessionId: "A", engine: "omp", model: "", startedAt: 0, endedAt: 100, endedCount: 795 },
    { sessionId: "B", engine: "antigravity", model: "Neon", startedAt: 100, endedAt: 200, endedCount: 2 },
    { sessionId: "A", engine: "omp", model: "Astra", startedAt: 200 },
  ];
  const compacted = [{ id: "summary", timestamp: 400 }, { id: "kept", timestamp: 250 }, { id: "reply1", timestamp: 410 }, { id: "reply2", timestamp: 420 }];
  const out = compose.composeSegments({
    segments,
    currentSessionId: "A",
    currentMessages: compacted,
    currentIds: ["e1", "e2", "e3", "e4"],
    messagesOf: () => [{ id: "b1", timestamp: 120 }, { id: "b2", timestamp: 150 }],
    divider: (segment, index) => ({ id: `divider-${index}`, timestamp: segment.startedAt }),
    withIds: true,
    replaysHistory: (engine) => engine === "antigravity",
  });
  assert.deepEqual(out.messages.map((m) => m.id), ["divider-1", "b1", "b2", "divider-2", "summary", "kept", "reply1", "reply2"]);
});

test("the divider reads back from its details and nothing else", () => {
  const details = { engine: "antigravity", engineName: "Antigravity", model: "Flash" };
  assert.deepEqual(compose.readThreadDividerDetails(details), details);
  assert.equal(compose.readThreadDividerDetails({ engine: "x" }), null);
  assert.equal(compose.readThreadDividerDetails(null), null);
  assert.equal(compose.threadDividerSentence(details), "Continued on Antigravity · Flash");
});

// Behaviour 3: one row, everywhere.
test("the list shows one row per thread: the current session, the chat's name and start, and the old ids it stands in for", () => {
  store.commitSwitch({ fromId: "a", fromEngine: "omp", title: "Plan", to: { sessionId: "b", engine: "antigravity", model: "Flash" } });
  store.renameThread("a", "Plan v2");
  const rows = list.collapseThreadSessions([
    info("c"),
    info("b", { modified: "newest", engine: "antigravity" }),
    info("a", { parentSessionId: "root" }),
    info("fork-of-a", { parentSessionId: "a" }),
  ]);
  assert.deepEqual(rows.map((r) => r.id), ["c", "b", "fork-of-a"]);
  const row = rows[1];
  assert.equal(row.name, "Plan v2");
  assert.equal(row.created, "created-a");
  assert.equal(row.firstMessage, "first-a");
  assert.equal(row.parentSessionId, "root");
  assert.equal(row.modified, "newest", "recent order is the current session's");
  assert.deepEqual(row.standsInFor, ["a"]);
  assert.equal(rows[2].parentSessionId, "b", "a fork of an earlier segment hangs from the row that stands in for it");
  assert.equal(rows[0].standsInFor, undefined);
});

test("a thread whose current session is not listed leaves its earlier sessions listed rather than vanish", () => {
  const rows = list.collapseThreadSessions([info("a")]);
  assert.deepEqual(rows.map((r) => r.id), ["a"]);
  assert.equal(rows[0].standsInFor, undefined);
});

// Behaviour 4: the move is noted before the message is sent and cleared after.
test("a noted switch moves nothing until it is committed, survives a restart, and clears when dropped", () => {
  const record = { fromId: "n1", fromEngine: "omp", title: "Noted", to: { sessionId: "n2", engine: "antigravity", model: "Flash", clientMessageId: "m1" }, at: 500 };
  store.beginSwitch(record, { fresh: true, engineMode: true });
  assert.equal(store.getThreadOf("n1"), null, "the chat is still on its engine");
  assert.equal(store.hasPendingSwitchFrom("n1"), true);
  assert.equal(store.hasPendingSwitchFrom("n2"), false);
  store.clearThreadsCache();
  assert.deepEqual(store.listPendingSwitches().map((p) => [p.fromId, p.to.sessionId, p.to.clientMessageId, p.at, p.fresh, p.engineMode]), [["n1", "n2", "m1", 500, true, true]]);

  assert.equal(store.commitSwitch(record).segments.length, 2);
  assert.equal(store.listPendingSwitches().length, 0, "committed in the same write that clears the note");
  assert.equal(store.currentSegmentId("n1"), "n2");

  store.beginSwitch({ fromId: "n2", fromEngine: "antigravity", title: "", to: { sessionId: "n3", engine: "omp", model: "" } }, { fresh: false, engineMode: false });
  store.abandonSwitch("n3");
  assert.equal(store.listPendingSwitches().length, 0);
  assert.equal(store.currentSegmentId("n1"), "n2", "a dropped note leaves the chat where it was");
  assert.throws(() => store.beginSwitch({ fromId: "n1", fromEngine: "omp", title: "", to: { sessionId: "n4", engine: "omp", model: "" } }, { fresh: true, engineMode: false }), /not the current segment/);
  assert.equal(store.listPendingSwitches().length, 0, "a stale id is refused before anything is written");
  store.removeThread("n1");
});
