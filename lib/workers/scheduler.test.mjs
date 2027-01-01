import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  WorkerScheduler,
  MAX_QUEUE,
  MAX_WAIT_MS,
  TICK_MS,
  PROBE_TTL_MS,
  FAILED_PROBE_TTL_MS,
  METER_FRESH_MS,
  RECENT_LAUNCH_MS,
  LOCAL_WAIT_MS,
  LOCAL_JOBS_MAX,
  LOCAL_PRESSURE_WAIT_MS,
  WAKE_WAIT_MS,
  WAKE_MIN_USUAL_MS,
  WAKE_RETRY_MS,
  TIGHT_WAIT_MS,
  TIGHT_MAX_WAIT_MS,
  HOST_BUSY_WAIT_MS,
  HOST_SHARE_WAIT_MS,
  SHORT_WAIT_MS,
  FAIR_WAIT_MS,
  AWAY_WAIT_MS,
} = await jiti.import("./scheduler.ts");

/**
 * The scheduler decides who gets which worker and when. What matters here:
 * jobs are served first in, first out (but a free slot goes to the oldest job
 * that can actually use it); the queue is bounded and a wait runs out; an
 * abort always cleans up (no timer is left ticking); a worker is read over
 * ssh only when no fresh live meter covers it, the answer is cached, and a
 * dead machine is not asked for every job; Cody's own just-started jobs count
 * even though no reading shows them yet; and nothing ever hangs, even when the
 * list of workers cannot be read.
 *
 * Everything is injected: a manual clock (time only moves when a test calls
 * `advance`), a list of workers, meters, and a probe that counts its calls.
 */

const START = 1_000_000;

function fakeClock() {
  let time = START;
  let seq = 0;
  let timers = [];
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    now: () => time,
    after(ms, run) {
      const timer = { at: time + ms, seq: seq++, run };
      timers.push(timer);
      return () => {
        timers = timers.filter((other) => other !== timer);
      };
    },
    get pending() {
      return timers.length;
    },
    /** Move time forward, running due callbacks in order and letting promises settle between steps. */
    async advance(ms) {
      const target = time + ms;
      await settle();
      for (;;) {
        const due = timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
        if (!due) break;
        timers = timers.filter((timer) => timer !== due);
        time = due.at;
        due.run();
        await settle();
      }
      time = target;
      await settle();
    },
    settle,
  };
}

function facts(over = {}) {
  return { name: "a", arch: "x86_64", cpus: 8, memMB: 16384, slots: 1, tools: ["node", "rust"], onlyWhenIdle: false, ...over };
}

function machine(id, over = {}) {
  return { id, label: id, destination: `${id}.lan`, facts: facts({ name: id }), ...over };
}

const okProbe = (machineFacts, extra = {}) => ({ ok: true, facts: machineFacts, load: null, liveJobs: 0, ...extra });
const deadProbe = { ok: false, reason: "failed", detail: "no route" };

/** A scheduler wired to fakes. `workers`, `meters` and `outcomes` stay editable by the test; `memory` is what the memory ledger and this server's own reading say. */
function rig(workers = [machine("a")], memory = undefined) {
  const clock = fakeClock();
  const state = {
    workers,
    meters: new Map(),
    outcomes: new Map(),
    probeCalls: [],
    published: [],
    gate: null,
    listThrows: null,
    listCalls: 0,
    probeThrows: false,
    pressure: null,
    onCall: {},
    closed: new Set(),
  };
  const deps = {
    clock,
    listWorkers() {
      state.listCalls++;
      if (state.listThrows) throw new Error(state.listThrows);
      return state.workers;
    },
    meterOf: (id) => state.meters.get(id) ?? null,
    async probe(m) {
      state.probeCalls.push(m.id);
      if (state.gate) await state.gate.promise;
      if (state.probeThrows) throw new Error("ssh exploded");
      const set = state.outcomes.get(m.id);
      const outcome = typeof set === "function" ? set() : set;
      return outcome ?? okProbe(m.facts ?? facts({ name: m.id }));
    },
    publishJobs: (id, count) => state.published.push([id, count]),
    pressure: () => state.pressure,
    page: { onCall: (id) => state.onCall[id] ?? "no", isClosed: (id) => state.closed.has(id) },
    ...(memory ? { memory } : {}),
  };
  const sched = new WorkerScheduler(deps);
  /** Start an acquire and track whether it has answered yet. */
  const go = (request = {}, options = {}) => {
    const job = { done: false, result: null };
    job.promise = sched
      .acquire({ arch: null, tools: [], excluded: new Set(), local: false, ...request }, options)
      .then((result) => {
        job.done = true;
        job.result = result;
        return result;
      });
    return job;
  };
  return { sched, clock, state, go };
}

test("a free worker is granted at once and the job count is published", async () => {
  const { sched, clock, state, go } = rig();
  const job = go();
  const got = await job.promise;
  assert.equal(got.kind, "worker");
  assert.equal(got.lease.machine.id, "a");
  assert.equal(got.waitedMs, 0);
  assert.equal(got.freeCores, 8);
  assert.deepEqual(state.published, [["a", 1]]);
  assert.deepEqual(sched.snapshot(), { waiting: 0, running: { a: 1 } });
  assert.equal(clock.pending, 0);
});

test("release publishes zero, is safe to call twice, and wakes the next waiter", async () => {
  const { sched, clock, state, go } = rig();
  const first = await go().promise;
  const second = go();
  await clock.settle();
  assert.equal(second.done, false);
  assert.equal(sched.snapshot().waiting, 1);

  first.lease.release();
  first.lease.release();
  assert.equal((await second.promise).kind, "worker");
  // granted, released once (0), granted again (1): the second release call published nothing
  assert.deepEqual(state.published, [["a", 1], ["a", 0], ["a", 1]]);
});

test("with one slot, jobs get it in the order they asked", async () => {
  const { sched, clock, go } = rig();
  const order = [];
  const a = go();
  const b = go();
  const c = go();
  for (const [name, job] of [["A", a], ["B", b], ["C", c]]) job.promise.then(() => order.push(name));
  await clock.settle();
  assert.deepEqual(order, ["A"]);
  assert.equal(sched.snapshot().waiting, 2);

  a.result.lease.release();
  await clock.settle();
  assert.deepEqual(order, ["A", "B"]);
  assert.equal(sched.snapshot().waiting, 1);
  assert.equal(c.done, false);

  b.result.lease.release();
  await clock.settle();
  assert.deepEqual(order, ["A", "B", "C"]);
  assert.equal(sched.snapshot().waiting, 0);
  assert.equal(c.result.kind, "worker");
});

test("a freed slot goes to the oldest job that can use it, so a younger job on another architecture runs at once", async () => {
  const { clock, go } = rig([machine("x", { facts: facts({ name: "x", arch: "x86_64" }) }), machine("y", { facts: facts({ name: "y", arch: "aarch64" }) })]);
  const holder = go({ arch: "x86_64" });
  await holder.promise;
  const older = go({ arch: "x86_64" });
  await clock.settle();
  assert.equal(older.done, false);

  const younger = go({ arch: "aarch64" });
  const got = await younger.promise;
  assert.equal(got.kind, "worker");
  assert.equal(got.lease.machine.id, "y");
  assert.equal(older.done, false);

  holder.result.lease.release();
  const olderGot = await older.promise;
  assert.equal(olderGot.lease.machine.id, "x");
});

test("only MAX_QUEUE jobs wait; the next is refused at once naming the limit, and an abort frees a place", async () => {
  const { sched, clock, go } = rig();
  const holder = await go().promise;
  const controllers = [];
  const waiters = [];
  for (let i = 0; i < MAX_QUEUE; i++) {
    const controller = new AbortController();
    controllers.push(controller);
    waiters.push(go({}, { signal: controller.signal }));
  }
  await clock.settle();
  assert.equal(sched.snapshot().waiting, MAX_QUEUE);
  assert.ok(waiters.every((job) => !job.done));

  const overflow = go();
  const refused = await overflow.promise;
  assert.equal(refused.kind, "refused");
  assert.match(refused.why, new RegExp(`${MAX_QUEUE} jobs are already waiting`));
  assert.match(refused.why, new RegExp(`queue holds ${MAX_QUEUE}`));
  assert.equal(sched.snapshot().waiting, MAX_QUEUE);

  controllers[0].abort();
  await clock.settle();
  assert.equal(waiters[0].result.kind, "aborted");
  assert.equal(sched.snapshot().waiting, MAX_QUEUE - 1);

  const admitted = go();
  await clock.settle();
  assert.equal(admitted.done, false);
  assert.equal(sched.snapshot().waiting, MAX_QUEUE);

  for (const controller of controllers) controller.abort();
  holder.lease.release();
  const last = await admitted.promise;
  assert.equal(last.kind, "worker");
});

test("a job that waits MAX_WAIT_MS is refused with a message about the wait, and nothing keeps ticking", async () => {
  const { sched, clock, go } = rig();
  await go().promise;
  const waiter = go();
  await clock.settle();
  assert.equal(clock.pending, 1);

  await clock.advance(MAX_WAIT_MS - TICK_MS);
  assert.equal(waiter.done, false);
  assert.equal(sched.snapshot().waiting, 1);

  for (let waited = MAX_WAIT_MS - TICK_MS; waited < MAX_WAIT_MS; waited += TICK_MS) await clock.advance(TICK_MS);
  assert.equal(waiter.done, true);
  assert.equal(waiter.result.kind, "refused");
  assert.match(waiter.result.why, /waited 30 minutes for a worker/);
  assert.equal(waiter.result.waitedMs, MAX_WAIT_MS);
  assert.equal(sched.snapshot().waiting, 0);
  assert.equal(clock.pending, 0);
});

test("an already aborted request is answered aborted without touching any dependency", async () => {
  const { clock, state, go } = rig();
  const controller = new AbortController();
  controller.abort();
  const got = await go({}, { signal: controller.signal }).promise;
  assert.deepEqual(got, { kind: "aborted" });
  assert.equal(state.listCalls, 0);
  assert.deepEqual(state.probeCalls, []);
  assert.deepEqual(state.published, []);
  assert.equal(clock.pending, 0);
});

test("a job aborted while waiting is answered aborted, leaves the queue, and stops the tick", async () => {
  const { sched, clock, state, go } = rig();
  await go().promise;
  const controller = new AbortController();
  const waiter = go({}, { signal: controller.signal });
  await clock.settle();
  assert.equal(sched.snapshot().waiting, 1);
  assert.equal(clock.pending, 1);

  controller.abort();
  assert.deepEqual(await waiter.promise, { kind: "aborted" });
  assert.equal(sched.snapshot().waiting, 0);
  assert.equal(clock.pending, 0);
  assert.deepEqual(state.published, [["a", 1]]);
});

test("a job that may run here does so at once when the only worker is full, and says its slots are in use", async () => {
  const { clock, go } = rig();
  await go().promise;
  const got = await go({ local: true }).promise;
  assert.equal(got.kind, "local");
  assert.match(got.why, /all 1 of its job slots are in use/);
  assert.equal(got.waitedMs, 0);
  assert.equal(clock.pending, 0);
});

test("a worker with the wrong architecture is never chosen: local when allowed, refused with the reason otherwise", async () => {
  const { go } = rig();
  const local = await go({ arch: "aarch64", local: true }).promise;
  assert.equal(local.kind, "local");
  assert.match(local.why, /it is x86_64, the job needs aarch64/);

  const refused = await go({ arch: "aarch64", local: false }).promise;
  assert.equal(refused.kind, "refused");
  assert.match(refused.why, /a: it is x86_64, the job needs aarch64/);
});

test("a worker without the required tool is refused naming the tool", async () => {
  const { go } = rig();
  const refused = await go({ tools: ["go"] }).promise;
  assert.equal(refused.kind, "refused");
  assert.match(refused.why, /it has no go/);
});

test("with no worker switched on, the job is refused or runs locally with the plain sentence", async () => {
  const { clock, go } = rig([]);
  const refused = await go().promise;
  assert.deepEqual(refused, { kind: "refused", why: "no machine is switched on as a worker", waitedMs: 0 });
  const local = await go({ local: true }).promise;
  const { release, ...rest } = local;
  assert.deepEqual(rest, { kind: "local", why: "no machine is switched on as a worker", waitedMs: 0 });
  release();
  assert.equal(clock.pending, 0);
});

test("excluded machines are skipped: the other worker is used, and when none is left the job is refused", async () => {
  const { go } = rig([machine("a"), machine("b")]);
  const got = await go({ excluded: new Set(["a"]) }).promise;
  assert.equal(got.kind, "worker");
  assert.equal(got.lease.machine.id, "b");

  const none = await go({ excluded: new Set(["a", "b"]) }).promise;
  assert.equal(none.kind, "refused");
  assert.match(none.why, /it already failed this job/);
});

test("a probe answer is cached for PROBE_TTL_MS, then the worker is read again", async () => {
  const { clock, state, go } = rig([machine("a", { facts: facts({ name: "a", slots: 5 }) })]);
  await go().promise;
  assert.deepEqual(state.probeCalls, ["a"]);
  await go().promise;
  assert.equal(state.probeCalls.length, 1);

  await clock.advance(PROBE_TTL_MS - 1);
  await go().promise;
  assert.equal(state.probeCalls.length, 1);

  await clock.advance(1);
  await go().promise;
  assert.equal(state.probeCalls.length, 2);
});

test("a job waits for the only machine that could take it when that does not answer, and starts once it does", async () => {
  const { clock, state, go } = rig();
  state.outcomes.set("a", deadProbe);
  const seen = [];
  const job = go({}, { onWaiting: (info) => seen.push(info.why) });
  await clock.advance(PROBE_TTL_MS + 1_000);
  assert.equal(job.done, false, "one missed check is not the end");
  assert.match(seen[0], /a: it did not answer its last check/);
  assert.equal(state.probeCalls.length, 1, "a failed answer is remembered for FAILED_PROBE_TTL_MS");

  state.outcomes.delete("a");
  await clock.advance(FAILED_PROBE_TTL_MS);
  assert.equal(job.result?.kind, "worker");
});

test("a machine that stays away is waited for AWAY_WAIT_MS, counted from when it went, and only when nothing else will do", async () => {
  const { clock, state, go } = rig();
  state.outcomes.set("a", deadProbe);
  assert.equal((await go({ local: true }).promise).kind, "local", "a job that may run here does not wait for it");
  assert.equal((await go({ tools: ["docker"] }).promise).kind, "refused", "nor one it could not take anyway");
  const job = go();
  await clock.advance(AWAY_WAIT_MS - TICK_MS);
  assert.equal(job.done, false);
  await clock.advance(2 * TICK_MS);
  assert.equal(job.result?.kind, "refused");
  assert.match(job.result.why, /did not answer its last check \(Cody waited 10 minutes for that to change\)/);
});

test("a probe that throws counts as a failed probe", async () => {
  const { state, go } = rig();
  state.probeThrows = true;
  const here = await go({ local: true }).promise;
  assert.equal(here.kind, "local");
  assert.match(here.why, /did not answer its last check/);
});

test("releasing a lease drops the cached probe so the next job reads the machine again", async () => {
  const { state, go } = rig([machine("a", { facts: facts({ name: "a", slots: 2 }) })]);
  const first = await go().promise;
  await go().promise;
  assert.equal(state.probeCalls.length, 1);
  first.lease.release();
  await go().promise;
  assert.equal(state.probeCalls.length, 2);
});

test("forget(id) drops the cached probe", async () => {
  const { sched, state, go } = rig([machine("a", { facts: facts({ name: "a", slots: 3 }) })]);
  await go().promise;
  sched.forget("a");
  await go().promise;
  assert.equal(state.probeCalls.length, 2);
});

test("acquires that arrive during one probe share it", async () => {
  const { clock, state, go } = rig([machine("a", { facts: facts({ name: "a", slots: 2 }) })]);
  state.gate = Promise.withResolvers();
  const one = go();
  const two = go();
  await clock.settle();
  assert.equal(state.probeCalls.length, 1);
  assert.equal(one.done || two.done, false);
  state.gate.resolve();
  const [x, y] = await Promise.all([one.promise, two.promise]);
  assert.equal(x.kind, "worker");
  assert.equal(y.kind, "worker");
  assert.equal(state.probeCalls.length, 1);
});

test("a fresh live meter with known facts needs one probe a minute for the disk; a stale one, or unknown facts, probes", async () => {
  const { clock, state, go } = rig([machine("a", { facts: facts({ name: "a", slots: 9 }) })]);
  const reading = (at) => ({ cpuPercent: 5, load1: 0.1, memAvailMB: 8000, at });

  state.meters.set("a", reading(clock.now()));
  assert.equal((await go().promise).kind, "worker");
  assert.equal(state.probeCalls.length, 1, "the meter has no disk reading");

  // exactly METER_FRESH_MS old is still fresh
  await clock.advance(METER_FRESH_MS);
  state.meters.set("a", reading(clock.now() - METER_FRESH_MS));
  await go().promise;
  assert.equal(state.probeCalls.length, 1);

  // past the probe cache (15 s), with the meter just too old
  await clock.advance(16_000);
  state.meters.set("a", reading(clock.now() - METER_FRESH_MS - 1));
  await go().promise;
  assert.equal(state.probeCalls.length, 2);

  // a fresh meter does not stand in for a description that was never read
  const unknown = rig([machine("u", { facts: null })]);
  unknown.state.meters.set("u", reading(unknown.clock.now()));
  assert.equal((await unknown.go().promise).kind, "worker");
  assert.equal(unknown.state.probeCalls.length, 1);
});

test("while somebody watches the meters, a worker with room still takes a job beyond its slots", async () => {
  const { clock, state, go } = rig([machine("a", { facts: facts({ name: "a", cpus: 16 }) })]);
  const reading = { cpuPercent: 30, load1: 20, memAvailMB: 8000 };
  let cpuWait = 4;
  state.outcomes.set("a", () => okProbe(facts({ name: "a", cpus: 16 }), { load: { ...reading, at: clock.now() - 1, cpuWait, ioWait: 1 } }));
  const meter = () => state.meters.set("a", { ...reading, at: clock.now() });
  meter();
  const first = await go().promise;
  assert.equal(first.kind, "worker");
  await clock.advance(RECENT_LAUNCH_MS);
  meter();
  assert.equal((await go().promise).kind, "worker", "the meter says nothing of the last minute, the probe did");
  first.lease.release();
  await clock.advance(61_000);
  cpuWait = 40;
  meter();
  const third = go({ local: true });
  assert.equal((await third.promise).kind, "local", "and its newest word counts");
});

test("a fresh meter reading is what placement judges the load by", async () => {
  const { clock, state, go } = rig([machine("a", { facts: facts({ name: "a", onlyWhenIdle: true }) })]);
  state.meters.set("a", { cpuPercent: 90, load1: 4, memAvailMB: 8000, at: clock.now() });
  const got = await go({ local: true }).promise;
  assert.equal(got.kind, "local");
  assert.match(got.why, /only takes jobs while idle and its CPU is at 90%/);
});

test("facts from the probe override what Settings saved", async () => {
  const r = rig([machine("a", { facts: facts({ name: "a", arch: "x86_64", slots: 1 }) })]);
  r.state.outcomes.set("a", okProbe(facts({ name: "a", arch: "aarch64", slots: 2 })));
  const first = await r.go({ arch: "aarch64" }).promise;
  assert.equal(first.kind, "worker");
  const second = await r.go({ arch: "aarch64" }).promise;
  assert.equal(second.kind, "worker", "the probe says 2 slots");
  assert.equal((await r.go({ arch: "x86_64", local: true }).promise).kind, "local");

  const unread = rig([machine("n", { facts: null })]);
  assert.equal((await unread.go().promise).kind, "worker");
});

test("jobs of other Cody instances seen by the probe count against the slots", async () => {
  const { go, state } = rig([machine("a", { facts: facts({ name: "a", slots: 2 }) })]);
  state.outcomes.set("a", okProbe(facts({ name: "a", slots: 2 }), { liveJobs: 1 }));
  const first = await go({ local: true }).promise;
  assert.equal(first.kind, "worker", "one of two slots is still free");

  const full = rig([machine("a", { facts: facts({ name: "a", slots: 1 }) })]);
  full.state.outcomes.set("a", okProbe(facts({ name: "a", slots: 1 }), { liveJobs: 1 }));
  const second = await full.go({ local: true }).promise;
  assert.equal(second.kind, "local");
  assert.match(second.why, /all 1 of its job slots are in use/);
});

test("onWaiting reports a 1-based position, the queue length, the wait so far and why, and survives a throwing handler", async () => {
  const { sched, clock, go } = rig();
  const holder = await go().promise;
  const seenA = [];
  const seenB = [];
  const a = go({}, {
    onWaiting: (info) => {
      seenA.push(info);
      throw new Error("status line broke");
    },
  });
  const b = go({}, { onWaiting: (info) => seenB.push(info) });
  await clock.settle();

  // within the first pass A is told before B has been counted as waiting; the next tick shows both
  assert.equal(seenA[0].position, 1);
  assert.equal(seenA[0].waitedMs, 0);
  assert.match(seenA[0].why, /all 1 of its job slots are in use/);
  assert.equal(seenB.at(-1).position, 2);
  assert.equal(seenB.at(-1).waiting, 2);

  const before = seenB.length;
  await clock.advance(TICK_MS);
  assert.ok(seenB.length > before);
  assert.equal(seenB.at(-1).waitedMs, TICK_MS);
  assert.equal(seenB.at(-1).position, 2);
  assert.equal(seenA.at(-1).position, 1);
  assert.equal(seenA.at(-1).waiting, 2);

  holder.lease.release();
  const got = await a.promise;
  assert.equal(got.kind, "worker", "the throwing handler did not break the queue");
  assert.equal(sched.snapshot().waiting, 1);
  got.lease.release();
  assert.equal((await b.promise).kind, "worker");
});

test("a job Cody just started counts against its worker even though no reading shows it, until RECENT_LAUNCH_MS passes", async () => {
  // Both workers are idle. `a` has more cores and wins a tie; once it has a fresh launch it is
  // treated as half used (2 slots), so the next job goes to `b`.
  const idle = { cpuPercent: 0, load1: 0, memAvailMB: 16000, at: 0 };
  const a = machine("a", { facts: facts({ name: "a", cpus: 8, slots: 2, onlyWhenIdle: true }) });
  const b = machine("b", { facts: facts({ name: "b", cpus: 6, slots: 1 }) });
  const { clock, state, go } = rig([a, b]);
  state.outcomes.set("a", () => okProbe(a.facts, { load: idle }));
  state.outcomes.set("b", () => okProbe(b.facts, { load: idle }));

  const first = await go().promise;
  assert.equal(first.lease.machine.id, "a");
  assert.equal(first.freeCores, 8);

  const second = await go().promise;
  assert.equal(second.lease.machine.id, "b");
  assert.equal(second.freeCores, 6);
  second.lease.release();

  // still within the window: `a` is still discounted
  await clock.advance(RECENT_LAUNCH_MS - 1);
  const third = await go().promise;
  assert.equal(third.lease.machine.id, "b");
  third.lease.release();

  // the launch is old enough to be in the readings: `a` is back to all 8 cores
  await clock.advance(1);
  const fourth = await go().promise;
  assert.equal(fourth.lease.machine.id, "a");
  assert.equal(fourth.freeCores, 8);
});

test("if the workers cannot be listed, a new job is refused instead of hanging", async () => {
  const { clock, state, go } = rig();
  state.listThrows = "settings unreadable";
  const got = await go().promise;
  assert.equal(got.kind, "refused");
  assert.equal(got.why, "Could not choose a worker: settings unreadable");
  assert.equal(clock.pending, 0);
});

test("if the workers become unlistable while jobs wait, every waiting job is refused on the next look", async () => {
  const { sched, clock, state, go } = rig();
  await go().promise;
  const one = go();
  const two = go();
  await clock.settle();
  assert.equal(sched.snapshot().waiting, 2);

  state.listThrows = "boom";
  await clock.advance(TICK_MS);
  for (const job of [one, two]) {
    assert.equal(job.result.kind, "refused");
    assert.match(job.result.why, /Could not choose a worker: boom/);
    assert.equal(job.result.waitedMs, TICK_MS);
  }
  assert.equal(sched.snapshot().waiting, 0);
  assert.equal(clock.pending, 0);
});

// ── Memory ───────────────────────────────────────────────────────────────────

const GIB = 1024 * 1024 * 1024;
const reading = (usedGiB, limitGiB, over = {}) => ({ usedBytes: usedGiB * GIB, limitBytes: limitGiB * GIB, pressure: null, oomKills: 0, bootId: "boot-here", ...over });
const ledger = (local, over = {}) => ({ noteLoad() {}, cooling: () => null, local: () => local, ...over });
const loaded = (name, load) => okProbe(facts({ name }), { load: { cpuPercent: 0, load1: 0, memAvailMB: 8000, at: START, ...load } });

test("while this server is short of memory, a job that may run here waits up to a minute for a worker first", async () => {
  const { clock, go } = rig([machine("a")], ledger(reading(9, 10)));
  const holder = await go().promise;
  assert.equal(holder.kind, "worker");

  const whys = [];
  const job = go({ local: true }, { onWaiting: (info) => whys.push(info.why) });
  await clock.settle();
  assert.equal(job.done, false, "it does not pile onto a server that is already short");
  assert.match(whys[0], /; this server is using 9\.0 of its 10\.0 GB of memory \(90%\), so it waits up to 60 s for a worker before running here$/);

  await clock.advance(LOCAL_WAIT_MS - TICK_MS);
  assert.equal(job.done, false);
  await clock.advance(TICK_MS);
  assert.equal(job.done, true);
  assert.equal(job.result.kind, "local", "the wait is capped: it never stalls the job");
  assert.match(job.result.why, /; this server is using 9\.0 of its 10\.0 GB of memory \(90%\), so it waited 60 s for a worker first$/);
  assert.equal(job.result.waitedMs, LOCAL_WAIT_MS);
  holder.lease.release();
  assert.equal(clock.pending, 0);
});

test("a worker that frees up during that minute gets the job", async () => {
  const { clock, go } = rig([machine("a")], ledger(reading(4, 10, { pressure: 35 })));
  const holder = await go().promise;
  const job = go({ local: true });
  await clock.advance(TICK_MS);
  assert.equal(job.done, false, "waiting on memory counts as short of it");
  holder.lease.release();
  await clock.advance(TICK_MS);
  assert.equal(job.result.kind, "worker");
  assert.equal(job.result.lease.machine.id, "a");
  job.result.lease.release();
});

test("a server with room, or one whose memory cannot be read, still takes a job at once when every worker is busy", async () => {
  for (const local of [reading(2, 10), null]) {
    const { go } = rig([machine("a")], ledger(local));
    const holder = await go().promise;
    const result = await go({ local: true }).promise;
    assert.equal(result.kind, "local");
    assert.equal(result.waitedMs, 0);
    holder.lease.release();
  }
});

test("when no worker has what the command needed lately free, this server takes it if it has that much to spare", async () => {
  const { state, go } = rig([machine("a")], ledger(reading(2, 32)));
  state.outcomes.set("a", loaded("a", { memAvailMB: 4096 }));
  const { release: releaseLocal, ...sparing } = await go({ local: true, needMB: 8192 }).promise;
  assert.deepEqual(sparing, {
    kind: "local",
    why: "no worker had the 8.0 GB of memory jobs like this one lately needed to spare, and this server had 26.8 GB",
    waitedMs: 0,
  });
  releaseLocal();

  const strict = await go({ needMB: 8192 }).promise;
  assert.equal(strict.kind, "worker", "a job that may not run here still goes to the best worker");
  assert.equal(strict.caveat, "jobs like this one lately needed about 8.0 GB of memory and no worker had that much to spare (a had 4.0 GB)");
  strict.lease.release();

  const { state: tightState, go: tightGo } = rig([machine("a")], ledger(reading(26, 32)));
  tightState.outcomes.set("a", loaded("a", { memAvailMB: 4096 }));
  const tight = await tightGo({ local: true, needMB: 8192 }).promise;
  assert.equal(tight.kind, "worker", "this server without the room is no better: the worker it is");
  tight.lease.release();
});

test("each fresh reading goes to the ledger; a worker cooling down goes behind the others, and so does one on this server's own machine", async () => {
  const noted = [];
  const memory = ledger(reading(1, 16), {
    noteLoad: (m, load, now) => noted.push([m.id, load.bootId ?? null, now]),
    cooling: (id) => (id === "a" ? "oom" : null),
  });
  const { state, go } = rig([machine("a"), machine("b"), machine("c")], memory);
  state.outcomes.set("a", loaded("a", {}));
  state.outcomes.set("b", loaded("b", { bootId: "boot-here" }));
  state.outcomes.set("c", loaded("c", { cpuPercent: 12.5, bootId: "boot-elsewhere" }));

  const first = await go().promise;
  assert.equal(first.lease.machine.id, "c", "a just ran out of memory; b shares this server's machine (8 - 2 cores) and c has 7 free");
  assert.deepEqual([...new Set(noted.map(([id]) => id))].sort(), ["a", "b", "c"]);
  assert.ok(noted.every(([, , now]) => now === START));
  const second = await go().promise;
  assert.equal(second.lease.machine.id, "b");
  const third = await go().promise;
  assert.equal(third.lease.machine.id, "a", "cooling down only reorders: it still takes a job when it is the one left");
  assert.equal(third.caveat, "a ran out of memory a few minutes ago, and was still the best choice");
  for (const got of [first, second, third]) got.lease.release();
});

test("after a job ran out of memory, a worker no bigger than that one is not waited for", async () => {
  const { go } = rig([machine("a"), machine("big", { facts: facts({ name: "big", memMB: 65536 }) })]);
  const holder = await go({ excluded: new Set(["a"]) }).promise;
  assert.equal(holder.lease.machine.id, "big");
  const result = await go({ minCapMB: 65536 }).promise;
  assert.equal(result.kind, "refused", "big is busy, but it is no bigger than the machine the job ran out of memory on");
  assert.match(result.why, /big: it has 64 GB of memory, and the job already ran out of memory on a worker with 64 GB/);
  holder.lease.release();
});

// ── Running here is rationed ─────────────────────────────────────────────────

test("at most LOCAL_JOBS_MAX jobs run on this server at once; the next waits and takes the slot a finished job gives back", async () => {
  const { sched, clock, go } = rig([]);
  const running = [];
  for (let i = 0; i < LOCAL_JOBS_MAX; i++) {
    const got = await go({ local: true }).promise;
    assert.equal(got.kind, "local");
    running.push(got);
  }
  assert.equal(sched.localJobs(), LOCAL_JOBS_MAX);

  const whys = [];
  const third = go({ local: true }, { onWaiting: (info) => whys.push(info.why) });
  await clock.advance(TICK_MS);
  assert.equal(third.done, false, "the server's budget is spent");
  assert.match(whys[0], /; 2 jobs are already running on this server, the most it runs at once$/);

  running[0].release();
  running[0].release();
  assert.equal(sched.localJobs(), LOCAL_JOBS_MAX - 1, "giving a slot back twice counts once");
  await clock.advance(TICK_MS);
  assert.equal(third.result.kind, "local");
  assert.equal(sched.localJobs(), LOCAL_JOBS_MAX);
  for (const lease of [running[1], third.result]) lease.release();
  assert.equal(sched.localJobs(), 0);
  assert.equal(clock.pending, 0);
});

test("jobs asking in the same moment cannot all take the slots: the extra one waits", async () => {
  const { sched, clock, go } = rig([]);
  const jobs = Array.from({ length: LOCAL_JOBS_MAX + 1 }, () => go({ local: true }));
  await clock.settle();
  assert.deepEqual(jobs.map((job) => job.done), [true, true, false]);
  assert.equal(sched.localJobs(), LOCAL_JOBS_MAX);
  jobs[0].result.release();
  await clock.advance(TICK_MS);
  assert.equal(jobs[2].done, true);
  for (const job of jobs) job.result?.release();
  assert.equal(sched.localJobs(), 0);
});

test("while the server is struggling a job waits for a worker or for calm, and the wait says so", async () => {
  const { clock, state, go } = rig([machine("a")]);
  const holder = await go().promise;
  state.pressure = "work is waiting for memory";

  const whys = [];
  const job = go({ local: true }, { onWaiting: (info) => whys.push(info.why) });
  await clock.advance(TICK_MS);
  assert.equal(job.done, false);
  assert.match(whys[0], /this server is struggling \(work is waiting for memory\), so it waits up to 5 minutes for a worker or for it to calm down before running here$/);

  state.pressure = null;
  await clock.advance(TICK_MS);
  assert.equal(job.result.kind, "local", "the moment it calms down it runs here");
  job.result.release();
  holder.lease.release();
});

test("a server that stays struggling is waited on for five minutes, then takes ONE job at a time", async () => {
  const { sched, clock, state, go } = rig([machine("a")]);
  const holder = await go().promise;
  state.pressure = "memory is 90% full";

  const first = go({ local: true });
  const second = go({ local: true });
  await clock.advance(LOCAL_PRESSURE_WAIT_MS - TICK_MS);
  assert.equal(first.done || second.done, false);
  await clock.advance(TICK_MS);
  assert.equal(first.result.kind, "local", "bounded: the wait never stalls the job for good");
  assert.equal(first.result.waitedMs, LOCAL_PRESSURE_WAIT_MS);
  assert.equal(second.done, false, "but a second job does not pile on while the first runs");
  assert.equal(sched.localJobs(), 1);

  first.result.release();
  await clock.advance(TICK_MS);
  assert.equal(second.result.kind, "local");
  second.result.release();
  holder.lease.release();
  assert.equal(clock.pending, 0);
});

test("a job that may not run here is never held back by pressure: it waits for a worker as before", async () => {
  const { clock, state, go } = rig([machine("a")]);
  state.pressure = "memory is 90% full";
  const job = go({ local: false });
  await clock.settle();
  assert.equal(job.result.kind, "worker", "a free worker takes it at once; pressure only stops this server from taking work");
  job.result.lease.release();
  assert.equal(clock.pending, 0);
});

test("two full workers: the job is queued, and starts on the first that frees a slot", async () => {
  const { clock, go } = rig([machine("a"), machine("b")]);
  const first = await go().promise;
  const second = await go().promise;
  const third = go();
  await clock.advance(0);
  assert.equal(third.result, null, "not started anywhere");
  first.lease.release();
  await clock.advance(0);
  assert.equal(third.result.kind, "worker");
  second.lease.release();
});

test("a worker whose probe says its system disk is full is passed over", async () => {
  const { clock, state, go } = rig([machine("a"), machine("b")]);
  state.outcomes.set("a", okProbe(facts({ name: "a" }), { load: { cpuPercent: 0, load1: 0, memAvailMB: 8000, at: clock.now(), diskFreeMB: 50_000, systemFreeMB: 0 } }));
  const placed = await go().promise;
  assert.equal(placed.lease.machine.id, "b");
  placed.lease.release();
});

test("a worker whose probe says its disk is full is passed over, and the disk is read again after a minute", async () => {
  const { clock, state, go } = rig([machine("a"), machine("b")]);
  const disk = (id, diskFreeMB) => state.outcomes.set(id, okProbe(facts({ name: id }), { load: { cpuPercent: 0, load1: 0, memAvailMB: 8000, at: clock.now(), diskFreeMB } }));
  disk("a", 100);
  disk("b", 50_000);
  const first = await go().promise;
  assert.equal(first.lease.machine.id, "b");
  first.lease.release();

  disk("a", 90_000);
  await clock.advance(61_000);
  state.meters.set("b", { cpuPercent: 90, load1: 15, memAvailMB: 8000, at: clock.now() });
  const second = await go().promise;
  assert.equal(second.lease.machine.id, "a", "the cleanup made room");
});

// ── Machines on call, and closed machines ───────────────────────────────────

const PC = () => machine("pc", { onCall: true });

/** An always-on worker whose only slot is taken, and a sleeping machine on call. */
async function full(onCall = "asleep") {
  const made = rig([machine("a"), PC()]);
  made.state.onCall.pc = onCall;
  const first = made.go();
  await made.clock.settle();
  assert.equal(first.result.lease.machine.id, "a");
  return { ...made, first };
}

function waiting() {
  const seen = [];
  return { seen, options: { onWaiting: (info) => seen.push(info) } };
}

test("a ready machine on call takes a job only when the always-on workers cannot take it now", async () => {
  const { go, clock, state } = rig([PC(), machine("a")]);
  state.onCall.pc = "ready";
  const first = go();
  await clock.settle();
  const second = go();
  await clock.settle();
  assert.deepEqual([first.result.lease.machine.id, second.result.lease.machine.id], ["a", "pc"]);
});

test("with every always-on worker full the sleeping machine is asked for, never connected to, and takes the job once ready", async () => {
  const { go, clock, state, sched } = await full();
  const status = waiting();
  const job = go({}, status.options);
  await clock.settle();
  assert.equal(job.done, false);
  assert.equal(status.seen.at(-1).waking, "pc");
  await clock.advance(30_000);
  state.onCall.pc = "waking";
  await clock.advance(10_000);
  assert.deepEqual(state.probeCalls.filter((id) => id === "pc"), [], "nothing connects to a machine that is not ready");
  state.onCall.pc = "ready";
  sched.poke();
  await clock.settle();
  assert.equal(job.result.lease.machine.id, "pc");
});

test("an always-on worker that frees up during the wait takes the job", async () => {
  const { go, clock, first, state } = await full();
  const job = go({ usualMs: 600_000 });
  await clock.advance(5_000);
  assert.equal(job.done, false);
  first.result.lease.release();
  await clock.settle();
  assert.equal(job.result.lease.machine.id, "a");
  assert.deepEqual(state.probeCalls.filter((id) => id === "pc"), []);
});

test("after WAKE_WAIT_MS without ready the job goes on as without the machine", async () => {
  const { go, clock } = await full("waking");
  const status = waiting();
  const queued = go({}, status.options);
  const here = go({ local: true });
  await clock.advance(WAKE_WAIT_MS - 1_000);
  assert.deepEqual([queued.done, here.done, status.seen.at(-1).waking], [false, false, "pc"]);
  await clock.advance(1_000 + TICK_MS);
  assert.equal(status.seen.at(-1).waking, undefined, "it stops asking");
  assert.equal(queued.done, false, "and waits for a worker as before");
  await clock.advance(LOCAL_WAIT_MS + TICK_MS);
  assert.equal(here.result.kind, "local");
});

test("no machine is woken for a short command, or when the page says it cannot come", async () => {
  for (const [onCall, usualMs] of [["asleep", WAKE_MIN_USUAL_MS - 1], ["no", null], ["paused", null]]) {
    const { go, clock } = await full(onCall);
    const status = waiting();
    go({ usualMs }, status.options);
    await clock.settle();
    assert.equal(status.seen.at(-1).waking, undefined, `${onCall} ${usualMs}`);
  }
});

test("a short command wakes the machine on call when no other worker has its tools", async () => {
  const { go, clock, state, sched } = rig([machine("a"), machine("pc", { onCall: true, facts: facts({ name: "pc", tools: ["ios-sdk"] }) })]);
  state.onCall.pc = "asleep";
  state.outcomes.set("a", okProbe(facts({ name: "a" })));
  const status = waiting();
  const job = go({ tools: ["ios-sdk"], usualMs: 20_000 }, status.options);
  await clock.settle();
  assert.deepEqual([job.done, status.seen.at(-1)?.waking], [false, "pc"]);
  state.outcomes.set("pc", okProbe(facts({ name: "pc", tools: ["ios-sdk"] })));
  state.onCall.pc = "ready";
  sched.poke();
  await clock.settle();
  assert.equal(job.result.lease.machine.id, "pc");
});

test("a command too big for every always-on worker asks for the machine on call that can hold it", async () => {
  const { go, clock, state, sched } = rig([machine("a"), machine("pc", { onCall: true, facts: facts({ name: "pc", memMB: 65_536 }) })]);
  state.onCall.pc = "asleep";
  state.outcomes.set("a", okProbe(facts({ name: "a" }), { load: { cpuPercent: 0, load1: 0, memAvailMB: 12_000, at: clock.now() } }));
  const status = waiting();
  const job = go({ needMB: 30_000, usualMs: WAKE_MIN_USUAL_MS }, status.options);
  await clock.settle();
  assert.equal(job.done, false);
  assert.equal(status.seen.at(-1).waking, "pc");
  state.onCall.pc = "ready";
  sched.poke();
  await clock.settle();
  assert.equal(job.result.lease.machine.id, "pc");
});

test("a closed machine takes no new job, and the refusal says so in plain words", async () => {
  const { go, clock, state } = rig([machine("a"), machine("b")]);
  state.closed.add("a");
  const first = go();
  await clock.settle();
  assert.equal(first.result.lease.machine.id, "b");
  state.closed.add("b");
  const second = go();
  await clock.advance(MAX_WAIT_MS + TICK_MS);
  assert.equal(second.result.kind, "refused");
  assert.match(second.result.why, /closed/);
});

// ── Sharing three machines ──────────────────────────────────────────────────

test("two big builds asked for in the same moment never share a machine that cannot hold both", async () => {
  const { go, clock } = rig([machine("a", { facts: facts({ name: "a", slots: 4, memMB: 10240 }) }), machine("b", { facts: facts({ name: "b", slots: 4, memMB: 10240 }) })]);
  const jobs = [go({ needMB: 7000 }), go({ needMB: 7000 }), go({ needMB: 7000 })];
  await clock.settle();
  assert.deepEqual(jobs.map((job) => job.result?.lease?.machine.id), ["a", "b", undefined], "the third waits instead of running a machine out of memory");
  const small = go({ needMB: 500 });
  await clock.settle();
  assert.equal(small.result.kind, "worker", "a small job slips past it");
  jobs[1].result.lease.release();
  small.result.lease.release();
  await clock.settle();
  assert.equal(jobs[2].result.lease.machine.id, "b");
});

test("a job that fits nowhere for now waits for room; after a while what is free decides, and in the end it starts anyway", async () => {
  for (const [memAvailMB, limit] of [[9000, TIGHT_WAIT_MS], [2000, TIGHT_MAX_WAIT_MS]]) {
    const { go, clock, state } = rig([machine("a", { facts: facts({ slots: 4, memMB: 10240 }) })]);
    state.outcomes.set("a", () => okProbe(facts({ slots: 4, memMB: 10240 }), { load: { cpuPercent: 0, load1: 0, memAvailMB, at: clock.now() } }));
    go({ needMB: 7000 });
    await clock.settle();
    const status = waiting();
    const second = go({ needMB: 7000 }, status.options);
    await clock.advance(limit - TICK_MS);
    assert.equal(second.done, false, `${memAvailMB} MB free`);
    assert.match(status.seen.at(-1).why, /needed about 6\.8 GB of memory, and the jobs already on a leave less/);
    await clock.advance(2 * TICK_MS);
    assert.match(second.result.caveat, /no worker had that much to spare/);
  }
});

test("a job bigger than every machine does not wait for room that never comes", async () => {
  const { go, clock } = rig([machine("a", { facts: facts({ slots: 4, memMB: 10240 }) })]);
  go({ needMB: 1000 });
  await clock.settle();
  const huge = go({ needMB: 60_000 });
  await clock.settle();
  assert.equal(huge.result.kind, "worker");
});

test("chats take turns: one with many jobs does not hold up another, and nobody steps back for long", async () => {
  const order = async (delay) => {
    const { go, clock } = rig([machine("a")]);
    const running = go({ owner: "many" });
    await clock.settle();
    const queued = [go({ owner: "many" }), go({ owner: "many" })];
    await clock.advance(delay);
    const other = go({ owner: "one" });
    await clock.settle();
    running.result.lease.release();
    await clock.settle();
    return [queued[0].done, other.done];
  };
  assert.deepEqual(await order(1000), [false, true]);
  assert.deepEqual(await order(FAIR_WAIT_MS), [true, false], "after five minutes the oldest goes first again");
});

test("while this server's own machine is busy, a job that may run here waits for a worker instead of piling on", async () => {
  const local = { bootId: "boot-1", usedBytes: 1, limitBytes: 32 * 1024 ** 3, pressure: 0, oomKills: 0 };
  const memory = { noteLoad() {}, cooling: () => null, local: () => local };
  const busy = (cpuPercent) => ({ load: { cpuPercent, load1: 1, memAvailMB: 9000, at: START, bootId: "boot-1" }, liveJobs: 1 });
  for (const [cpuPercent, waits] of [[80, true], [20, false]]) {
    const { go, clock, state } = rig([machine("here")], memory);
    state.outcomes.set("here", okProbe(facts({ name: "here" }), busy(cpuPercent)));
    const job = go({ local: true });
    await clock.settle();
    assert.equal(job.done, !waits, `${cpuPercent}%`);
    await clock.advance(HOST_SHARE_WAIT_MS + TICK_MS);
    assert.equal(job.result.kind, "local");
  }
});

test("while this server's own machine is busy it runs one job at a time, on its worker and here together", async () => {
  const local = { bootId: "boot-1", usedBytes: 1, limitBytes: 32 * 1024 ** 3, pressure: 0, oomKills: 0 };
  const memory = { noteLoad() {}, cooling: () => null, local: () => local };
  const here = (cpuPercent) => {
    const it = rig([machine("here", { facts: facts({ name: "here", slots: 4 }) })], memory);
    it.state.outcomes.set("here", () => okProbe(facts({ name: "here", slots: 4 }), { load: { cpuPercent, load1: 1, memAvailMB: 9000, at: it.clock.now(), bootId: "boot-1" } }));
    return it;
  };
  const calm = here(20);
  const both = [calm.go(), calm.go()];
  await calm.clock.settle();
  assert.deepEqual(both.map((job) => job.done), [true, true], "a calm server takes several");

  const { go, clock } = here(90);
  const first = go();
  await clock.settle();
  assert.equal(first.result.kind, "worker", "the first one does not wait");
  const status = waiting();
  const second = go({}, status.options);
  const quick = go({ runMs: () => 15_000 });
  await clock.settle();
  assert.deepEqual([second.done, quick.done], [false, false]);
  assert.match(status.seen.at(-1).why, /this server is busy and already runs a job/);
  await clock.advance(SHORT_WAIT_MS + TICK_MS);
  assert.deepEqual([second.done, quick.done], [false, true], "seconds of work do not wait for minutes");
  quick.result.lease.release();
  first.result.lease.release();
  await clock.settle();
  assert.equal(second.result.kind, "worker", "its turn as soon as the machine is free");
  const third = go();
  await clock.advance(HOST_SHARE_WAIT_MS + TICK_MS);
  assert.equal(third.result.kind, "worker", "never kept waiting until it is refused");
});

test("an idle worker keeps a job from waiting on a machine that did not wake lately", async () => {
  const runMs = (id) => (id === "pc" ? 60_000 : 600_000);
  const { go, clock, state } = rig([machine("a", { facts: facts({ slots: 4 }) }), PC()]);
  state.onCall.pc = "asleep";
  const first = go({ runMs });
  await clock.advance(WAKE_WAIT_MS - TICK_MS);
  assert.equal(first.done, false, "worth waking: ten minutes against one");
  await clock.advance(2 * TICK_MS);
  assert.equal(first.result.lease.machine.id, "a");
  const second = go({ runMs });
  await clock.settle();
  assert.equal(second.result.lease.machine.id, "a", "not asked again right away");
  await clock.advance(WAKE_RETRY_MS);
  const status = waiting();
  const third = go({ runMs }, status.options);
  await clock.settle();
  assert.deepEqual([third.done, status.seen.at(-1).waking], [false, "pc"]);
});

test("a busy server's own worker is the last choice: a job waits a while for a place on a full machine", async () => {
  const local = { bootId: "boot-1", usedBytes: 1, limitBytes: 32 * 1024 ** 3, pressure: 0, oomKills: 0 };
  const memory = { noteLoad() {}, cooling: () => null, local: () => local };
  const setup = async (cpuPercent, request = {}) => {
    const { go, clock, state } = rig([machine("pc"), machine("here")], memory);
    state.outcomes.set("here", () => okProbe(facts({ name: "here" }), { load: { cpuPercent, load1: 1, memAvailMB: 9000, at: clock.now(), bootId: "boot-1" } }));
    const first = go();
    await clock.settle();
    assert.equal(first.result.lease.machine.id, "pc");
    const status = waiting();
    const second = go(request, status.options);
    await clock.settle();
    return { clock, first, second, status };
  };
  const calm = await setup(10);
  assert.equal(calm.second.result.lease.machine.id, "here", "a calm server takes it at once");
  const freed = await setup(90);
  assert.equal(freed.second.done, false);
  assert.match(freed.status.seen.at(-1).why, /this server is busy, so it waits for a place on pc first/);
  freed.first.result.lease.release();
  await freed.clock.settle();
  assert.equal(freed.second.result.lease.machine.id, "pc");
  const full = await setup(90);
  await full.clock.advance(HOST_BUSY_WAIT_MS + TICK_MS);
  assert.equal(full.second.result.lease.machine.id, "here", "not for ever");

  // Fifteen seconds of work do not wait for five minutes.
  for (const [runMs, waits] of [[15_000, false], [10 * 60_000, true]]) {
    const { clock, second } = await setup(90, { runMs: () => runMs });
    assert.equal(second.done, false, "even a short one looks for a better place first");
    await clock.advance(SHORT_WAIT_MS + TICK_MS);
    assert.equal(second.done, !waits, `a job of ${runMs / 1000} s`);
  }
});

test("a lease knows whether another job was on the machine meanwhile", async () => {
  const { go, clock } = rig([machine("a", { facts: facts({ slots: 2 }) })]);
  const first = go();
  await clock.settle();
  assert.equal(first.result.lease.shared(), false);
  const second = go();
  await clock.settle();
  second.result.lease.release();
  assert.deepEqual([first.result.lease.shared(), second.result.lease.shared()], [true, true]);
});
