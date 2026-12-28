import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createRunOnWorker } = await jiti.import("./extensions/cody-run-on-worker.ts");
const { RUN_ON_WORKER_TOOL } = await jiti.import("../workers/definition.ts");

/**
 * lib/omp/extensions/cody-run-on-worker.ts: omp loads it under Bun; here a fake
 * omp registers the tool and a real local HTTP server plays Cody's
 * /api/internal/workers route. What matters: every agent (helpers too) gets the
 * tool with the shared words, a call carries the chat's token and identity,
 * progress and the result come back, and an agent without a shell is refused.
 */

function fakeOmp(active = ["read", "bash"]) {
  const tools = [];
  const handlers = [];
  return { tools, handlers, pi: { registerTool: (tool) => tools.push(tool), getActiveTools: () => active, on: (event, handler) => handlers.push({ event, handler }) } };
}

const ENV = (endpoint) => ({ CODY_WORKERS_ENDPOINT: endpoint, CODY_WORKERS_SESSION: "scratch:abcdef012345", CODY_WORKERS_TOKEN: "token-1" });

/** A route stand-in: `answer(res)` writes the reply; every request it saw is recorded. */
async function withRoute(answer, run) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({ authorization: request.headers.authorization, body: JSON.parse(body) });
    await answer(response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run({ endpoint: `http://127.0.0.1:${server.address().port}/api/internal/workers`, requests });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const ndjson = (response, lines) => {
  response.writeHead(200, { "Content-Type": "application/x-ndjson" });
  for (const line of lines) response.write(`${JSON.stringify(line)}\n`);
  response.end();
};

async function registered(env, active) {
  const { tools, pi } = fakeOmp(active);
  createRunOnWorker({ env, fetch })(pi);
  return tools;
}

test("every chat's agents are offered the tool with the shared definition, but only inside a Cody chat", async () => {
  const [tool] = await registered(ENV("http://127.0.0.1:1/api/internal/workers"));
  assert.equal(tool.name, "run_on_worker");
  assert.equal(tool.description, RUN_ON_WORKER_TOOL.description);
  // The shared arguments plus the intent omp hands through.
  const { i, ...shared } = tool.parameters.properties;
  assert.equal(i.type, "string");
  assert.deepEqual({ ...tool.parameters, properties: shared }, RUN_ON_WORKER_TOOL.parameters);
  assert.equal(tool.loadMode, "essential");
  assert.equal(tool.approval, "exec");
  for (const missing of ["CODY_WORKERS_ENDPOINT", "CODY_WORKERS_SESSION", "CODY_WORKERS_TOKEN"]) {
    const env = { ...ENV("http://127.0.0.1:1/x"), [missing]: undefined };
    assert.deepEqual(await registered(env), [], `no tool without ${missing}`);
  }
});

test("a call carries the chat's token and identity, shows progress as it comes and returns the job's result", async () => {
  await withRoute((response) => ndjson(response, [{ type: "progress", text: "cargo build\nCompiling a" }, { type: "heartbeat" }, { type: "progress", text: "cargo build\nCompiling b" }, { type: "result", text: "exit 0 on the worker", isError: false }]), async ({ endpoint, requests }) => {
    const [tool] = await registered(ENV(endpoint));
    const updates = [];
    const result = await tool.execute("call-1", { command: "cargo build", results: ["target/release/app"] }, undefined, (partial) => updates.push(partial.content[0].text), { cwd: "/work/tree" });
    assert.deepEqual(result, { content: [{ type: "text", text: "exit 0 on the worker" }] });
    assert.deepEqual(updates, ["cargo build\nCompiling a", "cargo build\nCompiling b"]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].authorization, "Bearer token-1");
    assert.deepEqual(requests[0].body, {
      sessionId: "scratch:abcdef012345",
      tool: "run_on_worker",
      arguments: { command: "cargo build", results: ["target/release/app"], cwd: "/work/tree" },
    });
  });
});

test("the directory the agent names wins over its own", async () => {
  await withRoute((response) => ndjson(response, [{ type: "result", text: "ok" }]), async ({ endpoint, requests }) => {
    const [tool] = await registered(ENV(endpoint));
    await tool.execute("call-1", { command: "make", cwd: "sub" }, undefined, undefined, { cwd: "/work/tree" });
    assert.equal(requests[0].body.arguments.cwd, "sub");
  });
});

test("a failed job is an error result and a refusal before the job started says why", async () => {
  await withRoute((response) => ndjson(response, [{ type: "result", text: "exit 2", isError: true }]), async ({ endpoint }) => {
    const [tool] = await registered(ENV(endpoint));
    assert.deepEqual(await tool.execute("c", { command: "false" }, undefined, undefined, { cwd: "/w" }), { content: [{ type: "text", text: "exit 2" }], isError: true });
  });
  await withRoute((response) => {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Session not found" }));
  }, async ({ endpoint }) => {
    const [tool] = await registered(ENV(endpoint));
    assert.deepEqual(await tool.execute("c", { command: "x" }, undefined, undefined, { cwd: "/w" }), { content: [{ type: "text", text: "Session not found" }], isError: true });
  });
  await withRoute((response) => ndjson(response, [{ type: "progress", text: "only progress" }]), async ({ endpoint }) => {
    const [tool] = await registered(ENV(endpoint));
    const result = await tool.execute("c", { command: "x" }, undefined, undefined, { cwd: "/w" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /ended without a result/);
  });
});

test("an agent without a shell cannot use it; one with only eval can", async () => {
  await withRoute((response) => ndjson(response, [{ type: "result", text: "ran" }]), async ({ endpoint, requests }) => {
    const [readOnly] = await registered(ENV(endpoint), ["read", "grep"]);
    const refused = await readOnly.execute("c", { command: "ls" }, undefined, undefined, { cwd: "/w" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /no shell tool/);
    assert.equal(requests.length, 0, "a refused call never reaches the server");
    const [evalOnly] = await registered(ENV(endpoint), ["eval"]);
    assert.equal((await evalOnly.execute("c", { command: "ls" }, undefined, undefined, { cwd: "/w" })).content[0].text, "ran");
  });
});

test("cancelling the call hangs up on the server and says so", async () => {
  await withRoute(() => new Promise(() => {}), async ({ endpoint }) => {
    const [tool] = await registered(ENV(endpoint));
    const controller = new AbortController();
    const pending = tool.execute("c", { command: "sleep 99" }, controller.signal, undefined, { cwd: "/w" });
    setTimeout(() => controller.abort(), 50);
    assert.deepEqual(await pending, { content: [{ type: "text", text: "run_on_worker was cancelled." }], isError: true });
  });
});

// ---------- the just-in-time nudge ----------

const NO_WORKERS = "No worker is switched on (Settings › Machines › Use as worker), so run_on_worker would run the command on this server.";

/** A fake omp, a route that answers the worker list, and a load the test moves. */
async function nudging(run, { list = "Workers (name | cpu | memory | state | toolchains).\nbox | 8 cores x86_64 | 16 GB | online | tools: node" } = {}) {
  await withRoute((response) => ndjson(response, [{ type: "result", text: list, isError: false }]), async ({ endpoint, requests }) => {
    const clock = { load: 3, now: 1_000_000, pressure: null };
    const sleeps = [];
    const { handlers, pi } = fakeOmp(["read", "bash", "run_on_worker"]);
    createRunOnWorker({
      env: ENV(endpoint),
      fetch,
      load: { readLoadavg: () => `${clock.load} 1 1 1/1 1`, cpus: () => 16, now: () => clock.now, pressureReason: () => clock.pressure },
      sleep: async (ms) => { sleeps.push(ms); },
    })(pi);
    const toolResult = () => handlers.filter((entry) => entry.event === "tool_result");
    const tick = () => handlers.filter((entry) => entry.event === "before_agent_start" || entry.event === "turn_start").forEach((entry) => entry.handler());
    /** omp announces a tool call before it runs; a whole build adds the handler then. */
    const start = async (command, toolName = "bash") => {
      for (const entry of handlers.filter((candidate) => candidate.event === "tool_execution_start")) await entry.handler({ toolName, args: toolName === "bash" ? { command } : { code: command } });
    };
    const spawn = () => handlers.find((entry) => entry.event === "before_subagent_spawn").handler();
    await run({ clock, tick, start, spawn, sleeps, handlers, toolResult, requests, ask: (command, agent = "main", toolName = "bash") => toolResult()[0].handler({ toolName, input: toolName === "bash" ? { command } : { code: command } }, { agent: { id: agent } }) });
  });
}

test("a quiet server registers no tool_result handler, so batch helpers can still start early", async () => {
  await nudging(async ({ tick, toolResult, clock }) => {
    tick();
    assert.equal(toolResult().length, 0);
    clock.load = 16; // not above the core count
    clock.now += 60_000;
    tick();
    assert.equal(toolResult().length, 0);
  });
});

test("a busy server adds one line to a heavy local command and leaves every other command alone", async () => {
  await nudging(async ({ tick, toolResult, clock, ask }) => {
    clock.load = 45.4;
    tick();
    tick();
    assert.equal(toolResult().length, 1, "added once, however often a turn starts");
    assert.deepEqual(await ask("cd app && npm test -- foo"), { additionalContext: "Server busy (load 45 on 16 cores): run heavy work like this with run_on_worker." });
    for (const light of ["ls -la", "git status", "npm install"]) {
      assert.equal(await ask(light, `agent-${light}`), undefined, light);
    }
    assert.equal(await ask("x", "other", "read"), undefined);
  });
});

test("each heavy kind of command is recognised in bash and in eval", async () => {
  const { isHeavyCommand, shellTextOf } = await jiti.import("../workers/nudge.ts");
  for (const command of ["npm test", "npm run check", "npm run build", "npm run lint", "npx vitest run", "jest", "cargo build --release", "cargo +nightly test", "cargo nextest run", "next build", "playwright test", "chromium --headless --screenshot", "tsc --noEmit", "pytest -q"]) {
    assert.equal(isHeavyCommand(command), true, command);
  }
  for (const command of ["ls", "git diff", "npm install", "npm run dev", "cat package.json", "cargo fmt"]) assert.equal(isHeavyCommand(command), false, command);
  assert.equal(shellTextOf("eval", { code: "await sh('npm test')" }), "await sh('npm test')");
  assert.equal(shellTextOf("read", { command: "npm test" }), null);
});

test("an agent is nudged at most once in ten minutes, and each agent has its own clock", async () => {
  await nudging(async ({ tick, clock, ask }) => {
    clock.load = 40;
    tick();
    assert.ok(await ask("npm test", "helper-1"));
    assert.equal(await ask("npm test", "helper-1"), undefined);
    assert.ok(await ask("npm test", "helper-2"), "another agent has not been told yet");
    clock.now += 9 * 60_000;
    clock.load = 40;
    assert.equal(await ask("npm run check", "helper-1"), undefined);
    clock.now += 61_000;
    assert.ok(await ask("npm run check", "helper-1"));
  });
});

test("no nudge when the load has dropped again, when no worker is switched on, or outside a Cody chat", async () => {
  await nudging(async ({ tick, clock, ask }) => {
    clock.load = 40;
    tick();
    clock.load = 2;
    clock.now += 20_000;
    assert.equal(await ask("npx vitest run lib/a.test.ts"), undefined, "the handler stays but does nothing on a quiet server");
  });
  await nudging(async ({ tick, clock, ask }) => {
    clock.load = 40;
    tick();
    assert.equal(await ask("npm test"), undefined);
    assert.equal(await ask("npm test"), undefined, "a refused nudge did not use up the ten minutes");
  }, { list: NO_WORKERS });
  const { handlers, pi } = fakeOmp();
  createRunOnWorker({ env: {}, fetch, load: { readLoadavg: () => "99 1 1", cpus: () => 4, now: () => 1 } })(pi);
  assert.equal(handlers.length, 0);
});

test("a server under memory or disk pressure is nudged like a busy one, with the reason in the line", async () => {
  await nudging(async ({ tick, toolResult, clock, ask }) => {
    tick();
    assert.equal(toolResult().length, 0);
    clock.pressure = "memory 93% used";
    clock.now += 20_000;
    tick();
    assert.equal(toolResult().length, 1);
    assert.deepEqual(await ask("npx vitest run"), { additionalContext: "Server under pressure (memory 93% used): run heavy work like this with run_on_worker." });
  });
});

test("a whole build or test suite is nudged on a quiet server once a worker is on, and the first one already gets the line", async () => {
  await nudging(async ({ start, toolResult, ask }) => {
    await start("ls");
    await start("npx vitest run lib/a.test.ts");
    assert.equal(toolResult().length, 0, "a command that is not a whole build adds nothing");
    await start("cd app && cargo test -p core");
    assert.equal(toolResult().length, 1);
    await start("./gradlew assembleDebug");
    assert.equal(toolResult().length, 1, "added once");
    assert.deepEqual(await ask("cd app && cargo test -p core"), { additionalContext: "A worker is switched on: run builds and whole test suites like this with run_on_worker, not on this server." });
    assert.equal(await ask("npx vitest run lib/a.test.ts", "other"), undefined, "a lighter heavy command is left alone on a quiet server");
  });
});

test("which commands count as a whole build", async () => {
  const { isWholeBuild } = await jiti.import("../workers/nudge.ts");
  for (const command of ["cargo build --release", "cargo +nightly test", "cargo nextest run", "./gradlew test", "gradle assembleDebug", "next build", "npm test", "npm run build", "cd app && npm test && echo ok", "docker build ."]) {
    assert.equal(isWholeBuild(command), true, command);
  }
  for (const command of ["npm test -- foo.test.mjs", "npm run test:unit -- foo", "node --test lib/x.test.mjs", "tsc --noEmit", "cargo fmt", "npm install"]) {
    assert.equal(isWholeBuild(command), false, command);
  }
});

test("a whole build with no worker switched on adds no handler, and the question is not asked again for a minute", async () => {
  await nudging(async ({ start, toolResult, clock, requests }) => {
    await start("cargo build");
    assert.equal(toolResult().length, 0);
    const asked = requests.length;
    await start("cargo build");
    assert.equal(requests.length, asked);
    clock.now += 61_000;
    await start("cargo build");
    assert.equal(requests.length, asked + 1);
  }, { list: NO_WORKERS });
});

test("a new helper starts at once on a calm server, waits in 2 s steps under pressure, and is let go after 20 s", async () => {
  await nudging(async ({ spawn, clock, sleeps }) => {
    assert.equal(await spawn(), undefined);
    assert.deepEqual(sleeps, []);
    clock.pressure = "memory is 90% full";
    assert.equal(await spawn(), undefined);
    assert.equal(sleeps.length, 10);
    assert.ok(sleeps.every((ms) => ms === 2000));
  });
});

test("a helper that waited for pressure to ease starts as soon as it has", async () => {
  await nudging(async ({ spawn, clock, sleeps }) => {
    clock.pressure = "disk waits";
    const origin = sleeps.push.bind(sleeps);
    sleeps.push = (ms) => { if (sleeps.length === 2) clock.pressure = null; return origin(ms); };
    await spawn();
    assert.equal(sleeps.length, 3);
  });
});

// ---------- the gate ----------

const gated = (handlers) => handlers.filter((entry) => entry.event === "tool_call");
const attempt = (handlers, command, over = {}) => gated(handlers)[0].handler({ toolName: "bash", input: { command, ...over } }, { agent: { id: "main" }, cwd: "/data/home/chat" });

test("on an overloaded server a whole build or suite does not start: the refusal hands over the run_on_worker call", async () => {
  await nudging(async ({ tick, clock, handlers }) => {
    tick();
    assert.equal(gated(handlers).length, 0, "a calm server has no gate, so speculative launch stays on");
    clock.load = 40;
    clock.now += 20_000;
    tick();
    tick();
    assert.equal(gated(handlers).length, 1, "added once");
    const refused = await attempt(handlers, "cd /data/home/app && export CI=1 && timeout 900 npm test 2>&1 | tail -20");
    assert.equal(refused.block, true);
    assert.match(refused.reason, /load 40 on 16 cores/);
    assert.ok(refused.reason.includes(JSON.stringify({ command: "npm ci && export CI=1; timeout 900 npm test 2>&1", cwd: "/data/home/app" })), refused.reason);
    assert.match(refused.reason, /CODY_RUN_HERE=1/);
    assert.ok((await attempt(handlers, "./gradlew assembleDebug")).reason.includes('"cwd":"/data/home/chat"'), "the call's own directory when it did not cd");
    assert.ok((await attempt(handlers, "swift build")).reason.includes('"tools":["swift"]'), "not every worker has it, so it is asked for");

    for (const command of ["npm test -- lib/a.test.mjs", "git commit -m 'npm test passes'", "CODY_RUN_HERE=1 npm test", "echo cargo build", "ls"]) {
      assert.equal(await attempt(handlers, command), undefined, command);
    }
    assert.equal(await gated(handlers)[0].handler({ toolName: "eval", input: { code: "cargo build" } }, {}), undefined);

    clock.load = 2;
    clock.now += 20_000;
    assert.equal(await attempt(handlers, "npm test"), undefined, "below that load it may run here");
  });
});

test("the gate lets a build run here when no worker is switched on", async () => {
  await nudging(async ({ tick, clock, handlers }) => {
    clock.load = 40;
    tick();
    assert.equal(await attempt(handlers, "cargo test"), undefined);
  }, { list: NO_WORKERS });
});

// ── A message while a job runs ──────────────────────────────────────────────

/** An omp context whose messages and background jobs the test controls. */
function chat({ full = false } = {}) {
  const made = { pending: false, jobs: [] };
  return Object.assign(made, {
    ctx: {
      cwd: "/w",
      hasPendingMessages: () => made.pending,
      startAsyncJob(label, run, options) {
        if (full) throw new Error("too many running jobs");
        const stop = new AbortController();
        const progress = [];
        made.jobs.push({ label, options, progress, stop, done: run({ signal: stop.signal, reportProgress: async (text) => void progress.push(text) }) });
        return "job-7";
      },
    },
  });
}

/** A route whose job ends when the test says so. */
async function withJob(run) {
  let response;
  let hungUp = false;
  await withRoute((opened) => {
    response = opened;
    response.on("close", () => { hungUp = !response.writableEnded; });
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    response.write(`${JSON.stringify({ type: "progress", text: "Running on Alpha · 5 s\nCompiling a" })}\n`);
  }, async ({ endpoint, requests }) => {
    const { tools, pi } = fakeOmp();
    createRunOnWorker({ env: ENV(endpoint), fetch, sleep: () => new Promise((resolve) => setTimeout(resolve, 5)) })(pi);
    const say = (line) => response.write(`${JSON.stringify(line)}\n`);
    await run({ tool: tools[0], requests, say, end: (line) => until(() => response).then(() => response.end(`${JSON.stringify(line)}\n`)), hungUp: () => hungUp }); // a call that moves at once may be here before its request
  });
}
const until = async (check) => { for (let n = 0; n < 400 && !check(); n += 1) await new Promise((resolve) => setTimeout(resolve, 5)); assert.ok(check()); };

test("a message while a job runs moves the job to the background: the call returns, the job goes on, its result follows", async () => {
  await withJob(async ({ tool, requests, say, end }) => {
    const made = chat();
    const updates = [];
    const call = tool.execute("c", { command: "cargo build", i: "Building the app" }, new AbortController().signal, (partial) => updates.push(partial.content[0].text), made.ctx);
    await until(() => updates.length === 1);
    assert.equal(made.jobs.length, 0, "nobody wrote: the call keeps waiting");
    made.pending = true;
    const answer = await call;
    assert.equal(answer.isError, undefined);
    assert.match(answer.content[0].text, /goes on in the background as job-7 \(Running on Alpha · 5 s\)/);
    const [job] = made.jobs;
    assert.deepEqual([job.label, job.options], ["run_on_worker: Building the app", { intent: "Building the app" }]);
    say({ type: "progress", text: "Running on Alpha · 9 s" });
    await until(() => job.progress.at(-1) === "Running on Alpha · 9 s");
    assert.equal(updates.length, 1, "the finished call shows nothing more");
    end({ type: "result", text: "Exit code 0", isError: false });
    assert.equal(await job.done, "Exit code 0");
    assert.equal(requests.length, 1, "the same job all along");
  });
});

test("a moved job that fails says so, and cancelling the background job stops it on the worker", async () => {
  await withJob(async ({ tool, end }) => {
    const made = chat();
    made.pending = true;
    await tool.execute("c", { command: "x" }, undefined, undefined, made.ctx);
    end({ type: "result", text: "Exit code 2", isError: true });
    await assert.rejects(made.jobs[0].done, /Exit code 2/);
  });
  await withJob(async ({ tool, requests, hungUp }) => {
    const made = chat();
    made.pending = true;
    const turn = new AbortController();
    await tool.execute("c", { command: "x" }, turn.signal, undefined, made.ctx);
    await until(() => requests.length === 1);
    turn.abort();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(hungUp(), false, "ending the turn leaves the moved job alone");
    const failed = assert.rejects(made.jobs[0].done);
    made.jobs[0].stop.abort();
    await failed;
    await until(hungUp);
  });
});

test("with no room for another background job, or an omp without them, the call keeps the job", async () => {
  for (const ctx of [chat({ full: true }), { ctx: { cwd: "/w", hasPendingMessages: () => true } }]) {
    ctx.pending = true;
    await withJob(async ({ tool, end }) => {
      const call = tool.execute("c", { command: "x" }, undefined, undefined, ctx.ctx);
      await new Promise((resolve) => setTimeout(resolve, 40));
      end({ type: "result", text: "Exit code 0" });
      assert.equal((await call).content[0].text, "Exit code 0");
    });
  }
});
