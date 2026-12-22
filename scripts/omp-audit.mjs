#!/usr/bin/env node
/**
 * What changed between two omp releases, in the places Cody depends on. The
 * first step of every omp update (docs/agents/engines.md, "Following omp
 * releases"); it reads two staged installs and never touches the live engine,
 * its agent dir or a real login.
 *
 * usage: node scripts/omp-audit.mjs [OLD] [NEW] [--dir <staging dir>] [--no-size]
 *
 *   OLD    default: `verifiedVersion` in lib/harness/omp.ts
 *   NEW    default: npm `latest`
 *   --dir  where the installs live as `omp-<version>` (default ~/toolchains); a missing one is installed
 *   --no-size  skip the request-size measurement (two real children per release against a fake server)
 *
 * Prints: the changelog, changed source files that are not terminal-only, the
 * RPC / prompt / models.yml-api / session-entry differences, settings added,
 * removed or retyped (Cody's own loader), and bytes per request for the main
 * chat and a `task` helper.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";
import { startLab } from "../lib/omp/fixtures/model-controls/rpc-lab.mjs";

const PACKAGE = "@oh-my-pi/pi-coding-agent";
const argv = process.argv.slice(2);
const dirAt = argv.indexOf("--dir");
const staging = dirAt >= 0 ? path.resolve(argv.splice(dirAt, 2)[1]) : path.join(os.homedir(), "toolchains");
const measure = !argv.includes("--no-size");
const [oldArg, newArg] = argv.filter((arg) => !arg.startsWith("--"));
const repo = path.resolve(import.meta.dirname, "..");
const VERSION = /^\d+\.\d+\.\d+$/;

const oldVersion = oldArg ?? /verifiedVersion: "([^"]+)"/.exec(readFileSync(path.join(repo, "lib/harness/omp.ts"), "utf8"))?.[1];
const newVersion = newArg ?? execFileSync("npm", ["view", PACKAGE, "version"], { encoding: "utf8" }).trim();
for (const version of [oldVersion, newVersion]) if (!VERSION.test(version ?? "")) throw new Error(`Not a version: ${version}`);

function stage(version) {
  const prefix = path.join(staging, `omp-${version}`);
  const root = path.join(prefix, "lib/node_modules", PACKAGE);
  if (!existsSync(root)) execFileSync("npm", ["install", "-g", "--prefix", prefix, `${PACKAGE}@${version}`, "--no-audit", "--no-fund"], { stdio: ["ignore", "ignore", "inherit"] });
  return { version, root, bin: path.join(prefix, "bin/omp") };
}
const before = stage(oldVersion);
const after = stage(newVersion);

const section = (title) => console.log(`\n## ${title}`);
const list = (rows) => console.log(rows.length ? rows.map((row) => `- ${row}`).join("\n") : "- none");
const diff = (args) => spawnSync("diff", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
const clip = (text, width = 260) => text.split("\n").map((line) => line.slice(0, width)).join("\n");

section(`omp ${oldVersion} -> ${newVersion}: changelog`);
const changelog = readFileSync(path.join(after.root, "CHANGELOG.md"), "utf8");
const from = changelog.indexOf(`## [${newVersion}]`);
const to = changelog.indexOf(`## [${oldVersion}]`);
console.log(from < 0 ? "- not found" : clip(changelog.slice(from, to > from ? to : undefined).trim(), 420));

/** `src` files that differ, by path; the terminal's own drawing code is left out (Cody never runs it). */
const TERMINAL_ONLY = /^(?:ui|modes\/(?:controllers|view-model|components|interactive)|[a-z]+-bench)\//;
function changedSources(oldRoot, newRoot) {
  return diff(["-rq", path.join(oldRoot, "src"), path.join(newRoot, "src")]).split("\n").flatMap((line) => {
    const only = /^Only in (.*): (.*)$/.exec(line);
    const file = only ? path.join(only[1], only[2]) : /^Files (.*) and /.exec(line)?.[1];
    if (!file) return [];
    const added = file.startsWith(newRoot);
    const relative = path.relative(path.join(added ? newRoot : oldRoot, "src"), file);
    return TERMINAL_ONLY.test(relative) ? [] : [only ? `${relative} (${added ? "added" : "removed"})` : relative];
  });
}
section("changed source files (terminal drawing code left out)");
list(changedSources(before.root, after.root));
for (const dependency of ["pi-ai", "pi-agent-core", "pi-mnemopi"]) {
  const inside = (release) => path.join(release.root, "node_modules/@oh-my-pi", dependency);
  if (existsSync(path.join(inside(before), "src")) && existsSync(path.join(inside(after), "src"))) list(changedSources(inside(before), inside(after)).map((file) => `${dependency}/${file}`));
}

for (const [title, folder] of [["RPC (src/modes/rpc)", "src/modes/rpc"], ["prompts (src/prompts)", "src/prompts"]]) {
  section(title);
  console.log(clip(diff(["-rU0", path.join(before.root, folder), path.join(after.root, folder)]).replaceAll(staging + "/", "").trim()) || "- identical");
}

function sources(root) {
  return readdirSync(path.join(root, "src"), { recursive: true }).filter((file) => /\.tsx?$/.test(file)).map((file) => readFileSync(path.join(root, "src", file), "utf8"));
}
const matches = (texts, pattern) => new Set(texts.flatMap((text) => [...text.matchAll(pattern)].map((match) => match[1])));
function setDiff(title, oldSet, newSet) {
  section(title);
  list([...[...newSet].filter((value) => !oldSet.has(value)).map((value) => `added ${value}`), ...[...oldSet].filter((value) => !newSet.has(value)).map((value) => `removed ${value}`)]);
}
const [oldTexts, newTexts] = [sources(before.root), sources(after.root)];
const CUSTOM_TYPE = /(?:customType:\s*|_(?:CUSTOM|MESSAGE|ENTRY)_TYPE\s*=\s*)"([a-z][\w-]+)"/g;
setDiff("custom entry / message types (new hidden ones need HIDDEN_CUSTOM_TYPES)", matches(oldTexts, CUSTOM_TYPE), matches(newTexts, CUSTOM_TYPE));
const apis = (release) => matches([/"openai-completions" \|[^\n]*/.exec(readFileSync(path.join(release.root, "src/config/models-config-schema-bundle.ts"), "utf8"))?.[0] ?? ""], /"([^"]+)"/g);
setDiff("models.yml api values (lib/model-kinds.ts)", apis(before), apis(after));

section("settings (Cody's own loader)");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { loadOmpRegistrySettings } = await jiti.import("../lib/omp/package-source.ts");
const settings = (release) => {
  const { definitions, error } = loadOmpRegistrySettings(release.root);
  if (!definitions) throw new Error(`omp ${release.version}: ${error}`);
  return new Map(definitions.map((entry) => [String(entry.path ?? entry.key ?? entry.id), JSON.stringify({ type: entry.type, default: entry.default, values: entry.values })]));
};
const [oldSettings, newSettings] = [settings(before), settings(after)];
console.log(`${oldSettings.size} -> ${newSettings.size} definitions`);
list([
  ...[...newSettings].filter(([key]) => !oldSettings.has(key)).map(([key, shape]) => `added ${key} ${shape}`),
  ...[...oldSettings].filter(([key]) => !newSettings.has(key)).map(([key]) => `removed ${key}`),
  ...[...newSettings].filter(([key, shape]) => oldSettings.has(key) && oldSettings.get(key) !== shape).map(([key, shape]) => `changed ${key} ${oldSettings.get(key)} -> ${shape}`),
]);

/** Bytes omp sends for one main-chat prompt and for the `task` helper it starts. */
async function requestSizes(release) {
  const lab = await startLab(release.bin);
  try {
    let spawned = false;
    lab.mock.setReply(() => {
      if (spawned) return [{ type: "text", text: "OK" }];
      spawned = true;
      return [{ type: "tool_use", id: "toolu_audit", name: "task", input: { agent: "task", task: "do the thing", solutionSpace: "none" } }];
    });
    const start = lab.frames.length;
    await lab.send({ type: "prompt", message: "measure" });
    await lab.settled({ from: start, timeoutMs: 60_000 });
    const size = (body) => JSON.stringify([body.system, body.tools]).length;
    const bodies = lab.mock.requests.map((request) => request.body).filter((body) => body.tools?.length);
    const isHelper = (body) => JSON.stringify(body.messages?.[0] ?? "").includes("do the thing");
    const main = size(bodies.find((body) => !isHelper(body)));
    const helper = size(bodies.find(isHelper));
    return { main, helper };
  } finally { await lab.stop(); }
}
if (measure) {
  section("request size: system prompt + tools, bytes (about 4 bytes per token)");
  const [oldSize, newSize] = [await requestSizes(before), await requestSizes(after)];
  list(["main", "helper"].map((kind) => `${kind}: ${oldSize[kind]} -> ${newSize[kind]} (${newSize[kind] - oldSize[kind]} bytes, about ${Math.round((newSize[kind] - oldSize[kind]) / 4)} tokens)`));
}
