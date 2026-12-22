import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * Backup support: cache folders carry the standard CACHEDIR.TAG, the exclude
 * manifest names what is safe to skip (and only that), and the read-only status
 * route answers an admin (session or token) and nobody else. Everything points
 * into one private temp dir, so no real data path is touched.
 */
const root = mkdtempSync(join(tmpdir(), "cody-backup-test-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const agent = join(root, "agent");
const home = join(root, "home");
const trash = join(root, "trash");
mkdirSync(agent, { recursive: true });
mkdirSync(home, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agent;
process.env.HOME = home;
process.env.TMPDIR = join(root, "tmp");
process.env.CODY_ACCOUNTS_DIR = join(root, "accounts");
process.env.CODY_TRASH_DIR = trash;
process.env.CODY_BACKUP_MANIFEST = join(agent, "backup-manifest.json");
process.env.CODY_SCRATCH_ROOT = join(root, "tmp", "cs");
delete process.env.CODY_DATA_SCRATCH_ROOT;
delete process.env.CODY_PASSWORD;
delete process.env.OMP_WEB_PASSWORD;
mkdirSync(process.env.TMPDIR, { recursive: true });

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { CACHEDIR_TAG_NAME, CACHEDIR_TAG_SIGNATURE, tagCacheDir } = await jiti.import("./cachedir.ts");
const manifestMod = await jiti.import("./manifest.ts");
const scratch = await jiti.import("../disk/scratch.ts");
const users = await jiti.import("../auth/users.ts");
const tokens = await jiti.import("../auth/tokens.ts");
const { GET } = await jiti.import("../../app/api/backup/status/route.ts");

const tagFile = (dir) => join(dir, CACHEDIR_TAG_NAME);

test("the tag has the standard signature as its first line, is written once and never overwritten", () => {
  const dir = join(root, "cache-a");
  mkdirSync(dir);
  assert.equal(tagCacheDir(dir), true);
  assert.equal(readFileSync(tagFile(dir), "utf8").split("\n")[0], "Signature: 8a477f597d28d172789f06886806bc55");
  assert.equal(CACHEDIR_TAG_SIGNATURE, "Signature: 8a477f597d28d172789f06886806bc55");
  writeFileSync(tagFile(dir), "custom\n");
  assert.equal(tagCacheDir(dir), false, "second call changes nothing");
  assert.equal(readFileSync(tagFile(dir), "utf8"), "custom\n");
  assert.equal(tagCacheDir(join(root, "missing-dir")), false, "a folder that is not there is not an error");
});

test("both scratch roots are tagged when a chat gets its scratch, and the tag is not mistaken for a chat dir", () => {
  const dir = scratch.ensureSessionScratch("chat-1");
  assert.ok(dir);
  assert.ok(existsSync(tagFile(scratch.scratchRoot())));
  assert.equal(scratch.ensureDataScratch(dir) !== null, true);
  assert.ok(existsSync(tagFile(scratch.dataScratchRoot())));
  assert.deepEqual(scratch.listSessionScratch().map((entry) => entry.dir), [dir]);
  assert.deepEqual(scratch.listOrphanDataScratch(), []);
});

test("the manifest excludes only rebuildable folders and keeps the irreplaceable ones in", () => {
  const places = { agentDir: agent, home, trashDir: trash, toolsDir: join(agent, "tools"), dataScratchDir: join(agent, "cody-data-scratch"), otherKept: ["/data/ssh", "/data/.tailscale_state"], archiveDir: "/archive", archived: [] };
  const manifest = manifestMod.buildBackupManifest(places, new Date("2026-12-20T10:00:00Z"));
  assert.equal(manifest.v, 1);
  assert.equal(manifest.generatedAt, "2026-12-20T10:00:00.000Z");
  assert.deepEqual(manifest.roots, { state: agent, projects: home, trash, other: ["/data/ssh", "/data/.tailscale_state"] });
  assert.deepEqual(manifest.excludeMarkers, ["CACHEDIR.TAG"]);
  const excluded = manifest.exclude.map((item) => item.path);
  for (const expected of [places.dataScratchDir, trash, join(agent, "cache"), join(home, ".cache"), join(home, "**", "node_modules")]) {
    assert.ok(excluded.includes(expected), `${expected} is excluded`);
  }
  const target = manifest.exclude.find((item) => item.path === join(home, "**", "target"));
  assert.equal(target?.requiresSibling, "Cargo.toml", "a bare target folder may be someone's data");
  // Chats, accounts, databases, engine installs and settings must never be matched.
  for (const keep of ["sessions", "agent.db", "agent.db-wal", "cody-accounts", "projects.json", "tools", "blobs", "config.yml", "cody-checkpoints"]) {
    assert.ok(!excluded.some((item) => item === join(agent, keep)), `${keep} stays in the backup`);
  }
  assert.ok(manifest.exclude.every((item) => item.reason.length > 0 && item.path.startsWith("/")), "every entry is absolute and says why");
});

test("folders that moved to the archive are listed with their old and new place, and the archive becomes a root", () => {
  const archived = [{ from: join(home, "Photos", "raw"), to: "/archive/Photos/raw", name: "raw", files: 12, bytes: 3_000, movedAt: Date.parse("2026-12-22T22:00:00Z") }];
  const manifest = manifestMod.buildBackupManifest({ ...manifestMod.currentPlaces(), archiveDir: "/archive", archived });
  assert.equal(manifest.roots.archive, "/archive");
  assert.deepEqual(manifest.moved, [{ from: join(home, "Photos", "raw"), to: "/archive/Photos/raw", files: 12, bytes: 3_000, date: "2026-12-22T22:00:00.000Z" }]);
  assert.ok(manifest.exclude.some((item) => item.path === "/archive/.incoming"), "folders on their way are not backed up half done");
  const none = manifestMod.buildBackupManifest({ ...manifestMod.currentPlaces(), archived: [] });
  assert.equal("archive" in none.roots, false);
  assert.deepEqual(none.moved, []);
});

test("refreshing writes the manifest and tags the engine cache folders, and survives an unwritable target", () => {
  mkdirSync(join(agent, "cache"), { recursive: true });
  const file = manifestMod.backupManifestPath();
  assert.equal(file, join(agent, "backup-manifest.json"));
  assert.equal(manifestMod.refreshBackupMetadata(), file);
  assert.ok(existsSync(tagFile(join(agent, "cache"))));
  assert.equal(existsSync(join(agent, "cody-acp-trace")), false, "folders that are not there are not invented");
  assert.equal(manifestMod.readBackupManifest()?.roots.state, agent);
  assert.deepEqual(readdirSync(agent).filter((name) => name.endsWith(".tmp")), [], "no half-written file is left");
  // The parent of the target is a file: the write fails and refresh answers null instead of throwing.
  writeFileSync(join(root, "blocker"), "");
  assert.equal(manifestMod.refreshBackupMetadata(join(root, "blocker", "m.json")), null);
});

test("status reports data paths, last writes, the manifest, the trash and no quiet moment", async () => {
  mkdirSync(join(agent, "sessions", "proj"), { recursive: true });
  writeFileSync(join(agent, "agent.db"), "");
  mkdirSync(join(trash, "20261220T100000-abc123"), { recursive: true });
  const when = new Date("2026-12-19T08:00:00Z");
  utimesSync(join(agent, "agent.db"), when, when);
  const { getBackupStatus } = await jiti.import("./status.ts");
  const status = await getBackupStatus();
  assert.equal(status.v, 1);
  assert.deepEqual(status.paths, { state: agent, projects: home, trash, manifest: manifestMod.backupManifestPath() });
  assert.equal(status.manifestOnDisk, true);
  assert.equal(status.manifest.roots.projects, home);
  const byName = Object.fromEntries(status.lastWrite.map((item) => [item.name, item]));
  assert.equal(byName["Engine database"].mtimeMs, when.getTime());
  assert.equal(byName["Accounts"].exists, false);
  assert.equal(byName["Accounts"].mtimeMs, null);
  assert.equal(byName["Chats"].exists, true);
  assert.deepEqual({ exists: status.trash.exists, entries: status.trash.entries }, { exists: true, entries: 1 });
  assert.equal(status.quietMoment.supported, false);
  assert.ok(status.quietMoment.reason.length > 0);
  // The snapshot part depends on the host: either its health or a reason, never a failure of the route.
  assert.ok(status.snapshots.available === true ? typeof status.snapshots.visible === "boolean" : typeof status.snapshots.reason === "string");
});

test("GET /api/backup/status: an admin token works, a member's does not, nobody is refused with 401", async () => {
  process.env.CODY_REQUIRE_ACCOUNTS = "1";
  try {
    const request = (secret) => new Request("http://localhost/api/backup/status", { headers: secret ? { authorization: `Bearer ${secret}` } : {} });
    assert.equal((await GET(request(null))).status, 401);
    const admin = users.createUser({ username: "natekup-admin", fullName: "Admin", passwordHash: "x", role: "admin" });
    const member = users.createUser({ username: "just-a-member", fullName: "Member", passwordHash: "x", role: "member" });
    const adminToken = tokens.issueAccessToken(admin, "Natekup").secret;
    const memberToken = tokens.issueAccessToken(member, "Other").secret;
    const ok = await GET(request(adminToken));
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    const body = await ok.json();
    assert.equal(body.v, 1);
    assert.equal(body.quietMoment.supported, false);
    assert.equal((await GET(request(memberToken))).status, 403);
    assert.equal((await GET(request("cody_pat_not-a-real-token"))).status, 401);
  } finally {
    delete process.env.CODY_REQUIRE_ACCOUNTS;
  }
});
