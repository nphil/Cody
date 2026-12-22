import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { symlinkSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createJiti } from "jiti";

/**
 * Antigravity (agy) as a per-chat engine, against the repo's fake ACP agent
 * and a fake `agy` wrapper around it. The real agy is never run. The
 * compliance tests pin the rules Google's terms put on a consumer sign-in:
 * agy is launched unmodified, Cody sends no system prompt, and Cody never
 * reads agy's token files.
 */

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { antigravityHarness } = await jiti.import("./antigravity.ts");
const { installAgy, removeAgy, agyBinLink } = await jiti.import("./antigravity-install.ts");
const { invalidateEngineBinCache } = await jiti.import("./engine-bin.ts");
const { invalidateAgySignIn } = await jiti.import("./antigravity-login.ts");
const { getEngineSession, upsertEngineSession } = await jiti.import("./engine-sessions.ts");
const { describePerChatEngine } = await jiti.import("./per-chat.ts");
const { selectHarness, listHarnesses } = await jiti.import("./index.ts");

const STUB = fileURLToPath(new URL("./acp-agent-stub.mjs", import.meta.url));
const HERE = fileURLToPath(new URL(".", import.meta.url));

/** Run `body` with env vars set, restoring every one afterwards. */
async function withEnv(vars, body) {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  invalidateEngineBinCache();
  invalidateAgySignIn();
  try {
    return await body();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateEngineBinCache();
    invalidateAgySignIn();
  }
}

/** A fake `agy`: records its argv, then runs the stub. */
function makeFakeAgy(dir) {
  const argvFile = join(dir, "argv.log");
  const bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${argvFile}'\nexec '${process.execPath}' '${STUB}' "$@"\n`);
  chmodSync(bin, 0o755);
  return { bin, argvFile };
}

/** One sandbox: Cody's agent dir, tools dir and a fake agy, all in a temp dir. */
async function withSandbox(extraEnv, body) {
  const dir = mkdtempSync(join(tmpdir(), "cody-agy-test-"));
  const { bin, argvFile } = makeFakeAgy(dir);
  const record = join(dir, "wire.jsonl");
  try {
    return await withEnv(
      {
        PI_CODING_AGENT_DIR: join(dir, "agent"),
        CODY_TOOLS_DIR: join(dir, "tools"),
        CODY_AGY_BIN: bin,
        CODY_SECONDARY_ENGINES: undefined,
        ACP_STUB_RECORD: record,
        ...extraEnv,
      },
      () => body({ dir, bin, argvFile, record }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const wire = (record) => (existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

function waitFor(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const found = predicate();
      if (found) return resolve(found);
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${label}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

async function withChat(env, body) {
  return withSandbox(env, async (sandbox) => {
    const sessionId = `agy-test-${randomUUID()}`;
    const session = antigravityHarness.createSession({ cwd: sandbox.dir, sessionId });
    const events = [];
    session.onEvent((event) => events.push(event));
    try {
      await session.waitUntilReady();
      return await body({ ...sandbox, session, events, sessionId });
    } finally {
      await session.destroyAndWait();
    }
  });
}

// --------------------------------------------------------------------------
// Compliance

test("agy is launched exactly as `agy acp`, with Cody's name and no system prompt", async () => {
  await withChat({ ACP_STUB_ECHO_PROMPTS: "1" }, async ({ session, events, argvFile, record }) => {
    await session.send({
      type: "prompt",
      message: "hello there",
      resources: [{ uri: "cody://note", name: "note", mimeType: "text/markdown", text: "# attached" }],
    });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");

    assert.equal(readFileSync(argvFile, "utf8").trim(), "acp", "argv is exactly `acp`");

    const requests = wire(record);
    const init = requests.find((r) => r.method === "initialize");
    assert.equal(init.params.clientInfo.name, "Cody");
    const created = requests.find((r) => r.method === "session/new");
    assert.ok(created, "a session was created");
    for (const request of requests.filter((r) => r.method === "session/new" || r.method === "session/load")) {
      assert.equal("_meta" in request.params, false, `${request.method} carries no _meta`);
    }
    const prompt = requests.find((r) => r.method === "session/prompt");
    assert.equal("_meta" in prompt.params, false);
    // Only the user's words and attachment: nothing Cody wrote itself.
    assert.deepEqual(prompt.params.prompt, [
      { type: "text", text: "hello there" },
      { type: "resource", resource: { uri: "cody://note", mimeType: "text/markdown", text: "# attached" } },
    ]);
  });
});

/** Run one chat against the stub with Cody's bridges and a user MCP file in place; answers the wire requests that carry `mcpServers`. */
async function mcpOffers(env, { resume = false } = {}) {
  return withSandbox(
    {
      CODY_PACKAGE_DIR: fileURLToPath(new URL("../../", import.meta.url)),
      CODY_INTERNAL_DISPLAY_ORIGIN: "http://127.0.0.1:1",
      CODY_INTERNAL_DISPLAY_SECRET: "test-secret",
      ...env,
    },
    async ({ dir, record }) => {
      mkdirSync(join(dir, "agent"), { recursive: true });
      writeFileSync(
        join(dir, "agent", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            local: { command: "node", args: ["serve.js"] },
            remote: { type: "http", url: "https://x.example/mcp", headers: { Authorization: "Bearer t" } },
          },
        }),
      );
      const sessionId = `agy-test-${randomUUID()}`;
      if (resume) upsertEngineSession(sessionId, { engine: "antigravity", engineSessionId: "old-agy-session", cwd: dir, title: "old" });
      const session = antigravityHarness.createSession({ cwd: dir, sessionId });
      try {
        await session.waitUntilReady();
        return wire(record).filter((r) => r.method === "session/new" || r.method === "session/load");
      } finally {
        await session.destroyAndWait();
      }
    },
  );
}

test("agy gets Cody's tools and the user's MCP servers at session/new, and an http server only when it says it takes one", async () => {
  const [plain] = await mcpOffers({});
  assert.deepEqual(plain.params.mcpServers.map((server) => server.name), ["cody_display", "cody_extras", "local"]);
  const [http] = await mcpOffers({ ACP_STUB_MCP_HTTP: "1" });
  assert.deepEqual(http.params.mcpServers.map((server) => server.name), ["cody_display", "cody_extras", "local", "remote"]);
  assert.deepEqual(http.params.mcpServers[3], { type: "http", name: "remote", url: "https://x.example/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] });
  assert.ok(!http.params.mcpServers.some((server) => server.env?.some((entry) => entry.name === "CODY_DISPLAY_TOOL_ALLOWLIST")), "no Cody tool is withheld");
  assert.equal("_meta" in http.params, false, "the offer is the standard field, not an extension");
});

test("a resumed chat keeps its servers: session/load carries the same list as session/new", async () => {
  const requests = await mcpOffers({ ACP_STUB_REPLAY: "1" }, { resume: true });
  const load = requests.find((r) => r.method === "session/load");
  assert.ok(load, "the chat resumed through session/load");
  assert.deepEqual(load.params.mcpServers.map((server) => server.name), ["cody_display", "cody_extras", "local"]);
});

test("the adapter never touches agy's token files", () => {
  for (const file of ["antigravity.ts", "antigravity-install.ts", "antigravity-login.ts"]) {
    const source = readFileSync(join(HERE, file), "utf8");
    assert.ok(!/oauth[-_]?token/i.test(source), `${file} names a token file`);
    assert.ok(!/readFile[^\n]*\.gemini/.test(source), `${file} reads from ~/.gemini`);
  }
});

test("Antigravity is per-chat only: never an app-wide engine", () => {
  assert.equal(antigravityHarness.perChat.interactiveOnly, true);
  assert.throws(() => selectHarness("antigravity"), /cannot be the app-wide engine/);
  assert.ok(listHarnesses().some((adapter) => adapter.id === "antigravity"));
  assert.equal(antigravityHarness.providerLogins !== undefined, true);
  assert.equal(antigravityHarness.capabilities.models, false);
});

// --------------------------------------------------------------------------
// Models, thinking, plan, usage, title

test("a model and a thinking level can be picked and are remembered", async () => {
  await withChat({ ACP_STUB_THOUGHT: "1" }, async ({ session }) => {
    const before = await session.send({ type: "get_state" });
    assert.deepEqual(before.thinkingLevels, ["low", "medium", "high", "xhigh"]);
    assert.equal(before.thinkingLevel, "medium");

    await session.send({ type: "set_model", provider: "antigravity", modelId: "beta" });
    await session.send({ type: "set_thinking_level", level: "high" });
    const after = await session.send({ type: "get_state" });
    assert.equal(after.thinkingLevel, "high");
    assert.equal(after.model.id, "beta");

    // The picker for a chat that has not started yet reads the cache.
    const cached = antigravityHarness.perChat.cachedModels();
    assert.deepEqual(cached.map((model) => model.id), ["alpha", "beta"]);
    assert.deepEqual(cached[0].thinkingLevels, ["low", "medium", "high", "xhigh"]);
  });
});

test("a thinking level is refused, not faked, when the agent offers none", async () => {
  await withChat({}, async ({ session }) => {
    await assert.rejects(() => session.send({ type: "set_thinking_level", level: "high" }), (error) => error.code === "unsupported" || /unsupported/i.test(String(error.message)));
  });
});

const levelEvents = (events) => events.filter((e) => e.type === "thinking_level_changed").map((e) => e.thinkingLevel);

test("the reasoning level changes while a turn runs, at once when agy takes it", async () => {
  await withChat({ ACP_STUB_THOUGHT: "1", ACP_STUB_DELAY_MS: "1000" }, async ({ session, events }) => {
    await session.send({ type: "prompt", message: "first" });
    await waitFor(() => events.find((e) => e.type === "message_update"), "the turn running");
    assert.deepEqual(await session.send({ type: "set_thinking_level", level: "high" }), { level: "high" });
    const state = await session.send({ type: "get_state" });
    assert.equal(state.isStreaming, true);
    assert.equal(state.thinkingLevel, "high");
    assert.equal(state.pendingThinkingLevel, undefined);
    assert.deepEqual(levelEvents(events), ["high"]);
  });
});

test("a level refused mid-turn stays pending, never applied early or lost, and lands when the turn ends", async () => {
  await withChat({ ACP_STUB_THOUGHT: "1", ACP_STUB_CONFIG_BUSY: "1", ACP_STUB_DELAY_MS: "700" }, async ({ session, events }) => {
    await session.send({ type: "prompt", message: "first" });
    await waitFor(() => events.find((e) => e.type === "message_update"), "the turn running");
    assert.deepEqual(await session.send({ type: "set_thinking_level", level: "high" }), { level: "high", deferred: true });
    const during = await session.send({ type: "get_state" });
    assert.equal(during.thinkingLevel, "medium", "what is in force is not misreported");
    assert.equal(during.pendingThinkingLevel, "high");
    assert.deepEqual(levelEvents(events), []);

    await waitFor(() => levelEvents(events).length > 0, "the level applied");
    assert.deepEqual(levelEvents(events), ["high"]);
    const after = await session.send({ type: "get_state" });
    assert.equal(after.thinkingLevel, "high");
    assert.equal(after.pendingThinkingLevel, undefined);
  });
});

test("picking the level in force again drops the pending one, and the shortcut steps through what agy offers", async () => {
  await withChat({ ACP_STUB_THOUGHT: "1", ACP_STUB_CONFIG_BUSY: "1", ACP_STUB_DELAY_MS: "500" }, async ({ session, events }) => {
    await session.send({ type: "prompt", message: "first" });
    await waitFor(() => events.find((e) => e.type === "message_update"), "the turn running");
    await session.send({ type: "set_thinking_level", level: "high" });
    await session.send({ type: "set_thinking_level", level: "medium" });
    assert.equal((await session.send({ type: "get_state" })).pendingThinkingLevel, undefined);
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    assert.equal((await session.send({ type: "get_state" })).thinkingLevel, "medium");
    assert.deepEqual(await session.send({ type: "cycle_thinking_level" }), { level: "high" });
  });
});

test("a resumed chat offers agy's levels and takes a change before any prompt", async () => {
  await withSandbox({ ACP_STUB_THOUGHT: "1", ACP_STUB_REPLAY: "1" }, async ({ dir }) => {
    const sessionId = `agy-test-${randomUUID()}`;
    upsertEngineSession(sessionId, { engine: "antigravity", engineSessionId: "old-agy-session", cwd: dir, title: "old" });
    const session = antigravityHarness.createSession({ cwd: dir, sessionId });
    try {
      await session.waitUntilReady();
      assert.deepEqual((await session.send({ type: "get_state" })).thinkingLevels, ["low", "medium", "high", "xhigh"]);
      await session.send({ type: "set_thinking_level", level: "xhigh" });
      assert.equal((await session.send({ type: "get_state" })).thinkingLevel, "xhigh");
    } finally {
      await session.destroyAndWait();
    }
  });
});

test("switching to a model without thinking levels drops the selector, so a new chat on it never fails (Orchestrator)", async () => {
  await withChat({ ACP_STUB_THOUGHT: "1", ACP_STUB_THOUGHTLESS: "beta" }, async ({ session }) => {
    await session.send({ type: "set_model", provider: "antigravity", modelId: "beta" });
    const state = await session.send({ type: "get_state" });
    assert.equal(state.model.id, "beta");
    assert.ok(!state.thinkingLevels || state.thinkingLevels.length === 0, "the old model's levels are not offered for this one");
    // The new-chat route sends the picked level next; it must be refused as unsupported (a no-op there), never forwarded.
    await assert.rejects(() => session.send({ type: "set_thinking_level", level: "high" }), (error) => error.code === "unsupported");
    const cached = antigravityHarness.perChat.cachedModels();
    assert.deepEqual(cached.find((model) => model.id === "beta").thinkingLevels, [], "the picker learns this model has no levels");
  });
});

test("plan, context usage and the chat title reach the chat", async () => {
  await withChat({ ACP_STUB_PLAN: "1", ACP_STUB_USAGE: "1", ACP_STUB_TITLE: "1" }, async ({ session, events, sessionId }) => {
    await session.send({ type: "prompt", message: "do it" });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    const state = await session.send({ type: "get_state" });
    assert.deepEqual(state.todoPhases, [
      {
        name: "Plan",
        tasks: [
          { content: "Read the code", status: "completed" },
          { content: "Write the fix", status: "in_progress" },
          { content: "Run the tests", status: "pending" },
        ],
      },
    ]);
    assert.ok(events.some((e) => e.type === "todo_auto_update"));
    assert.equal(state.contextUsage.tokens, 2500);
    assert.equal(state.contextUsage.contextWindow, 10000);
    assert.equal(state.contextUsage.percent, 25);
    assert.equal(getEngineSession(sessionId)?.title, "Stub chat title");
  });
});

test("a chat made empty is listed by its first message, and a later message never renames it", async () => {
  await withChat({}, async ({ session, events, sessionId }) => {
    assert.equal(getEngineSession(sessionId)?.title, "", "listed as '(no messages)' until a message is sent");
    await session.send({ type: "prompt", message: "  first   question\nabout cats " });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    assert.equal(getEngineSession(sessionId)?.title, "first question about cats");
    await session.send({ type: "prompt", message: "second question" });
    await waitFor(() => events.filter((e) => e.type === "agent_end").length >= 2, "second agent_end");
    assert.equal(getEngineSession(sessionId)?.title, "first question about cats");
  });
});

// --------------------------------------------------------------------------
// Approval modes

const MODE_FILE = (dir) => join(dir, "agent", "cody-antigravity-mode.json");
const modeCalls = (record) => wire(record).filter((r) => r.method === "session/set_config_option" && r.params.configId === "mode");

test("the mode picker shows what agy reports and Cody does not change it on its own", async () => {
  await withChat({ ACP_STUB_AGY_MODES: "1" }, async ({ session, events, record, dir }) => {
    const state = await session.send({ type: "get_state" });
    assert.deepEqual(state.availableModes.map((mode) => mode.id), ["default", "accept-edits", "auto", "plan"]);
    assert.equal(state.currentModeId, "auto", "agy's own setting, read back");
    assert.equal(state.availableModes.find((mode) => mode.id === "auto").name, "Auto: no approvals");
    await session.send({ type: "prompt", message: "hi" });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    assert.deepEqual(modeCalls(record), [], "nothing is forced before a person picks");
    assert.equal(existsSync(MODE_FILE(dir)), false);
  });
});

test("a picked mode goes to agy, is remembered, and is applied to the next chat before its first prompt", async () => {
  await withSandbox({ ACP_STUB_AGY_MODES: "1" }, async ({ dir, record }) => {
    const open = async () => {
      const session = antigravityHarness.createSession({ cwd: dir, sessionId: `agy-test-${randomUUID()}` });
      const events = [];
      session.onEvent((event) => events.push(event));
      await session.waitUntilReady();
      return { session, events };
    };
    const first = await open();
    try {
      await first.session.send({ type: "set_mode", modeId: "accept-edits" });
      assert.equal((await first.session.send({ type: "get_state" })).currentModeId, "accept-edits");
      assert.ok(first.events.some((e) => e.type === "mode_changed" && e.modeId === "accept-edits"));
      assert.equal(modeCalls(record).length, 1);
      assert.equal(modeCalls(record)[0].params.value, "accept-edits");
      assert.equal(JSON.parse(readFileSync(MODE_FILE(dir), "utf8")).mode, "accept-edits");
      await assert.rejects(() => first.session.send({ type: "set_mode", modeId: "not-a-mode" }));
    } finally {
      await first.session.destroyAndWait();
    }

    // A new chat: agy starts it on its own default; Cody applies the pick first.
    const second = await open();
    try {
      await second.session.send({ type: "prompt", message: "go" });
      await waitFor(() => second.events.find((e) => e.type === "agent_end"), "agent_end");
      const requests = wire(record);
      const applied = requests.map((r, index) => ({ r, index })).filter(({ r }) => r.method === "session/set_config_option" && r.params.configId === "mode");
      assert.equal(applied.length, 2, "once per chat");
      const lastPrompt = requests.map((r, index) => ({ r, index })).filter(({ r }) => r.method === "session/prompt").at(-1).index;
      assert.ok(applied[1].index < lastPrompt, "applied before the first prompt");
      assert.equal(applied[1].r.params.value, "accept-edits");
      assert.equal((await second.session.send({ type: "get_state" })).currentModeId, "accept-edits");
    } finally {
      await second.session.destroyAndWait();
    }
  });
});

test("a remembered mode that agy does not offer is never sent", async () => {
  await withChat({}, async ({ session, record, dir }) => {
    writeFileSync(MODE_FILE(dir), JSON.stringify({ mode: "auto" }));
    assert.ok(!(await session.send({ type: "get_state" })).availableModes.some((mode) => mode.id === "auto"));
    assert.deepEqual(modeCalls(record), []);
  });
});

test("agy's approval request offers its own options, including always allow, and the answer reaches it", async () => {
  await withChat({ ACP_STUB_ASK_PERMISSION: "1" }, async ({ session, events }) => {
    await session.send({ type: "prompt", message: "edit" });
    const ask = await waitFor(() => events.find((e) => e.type === "permission_request"), "permission_request");
    assert.ok(ask.options.some((option) => option.kind === "allow_always"), "the always option is shown");
    await session.send({ type: "respond_permission", requestId: ask.requestId, optionId: "always" });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    const reply = events.filter((e) => e.type === "message_end").map((e) => e.content?.[0]?.text ?? "").join("");
    assert.match(reply, /"optionId":"always"/);
  });
});

// --------------------------------------------------------------------------
// Steering, sign-in errors

test("a prompt sent mid-turn steers the running turn and the turn ends once", async () => {
  await withChat({ ACP_STUB_PROMPT_STEER: "1", ACP_STUB_DELAY_MS: "400" }, async ({ session, events }) => {
    await session.send({ type: "prompt", message: "first" });
    await waitFor(() => events.find((e) => e.type === "message_update"), "the turn running");
    await session.send({ type: "prompt", message: "second" });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(events.filter((e) => e.type === "agent_end").length, 1);
    const text = events.filter((e) => e.type === "message_end" && e.message?.role === "assistant").flatMap((e) => e.content.map((block) => block.text)).join("");
    assert.match(text, /steered:second/);
  });
});

const userTexts = (events) => events.filter((e) => e.type === "message_end" && e.message?.role === "user").map((e) => e.message.content[0].text);
const deliveryOf = (events, id) => events.filter((e) => e.type === "cody_delivery" && e.clientMessageId === id).map((e) => e.status);

// agy folds a prompt sent mid-turn into the running turn (its docs: "Sending a
// prompt while a turn runs steers that turn instead of starting a new one"; its
// log: "Sending user message to conversation" with no cancel). It sends no
// `user_message_chunk` for it, so Cody must put the message in the chat itself.
// The stub answers the extra request at once, or only when the turn ends:
// agy's timing is not in its logs, and both must work.
for (const [mode, label] of [["1", "at once"], ["hold", "with the turn"]]) {
  test(`a message sent while agy thinks is shown as the person's message, settles delivered and never cancels the turn (agy answers ${label})`, async () => {
    await withChat({ ACP_STUB_PROMPT_STEER: mode, ACP_STUB_DELAY_MS: "500" }, async ({ session, events, record }) => {
      await session.send({ type: "prompt", message: "first", clientMessageId: "m-first" });
      await waitFor(() => events.find((e) => e.type === "message_update"), "the turn running");
      await session.send({ type: "prompt", message: "second", clientMessageId: "m-second", streamingBehavior: "steer" });

      // Shown straight away, in order, with the first half of the reply closed above it.
      assert.deepEqual(userTexts(events), ["first", "second"]);
      const reply = events.find((e) => e.type === "message_end" && e.message?.role === "assistant");
      assert.ok(events.indexOf(reply) < events.findIndex((e) => e.type === "message_end" && e.message?.role === "user" && e.message.content[0].text === "second"));
      assert.equal(events.filter((e) => e.type === "agent_end").length, 0, "the turn it steered is still running");

      await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(events.filter((e) => e.type === "agent_end").length, 1, "one turn, one end");
      assert.deepEqual(deliveryOf(events, "m-second"), ["delivered"]);
      assert.deepEqual(deliveryOf(events, "m-first"), ["delivered"]);
      assert.deepEqual((await session.send({ type: "get_messages" })).messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
      const methods = wire(record).map((request) => request.method);
      assert.ok(!methods.includes("session/cancel"), "a steer never cancels the turn");
      assert.equal(methods.filter((method) => method === "session/prompt").length, 2);
    });
  });
}

// What agy 1.5.25 really does (read from its binary; it is never prompted
// here): the prompt that was running is answered as soon as the new one is
// taken, and the new one is answered only when the whole turn ends, which can be
// hours away while background work runs. The person's row must clear at the
// first, not the second.
test("a steer settles delivered when agy takes it, long before the turn ends, and several steers each do", async () => {
  await withChat({ ACP_STUB_PROMPT_STEER: "handover", ACP_STUB_DELAY_MS: "3000" }, async ({ session, events }) => {
    await session.send({ type: "prompt", message: "first", clientMessageId: "m-first" });
    await waitFor(() => events.find((e) => e.type === "message_update"), "the turn running");
    for (const id of ["m-second", "m-third", "m-fourth"]) {
      await session.send({ type: "prompt", message: id, clientMessageId: id, streamingBehavior: "steer" });
      await waitFor(() => deliveryOf(events, id).length > 0, `${id} taken`, 1500);
      assert.deepEqual(deliveryOf(events, id), ["delivered"]);
      // A reloaded page and a second tab ask the ledger instead.
      assert.equal(session.getDeliveryLedger([id])[0].status, "delivered");
      assert.equal(events.filter((e) => e.type === "agent_end").length, 0, "the turn is still running");
    }
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(events.filter((e) => e.type === "agent_end").length, 1, "one turn, one end");
  });
});

test("Stop with a steer not yet answered ends the turn once and leaves no row pending", async () => {
  await withChat({ ACP_STUB_PROMPT_STEER: "hold", ACP_STUB_DELAY_MS: "5000" }, async ({ session, events }) => {
    await session.send({ type: "prompt", message: "first", clientMessageId: "m-first" });
    await waitFor(() => events.find((e) => e.type === "message_update"), "the turn running");
    await session.send({ type: "prompt", message: "second", clientMessageId: "m-second", streamingBehavior: "steer" });
    await session.send({ type: "abort" });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end", 3000);
    assert.equal(events.filter((e) => e.type === "agent_end").length, 1);
    assert.deepEqual(deliveryOf(events, "m-second"), ["delivered"], "agy had it before it was stopped");
    assert.equal((await session.send({ type: "get_state" })).isStreaming, false);
  });
});

test("agy refusing a message while it waits for an approval fails that message's row and leaves the turn running", async () => {
  await withChat({ ACP_STUB_PROMPT_STEER: "1", ACP_STUB_ASK_PERMISSION: "1" }, async ({ session, events }) => {
    await session.send({ type: "prompt", message: "edit", clientMessageId: "m-first" });
    const ask = await waitFor(() => events.find((e) => e.type === "permission_request"), "permission_request");
    await session.send({ type: "prompt", message: "second", clientMessageId: "m-second", streamingBehavior: "steer" });
    await waitFor(() => deliveryOf(events, "m-second").length > 0, "the refusal");
    assert.deepEqual(deliveryOf(events, "m-second"), ["failed"], "the row offers Retry; nothing is silently lost");
    assert.match(events.find((e) => e.type === "cody_delivery" && e.clientMessageId === "m-second").error, /waiting for a permission/);
    assert.equal(events.filter((e) => e.type === "agent_end").length, 0, "the refusal does not end the running turn");
    assert.ok(events.some((e) => e.type === "permission_request"), "the approval is still waiting for its answer");

    await session.send({ type: "respond_permission", requestId: ask.requestId, optionId: "yes" });
    await waitFor(() => events.find((e) => e.type === "agent_end"), "agent_end");
    assert.equal(events.filter((e) => e.type === "agent_end").length, 1);
    assert.deepEqual(deliveryOf(events, "m-second"), ["failed"], "the first prompt's answer never marks a refused message delivered");
  });
});

test("not being signed in is reported in Cody's words", async () => {
  await withSandbox({ ACP_STUB_AUTH_REQUIRED: "1" }, async ({ dir }) => {
    const session = antigravityHarness.createSession({ cwd: dir, sessionId: `agy-test-${randomUUID()}` });
    const events = [];
    session.onEvent((event) => events.push(event));
    try {
      const failure = await session.waitUntilReady().then(() => null, (error) => error);
      if (!failure) {
        await session.send({ type: "prompt", message: "hi" }).catch(() => {});
        await waitFor(() => events.find((e) => e.type === "error" || e.type === "notice"), "an error");
      }
      const said = failure ? String(failure.message) : JSON.stringify(events);
      assert.match(said, /Sign in to Antigravity in Settings/);
    } finally {
      await session.destroyAndWait();
    }
  });
});

// --------------------------------------------------------------------------
// Sign-in surface and status

function makeUi() {
  const log = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const abort = new AbortController();
  return {
    log,
    submit: (value) => release(value),
    ui: {
      onUrl: (url) => log.push({ type: "url", url }),
      onDeviceCode: () => {},
      onPrompt: async (message) => { log.push({ type: "prompt", message }); return gate; },
      onManualInput: () => new Promise(() => {}),
      onProgress: () => {},
      signal: abort.signal,
    },
  };
}

test("the sign-in row, status and the code flow work against agy's own commands", async () => {
  await withSandbox({ ACP_STUB_SIGNED_IN: undefined }, async () => {
    const out = await antigravityHarness.providerLogins.list();
    assert.equal(out.providers.length, 1);
    assert.equal(out.providers[0].authenticated, false);
    assert.ok(!out.providers[0].canLogout, "agy has no sign-out command, so no button");
    assert.equal(antigravityHarness.providerLogins.logout, undefined);

    const { ui, log, submit } = makeUi();
    const done = antigravityHarness.providerLogins.login("antigravity", ui);
    await waitFor(() => log.some((entry) => entry.type === "prompt"), "the code prompt");
    assert.equal(log.find((entry) => entry.type === "url").url, "https://accounts.example.test/o/oauth2/auth?client=stub");
    submit("good-code");
    await done;
  });
  await withSandbox({ ACP_STUB_SIGNED_IN: "1" }, async () => {
    const status = await antigravityHarness.perChat.signInStatus();
    assert.deepEqual(status, { signedIn: true, account: "stub@example.com" });
    const info = await describePerChatEngine(antigravityHarness);
    assert.equal(info.installed, true);
    assert.equal(info.version, "1.5.99");
    assert.equal(info.signedIn, true);
  });
});

test("a wrong code fails the sign-in", async () => {
  await withSandbox({}, async () => {
    const { ui, log, submit } = makeUi();
    const done = antigravityHarness.providerLogins.login("antigravity", ui);
    await waitFor(() => log.some((entry) => entry.type === "prompt"), "the code prompt");
    submit("nope");
    await assert.rejects(done);
  });
});

test("a model refresh asks agy without a prompt and fills the cache", async () => {
  await withSandbox({ ACP_STUB_THOUGHT: "1" }, async ({ record }) => {
    assert.deepEqual(antigravityHarness.perChat.cachedModels(), []);
    assert.equal(await antigravityHarness.perChat.refreshModels(), 2);
    assert.deepEqual(antigravityHarness.perChat.cachedModels().map((model) => model.id), ["alpha", "beta"]);
    const methods = wire(record).map((r) => r.method);
    assert.ok(!methods.includes("session/prompt"), "the probe sends no prompt");
    assert.ok(methods.includes("session/new"));
  });
});

// --------------------------------------------------------------------------
// Nothing costs anything until used

test("without Antigravity installed nothing runs and nothing is listed as usable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cody-agy-none-"));
  try {
    await withEnv({ PI_CODING_AGENT_DIR: join(dir, "agent"), CODY_TOOLS_DIR: join(dir, "tools"), CODY_AGY_BIN: undefined, PATH: join(dir, "empty") }, async () => {
      assert.equal(antigravityHarness.resolveBinary(), null);
      assert.deepEqual(antigravityHarness.perChat.cachedModels(), []);
      const info = await describePerChatEngine(antigravityHarness);
      assert.deepEqual(
        { installed: info.installed, version: info.version, signedIn: info.signedIn, models: info.models },
        { installed: false, version: null, signedIn: false, models: [] },
      );
      const logins = await antigravityHarness.providerLogins.list();
      assert.deepEqual(logins.providers, []);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------------------
// Installer

const FAKE_AGY = "#!/bin/sh\necho 1.5.99\n";

function tarEntry(name, content) {
  const header = Buffer.alloc(512);
  header.write(name, 0, "utf8");
  header.write("0000755\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write("0", 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding]);
}

async function withReleaseServer(options, body) {
  const payload = options.tar
    ? gzipSync(Buffer.concat([tarEntry("README", Buffer.from("hi")), tarEntry("./antigravity", Buffer.from(FAKE_AGY)), Buffer.alloc(1024)]))
    : Buffer.from(FAKE_AGY);
  const sha = options.badSha ? "0".repeat(128) : createHash("sha512").update(payload).digest("hex");
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/manifests/")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ version: options.version ?? "1.5.99", url: `${options.releaseBase(server)}/release${options.tar ? ".tar.gz" : ""}`, sha512: sha }));
    } else {
      res.end(payload);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await body(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

const local = { releaseBase: (server) => `http://127.0.0.1:${server.address().port}` };
const trustLocal = (url) => url.hostname === "127.0.0.1";

test("the installer verifies the download, extracts the binary and switches the symlink", async () => {
  const toolsDir = mkdtempSync(join(tmpdir(), "cody-agy-install-"));
  try {
    for (const tar of [false, true]) {
      await withReleaseServer({ ...local, tar, version: tar ? "1.5.100" : "1.5.99" }, async (base) => {
        const lines = [];
        const result = await installAgy({
          toolsDir,
          manifestBaseUrl: `${base}/manifests`,
          isTrustedRelease: trustLocal,
          platformKey: "linux_amd64",
          onProgress: (line) => lines.push(line),
        });
        assert.equal(result.version, tar ? "1.5.100" : "1.5.99");
        const link = agyBinLink(toolsDir);
        assert.ok(lstatSync(link).isSymbolicLink());
        assert.equal(readlinkSync(link), join(toolsDir, "antigravity", result.version, "agy"));
        assert.equal(readFileSync(link, "utf8"), FAKE_AGY);
        assert.ok(lines.some((line) => /Checksum verified/.test(line)));
      });
    }
    // The previous release stays for a rollback; nothing else piles up.
    assert.deepEqual(readdirSync(join(toolsDir, "antigravity")).sort(), ["1.5.100", "1.5.99"]);
  } finally {
    rmSync(toolsDir, { recursive: true, force: true });
  }
});

test("the installer refuses a bad checksum and a release off Google's storage, leaving nothing behind", async () => {
  const toolsDir = mkdtempSync(join(tmpdir(), "cody-agy-install-"));
  try {
    await withReleaseServer({ ...local, badSha: true }, async (base) => {
      await assert.rejects(
        installAgy({ toolsDir, manifestBaseUrl: `${base}/manifests`, isTrustedRelease: trustLocal, platformKey: "linux_amd64" }),
        /SHA-512/,
      );
    });
    await withReleaseServer(local, async (base) => {
      // Default trust: only https://storage.googleapis.com.
      await assert.rejects(
        installAgy({ toolsDir, manifestBaseUrl: `${base}/manifests`, platformKey: "linux_amd64" }),
        /Google's HTTPS release storage/,
      );
    });
    assert.equal(existsSync(agyBinLink(toolsDir)), false);
    assert.deepEqual(existsSync(join(toolsDir, "antigravity")) ? readdirSync(join(toolsDir, "antigravity")) : [], []);
  } finally {
    rmSync(toolsDir, { recursive: true, force: true });
  }
});

test("remove deletes only Cody's install and says so when the binary is someone else's", async () => {
  const toolsDir = mkdtempSync(join(tmpdir(), "cody-agy-install-"));
  const home = mkdtempSync(join(tmpdir(), "cody-agy-home-"));
  try {
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(join(home, ".gemini", "keep.txt"), "login");
    await withReleaseServer(local, async (base) => {
      await installAgy({ toolsDir, manifestBaseUrl: `${base}/manifests`, isTrustedRelease: trustLocal, platformKey: "linux_amd64" });
    });
    assert.deepEqual(await removeAgy(toolsDir), { removed: true });
    assert.equal(existsSync(agyBinLink(toolsDir)), false);
    assert.equal(existsSync(join(toolsDir, "antigravity")), false);
    assert.deepEqual(await removeAgy(toolsDir), { removed: false });
    assert.equal(readFileSync(join(home, ".gemini", "keep.txt"), "utf8"), "login");

    // An operator-supplied binary is reported, not deleted.
    await withSandbox({ CODY_TOOLS_DIR: toolsDir }, async ({ bin }) => {
      const outcome = await antigravityHarness.perChat.remove();
      assert.equal(outcome.removed, false);
      assert.match(outcome.detail, /left alone/);
      assert.ok(existsSync(bin));
    });
  } finally {
    rmSync(toolsDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("a release already on disk is reused only when it verifies; a tampered one is replaced", async () => {
  const toolsDir = mkdtempSync(join(tmpdir(), "cody-agy-install-"));
  try {
    await withReleaseServer(local, async (base) => {
      const options = { toolsDir, manifestBaseUrl: `${base}/manifests`, isTrustedRelease: trustLocal, platformKey: "linux_amd64" };
      await installAgy(options);
      const file = join(toolsDir, "antigravity", "1.5.99", "agy");
      writeFileSync(file, "#!/bin/sh\necho tampered\n");
      const lines = [];
      await installAgy({ ...options, onProgress: (line) => lines.push(line) });
      assert.equal(readFileSync(file, "utf8"), FAKE_AGY);
      assert.ok(lines.some((line) => /Downloading/.test(line)), "downloaded again instead of adopting the file");
      assert.deepEqual(readdirSync(toolsDir).filter((name) => name.startsWith(".agy-install-")), [], "no staging folder left behind");
    });
  } finally {
    rmSync(toolsDir, { recursive: true, force: true });
  }
});

test("a redirect on the manifest is refused", async () => {
  const toolsDir = mkdtempSync(join(tmpdir(), "cody-agy-install-"));
  try {
    let seen;
    const fetchImpl = async (_url, init) => {
      seen = init;
      throw new TypeError("redirect refused");
    };
    await assert.rejects(installAgy({ toolsDir, fetchImpl, platformKey: "linux_amd64" }), /redirect refused/);
    assert.equal(seen.redirect, "error");
  } finally {
    rmSync(toolsDir, { recursive: true, force: true });
  }
});

test("a model refresh against a binary that cannot start fails cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cody-agy-bad-"));
  try {
    const bad = join(dir, "agy");
    writeFileSync(bad, "not executable");
    await withEnv({ PI_CODING_AGENT_DIR: join(dir, "agent"), CODY_AGY_BIN: bad }, async () => {
      await assert.rejects(antigravityHarness.perChat.refreshModels(), /EACCES|ENOEXEC|spawn/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the installer refuses a symlinked tools dir or bin dir, and an archive reinstall keeps the live binary", async () => {
  const base = mkdtempSync(join(tmpdir(), "cody-agy-install-"));
  try {
    const real = join(base, "real");
    mkdirSync(real);
    symlinkSync(real, join(base, "linked"));
    await withReleaseServer({ ...local, tar: true }, async (url) => {
      const options = { manifestBaseUrl: `${url}/manifests`, isTrustedRelease: trustLocal, platformKey: "linux_amd64" };
      await assert.rejects(installAgy({ ...options, toolsDir: join(base, "linked") }), /symlink/);
      const tools = join(base, "tools");
      mkdirSync(tools);
      symlinkSync(real, join(tools, "bin"));
      await assert.rejects(installAgy({ ...options, toolsDir: tools }), /symlink/);
      rmSync(join(tools, "bin"));
      // Reinstalling the same archive release replaces the file in place.
      await installAgy({ ...options, toolsDir: tools });
      const file = join(tools, "antigravity", "1.5.99", "agy");
      writeFileSync(file, "old");
      await installAgy({ ...options, toolsDir: tools });
      assert.equal(readFileSync(agyBinLink(tools), "utf8"), FAKE_AGY);
    });
    assert.deepEqual(readdirSync(real), [], "nothing was written through the links");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("skill folders agy reads itself are named so Cody's skill tool covers only the rest", async () => {
  const base = mkdtempSync(join(tmpdir(), "agy-skill-roots-"));
  try {
    const repo = join(base, "repo");
    const cwd = join(repo, "packages", "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    await withEnv({ HOME: join(base, "home") }, async () => {
      const roots = antigravityHarness.perChat.nativeSkillRoots(cwd);
      assert.ok(roots.includes(join(base, "home", ".agents", "skills")), "the global ~/.agents/skills");
      assert.ok(roots.includes(join(cwd, ".agents", "skills")) && roots.includes(join(repo, ".agents", "skills")), "project folders from the chat's directory up to the repository root");
      assert.ok(roots.includes(join(repo, "_agent", "skills")), "the other spellings agy reads");
      assert.ok(!roots.some((root) => root.startsWith(base) && root.includes(".claude")), "folders agy does not read are left to Cody's tool");
      assert.ok(!roots.some((root) => root.startsWith(base) && !root.startsWith(join(base, "home")) && !root.startsWith(repo)), "nothing above the repository root");
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("with per-chat engines switched off no chat is handed to one, so nothing is built for it", async () => {
  const { perChatEngineOf } = await jiti.import("./session-engine.ts");
  const seam = { list: () => [antigravityHarness], rowEngine: () => "antigravity" };
  await withEnv({ CODY_SECONDARY_ENGINES: "0" }, async () => {
    assert.equal(perChatEngineOf("chat-1", seam), null);
  });
  await withEnv({ CODY_SECONDARY_ENGINES: undefined }, async () => {
    assert.equal(perChatEngineOf("chat-1", seam), antigravityHarness);
  });
});
