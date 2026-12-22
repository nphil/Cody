#!/usr/bin/env node
/**
 * Folders that live on the archive disk, with a link in their old place.
 *
 *   node bin/cody-archive.mjs adopt <folder> <its copy on the archive disk>
 *   node bin/cody-archive.mjs back <folder>
 *   node bin/cody-archive.mjs list
 *
 * The archive is usually mounted read-only here, so that nothing an agent runs
 * can delete from it: whoever may write to that disk copies the folder there,
 * and `adopt` does the rest. It compares every file of the two trees by
 * content, and only when they are the same puts a link in the folder's place,
 * writes it down in the ledger and deletes the original. Any difference, any
 * file it cannot read and any program still using the folder stops it before
 * something is changed. `back` copies a folder back, compares it the same way,
 * and replaces the link; the copy on the archive disk stays.
 *
 * The ledger is `<agent dir>/cody-archive.json`: Settings › Storage lists it
 * (lib/disk/archive.ts) and the backup manifest carries it (lib/backup).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const HASH_AT_ONCE = 4;
const DIFFERENCES_SHOWN = 20;

/** Something that stops the work before anything was changed. */
export class ArchiveRefusal extends Error {}

export function ledgerPath() {
  return path.join(process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".omp", "agent"), "cody-archive.json");
}

export function readLedger(file = ledgerPath()) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const parsed = JSON.parse(text);
  return Array.isArray(parsed?.folders) ? parsed.folders : [];
}

function writeLedger(folders, file = ledgerPath()) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ v: 1, folders }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** Everything beneath `root` by relative path: what kind it is, its size and permissions, where a link points. */
export function listTree(root) {
  const entries = new Map();
  const pending = [""];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const child of fs.readdirSync(path.join(root, dir))) {
      const relative = dir ? `${dir}/${child}` : child;
      const full = path.join(root, relative);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        entries.set(relative, { kind: "folder", mode: stat.mode });
        pending.push(relative);
      } else if (stat.isSymbolicLink()) entries.set(relative, { kind: "link", target: fs.readlinkSync(full) });
      else if (stat.isFile()) entries.set(relative, { kind: "file", mode: stat.mode, size: stat.size, blocks: stat.blocks });
      else throw new ArchiveRefusal(`${full} is not a file, a folder or a link. Such things cannot be archived.`);
    }
  }
  return entries;
}

async function hashFile(file) {
  const hash = createHash("sha256");
  await pipeline(fs.createReadStream(file, { highWaterMark: 1024 * 1024 }), hash);
  return hash.digest("hex");
}

/** What differs between two trees, as plain lines; empty when they are the same down to the last byte. */
export async function compareTrees(original, copy) {
  const left = listTree(original);
  const right = listTree(copy);
  const differences = [];
  const files = [];
  for (const [name, entry] of left) {
    const other = right.get(name);
    if (!other) differences.push(`missing in the copy: ${name}`);
    else if (other.kind !== entry.kind) differences.push(`a ${entry.kind} here, a ${other.kind} in the copy: ${name}`);
    else if (entry.kind === "link" && other.target !== entry.target) differences.push(`the link points elsewhere: ${name}`);
    else if (entry.kind !== "link" && (other.mode & 0o7777) !== (entry.mode & 0o7777)) differences.push(`other permissions: ${name}`);
    else if (entry.kind === "file" && other.size !== entry.size) differences.push(`other size: ${name}`);
    else if (entry.kind === "file") files.push(name);
  }
  for (const name of right.keys()) {
    if (!left.has(name)) differences.push(`only in the copy: ${name}`);
  }
  if (differences.length === 0) {
    const queue = [...files];
    await Promise.all(Array.from({ length: HASH_AT_ONCE }, async () => {
      for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
        const [a, b] = await Promise.all([hashFile(path.join(original, name)), hashFile(path.join(copy, name))]);
        if (a !== b) differences.push(`other content: ${name}`);
      }
    }));
  }
  const kept = [...left.values()].filter((entry) => entry.kind === "file");
  return { differences, files: kept.length, bytes: kept.reduce((sum, entry) => sum + entry.blocks * 512, 0) };
}

/** A running program that works in `folder` or has something in it open, as `name (pid)`; null when none does. */
export function programUsing(folder) {
  let pids;
  try {
    pids = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return null;
  }
  const inside = (target) => target === folder || target.startsWith(`${folder}/`);
  for (const pid of pids) {
    if (Number(pid) === process.pid) continue;
    const links = [`/proc/${pid}/cwd`];
    try {
      for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) links.push(`/proc/${pid}/fd/${fd}`);
    } catch {
      // Gone meanwhile, or not ours to look at.
    }
    for (const link of links) {
      try {
        if (inside(fs.readlinkSync(link))) return `${fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim()} (${pid})`;
      } catch {
        // The same: a process that ended while we looked.
      }
    }
  }
  return null;
}

function realFolder(given, what) {
  const folder = path.resolve(given ?? "");
  let stat;
  try {
    stat = fs.lstatSync(folder);
  } catch {
    throw new ArchiveRefusal(`${what} does not exist: ${folder}`);
  }
  if (stat.isSymbolicLink()) throw new ArchiveRefusal(`${folder} is already a link, to ${fs.readlinkSync(folder)}`);
  if (!stat.isDirectory()) throw new ArchiveRefusal(`${folder} is not a folder`);
  if (fs.realpathSync(folder) !== folder) throw new ArchiveRefusal(`${folder} goes through a link; give its real path`);
  return { folder, dev: stat.dev };
}

function refuseDifferences(result) {
  if (result.differences.length === 0) return;
  const shown = result.differences.slice(0, DIFFERENCES_SHOWN).map((line) => `  ${line}`).join("\n");
  const rest = result.differences.length - DIFFERENCES_SHOWN;
  throw new ArchiveRefusal(`The two are not the same, so nothing was changed:\n${shown}${rest > 0 ? `\n  and ${rest} more` : ""}`);
}

/** Put a link to `to` in the place of `from`, once the two hold the same. */
export async function adopt(given, givenCopy, { now = Date.now(), ledger = ledgerPath() } = {}) {
  const { folder: from, dev } = realFolder(given, "The folder");
  const { folder: to, dev: copyDev } = realFolder(givenCopy, "The copy");
  if (dev === copyDev) throw new ArchiveRefusal("Both are on the same disk, so this would free nothing");
  const folders = readLedger(ledger);
  const user = programUsing(from);
  if (user) throw new ArchiveRefusal(`${user} is using ${from}`);
  const result = await compareTrees(from, to);
  refuseDifferences(result);

  // The original is only renamed until the link stands and leads to the copy.
  const aside = `${from}.archived-${now.toString(36)}`;
  fs.renameSync(from, aside);
  try {
    fs.symlinkSync(to, from);
    fs.readdirSync(from);
    writeLedger([...folders.filter((entry) => entry.from !== from), { from, to, files: result.files, bytes: result.bytes, movedAt: now }], ledger);
  } catch (error) {
    fs.rmSync(from, { force: true });
    fs.renameSync(aside, from);
    throw error;
  }
  await fs.promises.rm(aside, { recursive: true, force: true, maxRetries: 3 });
  return { from, to, files: result.files, bytes: result.bytes };
}

/** Bring an archived folder back to the fast disk; the archive keeps its copy. */
export async function back(given, { ledger = ledgerPath() } = {}) {
  const from = path.resolve(given ?? "");
  const folders = readLedger(ledger);
  const entry = folders.find((candidate) => candidate.from === from);
  if (!entry) throw new ArchiveRefusal(`${from} is not in the archive's list`);
  if (!fs.lstatSync(from, { throwIfNoEntry: false })?.isSymbolicLink()) throw new ArchiveRefusal(`${from} is not a link any more; nothing was changed`);
  const incoming = `${from}.coming-back`;
  await fs.promises.rm(incoming, { recursive: true, force: true });
  try {
    await fs.promises.cp(entry.to, incoming, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    refuseDifferences(await compareTrees(entry.to, incoming));
  } catch (error) {
    await fs.promises.rm(incoming, { recursive: true, force: true });
    throw error;
  }
  fs.rmSync(from);
  fs.renameSync(incoming, from);
  writeLedger(folders.filter((candidate) => candidate !== entry), ledger);
  return { from, to: entry.to };
}

const gigabytes = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

async function main([command, ...rest]) {
  if (command === "adopt" && rest.length === 2) {
    const done = await adopt(rest[0], rest[1]);
    console.log(`${done.from} is now a link to ${done.to} (${done.files} files, ${gigabytes(done.bytes)}, all compared)`);
  } else if (command === "back" && rest.length === 1) {
    const done = await back(rest[0]);
    console.log(`${done.from} is a normal folder again; ${done.to} is still in the archive`);
  } else if (command === "list" && rest.length === 0) {
    for (const entry of readLedger()) console.log(`${entry.from} -> ${entry.to}  ${gigabytes(entry.bytes)}, ${entry.files} files, ${new Date(entry.movedAt).toISOString().slice(0, 10)}`);
  } else {
    console.error("usage: cody-archive.mjs adopt <folder> <copy on the archive disk> | back <folder> | list");
    process.exitCode = 2;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof ArchiveRefusal ? error.message : error);
    process.exitCode = 1;
  });
}
