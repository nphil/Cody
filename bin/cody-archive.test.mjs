// Moving a folder to the archive disk ends in deleting the original, so what matters is when that must NOT happen:
// any difference between the two trees, a program still using the folder, a copy on the same disk. The "archive disk"
// here is a folder on another filesystem (tmpfs); without one the tests that need two disks are skipped.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { adopt, back, readLedger } from "./cody-archive.mjs";

const here = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "cody-archive-")));
let elsewhere = null;
try {
  elsewhere = fs.realpathSync(fs.mkdtempSync("/dev/shm/cody-archive-"));
  if (fs.statSync(elsewhere).dev === fs.statSync(here).dev) elsewhere = null;
} catch {
  elsewhere = null;
}
after(() => {
  fs.rmSync(here, { recursive: true, force: true });
  if (elsewhere) fs.rmSync(elsewhere, { recursive: true, force: true });
});
const twoDisks = { skip: !elsewhere && "this machine has no second filesystem to test with" };

let counter = 0;
/** A folder with a few kinds of things in it and, on the other disk, an exact copy. */
function fixture() {
  const name = `f${++counter}`;
  const from = path.join(here, name, "old photos");
  const to = path.join(elsewhere, name);
  fs.mkdirSync(path.join(from, "2026", "empty"), { recursive: true });
  fs.writeFileSync(path.join(from, "2026", "a.jpg"), "first");
  fs.writeFileSync(path.join(from, "secret.txt"), "key", { mode: 0o600 });
  fs.symlinkSync("2026/a.jpg", path.join(from, "latest"));
  fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  return { from, to, ledger: path.join(here, name, "ledger.json") };
}

/** Nothing happened: the folder is still a real folder with its files, no link, no leftover beside it, nothing written down. */
function assertUntouched({ from, ledger }) {
  assert.equal(fs.lstatSync(from).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(from, "2026", "a.jpg"), "utf8"), "first");
  assert.deepEqual(fs.readdirSync(path.dirname(from)), ["old photos"]);
  assert.deepEqual(readLedger(ledger), []);
}

test("an identical copy takes the folder's place: a link stands there, the original is gone, the move is written down", twoDisks, async () => {
  const { from, to, ledger } = fixture();
  await adopt(from, to, { ledger, now: 1_797_970_000_000 });
  assert.equal(fs.readlinkSync(from), to);
  assert.equal(fs.readFileSync(path.join(from, "2026", "a.jpg"), "utf8"), "first", "the old path still opens the file");
  assert.deepEqual(fs.readdirSync(path.dirname(from)).sort(), ["ledger.json", "old photos"], "nothing is left beside it");
  const [entry] = readLedger(ledger);
  assert.deepEqual([entry.from, entry.to, entry.files, entry.movedAt], [from, to, 2, 1_797_970_000_000]);
});

for (const [what, spoil] of [
  ["one byte of a file", (to) => fs.writeFileSync(path.join(to, "2026", "a.jpg"), "firsT")],
  ["a missing file", (to) => fs.rmSync(path.join(to, "secret.txt"))],
  ["a missing empty folder", (to) => fs.rmdirSync(path.join(to, "2026", "empty"))],
  ["an extra file", (to) => fs.writeFileSync(path.join(to, "extra"), "")],
  ["where a link points", (to) => { fs.rmSync(path.join(to, "latest")); fs.symlinkSync("secret.txt", path.join(to, "latest")); }],
  ["permissions that would expose a private file", (to) => fs.chmodSync(path.join(to, "secret.txt"), 0o644)],
]) {
  test(`a copy that differs in ${what} is refused and nothing changes`, twoDisks, async () => {
    const fx = fixture();
    spoil(fx.to);
    await assert.rejects(adopt(fx.from, fx.to, { ledger: fx.ledger }), /not the same, so nothing was changed/);
    assertUntouched(fx);
  });
}

test("a folder a program works in is refused", twoDisks, async () => {
  const fx = fixture();
  const program = spawn("sleep", ["30"], { cwd: path.join(fx.from, "2026"), stdio: "ignore" });
  try {
    await new Promise((resolve) => program.once("spawn", resolve));
    await assert.rejects(adopt(fx.from, fx.to, { ledger: fx.ledger }), /sleep \(\d+\) is using/);
    assertUntouched(fx);
  } finally {
    program.kill("SIGKILL");
  }
});

test("a copy on the same disk, a missing copy and a folder that is already a link are refused", twoDisks, async () => {
  const fx = fixture();
  const near = path.join(path.dirname(path.dirname(fx.from)), "near");
  fs.cpSync(fx.from, near, { recursive: true });
  await assert.rejects(adopt(fx.from, near, { ledger: fx.ledger }), /same disk/);
  await assert.rejects(adopt(fx.from, `${fx.to}-nope`, { ledger: fx.ledger }), /does not exist/);
  assertUntouched(fx);
  await adopt(fx.from, fx.to, { ledger: fx.ledger });
  await assert.rejects(adopt(fx.from, fx.to, { ledger: fx.ledger }), /already a link/);
});

test("a folder comes back as it was, and the archive keeps its copy", twoDisks, async () => {
  const { from, to, ledger } = fixture();
  await adopt(from, to, { ledger });
  await back(from, { ledger });
  assert.equal(fs.lstatSync(from).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(from, "secret.txt"), "utf8"), "key");
  assert.equal(fs.statSync(path.join(from, "secret.txt")).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(to, "secret.txt")), true);
  assert.deepEqual(readLedger(ledger), []);
});

test("a damaged ledger stops the work instead of losing the list", twoDisks, async () => {
  const fx = fixture();
  fs.writeFileSync(fx.ledger, "{ half a");
  await assert.rejects(adopt(fx.from, fx.to, { ledger: fx.ledger }), SyntaxError);
  assert.equal(fs.lstatSync(fx.from).isDirectory(), true);
  assert.equal(fs.readFileSync(fx.ledger, "utf8"), "{ half a");
});
