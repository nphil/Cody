import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

/**
 * The Antigravity quota survives a failing `agy usage --json`: only "not
 * installed" and a definite "sign in first" answer remove it. The fake agy is
 * the repo's ACP stub; its usage mode prints the real 1.5.25 fixture.
 */

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { fetchAntigravityUsage, resetAntigravityUsage } = await jiti.import("./antigravity-usage.ts");
const { expireAgyProbe, invalidateAgySignIn, readAgySignIn } = await jiti.import("../harness/antigravity-login.ts");
const { invalidateEngineBinCache } = await jiti.import("../harness/engine-bin.ts");
const { mergeUsageRead } = await jiti.import("./client-merge.ts");
const { LAST_GOOD_MAX_AGE_MS } = await jiti.import("./last-good.ts");

const STUB = fileURLToPath(new URL("../harness/acp-agent-stub.mjs", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/agy-1.5.25-usage.json", import.meta.url));
const T0 = Date.parse("2026-12-06T00:00:00Z");
const MIN = 60_000;

const KEYS = ["CODY_AGY_BIN", "CODY_AGY_PROBE_TIMEOUT_MS", "ACP_STUB_SIGNED_IN", "ACP_STUB_USAGE_FILE", "ACP_STUB_USAGE_FAIL", "ACP_STUB_USAGE_SLOW_MS"];

/** Sets the stub's behaviour for the next probe and forgets the cached answer (not what was last known). */
function probeWith(env) {
  for (const key of KEYS.slice(1)) delete process.env[key];
  Object.assign(process.env, env);
  expireAgyProbe();
}

async function withFakeAgy(body) {
  const dir = mkdtempSync(join(tmpdir(), "cody-agy-usage-"));
  const bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${STUB}' "$@"\n`);
  chmodSync(bin, 0o755);
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  process.env.CODY_AGY_BIN = bin;
  invalidateEngineBinCache();
  invalidateAgySignIn();
  resetAntigravityUsage();
  try {
    return await body();
  } finally {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    invalidateEngineBinCache();
    invalidateAgySignIn();
    resetAntigravityUsage();
    rmSync(dir, { recursive: true, force: true });
  }
}

const GOOD = { ACP_STUB_SIGNED_IN: "1", ACP_STUB_USAGE_FILE: FIXTURE };

test("a failed probe keeps the last good reading, labelled with when it was measured; the next good one replaces it", async () => {
  await withFakeAgy(async () => {
    probeWith(GOOD);
    const first = await fetchAntigravityUsage(T0);
    assert.equal(first.windows.length, 4);
    assert.equal(first.windowsStaleSince, undefined, "a fresh reading is not marked carried over");

    probeWith({ ...GOOD, ACP_STUB_USAGE_FAIL: "dial tcp 142.250.1.1:443: i/o timeout" });
    const kept = await fetchAntigravityUsage(T0 + 10 * MIN);
    assert.equal(kept.provider, "antigravity");
    assert.deepEqual(kept.windows.map((w) => [w.id, w.utilization]), first.windows.map((w) => [w.id, w.utilization]));
    assert.equal(kept.measuredAt, new Date(T0).toISOString(), "the age is the age of the measurement, not of the failed probe");
    assert.equal(kept.windowsStaleSince, kept.measuredAt);

    probeWith(GOOD);
    const again = await fetchAntigravityUsage(T0 + 20 * MIN);
    assert.equal(again.windowsStaleSince, undefined);
    assert.equal(again.measuredAt, new Date(T0 + 20 * MIN).toISOString());
  });
});

test("a slow probe is cut off at the timeout and does not blank the reading", async () => {
  await withFakeAgy(async () => {
    probeWith(GOOD);
    await fetchAntigravityUsage(T0);
    probeWith({ ...GOOD, CODY_AGY_PROBE_TIMEOUT_MS: "150", ACP_STUB_USAGE_SLOW_MS: "5000" });
    const started = Date.now();
    const kept = await fetchAntigravityUsage(T0 + MIN);
    assert.ok(Date.now() - started < 3000, "the read returned at the timeout, not when agy finished");
    assert.equal(kept.windows.length, 4);
    assert.ok(kept.windowsStaleSince);
  });
});

test("output nobody can read is a failed probe, not an empty account", async () => {
  await withFakeAgy(async () => {
    probeWith(GOOD);
    await fetchAntigravityUsage(T0);
    probeWith({ ACP_STUB_SIGNED_IN: "1" }); // exits 0 but prints no groups
    const kept = await fetchAntigravityUsage(T0 + MIN);
    assert.equal(kept.windows.length, 4);
    assert.ok(kept.windowsStaleSince);
  });
});

test("only a definite signed-out answer removes it, and a failure afterwards does not bring it back", async () => {
  await withFakeAgy(async () => {
    probeWith(GOOD);
    await fetchAntigravityUsage(T0);
    probeWith({}); // the stub's own "Authentication required" answer
    assert.equal(await fetchAntigravityUsage(T0 + MIN), null);
    assert.equal((await readAgySignIn(process.env.CODY_AGY_BIN)).signedIn, false);
    probeWith({ ACP_STUB_USAGE_FAIL: "connection reset" });
    assert.equal(await fetchAntigravityUsage(T0 + 2 * MIN), null);
  });
});

test("with nothing good yet a failed probe shows nothing, and sign-in status ignores the failure once it was known", async () => {
  await withFakeAgy(async () => {
    probeWith({ ACP_STUB_USAGE_FAIL: "connection reset" });
    assert.equal(await fetchAntigravityUsage(T0), null);
    probeWith(GOOD);
    assert.equal((await readAgySignIn(process.env.CODY_AGY_BIN)).signedIn, true);
    probeWith({ ACP_STUB_USAGE_FAIL: "connection reset" });
    assert.equal((await readAgySignIn(process.env.CODY_AGY_BIN)).signedIn, true, "a failed probe is not 'signed out'");
  });
});

test("a carried reading drops the windows that have reset since, and says so when none is left", async () => {
  await withFakeAgy(async () => {
    probeWith(GOOD);
    await fetchAntigravityUsage(T0);
    probeWith({ ACP_STUB_USAGE_FAIL: "connection reset" });
    // Gemini's 5-hour window reset at 03:33:33; the weekly ones and the never-started ones remain.
    const later = await fetchAntigravityUsage(Date.parse("2026-12-06T04:00:00Z"));
    assert.equal(later.windows.some((w) => w.id === "antigravity:gemini-5h"), false);
    assert.equal(later.windows.some((w) => w.id === "antigravity:gemini-weekly"), true);
    const weekLater = await fetchAntigravityUsage(Date.parse("2026-12-20T00:00:00Z"));
    assert.equal(weekLater.windows.some((w) => w.resetsAt !== null), false);
  });
});

test("the browser keeps the Antigravity account through a read that lacks it, for the usual half hour", () => {
  const agy = { provider: "antigravity", id: "antigravity", identity: null, credentialId: null, label: "Antigravity", planType: null, unlimited: false, measuredAt: new Date(T0).toISOString(), windows: [{ id: "antigravity:gemini-5h", label: "Gemini Models · 5-hour", utilization: 1.2, resetsAt: null, state: "ok", windowMs: 18_000_000, tier: null }] };
  const other = { ...agy, provider: "anthropic", id: "anthropic-1", label: "Claude", measuredAt: undefined };
  const onScreen = { available: true, accounts: [other, agy], fetchedAt: new Date(T0).toISOString(), stale: false };
  const without = { available: true, accounts: [other], fetchedAt: new Date(T0 + MIN).toISOString(), stale: false };
  const kept = mergeUsageRead(onScreen, without, T0 + MIN);
  const carried = kept.accounts.find((a) => a.provider === "antigravity");
  assert.ok(carried, "kept");
  assert.equal(carried.windowsStaleSince, new Date(T0).toISOString());
  assert.equal(mergeUsageRead(onScreen, without, T0 + 31 * MIN).accounts.some((a) => a.provider === "antigravity"), false, "a reading that old is not shown on a read that lacks the account");
  assert.ok(LAST_GOOD_MAX_AGE_MS > 31 * MIN);
});
