import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { watchHelperLimitConfig, HELPER_CONFIG_REFRESH_MS } = await jiti.import("./useHelperLimitConfig.ts");
const { fetchSettingsRoute, readSettingsRouteEntry, resetSettingsRouteCache } = await jiti.import("./useSettingsData.ts");
const { subagentContextGauge } = await jiti.import("../lib/subagent-format.ts");

const ROUTE = "/api/omp-settings";
const CONFIG = { settings: { task: { agentCompactionThresholdOverrides: { task: 200000 } }, compaction: { thresholdPercent: 70 } } };
const PROGRESS = { contextTokens: 93_000, contextWindow: 1_000_000 };

/** The gauge a `task` chip shows from whatever the route cache holds right now. */
const gauge = () => subagentContextGauge(PROGRESS, "task", readSettingsRouteEntry(ROUTE).data?.settings ?? null);

function fakeEnvironment() {
  const listeners = new Map();
  const target = {
    addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    removeEventListener: (type, fn) => listeners.set(type, (listeners.get(type) ?? []).filter((candidate) => candidate !== fn)),
  };
  const doc = { ...target, visibilityState: "visible" };
  return { doc, win: target, fire: (type) => (listeners.get(type) ?? []).forEach((fn) => fn()), count: (type) => (listeners.get(type) ?? []).length };
}

test.beforeEach(() => resetSettingsRouteCache());

// The route cache only re-reads on a mount or an invalidation, and a chat's roster never empties, so
// a page left open read the config once: a read that failed (a phone's dropped connection) or caught
// the file mid-rewrite left every chip at "93k/1000k" with no yellow until the page was reloaded.
test("a chip recovers its capped limit after a failed first read, without a page reload", async (t) => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  let answer = () => { throw new TypeError("Load failed"); };
  globalThis.fetch = async () => answer();
  await fetchSettingsRoute(ROUTE);
  assert.equal(readSettingsRouteEntry(ROUTE).error, "Load failed");
  assert.deepEqual(gauge(), { used: "93k", total: "1000k", limit: null }, "the bug's screen: full window, no cap");

  answer = () => new Response(JSON.stringify(CONFIG), { status: 200, headers: { "Content-Type": "application/json" } });
  const env = fakeEnvironment();
  const stop = watchHelperLimitConfig(env.doc, env.win, true);
  mock.timers.tick(HELPER_CONFIG_REFRESH_MS * 2);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(gauge(), { used: "93k", total: "200k", limit: { percent: 20, window: "1000k" } });
  stop();
});

test("it also re-reads a config that loaded empty or went out of date when the tab comes back or the network returns", async (t) => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  const calls = [];
  let body = { settings: {} };
  globalThis.fetch = async (url) => { calls.push(url); return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }); };
  await fetchSettingsRoute(ROUTE);
  assert.equal(gauge().limit, null);
  body = CONFIG;
  const env = fakeEnvironment();
  const stop = watchHelperLimitConfig(env.doc, env.win, true);

  env.fire("online");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 1, "a fresh read is not fetched again");

  env.doc.visibilityState = "hidden";
  mock.timers.tick(HELPER_CONFIG_REFRESH_MS * 2);
  env.fire("visibilitychange");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 1, "a hidden tab never fetches");

  env.doc.visibilityState = "visible";
  env.fire("visibilitychange");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 2);
  assert.equal(gauge().total, "200k");

  stop();
  assert.equal(env.count("online") + env.count("focus") + env.count("visibilitychange"), 0, "stopping removes every listener");
});

test("with no helper running it only re-checks on events, never on a timer", async (t) => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(url); return new Response(JSON.stringify(CONFIG), { status: 200, headers: { "Content-Type": "application/json" } }); };
  await fetchSettingsRoute(ROUTE);
  const env = fakeEnvironment();
  const stop = watchHelperLimitConfig(env.doc, env.win, false);
  mock.timers.tick(HELPER_CONFIG_REFRESH_MS * 5);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 1);
  env.fire("focus");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 2, "coming back to a stale page re-reads");
  stop();
});
