import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { createJiti } from "jiti";

/**
 * The Node half of the delete guard's trash and audit log, plus the per-chat env file and the admin route.
 * Everything lives in one private folder (trash root, agent dir, log), so nothing real is touched.
 */
const root = mkdtempSync(join(tmpdir(), "cody-trash-test-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.CODY_TRASH_DIR = join(root, "trash");
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.CODY_GUARD_LOG = join(root, "agent", "cody-guard", "audit.jsonl");
process.env.CODY_ACCOUNTS_DIR = join(root, "accounts");
process.env.CODY_SCRATCH_ROOT = join(root, "cs");
process.env.TMPDIR = join(root, "tmp");
process.env.HOME = join(root, "home");
delete process.env.CODY_PASSWORD;
delete process.env.OMP_WEB_PASSWORD;
delete process.env.CODY_REQUIRE_ACCOUNTS;
delete process.env.OMP_WEB_REQUIRE_ACCOUNTS;
for (const dir of [process.env.TMPDIR, process.env.HOME, join(root, "work")]) mkdirSync(dir, { recursive: true });

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const trash = await jiti.import("./trash.ts");
const audit = await jiti.import("./audit.ts");
const route = await jiti.import("../../app/api/trash/route.ts");
const { engineChildEnv } = await jiti.import("../harness/provider-keys.ts");

const DAY = 24 * 3_600_000;
beforeEach(() => {
  rmSync(process.env.CODY_TRASH_DIR, { recursive: true, force: true });
  rmSync(join(root, "work"), { recursive: true, force: true });
  mkdirSync(join(root, "work"), { recursive: true });
});

function victim(name, files = 2) {
  const dir = join(root, "work", name);
  mkdirSync(join(dir, "sub"), { recursive: true });
  for (let i = 0; i < files; i += 1) writeFileSync(join(dir, "sub", `f${i}`), "12345");
  return dir;
}

test("moveToTrash renames into one entry with meta, listTrash shows it newest first, restore puts it back", async () => {
  const first = victim("one", 3);
  const moved = await trash.moveToTrash(first, { session: "s1", reason: "test" });
  assert.match(moved.id, /^\d{8}T\d{6}-[0-9a-f]{6}$/);
  assert.equal(moved.files, 4, "3 files and the sub folder");
  assert.equal(moved.bytes, 15);
  assert.equal(existsSync(first), false);
  assert.equal(existsSync(moved.stored), true);
  const second = victim("two");
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const secondMoved = await trash.moveToTrash(second);
  const listed = await trash.listTrash();
  assert.deepEqual(listed.map((entry) => entry.id), [secondMoved.id, moved.id]);
  assert.equal(listed[1].session, "s1");
  assert.equal(listed[1].items[0].original, first);

  const restored = await trash.restoreTrash(moved.id, {});
  assert.deepEqual(restored, [first]);
  assert.equal(readFileSync(join(first, "sub", "f2"), "utf8"), "12345");
  assert.equal(existsSync(join(process.env.CODY_TRASH_DIR, moved.id)), false, "the emptied entry is removed");
});

test("restore never overwrites: in place is refused when the path is taken (nothing moved), alongside keeps both", async () => {
  const target = victim("taken");
  const moved = await trash.moveToTrash(target);
  mkdirSync(target);
  writeFileSync(join(target, "new"), "n");
  await assert.rejects(trash.restoreTrash(moved.id, {}), (error) => error.code === "exists");
  assert.equal(existsSync(moved.stored), true, "still in the trash");
  assert.equal(readFileSync(join(target, "new"), "utf8"), "n");
  const [alongside] = await trash.restoreTrash(moved.id, { alongside: true });
  assert.equal(alongside, `${target}.restored-${moved.id.slice(-6)}`);
  assert.equal(existsSync(join(alongside, "sub", "f0")), true);
  await assert.rejects(trash.restoreTrash("../etc", {}), (error) => error.code === "bad_id");
  await assert.rejects(trash.restoreTrash("20200101T000000-abcdef", {}), (error) => error.code === "not_found");
});

test("pruneTrash: older than 3 days goes, over the cap or on a low disk the oldest first, young entries stay", async () => {
  const ids = [];
  for (const name of ["a", "b", "c"]) {
    ids.push((await trash.moveToTrash(victim(name, 2))).id);
    await new Promise((resolve) => setTimeout(resolve, 1100));
  }
  const now = Date.now();
  const roomy = { total: 1000, free: 500 };
  assert.deepEqual(await trash.pruneTrash({ now, disk: roomy }), { removed: 0, bytes: 0 });
  const oldest = (await trash.listTrash()).at(-1);
  const aged = await trash.pruneTrash({ now: Date.parse(oldest.at) + 3 * DAY + 100, disk: roomy });
  assert.equal(aged.removed, 1, "only the oldest is past 3 days");
  assert.equal((await trash.listTrash()).length, 2);
  const capped = await trash.pruneTrash({ now, capBytes: 10, disk: roomy });
  assert.equal(capped.removed, 1, "20 bytes held, cap 10: oldest goes, then it fits");
  assert.equal((await trash.pruneTrash({ now, disk: null })).removed, 0, "an unreadable disk is no reason to empty it");
  assert.equal((await trash.pruneTrash({ now, disk: { total: 1000, free: 40 } })).removed, 1, "under 5% free even what just went in goes");
  assert.deepEqual(await trash.listTrash(), []);
  assert.ok(ids.length === 3);
});

test("on a low disk the trash gives up what is missing and no more, and keeps the last six hours", async () => {
  for (const name of ["d", "e", "f"]) {
    await trash.moveToTrash(victim(name, 2));
    await new Promise((resolve) => setTimeout(resolve, 1100));
  }
  const newest = Date.parse((await trash.listTrash())[0].at);
  const low = { total: 1000, free: 135 };
  assert.equal((await trash.pruneTrash({ now: newest + 5 * 3_600_000, disk: low })).removed, 0, "all of it is younger than six hours");
  const later = await trash.pruneTrash({ now: newest + 7 * 3_600_000, disk: low });
  assert.deepEqual(later, { removed: 2, bytes: 20 }, "15 bytes short of 15%: two entries of 10, though the disk would still read the same");
  assert.equal((await trash.listTrash()).length, 1);
  await trash.pruneTrash({ maxAgeMs: -1, disk: null });
});

test("pruneAuditLog keeps 30 days and the newest lines under the size cap, rewriting atomically", () => {
  const file = process.env.CODY_GUARD_LOG;
  mkdirSync(join(root, "agent", "cody-guard"), { recursive: true });
  const now = Date.parse("2026-12-20T00:00:00Z");
  const line = (at, n) => JSON.stringify({ at, n });
  writeFileSync(file, [line("2026-10-01T00:00:00Z", 1), line("2026-12-10T00:00:00Z", 2), line("2026-12-19T00:00:00Z", 3), "not json"].join("\n") + "\n");
  assert.equal(audit.pruneAuditLog({ now }).removedLines, 1);
  assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map((l) => (l.startsWith("{") ? JSON.parse(l).n : l)), [2, 3, "not json"]);
  const size = Buffer.byteLength(line("2026-12-19T00:00:00Z", 3)) + 1 + Buffer.byteLength("not json") + 1;
  assert.equal(audit.pruneAuditLog({ now, maxBytes: size }).removedLines, 1, "oldest line dropped for size");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(audit.pruneAuditLog({ now, file: join(root, "missing.jsonl") }).removedLines, 0);
});

test("engineChildEnv saves a main chat's per-chat CODY_* values (tokens included) to <scratch>/.cody-env.json, 0600, from the FINAL env", () => {
  const scratch = join(root, "cs", "0123456789ab");
  mkdirSync(scratch, { recursive: true });
  process.env.CODY_PASSWORD_LIKE = "inherited-secret";
  try {
    const env = engineChildEnv({ CODY_APPROVAL_TOKEN: "tok", CODY_APPROVAL_ENDPOINT: "http://x/api", OTHER: "no" }, { scratchDir: scratch, workspace: "/w/proj", sessionId: "chat-1" });
    assert.equal(env.CODY_WORKSPACE, "/w/proj");
    assert.equal(env.CODY_SESSION_ID, "chat-1");
    const file = join(scratch, ".cody-env.json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.v, 1);
    assert.equal(saved.env.CODY_SCRATCH, scratch);
    assert.equal(saved.env.CODY_WORKSPACE, "/w/proj");
    assert.equal(saved.env.CODY_SESSION_ID, "chat-1");
    assert.equal(saved.env.CODY_APPROVAL_TOKEN, "tok", "values added by other code are in the final env");
    assert.equal(saved.env.CODY_DATA_SCRATCH, env.CODY_DATA_SCRATCH);
    assert.equal(saved.env.OTHER, undefined);
    assert.equal(saved.env.CODY_PASSWORD_LIKE, undefined, "variables inherited unchanged from the server are not copied to disk");
  } finally {
    delete process.env.CODY_PASSWORD_LIKE;
  }
  // A launch without a workspace (helpers, logins, workers) never writes or overwrites the file.
  const other = join(root, "cs", "ba9876543210");
  mkdirSync(other, { recursive: true });
  engineChildEnv(undefined, { scratchDir: other });
  assert.equal(existsSync(join(other, ".cody-env.json")), false);
});

test("/api/trash: lists entries and restores in place or alongside; a taken path is a 409 that names the alongside way", async () => {
  const target = victim("viaapi");
  const moved = await trash.moveToTrash(target, { session: "s9" });
  const list = await (await route.GET(new Request("http://localhost/api/trash"))).json();
  assert.equal(list.items.length, 1);
  assert.deepEqual(Object.keys(list.items[0]).sort(), ["at", "id", "items", "session"]);
  assert.deepEqual(list.items[0].items[0], { original: target, files: 3, bytes: 10 });
  const post = (body) => route.POST(new Request("http://localhost/api/trash", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  assert.equal((await post({ id: moved.id, mode: "sideways" })).status, 400);
  mkdirSync(target);
  const refused = await post({ id: moved.id, mode: "in-place" });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /alongside/i);
  const done = await post({ id: moved.id, mode: "alongside" });
  assert.equal(done.status, 200);
  assert.deepEqual((await done.json()).restored, [`${target}.restored-${moved.id.slice(-6)}`]);
  assert.equal((await post({ id: moved.id, mode: "in-place" })).status, 404);
  assert.ok(readdirSync(process.env.CODY_TRASH_DIR).length === 0);
});
