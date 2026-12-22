import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { applyAccountOrder, withAccountFirst } = await jiti.import("./account-order.ts");
const { listOmpCredentials, makeOmpCredentialPrimary } = await jiti.import("./omp-credentials.ts");
const { withAccountPositions } = await jiti.import("./reset-credits-cache.ts");
const { applyCredentialOrder } = await jiti.import("../usage/credential-order.ts");

const pin = (letter) => letter.repeat(64);
const row = (id, identity, over = {}) => ({ id, provider: "anthropic", type: "oauth", identity, planType: null, disabledCause: null, blockedUntil: null, blocks: [], pinHash: pin(identity[0]), ...over });
const ended = (id, identity) => row(id, identity, { disabledCause: "oauth refresh failed: invalid_grant", pinHash: null });
const ids = (rows) => rows.map((entry) => entry.id);

test("signing in again after a login ended keeps the account's place", () => {
  const first = applyAccountOrder([row(2, "a@x.test"), row(13, "b@x.test")], {});
  assert.deepEqual(ids(first.rows), [2, 13]);
  // The login ends: omp disables the row and lists it without its digest.
  const signedOut = applyAccountOrder([ended(2, "a@x.test"), row(13, "b@x.test")], first.order);
  assert.deepEqual(ids(signedOut.rows), [2, 13]);
  // Signing in again: a new row at the end, the old one deleted.
  const again = applyAccountOrder([row(13, "b@x.test"), row(16, "a@x.test")], signedOut.order);
  assert.deepEqual(ids(again.rows), [16, 13]);
  assert.equal(again.order, signedOut.order, "nothing new to remember, so nothing is written");
});

test("a new account goes last, and removing one never forgets its place", () => {
  const { order } = applyAccountOrder([row(1, "a@x.test"), row(2, "b@x.test")], {});
  const three = applyAccountOrder([row(1, "a@x.test"), row(2, "b@x.test"), row(3, "c@x.test")], order);
  assert.deepEqual(ids(three.rows), [1, 2, 3]);
  const without = applyAccountOrder([row(2, "b@x.test"), row(3, "c@x.test")], three.order);
  assert.deepEqual(ids(applyAccountOrder([row(2, "b@x.test"), row(3, "c@x.test"), row(9, "a@x.test")], without.order).rows), [9, 2, 3]);
});

test("two organisations under one email stay two accounts", () => {
  const work = row(1, "a@x.test", { pinHash: pin("1") });
  const home = row(2, "a@x.test", { pinHash: pin("2") });
  const { order } = applyAccountOrder([work, home], {});
  assert.deepEqual(ids(applyAccountOrder([home, { ...work, id: 8 }], order).rows), [8, 2]);
  const moved = withAccountFirst([work, home], order, home);
  assert.deepEqual(ids(applyAccountOrder([work, home], moved).rows), [2, 1]);
});

test("other providers and accounts with nothing to name them keep the engine's order", () => {
  const key = { ...row(4, "k"), provider: "openrouter", type: "api_key", identity: null, pinHash: null };
  const rows = [row(1, "a@x.test"), key, { ...key, id: 5 }];
  const result = applyAccountOrder(rows, {});
  assert.deepEqual(result.rows, rows);
  assert.deepEqual(result.order, {}, "one account per provider: nothing to remember");
});

test("the choice is saved and every surface follows it", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cody-account-order-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const helper = path.join(dir, "helper.sh");
  const store = path.join(dir, "rows.json");
  const show = (rows) => writeFile(store, JSON.stringify({ type: "list", ok: true, credentials: rows }));
  await writeFile(helper, `#!/bin/sh\ncat '${store}'\n`);
  await chmod(helper, 0o755);
  const deps = { helperPath: helper, bunBin: "/bin/sh", packageRoot: () => dir, agentDir: () => dir };

  await show([row(13, "nathan@x.test"), row(16, "pat@x.test")]);
  assert.deepEqual(ids((await listOmpCredentials(deps)).credentials), [13, 16]);
  assert.equal(await makeOmpCredentialPrimary("anthropic", 16, deps), true);
  assert.equal(await makeOmpCredentialPrimary("anthropic", 99, deps), false);
  // The chosen primary's login ends and is renewed under a new row id.
  await show([row(13, "nathan@x.test"), ended(16, "pat@x.test")]);
  assert.deepEqual(ids((await listOmpCredentials(deps)).credentials), [16, 13]);
  await show([row(13, "nathan@x.test"), row(21, "pat@x.test")]);
  const { credentials } = await listOmpCredentials(deps);
  assert.deepEqual(ids(credentials), [21, 13]);
  assert.doesNotMatch(await readFile(path.join(dir, "cody-account-order.json"), "utf8"), /token|refresh/);

  const account = (identity) => ({ id: identity, provider: "anthropic", identity, credentialId: null, windows: [] });
  const usage = applyCredentialOrder({ available: true, accounts: [account("nathan@x.test"), account("pat@x.test")] }, credentials);
  assert.deepEqual(usage.accounts.map((entry) => entry.credentialId), [21, 13]);
  const resets = withAccountPositions({ available: true, fetchedAt: "", accounts: [{ id: "n", provider: "anthropic", credentialId: 13 }, { id: "p", provider: "anthropic", credentialId: 21 }, { id: "gone", provider: "anthropic", credentialId: 2, position: 0 }] }, credentials);
  assert.deepEqual(resets.accounts.map((entry) => entry.position), [1, 0, undefined]);
});
