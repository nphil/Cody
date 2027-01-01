// What matters here (lib/workers/placement.ts): placement is a pure decision.
// A worker that could NEVER take the job (wrong architecture, missing tool,
// unread, already failed it) gives "none"; a worker that matches but is full or
// quiet-hours-only gives "busy", one that is down or out of disk "soon" (both
// worth waiting for); anything else is placed, best worker first, and the same inputs give the same answer in any order.
import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const placement = await jiti.import("./placement.ts");
const { place, freeCores, describeRefusals, IDLE_CPU_PERCENT, MIN_FREE_MEM_MB, MIN_FREE_DISK_MB, MIN_FREE_SYSTEM_MB } = placement;

function facts(over = {}) {
  return { name: "w", arch: "x86_64", cpus: 8, memMB: 16384, slots: 4, tools: ["node", "rust"], onlyWhenIdle: false, ...over };
}
function load(over = {}) {
  // Busy enough over the last minute that no job goes beyond the slots, unless a test says otherwise.
  return { cpuPercent: 0, load1: 3, memAvailMB: 8000, at: 1, ...over };
}
function worker(id, over = {}) {
  return { id, label: id, facts: facts(), healthy: true, running: 0, recentLaunches: 0, load: load(), ...over };
}
const request = (over = {}) => ({ arch: null, tools: [], excluded: new Set(), ...over });

// ── eligible ─────────────────────────────────────────────────────────────────

test("a healthy worker with the right architecture and tools is placed", () => {
  const out = place([worker("a")], request({ arch: "x86_64", tools: ["node"] }));
  assert.deepEqual(out, { kind: "placed", id: "a", label: "a", freeCores: 8 });
});

test("no candidates at all means nobody could ever take it", () => {
  assert.deepEqual(place([], request()), { kind: "none", refusals: [] });
  assert.equal(describeRefusals([]), "no machine is switched on as a worker");
});

test("arch null accepts any architecture and no required tools accepts any worker", () => {
  const arm = worker("arm", { facts: facts({ arch: "aarch64", tools: [] }) });
  assert.equal(place([arm], request()).kind, "placed");
  assert.equal(place([arm], request({ arch: null, tools: [] })).kind, "placed");
});

test("a worker with 4 slots and 2 running is still open; at 4 it is full", () => {
  assert.equal(place([worker("a", { running: 2 })], request()).kind, "placed");
  assert.equal(place([worker("a", { running: 3 })], request()).kind, "placed");
  assert.equal(place([worker("a", { running: 4 })], request()).kind, "busy");
});

// ── permanent refusals ───────────────────────────────────────────────────────

function refusalOf(candidate, req) {
  const out = place([candidate], req);
  assert.notEqual(out.kind, "placed");
  assert.equal(out.refusals.length, 1);
  return { kind: out.kind, refusal: out.refusals[0] };
}

test("a worker with the wrong architecture is never chosen", () => {
  const { kind, refusal } = refusalOf(worker("a"), request({ arch: "aarch64" }));
  assert.equal(kind, "none");
  assert.deepEqual(refusal, { id: "a", label: "a", kind: "permanent", why: "it is x86_64, the job needs aarch64" });
});

test("a worker missing a required tool is never chosen, and every missing tool is named", () => {
  const { kind, refusal } = refusalOf(worker("a"), request({ tools: ["node", "go", "docker"] }));
  assert.equal(kind, "none");
  assert.equal(refusal.kind, "permanent");
  assert.equal(refusal.why, "it has no go, docker");
});

test("a worker that is not healthy is never chosen, but worth waiting for", () => {
  const { kind, refusal } = refusalOf(worker("a", { healthy: false }), request());
  assert.equal(kind, "soon");
  assert.equal(refusal.why, "it did not answer its last check");
});

test("a worker whose description was never read is never chosen", () => {
  const { kind, refusal } = refusalOf(worker("a", { facts: null }), request());
  assert.equal(kind, "none");
  assert.equal(refusal.why, "its description (/etc/cody-worker.json) has not been read yet");
});

test("a machine that already failed this job is excluded even if it is perfect", () => {
  const { kind, refusal } = refusalOf(worker("a"), request({ excluded: new Set(["a"]) }));
  assert.equal(kind, "none");
  assert.deepEqual(refusal, { id: "a", label: "a", kind: "permanent", why: "it already failed this job" });
});

test("nobody waits for a worker that is down when it could not take the job anyway", () => {
  for (const wants of [{ arch: "aarch64" }, { tools: ["docker"] }, { minCapMB: 32768 }]) {
    assert.equal(refusalOf(worker("a", { healthy: false }), request(wants)).kind, "none", JSON.stringify(wants));
  }
  const both = place([worker("down", { healthy: false, facts: facts({ tools: ["docker"] }) }), worker("up")], request({ tools: ["docker"] }));
  assert.equal(both.kind, "soon", "the one that is down has what the job needs, the other never will");
});

// ── busy refusals ────────────────────────────────────────────────────────────

test("all slots in use is busy, not none", () => {
  const { kind, refusal } = refusalOf(worker("a", { facts: facts({ slots: 2 }), running: 2 }), request());
  assert.equal(kind, "busy");
  assert.deepEqual(refusal, { id: "a", label: "a", kind: "busy", why: "all 2 of its job slots are in use" });
});

test("an onlyWhenIdle worker takes a job at the idle limit but not above it", () => {
  const idle = facts({ onlyWhenIdle: true });
  assert.equal(place([worker("a", { facts: idle, load: load({ cpuPercent: IDLE_CPU_PERCENT }) })], request()).kind, "placed");
  const { kind, refusal } = refusalOf(worker("a", { facts: idle, load: load({ cpuPercent: IDLE_CPU_PERCENT + 0.4 }) }), request());
  assert.equal(kind, "busy");
  assert.equal(refusal.kind, "busy");
  assert.equal(refusal.why, `it only takes jobs while idle and its CPU is at ${Math.round(IDLE_CPU_PERCENT + 0.4)}%`);
});

test("an onlyWhenIdle worker judged by load average when there is no cpu reading", () => {
  const idle = facts({ onlyWhenIdle: true, cpus: 8 });
  const quiet = worker("a", { facts: idle, load: load({ cpuPercent: null, load1: 1 }) }); // 12.5%
  assert.equal(place([quiet], request()).kind, "placed");
  const loud = worker("a", { facts: idle, load: load({ cpuPercent: null, load1: 6 }) }); // 75%
  const { kind, refusal } = refusalOf(loud, request());
  assert.equal(kind, "busy");
  assert.equal(refusal.why, "it only takes jobs while idle and its CPU is at 75%");
});

test("an onlyWhenIdle worker whose load is unknown is busy, not assumed idle", () => {
  const idle = facts({ onlyWhenIdle: true });
  for (const l of [null, load({ cpuPercent: null, load1: null })]) {
    const { kind, refusal } = refusalOf(worker("a", { facts: idle, load: l }), request());
    assert.equal(kind, "busy");
    assert.equal(refusal.why, "it only takes jobs while idle and its load could not be read");
  }
});

test("an ordinary worker is not held back by a busy CPU or unknown load", () => {
  assert.equal(place([worker("a", { load: load({ cpuPercent: 99 }) })], request()).kind, "placed");
  assert.equal(place([worker("a", { load: null })], request()).kind, "placed");
});

test("memory under the minimum is busy; at the minimum, or unknown, is fine", () => {
  const { kind, refusal } = refusalOf(worker("a", { load: load({ memAvailMB: MIN_FREE_MEM_MB - 1 }) }), request());
  assert.equal(kind, "busy");
  assert.equal(refusal.why, `only ${MIN_FREE_MEM_MB - 1} MB of its memory is free`);
  assert.equal(place([worker("a", { load: load({ memAvailMB: MIN_FREE_MEM_MB }) })], request()).kind, "placed");
  assert.equal(place([worker("a", { load: load({ memAvailMB: null }) })], request()).kind, "placed");
});

test("one permanent and one busy refusal together answer busy", () => {
  const wrongArch = worker("arm", { facts: facts({ arch: "aarch64" }) });
  const full = worker("full", { running: 4 });
  const out = place([wrongArch, full], request({ arch: "x86_64" }));
  assert.equal(out.kind, "busy");
  assert.deepEqual(out.refusals.map((r) => [r.id, r.kind]), [["arm", "permanent"], ["full", "busy"]]);
  assert.equal(place([full, wrongArch], request({ arch: "x86_64" })).kind, "busy");
});

test("only permanent refusals answer none", () => {
  const out = place([worker("a", { healthy: false, facts: null }), worker("b", { facts: null })], request());
  assert.equal(out.kind, "none");
  assert.equal(out.refusals.length, 2);
});

test("a refused worker never beats an eligible one", () => {
  const out = place([worker("down", { healthy: false }), worker("ok", { load: load({ cpuPercent: 90 }) })], request());
  assert.equal(out.kind, "placed");
  assert.equal(out.id, "ok");
});

// ── choosing the best ────────────────────────────────────────────────────────

function permutations(items) {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}
function winners(candidates, req = request()) {
  const ids = new Set();
  for (const order of permutations(candidates)) {
    const out = place(order, req);
    assert.equal(out.kind, "placed");
    ids.add(out.id);
  }
  return [...ids];
}

test("the worker with the most free cores wins", () => {
  const candidates = [
    worker("busy", { load: load({ cpuPercent: 75 }) }), // 2 free
    worker("quiet", { load: load({ cpuPercent: 0 }) }), // 8 free
    worker("half", { load: load({ cpuPercent: 50 }) }), // 4 free
  ];
  assert.deepEqual(winners(candidates), ["quiet"]);
});

test("equal free cores: the one running fewer jobs wins", () => {
  // Identical readings; "a" would win the name tiebreak, so only the running count can explain "b".
  const candidates = [
    worker("a", { running: 2, load: load({ cpuPercent: 0 }) }),
    worker("b", { running: 1, load: load({ cpuPercent: 0 }) }),
    worker("c", { running: 3, load: load({ cpuPercent: 0 }) }),
  ];
  assert.deepEqual(winners(candidates), ["b"]);
});

test("equal cores and jobs: the one with more free memory wins", () => {
  const candidates = [
    worker("a", { load: load({ memAvailMB: 2000 }) }),
    worker("b", { load: load({ memAvailMB: 9000 }) }),
    worker("c", { load: load({ memAvailMB: 4000 }) }),
  ];
  assert.deepEqual(winners(candidates), ["b"]);
});

test("free memory falls back to the worker's total when no reading exists", () => {
  const candidates = [
    worker("small", { facts: facts({ memMB: 4096 }), load: null }),
    worker("big", { facts: facts({ memMB: 65536 }), load: null }),
  ];
  assert.deepEqual(winners(candidates), ["big"]);
});

test("everything equal: the label decides, in any input order", () => {
  const candidates = [worker("m"), worker("c"), worker("z"), worker("a")];
  assert.deepEqual(winners(candidates), ["a"]);
  const labelled = [worker("id1", { label: "zeta" }), worker("id2", { label: "alpha" })];
  assert.deepEqual(winners(labelled), ["id2"]);
});

test("free cores outrank running jobs, and running jobs outrank memory", () => {
  const coresBeatJobs = [
    worker("many-cores", { running: 3, load: load({ cpuPercent: 0 }) }),
    worker("few-cores", { running: 0, load: load({ cpuPercent: 20 }) }),
  ];
  assert.deepEqual(winners(coresBeatJobs), ["many-cores"]);
  const jobsBeatMem = [
    worker("big-mem", { running: 2, load: load({ memAvailMB: 60000 }) }),
    worker("few-jobs", { running: 1, load: load({ memAvailMB: 1000 }) }),
  ];
  assert.deepEqual(winners(jobsBeatMem), ["few-jobs"]);
});

test("core differences under a tenth of a core are ties", () => {
  // cpuPercent 0 vs 0.5% of 8 cores = 0.04 cores: same after rounding to 0.1, so jobs decide.
  const candidates = [
    worker("a", { running: 2, load: load({ cpuPercent: 0 }) }),
    worker("b", { running: 1, load: load({ cpuPercent: 0.5 }) }),
  ];
  assert.deepEqual(winners(candidates), ["b"]);
});

test("the placed answer reports the winner's free cores", () => {
  const out = place([worker("a", { load: load({ cpuPercent: 25 }) })], request());
  assert.deepEqual(out, { kind: "placed", id: "a", label: "a", freeCores: 6 });
});

test("place does not reorder or change its input", () => {
  const input = [worker("b", { load: load({ cpuPercent: 80 }) }), worker("a")];
  const snapshot = structuredClone(input);
  place(input, request());
  assert.deepEqual(input, snapshot);
});

// ── freeCores ────────────────────────────────────────────────────────────────

test("free cores come from the cpu reading when there is one", () => {
  assert.equal(freeCores(worker("a", { load: load({ cpuPercent: 25 }) })), 6);
  assert.equal(freeCores(worker("a", { load: load({ cpuPercent: 100 }) })), 0);
});

test("the cpu reading wins over the load average", () => {
  assert.equal(freeCores(worker("a", { load: load({ cpuPercent: 0, load1: 8 }) })), 8);
});

test("without a cpu reading, load average over cores stands in, capped at fully busy", () => {
  assert.equal(freeCores(worker("a", { load: load({ cpuPercent: null, load1: 4 }) })), 4);
  assert.equal(freeCores(worker("a", { load: load({ cpuPercent: null, load1: 80 }) })), 0);
});

test("an unreadable or missing load counts as an idle machine", () => {
  assert.equal(freeCores(worker("a", { load: null })), 8);
  assert.equal(freeCores(worker("a", { load: load({ cpuPercent: null, load1: null }) })), 8);
});

test("each launch from the last few seconds takes one slot's share of the cores", () => {
  // 8 cores / 4 slots = 2 cores per launch.
  assert.equal(freeCores(worker("a", { recentLaunches: 1 })), 6);
  assert.equal(freeCores(worker("a", { recentLaunches: 2, load: load({ cpuPercent: 25 }) })), 2); // 8 - 2 - 4
});

test("free cores are never negative", () => {
  assert.equal(freeCores(worker("a", { recentLaunches: 9 })), 0);
  assert.equal(freeCores(worker("a", { recentLaunches: 3, load: load({ cpuPercent: 100 }) })), 0);
});

test("a worker whose description is unknown has no free cores", () => {
  assert.equal(freeCores(worker("a", { facts: null })), 0);
});

test("a recent launch lowers a worker's rank before any reading shows it", () => {
  const candidates = [worker("a", { recentLaunches: 2 }), worker("b", { recentLaunches: 0 })];
  assert.deepEqual(winners(candidates), ["b"]);
});

// ── describeRefusals ─────────────────────────────────────────────────────────

test("refusals read as one line per machine joined by semicolons", () => {
  const out = place([worker("pi", { facts: facts({ arch: "aarch64" }) }), worker("box", { running: 4 })], request({ arch: "x86_64" }));
  assert.equal(describeRefusals(out.refusals), "pi: it is aarch64, the job needs x86_64; box: all 4 of its job slots are in use");
});

test("refusals are named by label, not id", () => {
  const out = place([worker("m-1", { label: "Build box", healthy: false })], request());
  assert.equal(describeRefusals(out.refusals), "Build box: it did not answer its last check");
});

// ── memory ───────────────────────────────────────────────────────────────────

test("a worker with the memory the command needed lately free comes first, even with fewer free cores", () => {
  const small = worker("small", { load: load({ memAvailMB: 3000 }) });
  const roomy = worker("roomy", { load: load({ memAvailMB: 12000, cpuPercent: 50 }) });
  assert.deepEqual(winners([small, roomy], request({ needMB: 6000 })), ["roomy"]);
  assert.deepEqual(winners([small, roomy], request()), ["small"], "with no known need, cores decide");
});

test("free memory is the smaller of what the machine has and what is left under the worker's own limit", () => {
  assert.equal(placement.freeMemoryMB(worker("a", { load: load({ memAvailMB: 40000, capMB: 16384, capUsedMB: 15000 }) })), 1384);
  assert.equal(placement.freeMemoryMB(worker("a", { load: load({ memAvailMB: 8000 }) })), 8000);
  assert.equal(placement.freeMemoryMB(worker("a", { load: null })), null);
  assert.equal(placement.memoryCapMB(worker("a", { load: load({ capMB: 8192 }) })), 8192);
  assert.equal(placement.memoryCapMB(worker("a", { load: null })), 16384, "the description's memory when no limit was read");
});

test("when no worker has what the command needs, the best of them still takes it and the answer says so", () => {
  const out = place([worker("a", { load: load({ memAvailMB: 6144 }) })], request({ needMB: 12288 }));
  assert.deepEqual(out, {
    kind: "placed",
    id: "a",
    label: "a",
    freeCores: 8,
    tight: true,
    caveat: "jobs like this one lately needed about 12 GB of memory and no worker had that much to spare (a had 6.0 GB)",
  });
  assert.equal(place([worker("a", { load: null })], request({ needMB: 12288 })).tight, undefined, "unknown free memory is not a reason to doubt");
});

test("a worker short of memory, or that ran out of it minutes ago, goes behind the others but is never refused for it", () => {
  const pressed = worker("pressed", { load: load({ pressure: 40 }) });
  const cooled = worker("cooled", { cooling: "oom" });
  const calm = worker("calm", { load: load({ cpuPercent: 75 }) });
  assert.deepEqual(winners([pressed, cooled, calm]), ["calm"]);
  assert.equal(place([cooled], request()).caveat, "cooled ran out of memory a few minutes ago, and was still the best choice");
  assert.equal(place([pressed], request()).caveat, "pressed is short of memory, and was still the best choice");
  assert.equal(place([worker("calm")], request()).caveat, undefined);
});

test("a worker on this server's own machine counts two fewer free cores: a near tie goes elsewhere, a clear lead does not", () => {
  const here = worker("here", { sameHost: true });
  assert.deepEqual(winners([here, worker("there", { load: load({ cpuPercent: 12.5 }) })]), ["there"]);
  assert.deepEqual(winners([here, worker("there", { load: load({ cpuPercent: 50 }) })]), ["here"]);
});

test("after a job ran out of memory, a worker no bigger than that machine is refused for good, before its slots are looked at", () => {
  const same = worker("same", { running: 4 });
  const bigger = worker("bigger", { facts: facts({ memMB: 65536 }) });
  assert.equal(place([same, bigger], request({ minCapMB: 16384 })).id, "bigger");
  const refused = place([same], request({ minCapMB: 16384 }));
  assert.equal(refused.kind, "none", "a full worker of the same size would not help later either");
  assert.equal(describeRefusals(refused.refusals), "same: it has 16 GB of memory, and the job already ran out of memory on a worker with 16 GB");
  const capped = worker("capped", { facts: facts({ memMB: 65536 }), load: load({ capMB: 8192 }) });
  assert.equal(place([capped], request({ minCapMB: 16384 })).kind, "none", "the worker's own limit counts, not the machine's");
  const unknown = worker("unknown", { facts: facts({ memMB: undefined }), load: null });
  assert.equal(place([unknown], request({ minCapMB: 16384 })).kind, "placed", "an unknown size is worth a try");
});

// ── two workers: the LXC and the container on this server's own machine ──────

const twoWorkers = (lxc = {}, box = {}) => [
  worker("proxmox", { facts: facts({ cpus: 16, memMB: 10240 }), diskFreeMB: 20000, ...lxc }),
  worker("unraid", { facts: facts({ cpus: 16 }), diskFreeMB: 20000, sameHost: true, ...box }),
];
const chosen = (candidates, req = request()) => place(candidates, req).id;

test("load decides between the two workers, whichever is busier", () => {
  assert.equal(chosen(twoWorkers()), "proxmox", "equally idle: the other machine, not this server's own");
  assert.equal(chosen(twoWorkers({ load: load({ cpuPercent: 60 }) })), "unraid");
  assert.equal(chosen(twoWorkers({}, { load: load({ cpuPercent: 60 }) })), "proxmox");
  assert.equal(chosen(twoWorkers({ recentLaunches: 3 })), "unraid", "jobs started a moment ago already count");
});

test("the worker on this server takes over when the other is full, busy, short of disk or stopped", () => {
  for (const [why, lxc] of [
    ["full", { running: 8 }],
    ["busy", { load: load({ cpuPercent: 95 }) }],
    ["short of disk", { diskFreeMB: MIN_FREE_DISK_MB - 1 }],
    ["stopped", { healthy: false }],
    ["out of memory to give", { load: load({ memAvailMB: MIN_FREE_MEM_MB - 1 }) }],
  ]) {
    assert.equal(chosen(twoWorkers(lxc)), "unraid", why);
  }
});

test("while this server is busy its own worker comes last, after the machine on call, which is worth waking for that", () => {
  const { wakeTarget, SAME_HOST_BUSY_PERCENT } = placement;
  const busyHere = { load: load({ cpuPercent: SAME_HOST_BUSY_PERCENT }) };
  const calmHere = { load: load({ cpuPercent: SAME_HOST_BUSY_PERCENT - 1 }) };
  const pc = (onCall) => worker("pc", { facts: facts({ cpus: 12 }), onCall });
  const full = { running: 8 };
  assert.equal(chosen([...twoWorkers({}, busyHere), pc("ready")]), "proxmox");
  assert.equal(chosen(twoWorkers({ load: load({ cpuPercent: 95 }) }, busyHere)), "proxmox", "a busier other machine still spares this server");
  assert.equal(chosen([...twoWorkers(full, busyHere), pc("ready")]), "pc");
  assert.equal(chosen([...twoWorkers(full, calmHere), pc("ready")]), "unraid", "a calm server helps before anybody is woken");
  assert.equal(chosen([...twoWorkers(full, busyHere), pc("paused")]), "unraid", "nothing else takes it");
  assert.equal(wakeTarget([...twoWorkers(full, busyHere), pc("asleep")], request())?.machine.id, "pc");
  assert.equal(wakeTarget([...twoWorkers(full, calmHere), pc("asleep")], request()), null);
  assert.equal(wakeTarget([...twoWorkers({}, busyHere), pc("asleep")], request()), null, "the other machine takes it");
});

test("a worker without room on its disk is refused with the reason; the copy of the job counts", () => {
  const tight = worker("a", { diskFreeMB: MIN_FREE_DISK_MB + 100 });
  assert.equal(place([tight], request()).kind, "placed");
  const refused = place([tight], request({ copyMB: 500 }));
  assert.equal(refused.kind, "soon", "nothing running: Cody clears the disk");
  assert.equal(describeRefusals(refused.refusals), "a: its work disk has only 3.1 GB free (a job needs 3.5 GB)");
  assert.equal(place([worker("a", { diskFreeMB: 100, running: 1 })], request()).kind, "busy", "a running job gives its space back when it ends");
  assert.equal(place([worker("a")], request()).kind, "placed", "a disk never read is not held against it");
});

test("a full system disk stops jobs too, and docker jobs a little earlier", () => {
  const roomy = { diskFreeMB: 50_000 };
  const full = place([worker("a", { ...roomy, systemFreeMB: MIN_FREE_SYSTEM_MB - 1 })], request());
  assert.equal(full.kind, "soon");
  assert.match(describeRefusals(full.refusals), /^a: its system disk has only /);
  const tight = (extra = {}) => worker("a", { ...roomy, systemFreeMB: MIN_FREE_SYSTEM_MB, facts: facts({ tools: ["docker"] }), ...extra });
  assert.equal(place([tight()], request()).kind, "placed");
  assert.equal(place([tight()], request({ tools: ["docker"] })).kind, "soon");
  assert.equal(place([tight({ running: 1 })], request({ tools: ["docker"] })).kind, "busy", "a running job gives its space back when it ends");
  assert.equal(chosen(twoWorkers({ systemFreeMB: 0 })), "unraid", "the other worker takes the job");
});

test("both short of disk: the refusal names both", () => {
  const refused = place(twoWorkers({ diskFreeMB: 1000 }, { diskFreeMB: 500 }), request());
  assert.equal(refused.kind, "soon");
  assert.match(describeRefusals(refused.refusals), /^proxmox: its work disk has only .*; unraid: its work disk has only /);
});

test("a job never lands on a machine short of memory while the other is calm, even when only the short one has what it needs", () => {
  const pressed = { load: load({ memAvailMB: 12000, pressure: 40 }) };
  const calm = { load: load({ memAvailMB: 3000, cpuPercent: 80 }) };
  const out = place(twoWorkers(pressed, calm), request({ needMB: 6000 }));
  assert.equal(out.id, "unraid");
  assert.match(out.caveat, /no worker that was not short of memory had that much to spare/);
  assert.equal(chosen(twoWorkers({}, pressed)), "proxmox");
});

test("both saturated: the job waits instead of starting", () => {
  assert.equal(place(twoWorkers({ running: 8 }, { load: load({ memAvailMB: 100 }) }), request()).kind, "busy");
});

// ── three machines that can all do the work: where does it end first ────────

/** Proxmox (16 cores, 10 GB), this server's own worker (16 cores, 16 GB) and the gaming PC (12 cores, 14 GB). */
const three = ({ proxmox = {}, unraid = {}, pc = {}, onCall = "ready" } = {}) => [
  worker("proxmox", { facts: facts({ cpus: 16, memMB: 10240 }), load: load({ memAvailMB: 10000 }), ...proxmox }),
  worker("unraid", { facts: facts({ cpus: 16, memMB: 16384 }), load: load({ memAvailMB: 15000 }), sameHost: true, ...unraid }),
  worker("pc", { facts: facts({ cpus: 12, memMB: 14336 }), load: onCall === "ready" ? load({ memAvailMB: 14000 }) : null, onCall, ...pc }),
];
const takes = (times) => request({ runMs: (id) => times[id] });
const MIN = 60_000;

test("the job goes where it is expected to end first, and the answer says what was expected", () => {
  const times = { proxmox: 5 * MIN, unraid: 6 * MIN, pc: 2 * MIN };
  const out = place(three(), takes(times));
  assert.deepEqual([out.id, out.expectedMs, out.next], ["pc", 2 * MIN, { label: "proxmox", expectedMs: 5 * MIN }]);
  assert.equal(chosen(three({ pc: { load: load({ cpuPercent: 90 }) } }), takes(times)), "proxmox", "a busy fast machine is slower than an idle slow one");
  assert.equal(place(three(), request()).expectedMs, undefined, "nothing like it ran before: nothing is promised");
});

test("few free cores stretch the expected time, up to a limit", () => {
  const { expectedMs, MAX_SLOWDOWN } = placement;
  const at = (cpuPercent) => expectedMs(worker("a", { facts: facts({ cpus: 12 }), load: load({ cpuPercent }) }), takes({ a: MIN }));
  assert.deepEqual([at(0), at(50), at(75), at(100)], [MIN, MIN, 2 * MIN, MAX_SLOWDOWN * MIN]);
});

test("a machine on call that is up takes a job only when that saves real time", () => {
  assert.equal(chosen(three(), takes({ proxmox: 60_000, unraid: 60_000, pc: 40_000 })), "proxmox");
  assert.equal(chosen(three(), takes({ proxmox: 90_000, unraid: 90_000, pc: 40_000 })), "pc");
  assert.equal(chosen(three({ proxmox: { load: load({ cpuPercent: 95, memAvailMB: 10000 }) }, unraid: { load: load({ cpuPercent: 80 }) } })), "pc", "always-on machines with a free slot but no free cores do not hold a job back");
});

test("a sleeping machine is woken for a job that ends much sooner there, waking included, and not for less", () => {
  const { wakeTarget, WAKE_COST_MS, WAKE_SAVES_MS } = placement;
  const asleep = three({ onCall: "asleep" });
  const gain = WAKE_COST_MS + WAKE_SAVES_MS;
  assert.equal(wakeTarget(asleep, takes({ proxmox: MIN + gain, unraid: 9 * MIN, pc: MIN })).faster, true);
  assert.equal(wakeTarget(asleep, takes({ proxmox: MIN + gain - 1, unraid: 9 * MIN, pc: MIN })), null);
  assert.equal(wakeTarget(asleep, request()), null, "nothing known: an idle worker takes it");
  assert.equal(wakeTarget(three({ onCall: "paused" }), takes({ proxmox: 9 * MIN, unraid: 9 * MIN, pc: MIN })), null, "never during a game");
  const loaded = load({ cpuPercent: 97, memAvailMB: 9000 });
  assert.equal(wakeTarget(three({ onCall: "asleep", proxmox: { load: loaded }, unraid: { load: loaded } }), request()).faster, true, "overloaded machines with free slots are no reason to let it sleep");
});

test("memory running jobs will still take is spoken for, whatever the reading says now", () => {
  const { spareMemoryMB } = placement;
  const started = { running: 1, reservedMB: 7200 };
  assert.equal(spareMemoryMB(three({ proxmox: started })[0]), 10240 - 7200);
  assert.equal(chosen(three({ proxmox: started }), request({ needMB: 7200 })), "unraid");
  const both = place(three({ proxmox: started, unraid: { running: 1, reservedMB: 12000 }, pc: { running: 1, reservedMB: 9000 } }), request({ needMB: 7200 }));
  assert.equal(both.tight, true);
  assert.equal(both.id, "pc", "no room anywhere: where the most is left");
  assert.equal(spareMemoryMB(worker("a", { reservedMB: 4000, load: null })), 16384 - 4000, "no reading: the machine's size less what is promised");
});

test("beyond its slots a machine takes more only while it plainly has room, and never this server's own", () => {
  const { ROOMY_SLOTS, UNKNOWN_NEED_MB } = placement;
  const pc = (over = {}, reading = {}) => worker("pc", { facts: facts({ cpus: 18 }), running: 4, load: load({ cpuPercent: 12, load1: 3, memAvailMB: 9000, ...reading }), ...over });
  const kind = (candidate, wants = {}) => place([candidate], request(wants)).kind;
  assert.equal(kind(pc()), "placed", "four emulator tests leave most of its cores idle");
  assert.equal(kind(pc({ running: 4 * ROOMY_SLOTS })), "busy", "not without end");
  assert.equal(kind(pc({}, { cpuPercent: 70 })), "busy", "its cores are taken now");
  const { FULL_CPU_WAIT, FULL_IO_WAIT } = placement;
  assert.equal(kind(pc({}, { cpuWait: 4, ioWait: 1, load1: 31 })), "placed", "what the kernel saw waiting counts, not the load average: Proxmox at 19:11 on 31 December");
  assert.equal(kind(pc({}, { cpuWait: FULL_CPU_WAIT, ioWait: 0 })), "busy", "a quiet moment in a busy minute is not room");
  assert.equal(kind(pc({}, { cpuWait: 1, ioWait: FULL_IO_WAIT })), "busy", "its cores are idle because its disk stalls");
  assert.equal(kind(pc({}, { load1: 14 })), "busy", "the load average stands in for a kernel that does not say");
  assert.equal(kind(pc({}, { load1: null })), "busy");
  assert.equal(kind(pc({ recentLaunches: 3 })), "busy", "what was just started counts before a reading shows it");
  assert.equal(kind(pc({}, { cpuPercent: null })), "busy", "nobody guesses");
  assert.equal(kind(pc(), { needMB: 9500 }), "busy", "no memory for it");
  assert.equal(kind(pc({}, { memAvailMB: UNKNOWN_NEED_MB - 1 })), "busy");
  assert.equal(kind(pc({ reservedMB: 16000 })), "busy", "what the running jobs will still take is spoken for");
  assert.equal(kind(pc({ cooling: "oom" })), "busy");
  assert.equal(kind(pc({ sameHost: true })), "busy", "the chats live there");
});
