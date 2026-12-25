import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/**
 * Cody and the workers page. What matters: with no page set up nothing runs at
 * all; what is reported has exactly the shape the page reads (the contract
 * samples in fixtures/); ends are repeated until the page answered; output goes
 * only where the page asks, and bounded; the page's orders are applied; and a
 * page that stops answering changes nothing but the machines on call.
 */

const agentDir = mkdtempSync(join(tmpdir(), "cody-workers-page-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const servers = [];
const reporters = [];
after(() => {
  for (const reporter of reporters) reporter.stop();
  for (const server of servers) server.close();
  rmSync(agentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url);
const { PageReporter, parseOrders, reportMachines } = await jiti.import("./page-report.ts");
const { PageBoard, STALE_AFTER_MS, OVERDUE_AFTER_MS, MAX_ENDED } = await jiti.import("./page-board.ts");
const config = await jiti.import("./page-config.ts");

const sample = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

async function waitFor(condition, ms = 5_000) {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) assert.fail("timed out waiting for the test condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const orders = (over = {}) => ({ next: 15, watch: [], stop: [], closed: [], on_call: {}, meters: false, ...over });

/** A stand-in for the workers page: records each report and answers with `reply()`. */
async function fakePage(reply = () => ({ body: orders() })) {
  const reports = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      reports.push({ url: request.url, method: request.method, authorization: request.headers.authorization, body: JSON.parse(text) });
      const answer = reply(reports.length);
      response.writeHead(answer.status ?? 200, { "Content-Type": "application/json" });
      response.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, reports };
}

function reporter(page, { board = new PageBoard(), ...over } = {}) {
  const waits = [];
  const meters = { held: 0, released: 0 };
  const instance = new PageReporter({
    board,
    readConfig: () => (page ? { url: page.url, token: "tok-1" } : null),
    fetch,
    after(ms, run) {
      waits.push(ms);
      const timer = setTimeout(run, Math.min(ms, 15));
      return () => clearTimeout(timer);
    },
    now: Date.now,
    machines: () => reportMachines([{ id: "local", kind: "local", name: "Main server" }], [], () => "no"),
    chatTitle: async () => "TV app",
    origin: () => "https://cody.example.net",
    holdMeters: () => {
      meters.held += 1;
      return () => (meters.released += 1);
    },
    ...over,
  });
  reporters.push(instance);
  return { instance, board, waits, meters };
}

function job(board, id, over = {}) {
  const calls = { stopped: 0, asked: [] };
  const ticket = board.open({
    id,
    sessionId: "01a1942f",
    what: "All tests",
    usualMs: 260_000,
    stop: () => (calls.stopped += 1),
    output: (max) => {
      calls.asked.push(max);
      return `   Compiling ${id}\n`;
    },
    ...over,
  });
  return { ticket, calls };
}

/** Each path of a JSON value with the types found there; the keys of `maps` are data, not shape. */
function shape(value, maps = ["output"], path = "", into = new Map()) {
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (!into.has(path)) into.set(path, new Set());
  into.get(path).add(type);
  if (type === "array") for (const item of value) shape(item, maps, `${path}[]`, into);
  if (type === "object") for (const [key, item] of Object.entries(value)) shape(item, maps, `${path}.${maps.includes(path.slice(1)) ? "*" : key}`, into);
  return into;
}

test("the page's address is saved for this server's eyes only, and a token never follows it to another host", () => {
  config.removePageConfig();
  assert.equal(config.readPageConfig(), null);
  config.writePageConfig("https://workers.example.net/", "secret-1");
  assert.deepEqual(config.readPageConfig(), { url: "https://workers.example.net", token: "secret-1" });
  assert.equal(statSync(config.pageConfigPath()).mode & 0o777, 0o600);
  // Left out, the saved token stays for the same host only.
  assert.equal(config.writePageConfig("https://workers.example.net/page", undefined).token, "secret-1");
  assert.throws(() => config.writePageConfig("https://other.example.net", ""), { code: "workers_page_token" });
  for (const bad of ["ftp://workers.example.net", "http://workers.example.net", "https://me:pw@workers.example.net", "https://workers.example.net/?token=1", "", 5]) {
    assert.throws(() => config.writePageConfig(bad, "t"), { code: "workers_page_url" }, String(bad));
  }
  assert.throws(() => config.writePageConfig("https://workers.example.net", "two words"), { code: "workers_page_token" });
  writeFileSync(config.pageConfigPath(), "not json");
  assert.equal(config.readPageConfig(), null);
  config.removePageConfig();
});

test("with no page set up nothing runs: no timer, no request, no listener", async () => {
  const board = new PageBoard();
  let requests = 0;
  const made = reporter(null, {
    board,
    fetch: async () => {
      requests += 1;
      throw new Error("no");
    },
  });
  made.instance.reload();
  job(board, "j1").ticket.end("ok");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual([made.instance.state(), made.waits.length, requests, made.meters.held], ["off", 0, 0, 0]);
});

test("a report has the contract's shape, goes to the report route with the token, and the sample orders are understood", async () => {
  const page = await fakePage(() => ({ body: sample("orders-cody.json") }));
  const board = new PageBoard();
  const configs = [
    { id: "local", kind: "local", name: "Main server" },
    { id: "m-pc", kind: "ssh", name: "Gaming PC", destination: "pc", worker: true, onCall: true },
    { id: "m-view", kind: "ssh", name: "Only watched", destination: "nas" },
  ];
  const states = [{ id: "local", metrics: { cpuPercent: 64, memPercent: 48 } }];
  const made = reporter(page, { board, machines: () => reportMachines(configs, states, () => "waking") });
  const running = job(board, "mxztr3a5-1c2d3e4f");
  running.ticket.place("local");
  running.ticket.running();
  const waiting = job(board, "mxztr9b1-5a6b7c8d", { usualMs: null });
  waiting.ticket.wake(true);
  made.instance.reload();
  job(board, "mxztq001-0a0b0c0d").ticket.end("ok");
  // The second report is the first to know the page watches a job.
  await waitFor(() => page.reports.some((report) => Object.keys(report.body.output).length > 0));

  const [first] = page.reports;
  assert.equal(first.method, "POST");
  assert.equal(first.url, "/api/report/cody");
  assert.equal(first.authorization, "Bearer tok-1");
  const report = page.reports.find((candidate) => Object.keys(candidate.body.output).length > 0).body;
  const full = { ...first.body, output: report.output };
  const wanted = shape(sample("report-cody.json"));
  const got = shape(full);
  for (const path of ["", ".v", ".machines[].disk.free", ".jobs[].link", ".jobs[].usual", ".jobs[].wake", ".ended[].result", ".output.*"]) assert.ok(got.has(path), path);
  for (const [path, types] of got) {
    assert.ok(wanted.has(path), `the contract has no ${path}`);
    // A nullable field shows both of its types in the sample or in no entry here; strings stand where null may.
    for (const type of types) assert.ok(wanted.get(path).has(type) || type === "null" && [".jobs[].usual"].includes(path), `${path} is ${type}`);
  }
  for (const path of wanted.keys()) assert.ok(got.has(path), `${path} is missing`);

  assert.deepEqual(full.machines.map((machine) => [machine.id, machine.ready, machine.cpu, machine.mem]), [["local", true, 0.64, 0.48], ["m-pc", false, null, null]]);
  assert.equal(full.machines[1].disk, null);
  assert.equal(full.jobs[0].link, "https://cody.example.net/?session=01a1942f");
  assert.deepEqual(full.jobs.map((entry) => [entry.state, entry.machine, entry.usual, entry.wake, entry.chat]), [["running", "local", 260, false, "TV app"], ["waiting", null, null, true, "TV app"]]);
  assert.ok(Number.isInteger(full.jobs[0].since) && full.jobs[0].since < 1e11, "times are unix seconds");
  assert.equal(board.onCall("m-pc"), "waking");
  assert.equal(board.isClosed("m-c0d7w1"), true);
  assert.deepEqual(running.calls.asked.slice(-1), [65_536]);
  assert.deepEqual(Object.keys(report.output), ["mxztr3a5-1c2d3e4f"]);
  made.instance.stop();
});

test("an end is repeated until the page answers, and an answered one is not sent again", async () => {
  const page = await fakePage((n) => (n === 1 ? { status: 500, body: "no" } : { body: orders({ next: 1 }) }));
  const made = reporter(page);
  made.instance.reload();
  job(made.board, "j-end").ticket.end("failed");
  await waitFor(() => page.reports.length >= 3);
  assert.deepEqual(page.reports.slice(0, 3).map((report) => report.body.ended.map((entry) => entry.id)), [["j-end"], ["j-end"], []]);
  assert.equal(made.instance.state(), "connected");
});

test("jobs that end faster than the page answers are kept up to the bound", () => {
  const board = new PageBoard();
  for (let i = 0; i < MAX_ENDED + 5; i++) job(board, `j${i}`).ticket.end("ok");
  assert.equal(board.endedJobs().length, MAX_ENDED);
  assert.equal(board.endedJobs()[0].id, "j5");
});

test("reports are frequent while there is work, rare when idle, and follow a job change at once", async () => {
  const page = await fakePage();
  const made = reporter(page);
  made.instance.reload();
  await waitFor(() => made.waits.includes(15_000));
  assert.equal(page.reports.length >= 1, true);
  made.waits.length = 0;
  job(made.board, "j-new");
  assert.deepEqual(made.waits, [100], "a new job is reported within moments, not at the next idle turn");
  await waitFor(() => made.waits.includes(2_000));
  made.instance.stop();
  const sent = page.reports.length;
  job(made.board, "j-after");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(page.reports.length, sent, "a stopped reporter says nothing");
});

test("stop orders reach the job, and meter readings are held only while the page asks", async () => {
  let asking = true;
  const page = await fakePage(() => ({ body: orders({ next: 1, meters: asking, stop: ["j-stop", "unknown"] }) }));
  const made = reporter(page);
  const running = job(made.board, "j-stop");
  made.instance.reload();
  await waitFor(() => running.calls.stopped > 0 && made.meters.held === 1);
  await waitFor(() => page.reports.length >= 3);
  assert.equal(made.meters.held, 1, "held once, not once per report");
  asking = false;
  await waitFor(() => made.meters.released === 1);
  made.instance.stop();
  assert.equal(made.meters.released, 1);
});

test("an answer that is not orders, or far too long, counts as no answer", async () => {
  for (const bad of ["<html>", JSON.stringify({ next: 2 }), JSON.stringify(orders({ watch: ["x".repeat(70_000)] }))]) {
    const page = await fakePage(() => ({ body: bad }));
    const made = reporter(page);
    made.instance.reload();
    await waitFor(() => made.instance.state() !== "connecting");
    assert.equal(made.instance.state(), "not_answering", bad.slice(0, 20));
    assert.equal(made.board.isStale(), true);
    made.instance.stop();
  }
  assert.deepEqual(parseOrders(JSON.stringify(orders({ closed: ["local", "m1", 4], on_call: { a: "ready", b: "sleepy" } }))), { next: 15, watch: [], stop: [], closed: ["m1"], onCall: { a: "ready" }, meters: false });
});

test("a page that stops answering counts after a while: machines on call are no, nothing is closed or watched", () => {
  let now = 1_000_000;
  const board = new PageBoard(() => now);
  let changes = 0;
  board.subscribe((change) => change === "orders" && (changes += 1));
  assert.equal(board.onCall("pc"), "no", "never answered");
  board.sent();
  board.answered({ next: 2, watch: ["j"], stop: [], closed: ["m"], onCall: { pc: "ready" }, meters: true }, []);
  // A long silence between reports is not a page that is gone.
  now += STALE_AFTER_MS * 2;
  assert.equal(board.onCall("pc"), "ready");
  board.sent();
  now += OVERDUE_AFTER_MS;
  assert.equal(board.onCall("pc"), "no");
  assert.equal(board.isClosed("m"), false);
  assert.deepEqual(board.watch(), []);
  assert.equal(board.meters(), false);
  const before = changes;
  board.checkStale();
  board.checkStale();
  assert.equal(changes, before + 1, "said once");
});

test("a gate stands still while paused, resumes, and is lost when the page says no", async () => {
  let now = 1_000_000;
  const board = new PageBoard(() => now);
  const say = (state) => board.answered({ next: 2, watch: [], stop: [], closed: [], onCall: { pc: state }, meters: false }, []);
  say("ready");
  const gate = board.gate("pc");
  assert.equal(await gate.ready(), "ready");
  say("paused");
  assert.equal(gate.paused(), true);
  assert.equal(gate.open(), false);
  let answer = null;
  const waiting = gate.ready().then((value) => (answer = value));
  now += 7_000;
  await Promise.resolve();
  assert.equal(answer, null, "no connection while it stands still");
  say("ready");
  await waiting;
  assert.deepEqual([answer, gate.paused(), gate.pausedMs()], ["ready", false, 7_000]);
  // The page going quiet is not the machine going away: the run keeps going.
  say("paused");
  board.sent();
  now += STALE_AFTER_MS + 1_000;
  board.checkStale();
  assert.deepEqual([gate.paused(), gate.lost.aborted], [false, false]);
  say("no");
  assert.equal(gate.lost.aborted, true);
  assert.equal(await gate.ready(), "lost");
  gate.dispose();
});

test("a lost run is reported as lost and the job goes on under a new id", () => {
  const board = new PageBoard();
  const { ticket } = job(board, "j1");
  ticket.place("pc");
  ticket.running();
  ticket.lost();
  assert.equal(ticket.id, "j1-2");
  assert.deepEqual(board.endedJobs().map((entry) => [entry.id, entry.result]), [["j1", "lost"]]);
  assert.deepEqual(board.currentJobs().map((entry) => [entry.id, entry.stage, entry.machine, entry.started]), [["j1-2", "waiting", null, null]]);
  ticket.end("ok");
  ticket.end("failed");
  assert.deepEqual(board.endedJobs().map((entry) => [entry.id, entry.result]), [["j1", "lost"], ["j1-2", "ok"]]);
  assert.deepEqual(board.currentJobs(), []);
});

test("a machine on call that is not ready is not checked: no connection is made to it", async () => {
  const store = await jiti.import("../machines/store.ts");
  const health = await jiti.import("./health.ts");
  store.updateMachinesConfig({ add: { name: "PC", destination: "pc" } });
  const { id } = store.listMachineConfigs().find((machine) => machine.name === "PC");
  store.updateMachinesConfig({ change: { id, worker: true } });
  store.updateMachinesConfig({ change: { id, onCall: true } });
  assert.equal(store.listMachineConfigs().find((machine) => machine.id === id).onCall, true);
  assert.throws(() => health.checkWorkerMachine(id), health.WorkerCheckNotReadyError);
});
