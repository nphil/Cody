// Mechanical drift guard for the docs an outside reader starts from.
// Deterministic: reads files only (no network, no git). It checks FACTS that
// can be checked by a program; whether the prose is still true stays a review
// duty (AGENTS.md "Documentation stays current").
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");

// Deliberately not documented one by one: tests sit beside their module.
const TEST_FILE = /\.test\.(mjs|ts)$/;

function walk(dir, out = []) {
  for (const name of readdirSync(join(root, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}

// Dynamic segments are written three ways across the docs ([id], <id>, {id}).
const normaliseRoute = (s) => s.replace(/\[\.\.\.\w+\]|\[\w+\]|<[^>/]+>|\{[^}/]+\}/g, "*");

// Backticked repo paths in a doc. Patterns, placeholders and other tools' paths must be worded
// without backticks (or with a `<placeholder>`/glob), so every checked token is a real file here.
function citedPaths(text) {
  const tops = "app|lib|bin|components|hooks|docs|scripts|docker|desktop|public|\\.github|\\.gitea|\\.claude";
  const cited = new Set();
  for (const m of text.matchAll(/`([^`\s]+)`/g)) {
    const token = m[1].replace(/:\d+(-\d+)?$/, "").replace(/[.,;]+$/, "");
    // Root documents by name; `SKILL.md`, `RULES.md` etc. are other tools' file names, not files here.
    const isRepoPath = new RegExp(`^(${tops})/`).test(token) || ["README.md", "AGENTS.md", "CLAUDE.md", "DESIGN.md", "CONTRIBUTING.md", "proxy.ts", "instrumentation.ts", "package.json", "next.config.ts"].includes(token);
    if (!isRepoPath || /[*<>{}$]|\.\.\./.test(token)) continue;
    cited.add(token);
  }
  return cited;
}

for (const [doc, minimum] of [["docs/ARCHITECTURE.md", 50], ["DESIGN.md", 3], ["AGENTS.md", 100]]) {
  test(`every path cited in ${doc} exists`, () => {
    const cited = citedPaths(read(doc));
    assert.ok(cited.size >= minimum, `expected ${doc} to cite at least ${minimum} repo paths`);
    const missing = [...cited].filter((p) => !existsSync(join(root, p)));
    assert.deepEqual(missing, [], `${doc} cites paths that do not exist (fix or remove the citation; word another tool's path without backticks): ${missing.join(", ")}`);
  });
}

test("every app/api route is listed in docs/api.md", () => {
  const doc = normaliseRoute(read("docs/api.md"));
  const missing = walk("app/api")
    .filter((f) => f.endsWith("/route.ts"))
    .map((f) => normaliseRoute("/" + relative("app", f).replace(/\/route\.ts$/, "")))
    // The route must stand alone: `/api/disk` is not documented by `/api/disk/usage`.
    .filter((route) => !new RegExp(`${route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w*-]|/[\\w*])`).test(doc));
  assert.deepEqual(missing, [], `routes missing from docs/api.md (add a row or a line saying what it is and who may call it): ${missing.join(", ")}`);
});

test("every bin/ file and top-level lib/ entry is named in docs/agents/file-map.md", () => {
  const map = read("docs/agents/file-map.md");
  const missing = [];
  for (const name of readdirSync(join(root, "bin"))) {
    if (TEST_FILE.test(name)) continue;
    if (!map.includes(name)) missing.push(`bin/${name}`);
  }
  for (const name of readdirSync(join(root, "lib"))) {
    if (TEST_FILE.test(name)) continue;
    const isDir = statSync(join(root, "lib", name)).isDirectory();
    const found = isDir ? map.includes(`lib/${name}/`) || new RegExp(`^\\s*${name}/`, "m").test(map) : map.includes(name);
    if (!found) missing.push(isDir ? `lib/${name}/` : `lib/${name}`);
  }
  assert.deepEqual(missing, [], `entries missing from docs/agents/file-map.md (add one line each; also AGENTS.md File Map): ${missing.join(", ")}`);
});
