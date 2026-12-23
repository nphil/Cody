import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { callMemory, resolveMemoryRuntime, stopMemoryWorker } = await jiti.import("./client.ts");
const { conversationOf, retainFinishedTurns, resetRetentionForTests, windowAfter, MAX_EPISODE_CHARS } = await jiti.import("./retention.ts");
const { findServerTool } = await jiti.import("../server-host-tools.ts");
const { createDisplayMcpLaunch } = await jiti.import("../display/engine-tools.ts");
const { MEMORY_TOOL_NAMES } = await jiti.import("./definition.ts");
const { AcpEngineSession } = await jiti.import("../harness/acp-session.ts");

process.env.CODY_INTERNAL_DISPLAY_ORIGIN = "http://127.0.0.1:3000";
process.env.CODY_INTERNAL_DISPLAY_SECRET = "test-secret";

const FAKE_OMP = fileURLToPath(new URL("../fixtures/memory/fake-omp", import.meta.url));
const STUB = fileURLToPath(new URL("../harness/acp-agent-stub.mjs", import.meta.url));
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const hasBun = spawnSync("bun", ["--version"]).status === 0;

/** An isolated agent dir whose config turns omp's memory on, over the stand-in omp package. Nothing here is Nphil's store. */
function isolated(extraMnemopi = "", backend = "mnemopi", every = 2) {
  const dir = mkdtempSync(join(tmpdir(), "cody-memory-"));
  const agent = join(dir, "agent");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "config.yml"), `memory:\n  backend: ${backend}\nmnemopi:\n  scoping: global\n  noEmbeddings: true\n  retainEveryNTurns: ${every}\n${extraMnemopi}`);
  // Nothing of the shell this runs in may reach the worker: a Cody chat shell carries CODY_*, PI_* and OMP_* (overlay
  // config files, workers, display endpoints) that change what omp's memory does. Only what the test sets stays.
  const saved = {};
  for (const key of Object.keys(process.env)) {
    if (/^(CODY_|PI_|OMP_)/.test(key) && !key.startsWith("CODY_INTERNAL_DISPLAY_")) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: agent, PI_CONFIG_DIR: dir, CODY_MEMORY_OMP_DIR: FAKE_OMP, CODY_PACKAGE_DIR: REPO })) {
    saved[key] ??= undefined;
    process.env[key] = value;
  }
  return {
    dir,
    agent,
    store: join(agent, "memories", "mnemopi", "mnemopi.db.default.json"),
    done() {
      stopMemoryWorker();
      resetRetentionForTests();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const rows = (store) => (existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : []);
const textOf = (result) => result.content.map((block) => block.text).join("\n");
async function waitFor(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("conversationOf keeps only what was said, and windowAfter skips what was already saved", () => {
  const flat = conversationOf([
    { role: "user", content: [{ type: "text", text: "first question" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "first answer" }, { type: "toolCall", toolName: "x" }] },
    { role: "toolResult", content: [{ type: "text", text: "tool noise" }] },
    { role: "user", content: "second question" },
    { role: "assistant", content: [{ type: "toolCall", toolName: "x" }] },
    { role: "assistant", content: [{ type: "text", text: "second answer" }] },
  ]);
  assert.deepEqual(flat.map((message) => message.content), ["first question", "first answer", "second question", "second answer"]);
  assert.deepEqual(windowAfter(flat, 1).map((message) => message.content), ["second question", "second answer"]);
  assert.deepEqual(windowAfter(flat, 2), []);
});

test("one episode never exceeds the size limit and keeps the newest words", () => {
  const long = "x".repeat(3_000);
  const flat = Array.from({ length: 20 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `${index}${long}` }));
  const window = windowAfter(flat, 0);
  assert.ok(window.reduce((sum, message) => sum + message.content.length, 0) <= MAX_EPISODE_CHARS);
  assert.equal(window.at(-1).content.slice(0, 2), "19");
});

test("memory switched off: nothing is offered and the tools say so without failing", async () => {
  const env = isolated("", "off");
  try {
    assert.equal(resolveMemoryRuntime().ok, false);
    const offered = JSON.parse(createDisplayMcpLaunch("chat-1").serverTools).map((tool) => tool.name);
    for (const name of MEMORY_TOOL_NAMES) assert.ok(!offered.includes(name), `${name} must not be offered while memory is off`);
    const result = await findServerTool("recall").run({ query: "anything" }, { sessionId: "c", cwd: env.dir });
    assert.match(textOf(result), /Memory unavailable: omp's memory is switched off/);
    assert.notEqual(result.isError, true);
  } finally {
    env.done();
  }
});

test("a remote embedding service in omp's settings turns the feature off with a reason", () => {
  const env = isolated("  embeddingApiUrl: https://example.invalid/embed\n");
  try {
    const resolved = resolveMemoryRuntime();
    assert.equal(resolved.ok, false);
    assert.match(resolved.reason, /remote embedding/);
  } finally {
    env.done();
  }
});

test("omp's dense-cosine floor reaches its memory, and an unset one stays unset", { skip: !hasBun && "bun is not installed" }, async () => {
  const echoed = async (extra) => {
    const env = isolated(extra);
    try {
      const out = await callMemory({ op: "recall", query: "__options__", cwd: env.dir });
      return JSON.parse(out.text.match(/- (\{.*?\}) \(id/)[1]);
    } finally {
      env.done();
    }
  };
  assert.equal((await echoed("  denseMinCosine: 0.42\n")).denseMinCosine, 0.42);
  assert.equal((await echoed("")).denseMinCosine, undefined);
});

test("an omp package that is not there degrades to unavailable", async () => {
  const env = isolated();
  process.env.CODY_MEMORY_OMP_DIR = join(env.dir, "nope");
  try {
    const result = await findServerTool("retain").run({ content: "a fact" }, { sessionId: "c", cwd: env.dir });
    assert.match(textOf(result), /^Memory unavailable: /);
  } finally {
    env.done();
  }
});

test("unknown operations are refused, and a worker that stops answering is cut off and replaced", { skip: !hasBun && "bun is not installed" }, async () => {
  const env = isolated();
  try {
    await assert.rejects(callMemory({ op: "nonsense" }), /unknown op/);
    assert.equal((await callMemory({ op: "cursor", sessionId: "none", cwd: env.dir })).turns, 0);
    // The stand-in never answers this query, the way a wedged embedding service would not.
    await assert.rejects(callMemory({ op: "recall", query: "__hang__", cwd: env.dir }, 300), /did not answer within/);
    assert.equal((await callMemory({ op: "cursor", sessionId: "none", cwd: env.dir })).turns, 0);
  } finally {
    env.done();
  }
});

test("two engines share one memory: a fact one chat retains is recalled by the other", { skip: !hasBun && "bun is not installed" }, async () => {
  const env = isolated();
  try {
    const retain = findServerTool("retain");
    const recall = findServerTool("recall");
    const stored = await retain.run({ content: "The Marquee app keeps its Bazarr address in settings.json", context: "agy chat" }, { sessionId: "antigravity-aaa", cwd: env.dir });
    assert.match(textOf(stored), /1 memory stored/);
    const found = await recall.run({ query: "where does Marquee keep the Bazarr address" }, { sessionId: "claude-bbb", cwd: env.dir });
    assert.match(textOf(found), /Found 1 relevant memory/);
    assert.match(textOf(found), /settings\.json/);
    assert.deepEqual(rows(env.store).map((row) => row.source), ["coding-agent-retain"]);
    assert.equal((await recall.run({ query: "zebra quantum" }, { sessionId: "claude-bbb", cwd: env.dir })).content[0].text, "No relevant memories found.");
  } finally {
    env.done();
  }
});

test("a secret in a retained fact is scrubbed before it is stored", { skip: !hasBun && "bun is not installed" }, async () => {
  const env = isolated();
  try {
    const answer = await findServerTool("retain").run({ content: "Deploy token is sk-abcdefghijklmnopqrstuv for the box" }, { sessionId: "c", cwd: env.dir });
    assert.ok(rows(env.store).length === 1, JSON.stringify(answer));
    assert.ok(!rows(env.store)[0].content.includes("sk-abcdefghijkl"));
  } finally {
    env.done();
  }
});

test("finished turns are saved every N user turns, once, and a restart does not save them again", { skip: !hasBun && "bun is not installed" }, async () => {
  const env = isolated();
  try {
    const messages = [];
    const say = (user, assistant) => messages.push({ role: "user", content: [{ type: "text", text: user }] }, { role: "assistant", content: [{ type: "text", text: assistant }] });
    say("question one", "answer one");
    retainFinishedTurns({ chatId: "antigravity-ret", cwd: env.dir, messages });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(rows(env.store).length, 0, "one turn is below retainEveryNTurns=2");
    say("question two", "answer two");
    retainFinishedTurns({ chatId: "antigravity-ret", cwd: env.dir, messages });
    await waitFor(() => rows(env.store).length === 1);
    assert.match(rows(env.store)[0].content, /question one[\s\S]*answer two/);
    assert.equal(rows(env.store)[0].metadata.retained_through_user_turn, 2);
    say("question three", "answer three");
    retainFinishedTurns({ chatId: "antigravity-ret", cwd: env.dir, messages, force: true });
    await waitFor(() => rows(env.store).length === 2);
    assert.ok(!rows(env.store)[1].content.includes("question two"), "only the turns after the last save");
    // A new server process knows nothing; the cursor comes back from the store.
    resetRetentionForTests();
    retainFinishedTurns({ chatId: "antigravity-ret", cwd: env.dir, messages, force: true });
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(rows(env.store).length, 2);
  } finally {
    env.done();
  }
});

test("an Antigravity-style chat saves its turns, and a Claude-style chat then recalls them", { skip: !hasBun && "bun is not installed" }, async () => {
  const env = isolated("", "mnemopi", 1);
  try {
    const frames = [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The Quasar widget caches thumbnails in /var/quasar" } }];
    const session = new AcpEngineSession(
      { id: "stubengine", name: "StubEngine", binaryPath: process.execPath, args: [STUB], env: { ACP_STUB_FRAMES: JSON.stringify(frames) } },
      { cwd: env.dir, sessionId: "antigravity-after-turn" },
    );
    const events = [];
    session.onEvent((event) => events.push(event));
    try {
      await session.waitUntilReady();
      await session.send({ type: "prompt", message: "where does the Quasar widget cache" });
      await waitFor(() => events.some((event) => event.type === "agent_end"));
    } finally {
      await session.destroyAndWait();
    }
    await waitFor(() => rows(env.store).length >= 1);
    const found = await findServerTool("recall").run({ query: "Quasar thumbnails cache" }, { sessionId: "claude-other", cwd: env.dir });
    assert.match(textOf(found), /\/var\/quasar/);
    assert.ok(readdirSync(env.agent).every((name) => !name.startsWith("agent.db")), "the agent database is never opened");
  } finally {
    env.done();
  }
});

test("the tools are offered while memory is on, with the schemas the bridge registers", () => {
  const env = isolated();
  try {
    const offered = JSON.parse(createDisplayMcpLaunch("chat-1").serverTools);
    const names = offered.map((tool) => tool.name);
    for (const name of MEMORY_TOOL_NAMES) assert.ok(names.includes(name));
    assert.deepEqual(offered.find((tool) => tool.name === "recall").parameters.required, ["query"]);
  } finally {
    env.done();
  }
});
