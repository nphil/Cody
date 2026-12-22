import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { HOME_CACHES, REBUILD_RULES, isProjectFolderName, isWithin, labelFor, matchRebuildRule } = await jiti.import("./usage-rules.ts");

const context = { home: "/h" };
const label = (path, parentMarks = [], ownMarks = []) => labelFor({ path, parentMarks, ownMarks }, context);

test("build output is recognised only when the folder around or inside it says what builds it", () => {
  assert.equal(label("/h/p/target", ["Cargo.toml"])?.rule, "cargo-target");
  assert.equal(label("/h/p/target", ["package.json"]), null, "a target next to a package.json is not Cargo's");
  assert.equal(label("/h/p/target", []), null, "a bare target folder is somebody's folder");
  // Cargo writes .rustc_info.json into a target directory wherever it was put.
  assert.equal(label("/h/p/rust/target-fast", [], [".rustc_info.json"])?.rule, "cargo-target");
  assert.equal(label("/h/p/rust/target-fast", ["Cargo.toml"], []), null, "a renamed folder without it is not");
  assert.equal(label("/h/p/node_modules", ["package.json"])?.rule, "node-modules");
  assert.equal(label("/h/p/node_modules", []), null);
  assert.equal(label("/h/p/.venv", ["pyproject.toml"], ["pyvenv.cfg"])?.rule, "python-venv");
  assert.equal(label("/h/p/.venv", [], ["pyvenv.cfg"]), null, "an environment with no project beside it is left alone");
  for (const rule of REBUILD_RULES) assert.equal(label(`/h/p/${rule.names[0]}`, rule.parentHasAny, rule.ownHasAny)?.rule, rule.id);
});

test("downloaded dependencies and environments are never compiled output", () => {
  assert.equal(matchRebuildRule("node_modules", ["package.json"], []).compiled, false);
  assert.equal(matchRebuildRule(".venv", ["pyproject.toml"], ["pyvenv.cfg"]).compiled, false);
  assert.equal(matchRebuildRule("target", ["Cargo.toml"], []).compiled, true);
});

test("a folder that is itself a project or a repository is never build output", () => {
  assert.equal(label("/h/p/target", ["Cargo.toml"], [".git"]), null);
  assert.equal(label("/h/p/target", ["Cargo.toml"], ["Cargo.toml"]), null);
  assert.equal(label("/h/p/node_modules", ["package.json"], ["package.json"]), null);
  assert.equal(matchRebuildRule("target", ["Cargo.toml"], ["build.zig"]), null);
});

test("only the person's own folders hold build output: not dot folders, tmp, toolchains or anywhere outside home", () => {
  assert.equal(label("/srv/p/target", ["Cargo.toml"]), null);
  assert.equal(label("/h/.tools/app/node_modules", ["package.json"]), null);
  assert.equal(label("/h/toolchains/x/target", ["Cargo.toml"]), null);
  assert.equal(label("/h/tmp/x/target", ["Cargo.toml"]), null);
  // The engine lives in a dot folder of home: nothing in it has a label.
  assert.equal(label("/h/.omp/agent/sessions"), null);
  assert.equal(label("/h/.omp/agent/blobs"), null);
  assert.equal(label("/h/.omp/agent/x/target", ["Cargo.toml"]), null);
});

test("only the named package caches are caches: a JDK or an environment under ~/.cache is never clearable", () => {
  assert.deepEqual(label("/h/.cache/uv"), { kind: "cache", rule: "uv" });
  assert.deepEqual(label("/h/.cargo/registry"), { kind: "cache", rule: "cargo-registry" });
  assert.deepEqual(label("/h/go/pkg/mod"), { kind: "cache", rule: "go-modules" });
  for (const installed of ["/h/.cache/jdk-21", "/h/.cache/venv", "/h/.cache/toolchains", "/h/.cache/ms-playwright"]) {
    assert.deepEqual(label(installed), { kind: "program", rule: "installed-tool" }, installed);
  }
  assert.equal(label("/h/.cache/jdk-21/lib"), null);
  assert.equal(label("/h/.cargo"), null, "the whole .cargo folder holds installed tools");
  assert.equal(label("/h/.cargo/bin"), null);
  assert.equal(label("/h/.cache"), null);
  assert.ok(HOME_CACHES.every((cache) => label(`/h/${cache.rel}`)?.kind === "cache"));
});

test("projects are the top folders that are neither hidden, temp nor programs", () => {
  assert.equal(isProjectFolderName("Marquee"), true);
  for (const name of [".omp", "tmp", "toolchains", "go"]) assert.equal(isProjectFolderName(name), false, name);
});

test("isWithin is by whole path segments", () => {
  assert.equal(isWithin("/h/a", "/h"), true);
  assert.equal(isWithin("/h", "/h"), true);
  assert.equal(isWithin("/hx/a", "/h"), false);
  assert.equal(isWithin("/h/..a", "/h"), true);
});
