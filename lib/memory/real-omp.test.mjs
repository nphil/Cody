import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

/**
 * The memory worker loads omp's INTERNAL memory modules, and omp moves them: 19.4.9 renamed the open call, put
 * the loaders in another file and made every store call asynchronous, which stopped every recall and retain of
 * an Antigravity chat while the stand-in tests (memory.test.mjs) stayed green. This file runs the same worker
 * against the omp that is installed (`CODY_OMP_BIN`, else the one on PATH), on a throwaway store, so an engine
 * update that moves them again fails here. Skipped where no omp or Bun is installed.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { callMemory, findOmpPackage, stopMemoryWorker } = await jiti.import("./client.ts");

const REPO = fileURLToPath(new URL("../..", import.meta.url));
// Looked up before the environment is narrowed below, the way a chat would find it.
const ompBin = process.env.CODY_OMP_BIN;
const ompDir = findOmpPackage();
const hasBun = spawnSync("bun", ["--version"]).status === 0;

test("the installed omp's memory modules still answer retain, recall and the retention cursor", { skip: !ompDir || !hasBun ? "no omp package or Bun installed" : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cody-memory-real-"));
  const agent = join(dir, "agent");
  mkdirSync(agent, { recursive: true });
  // Words only (no embedding model): the store, its worker thread and omp's own redaction are what is under test.
  writeFileSync(join(agent, "config.yml"), "memory:\n  backend: mnemopi\nmnemopi:\n  scoping: global\n  noEmbeddings: true\n");
  const saved = {};
  for (const key of Object.keys(process.env)) {
    if (/^(CODY_|PI_|OMP_)/.test(key)) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  }
  Object.assign(process.env, { PI_CODING_AGENT_DIR: agent, PI_CONFIG_DIR: dir, CODY_PACKAGE_DIR: REPO, CODY_MEMORY_OMP_DIR: ompDir, ...(ompBin ? { CODY_OMP_BIN: ompBin } : {}) });
  try {
    const chat = { cwd: dir, sessionId: "real-omp-chat" };
    const kept = await callMemory({ op: "retain", content: "The garage door sensor is a Zigbee device.", ...chat });
    assert.equal(typeof kept.memoryId, "string");
    const found = await callMemory({ op: "recall", query: "garage door sensor", ...chat });
    assert.match(String(found.text), /garage door sensor is a Zigbee device/);

    assert.deepEqual((await callMemory({ op: "cursor", ...chat })).turns, 0, "nothing of this chat's turns is stored yet");
    const messages = [
      { role: "user", content: "which room has the humidifier?" },
      { role: "assistant", content: "The humidifier is in the office." },
    ];
    assert.equal((await callMemory({ op: "retainTurns", messages, throughTurn: 4, ...chat })).stored, true);
    assert.equal((await callMemory({ op: "cursor", ...chat })).turns, 4, "the stored turns are found again, so a restart stores nothing twice");
  } finally {
    stopMemoryWorker();
    for (const key of ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "CODY_PACKAGE_DIR", "CODY_MEMORY_OMP_DIR", "CODY_OMP_BIN"]) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});
