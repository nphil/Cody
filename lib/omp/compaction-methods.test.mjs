import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { COMPACTION_METHODS, defaultCompactionMethodOrder } = await jiti.import("./compaction-methods.ts");
const { findOmpPackageRoot, installedOmpVersion, loadOmpPackageSource } = await jiti.import("./package-source.ts");

test("the default order follows the engine: handoff goes before snapcompact from omp 19.8.13", () => {
  const before = ["remote", "snapcompact", "handoff", "spotlight", "shake", "smolscan", "soft"];
  const after = ["remote", "handoff", "snapcompact", "spotlight", "shake", "smolscan", "soft"];
  for (const version of ["19.8.2", "19.8.12", null, undefined]) assert.deepEqual([...defaultCompactionMethodOrder(version)], before, String(version));
  for (const version of ["19.8.13", "omp/19.8.14", "19.9.0", "20.0.0"]) assert.deepEqual([...defaultCompactionMethodOrder(version)], after, version);
  // Both orders offer every method, or the editor could not add one back.
  assert.deepEqual([...after].sort(), [...COMPACTION_METHODS].sort());
});

const root = findOmpPackageRoot();
const registry = root && loadOmpPackageSource(root, "src", "session", "compaction", "registry.ts");
const engineOrder = registry?.DEFAULT_COMPACTION_METHOD_ORDER;

test("the installed engine's own default order is the one Cody shows", { skip: !Array.isArray(engineOrder) && "no installed omp with a readable compaction registry" }, () => {
  assert.deepEqual([...defaultCompactionMethodOrder(installedOmpVersion())], [...engineOrder]);
});
