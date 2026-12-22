import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * A rename or a project change made over HTTP has no engine event behind it, so
 * the route itself must tell every open sidebar to read the list again. Without
 * it, another device keeps the old name until someone reloads the page.
 */
const root = mkdtempSync(join(tmpdir(), "cody-list-announce-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.CODY_ACCOUNTS_DIR = join(root, "accounts");
delete process.env.CODY_PASSWORD;
delete process.env.OMP_WEB_PASSWORD;
delete process.env.CODY_REQUIRE_ACCOUNTS;

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const projects = await jiti.import("../app/api/projects/route.ts");
const session = await jiti.import("../app/api/sessions/[id]/route.ts");
const { subscribeRunningSessions } = await jiti.import("./rpc-manager.ts");
const { getSessionDirNameForCwd, getSessionsDir } = await jiti.import("./omp/paths.ts");

const project = join(root, "project");
mkdirSync(project);

/** How many times the sidebars were told to read the list again while `act` ran. */
async function refreshesDuring(act) {
  let refreshes = 0;
  const unsubscribe = subscribeRunningSessions((update) => { if (update.refreshSessionList) refreshes += 1; });
  try {
    const response = await act();
    assert.equal(response.status, 200, await response.clone().text());
  } finally {
    unsubscribe();
  }
  return refreshes;
}

const request = (method, body) => new Request("http://cody.test/api", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("adding and hiding a project tells every open sidebar", async () => {
  assert.equal(await refreshesDuring(() => projects.POST(request("POST", { cwd: project }))), 1);
  assert.equal(await refreshesDuring(() => projects.DELETE(request("DELETE", { cwd: project }))), 1);
});

test("renaming a chat that has no running engine tells every open sidebar", async () => {
  const id = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001";
  const dir = join(getSessionsDir(), getSessionDirNameForCwd(project));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`), [
    { type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: project },
    { type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hello" } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  assert.equal(await refreshesDuring(() => session.PATCH(request("PATCH", { name: "Renamed" }), { params: Promise.resolve({ id }) })), 1);
});
