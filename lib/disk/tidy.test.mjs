import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { tidyStorage } = await jiti.import("./tidy.ts");
const { readScan, scanSpec, usageFiles } = await jiti.import("./usage.ts");
const { PathMentions } = await jiti.import("./mentions.ts");
const { removeTree } = await jiti.import("./walk.ts");

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cody-tidy-test-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const home = path.join(base, "home");
const context = { home, agentDir: path.join(base, "agent"), tmpDir: path.join(base, "tmp") };
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = context.agentDir;
const scanner = path.resolve(import.meta.dirname, "../../bin/cody-disk-usage.mjs");

const DAY = 86_400_000;
const NOW = Date.now() + 40 * DAY;
const at = (rel) => path.join(home, rel);

/** A file whose last change is `ageDays` before the pass runs, and its folders with it. */
function put(rel, ageDays = 40) {
  const file = at(rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "x".repeat(2000));
  const when = new Date(NOW - ageDays * DAY);
  for (let entry = file; entry !== home; entry = path.dirname(entry)) fs.utimesSync(entry, when, when);
}

/** Old and new projects and caches, with a real scan of them. */
function build() {
  fs.rmSync(base, { recursive: true, force: true });
  for (const dir of Object.values(context)) fs.mkdirSync(dir, { recursive: true });
  put(".cache/pip/http/a");
  put(".cache/go-build/b", 2);
  put(".npm/_cacache/c");
  put("old/Cargo.toml");
  put("old/package.json");
  put("old/target/debug/app");
  put("old/node_modules/dep/index.js");
  put("fresh/Cargo.toml");
  put("fresh/target/debug/app");
  put("fresh/src/main.rs", 2);
  put("named/Cargo.toml");
  put("named/target/release/server");
  fs.writeFileSync(path.join(context.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { a: { command: "~/named/target/release/server" }, b: { command: "npx", env: { npm_config_cache: `${home}/.npm/_cacache` } } } }));
  const files = usageFiles();
  const spec = { ...scanSpec(context), minBytes: 1, deadlineMs: 60_000 };
  execFileSync(process.execPath, [scanner, "scan", "--spec", JSON.stringify(spec), "--out", files.result, "--partial", files.partial]);
}

function environment(over = {}) {
  return {
    clear: {
      context,
      liveSessions: () => ({ ids: new Set(), cwds: new Set(), dirs: new Set() }),
      processes: async () => new PathMentions([{ path: home }]),
      measure: async (folder) => JSON.parse(execFileSync(process.execPath, [scanner, "measure", folder], { encoding: "utf8" }).trim().split("\n").pop()),
      remove: removeTree,
      isMountPoint: () => false,
      uvClean: null,
      now: () => NOW,
    },
    scan: () => ({ ...readScan(), finishedAt: NOW - 3_600_000 }),
    prune: null,
    diskSpace: () => null,
    ...over,
  };
}

async function tidy({ env = environment(), settings = { downloadsIdleDays: 30, buildIdleDays: 21 }, now = NOW, diskLevel = "ok" } = {}) {
  const removed = [];
  const errors = [];
  await tidyStorage({ now, dryRun: false, deadline: Date.now() + 60_000, settings, diskLevel, env, removed: (removal) => removed.push(removal), error: (message) => errors.push(message) });
  assert.deepEqual(errors, []);
  return removed.map((removal) => [path.relative(home, removal.path), removal.reason]).sort();
}

test("idle downloads and compiled output of quiet projects go; dependencies, recent work and configured paths stay", async () => {
  build();
  assert.deepEqual(await tidy(), [
    [".cache/pip", "download-idle"],
    ["old/target", "build-idle"],
  ]);
  for (const kept of ["old/node_modules", "fresh/target", "named/target", ".cache/go-build", ".npm/_cacache"]) assert.equal(fs.existsSync(at(kept)), true, kept);
  assert.equal(fs.existsSync(at("old/Cargo.toml")), true);
});

test("0 means never", async () => {
  build();
  assert.deepEqual(await tidy({ settings: { downloadsIdleDays: 0, buildIdleDays: 0 } }), []);
});

test("an old scan decides nothing", async () => {
  build();
  assert.deepEqual(await tidy({ env: environment({ scan: () => ({ ...readScan(), finishedAt: NOW - 4 * DAY }) }) }), []);
});

test("uv is pruned weekly, and daily while the disk is low", async () => {
  build();
  let prunes = 0;
  const env = environment({ scan: () => null, prune: async () => (prunes++, { ok: true, output: "Removed 10 files (1.5GiB)" }) });
  assert.deepEqual(await tidy({ env }), [[".cache/uv", "download-idle"]]);
  await tidy({ env, now: NOW + 2 * DAY });
  assert.equal(prunes, 1);
  await tidy({ env, now: NOW + 2 * DAY, diskLevel: "low" });
  assert.equal(prunes, 2);
  await tidy({ env, now: NOW + 10 * DAY });
  assert.equal(prunes, 3);
});

test("a cache disk over 85% full is emptied, longest unused first, until it is under 60%", async () => {
  build();
  const GB = 1024 ** 3;
  let used = 90;
  const env = environment({
    scan: () => {
      const scan = { ...readScan(), finishedAt: NOW - 3_600_000 };
      for (const rel of [".cache/pip", ".cache/go-build"]) scan.watched[at(rel)].mount = true;
      return scan;
    },
    diskSpace: () => ({ totalBytes: 100 * GB, usedBytes: used * GB }),
  });
  env.clear.isMountPoint = (folder) => folder === at(".cache/pip") || folder === at(".cache/go-build");
  const remove = env.clear.remove;
  env.clear.remove = async (folder) => {
    used = 50;
    await remove(folder);
  };
  assert.deepEqual(await tidy({ env, settings: { downloadsIdleDays: 30, buildIdleDays: 0 } }), [[".cache/pip", "download-idle"]]);
  assert.deepEqual(fs.readdirSync(at(".cache/pip")), [], "a mount point is emptied, not removed");
  assert.equal(fs.existsSync(at(".cache/go-build/b")), true, "enough room after the first");
});
