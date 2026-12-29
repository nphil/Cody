// What a check of a worker writes down and says about its disk.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { createJiti } from "jiti";

const agent = mkdtempSync(join(tmpdir(), "cody-worker-health-"));
process.env.PI_CODING_AGENT_DIR = agent;
after(() => rmSync(agent, { recursive: true, force: true }));
beforeEach(() => { globalThis.__codyWorkerHealth = undefined; });

const jiti = createJiti(import.meta.url);
const { recordProbe, DISK_LOW_PATIENCE_MS } = await jiti.import("./health.ts");

const MINUTE = 60_000;
/** The notes sent for checks at these minutes that found so many MB free. */
function notes(checks) {
  const told = [];
  const facts = { name: "w", arch: "x86_64", slots: 4, tools: [] };
  for (const [minute, diskFreeMB] of checks) {
    const at = 1_000_000 + minute * MINUTE;
    const result = recordProbe({ id: "m-1", destination: "w", name: "Proxmox" }, { ok: true, facts, load: { diskFreeMB, diskTotalMB: 60_000 } }, at, at, async (...note) => { told.push([minute, note.join(" | ")]); });
    assert.equal(result.diskLow ?? false, diskFreeMB < 3 * 1024);
  }
  return told;
}

test("a full disk is told about only when it stays full although Cody clears it, and once until it had room", () => {
  const patience = DISK_LOW_PATIENCE_MS / MINUTE;
  assert.deepEqual(notes([[0, 2000], [10, 2000], [patience - 1, 2000]]), []);
  globalThis.__codyWorkerHealth = undefined;
  // It cleared itself in between, so the time starts again.
  assert.deepEqual(notes([[0, 2000], [20, 5000], [30, 2000], [patience + 10, 2000]]), []);
  globalThis.__codyWorkerHealth = undefined;
  const told = notes([[0, 2000], [patience, 2000], [patience + 5, 1000], [patience + 6, 4000], [patience + 7, 2000], [200, 9000], [201, 2000], [201 + patience, 2000]]);
  assert.deepEqual(told.map(([minute]) => minute), [patience, 201 + patience]);
  assert.match(told[0][1], /^Proxmox: disk full \| Proxmox has only 2(\.0)? GB free on its work disk although Cody cleared what it may/);
});
