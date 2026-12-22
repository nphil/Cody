#!/usr/bin/env node
/**
 * The disk scan behind Settings > Storage.
 *
 * Run as its own low-priority process (`nice` + `ionice`, started by
 * lib/disk/usage.ts), never inside the Cody server: a full walk of a 176 GB
 * home takes minutes and would stall every chat's file reads.
 *
 *   node bin/cody-disk-usage.mjs scan --spec '<json>' --out <file> --partial <file>
 *   node bin/cody-disk-usage.mjs measure <path>
 *
 * `scan` walks each root in the spec, lstat only (a link is never followed, a
 * folder on another device is never entered, file CONTENTS are never read):
 *  - a pruned size tree per root: the biggest entries per level a few levels
 *    deep, each folder with `changedMs` (the newest change anywhere inside) and
 *    `ownChangedMs` (the same without build output and `.git`: when a person's
 *    own files last changed);
 *  - the build output it met, decided by the spec's rules (the server's
 *    lib/disk/usage-rules.ts), so no second walk is needed;
 *  - the size of each `watch` folder, including one with another disk mounted
 *    there, which the tree itself never enters.
 * Sizes are ALLOCATED bytes (blocks x 512, like `du`), which is what a full
 * disk is made of.
 *
 * Progress (entries, bytes) is written atomically to `--partial` every few
 * seconds; the finished result goes to `--out` and the partial file is removed.
 * `measure` prints one JSON line for one path.
 *
 * The walk is synchronous on purpose: this process does nothing else, and one
 * blocking lstat costs a few microseconds where a promised one costs forty
 * (five million files: minutes instead of the better part of an hour).
 */
import fs from "node:fs";
import path from "node:path";

/** Entries between two looks at the clock. */
const CLOCK_EVERY = 512;
const FLUSH_MS = 4_000;
const DEFAULT_DEADLINE_MS = 45 * 60_000;
const MAX_LINKED_TRACKED = 1_000_000;

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  const flags = new Map();
  const positional = [];
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index].startsWith("--")) flags.set(rest[index].slice(2), rest[++index]);
    else positional.push(rest[index]);
  }
  return { mode, flags, positional };
}

function isMissing(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

function writeAtomic(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** `name` against an exact name or a `prefix-*` / `*-suffix` pattern. */
function nameMatches(pattern, name) {
  if (pattern.startsWith("*")) return name.length >= pattern.length && name.endsWith(pattern.slice(1));
  if (pattern.endsWith("*")) return name.length >= pattern.length && name.startsWith(pattern.slice(0, -1));
  return name === pattern;
}

/** One walk: `spec` says what to keep; `state` collects what it saw. */
function createWalker(spec, state) {
  const markers = new Set(spec.markers ?? []);
  const rules = spec.rules ?? [];
  const projectMarkers = spec.projectMarkers ?? [];
  const programFolders = new Set(spec.programFolders ?? []);
  const watch = new Set(spec.watch ?? []);
  const levels = spec.levels ?? [];
  const minBytes = spec.minBytes ?? 0;
  const maxCandidates = spec.maxCandidates ?? 0;
  const linked = new Set();

  const isBuildOutput = (name, parentMarks, ownMarks) =>
    !projectMarkers.some((marker) => ownMarks.includes(marker)) &&
    rules.some(
      (rule) =>
        rule.names.some((pattern) => nameMatches(pattern, name)) &&
        (rule.parentHasAny.length === 0 || rule.parentHasAny.some((marker) => parentMarks.includes(marker))) &&
        (rule.ownHasAny.length === 0 || rule.ownHasAny.some((marker) => ownMarks.includes(marker))),
    );

  const keepTop = (kids, depth) => kids.sort((a, b) => b.bytes - a.bytes).slice(0, levels[depth] ?? 0);

  /**
   * Size and newest change of everything beneath `dir`; `kids` holds the pruned
   * tree within `levels`. `look` says whether this folder may be build output
   * (`{name, parentMarks}`), null inside build output and outside the person's
   * folders; `homeRoot` marks a home folder, whose dot and program folders hold
   * installed tools.
   */
  function walkDir(dir, depth, look, homeRoot) {
    const empty = { bytes: 0, entries: 0, changedMs: 0, ownChangedMs: 0, newestMs: 0, marks: [], kids: [], build: false };
    if (state.stopped) {
      state.complete = false;
      return empty;
    }
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if (!isMissing(error)) state.complete = false;
      return empty;
    }
    const result = { bytes: 0, entries: 0, changedMs: 0, ownChangedMs: 0, newestMs: 0, marks: names.filter((name) => markers.has(name)), kids: [], build: false };
    result.build = look !== null && isBuildOutput(look.name, look.parentMarks, result.marks);
    const dirs = [];

    for (const name of names) {
      let stat;
      try {
        stat = fs.lstatSync(path.join(dir, name));
      } catch (error) {
        if (!isMissing(error)) state.complete = false;
        continue;
      }
      state.entries += 1;
      if (state.entries % CLOCK_EVERY === 0) state.tick();
      if (state.stopped) {
        state.complete = false;
        break;
      }
      result.entries += 1;
      result.changedMs = Math.max(result.changedMs, stat.mtimeMs);
      result.newestMs = Math.max(result.newestMs, stat.mtimeMs, stat.ctimeMs);
      if (stat.isDirectory()) {
        if (stat.dev !== state.rootDev) {
          state.crossedDevice = true;
          continue;
        }
        const own = stat.blocks * 512;
        result.bytes += own;
        state.bytes += own;
        dirs.push({ name, own, mtimeMs: stat.mtimeMs });
        continue;
      }
      let size = stat.blocks * 512;
      if (stat.nlink > 1) {
        const key = `${stat.dev}:${stat.ino}`;
        if (linked.has(key)) size = 0;
        else if (linked.size < MAX_LINKED_TRACKED) linked.add(key);
      }
      state.files += 1;
      result.bytes += size;
      state.bytes += size;
      result.ownChangedMs = Math.max(result.ownChangedMs, stat.mtimeMs);
      if (depth < levels.length && size >= Math.max(minBytes, 1)) result.kids.push({ name, bytes: size, changedMs: stat.mtimeMs, dir: false });
    }

    const children = dirs.map(({ name, own, mtimeMs }) => {
      const full = path.join(dir, name);
      const program = homeRoot && (name.startsWith(".") || programFolders.has(name));
      const sub = walkDir(full, depth + 1, look === null || result.build || program ? null : { name, parentMarks: result.marks }, false);
      const bytes = sub.bytes + own;
      const ownChangedMs = Math.max(mtimeMs, sub.ownChangedMs);
      result.bytes += sub.bytes;
      result.entries += sub.entries;
      result.changedMs = Math.max(result.changedMs, sub.changedMs);
      result.newestMs = Math.max(result.newestMs, sub.newestMs);
      if (watch.has(full)) state.watched[full] = { bytes, changedMs: Math.max(mtimeMs, sub.changedMs) };
      if (sub.build) {
        state.candidates.push({ path: full, bytes, changedMs: Math.max(mtimeMs, sub.changedMs), marks: sub.marks, parentMarks: result.marks });
        if (state.candidates.length > maxCandidates * 2) {
          state.candidates.sort((a, b) => b.bytes - a.bytes);
          state.candidates.length = maxCandidates;
        }
      } else if (name !== ".git") {
        result.ownChangedMs = Math.max(result.ownChangedMs, ownChangedMs);
      }
      const node = { name, bytes, changedMs: sub.changedMs, ownChangedMs, dir: true };
      if (depth + 1 < levels.length) node.children = keepTop(sub.kids, depth + 1);
      return node;
    });

    for (const child of children) if (child.bytes >= minBytes && depth < levels.length) result.kids.push(child);
    return result;
  }

  /** One whole folder as a tree node, its own blocks included. */
  function walkRoot(target, stat, homeRoot) {
    state.rootDev = stat.dev;
    const result = walkDir(target, 0, homeRoot ? { name: "", parentMarks: [] } : null, homeRoot);
    const bytes = result.bytes + stat.blocks * 512;
    const changedMs = Math.max(result.changedMs, stat.mtimeMs);
    if (watch.has(target)) state.watched[target] = { bytes, changedMs };
    return { name: target, bytes, changedMs, ownChangedMs: Math.max(result.ownChangedMs, stat.mtimeMs), dir: true, children: keepTop(result.kids, 0) };
  }

  return { walkDir, walkRoot, watch };
}

function newState() {
  return { stopped: false, tick: () => {}, complete: true, crossedDevice: false, entries: 0, files: 0, bytes: 0, rootDev: 0, candidates: [], watched: {} };
}

function runScan(flags) {
  const spec = JSON.parse(flags.get("spec") ?? "{}");
  const out = flags.get("out");
  const partialFile = flags.get("partial");
  if (!out || !partialFile || !Array.isArray(spec.roots)) {
    console.error("scan needs --spec (with roots), --out and --partial");
    process.exit(2);
  }
  const startedAt = Date.now();
  const state = newState();
  const { walkRoot, watch } = createWalker(spec, state);
  const roots = [];

  const head = (finished) => ({
    version: 2,
    volume: spec.volume,
    startedAt,
    finishedAt: finished ? Date.now() : null,
    complete: finished ? state.complete : false,
    entries: state.entries,
    scannedBytes: state.bytes,
  });

  let flushedAt = 0;
  const flush = () => {
    flushedAt = Date.now();
    try {
      writeAtomic(partialFile, head(false));
    } catch {
      // A full disk must not kill the scan; the next tick tries again.
    }
  };
  const deadline = startedAt + (spec.deadlineMs ?? DEFAULT_DEADLINE_MS);
  state.tick = () => {
    const now = Date.now();
    if (now >= deadline) state.stopped = true;
    if (now - flushedAt >= FLUSH_MS) flush();
  };
  flush();

  let volumeDev = null;
  for (const root of spec.roots) {
    let top;
    try {
      top = fs.lstatSync(root.path);
    } catch {
      continue;
    }
    if (!top.isDirectory()) continue;
    volumeDev ??= top.dev;
    roots.push({ path: root.path, label: root.label, node: walkRoot(root.path, top, root.label === "home") });
  }
  // Watched folders the walk never entered because another disk is mounted there.
  for (const target of watch) {
    if (state.watched[target] || volumeDev === null) continue;
    try {
      const top = fs.lstatSync(target);
      if (!top.isDirectory() || top.dev === volumeDev || fs.realpathSync(target) !== target) continue;
      walkRoot(target, top, false);
      state.watched[target].mount = true;
    } catch {
      // Not there, or unreadable: nothing to report.
    }
  }
  writeAtomic(out, { ...head(true), roots, candidates: state.candidates.sort((a, b) => b.bytes - a.bytes).slice(0, spec.maxCandidates ?? 0), watched: state.watched });
  fs.rmSync(partialFile, { force: true });
}

function runMeasure(target) {
  const state = newState();
  const answer = (extra) => process.stdout.write(`${JSON.stringify({ bytes: 0, entries: 0, files: 0, newestMs: 0, changedMs: 0, ...extra })}\n`);
  let top;
  try {
    top = fs.lstatSync(target);
  } catch (error) {
    answer({ complete: isMissing(error), missing: isMissing(error), crossedDevice: false });
    return;
  }
  state.rootDev = top.dev;
  if (!top.isDirectory()) {
    answer({ bytes: top.blocks * 512, entries: 1, files: 1, newestMs: Math.max(top.mtimeMs, top.ctimeMs), changedMs: top.mtimeMs, complete: true, crossedDevice: false });
    return;
  }
  const { walkDir } = createWalker({}, state);
  const result = walkDir(target, 0, null, false);
  answer({
    bytes: result.bytes + top.blocks * 512,
    entries: result.entries + 1,
    files: state.files,
    newestMs: Math.max(result.newestMs, top.mtimeMs, top.ctimeMs),
    changedMs: Math.max(result.changedMs, top.mtimeMs),
    complete: state.complete,
    crossedDevice: state.crossedDevice,
  });
}

const { mode, flags, positional } = parseArgs(process.argv.slice(2));
if (mode === "scan") runScan(flags);
else if (mode === "measure" && positional[0]) runMeasure(positional[0]);
else {
  console.error("usage: cody-disk-usage.mjs scan --spec <json> --out <file> --partial <file> | measure <path>");
  process.exit(2);
}
