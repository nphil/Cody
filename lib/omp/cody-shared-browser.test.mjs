import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createSharedBrowser, OMP_SCREENSHOT_NOTE } = await jiti.import("./extensions/cody-shared-browser.ts");
const { SHARED_BROWSER_TOOL } = await jiti.import("../display/shared-browser-definition.ts");

/**
 * lib/omp/extensions/cody-shared-browser.ts: omp loads it under Bun; here a fake
 * omp registers the tool and a real local HTTP server plays Cody's
 * /api/internal/display route (the real route is driven in
 * lib/display/shared-browser-route.test.mjs). What matters: every agent (helpers
 * too) is offered the tool with the shared words and as a catalog entry, a call
 * carries the chat's token and only {url, title, shared}, the server's words
 * come back unchanged, and an agent that could never call it does not carry its
 * schema.
 */

function fakeOmp(active = ["read", "bash", "shared_browser"]) {
  const tools = [];
  const handlers = [];
  const activations = [];
  return {
    tools,
    handlers,
    activations,
    pi: {
      registerTool: (tool) => tools.push(tool),
      getActiveTools: () => active,
      setActiveTools: async (names) => activations.push(names),
      on: (event, handler) => handlers.push({ event, handler }),
    },
  };
}

const ENV = (endpoint) => ({ CODY_SHARED_BROWSER_ENDPOINT: endpoint, CODY_SHARED_BROWSER_TOKEN: "token-1" });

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
    await run({ endpoint: `http://127.0.0.1:${server.address().port}/api/internal/display`, requests });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const json = (response, status, body) => {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
};

function registered(env, active) {
  const omp = fakeOmp(active);
  createSharedBrowser({ env, fetch })(omp.pi);
  return omp;
}

test("every chat's agents are offered the tool with the shared definition as a catalog entry, but only inside a Cody chat", () => {
  const { tools } = registered(ENV("http://127.0.0.1:1/api/internal/display"));
  assert.equal(tools.length, 1);
  const [tool] = tools;
  assert.equal(tool.name, "shared_browser");
  assert.equal(tool.description, SHARED_BROWSER_TOOL.description);
  assert.deepEqual(tool.parameters, SHARED_BROWSER_TOOL.parameters);
  // discoverable: one catalog line, not a schema in every request (the first sentence is what omp lists).
  assert.equal(tool.loadMode, "discoverable");
  assert.equal(tool.approval, "exec");
  assert.ok(SHARED_BROWSER_TOOL.description.split(". ")[0].length < 200, "the catalog line carries the first sentence whole");
  for (const missing of ["CODY_SHARED_BROWSER_ENDPOINT", "CODY_SHARED_BROWSER_TOKEN"]) {
    const env = { ...ENV("http://127.0.0.1:1/x"), [missing]: undefined };
    assert.deepEqual(registered(env).tools, [], `no tool without ${missing}`);
  }
});

test("a call posts the url and title with the chat's token and shared: true, and returns the server's words then the omp screenshot note", async () => {
  await withRoute((response) => json(response, 200, { accepted: true, requestId: "r1", url: "http://127.0.0.1:3000/", endpoint: "http://127.0.0.1:41337", text: "Shared browser is open at http://127.0.0.1:3000/" }), async ({ endpoint, requests }) => {
    const [tool] = registered(ENV(endpoint)).tools;
    const result = await tool.execute("call-1", { url: "http://127.0.0.1:3000", title: "Demo", mode: "native", sessionId: "other-chat" }, undefined);
    assert.deepEqual(result, { content: [{ type: "text", text: `Shared browser is open at http://127.0.0.1:3000/\n${OMP_SCREENSHOT_NOTE}` }] });
    assert.deepEqual(requests, [{ authorization: "Bearer token-1", body: { url: "http://127.0.0.1:3000", title: "Demo", shared: true } }]);
    assert.match(OMP_SCREENSHOT_NOTE, /return value is a file path string, never image bytes/);
    assert.match(OMP_SCREENSHOT_NOTE, /tab\.screenshot\(\{path/);
  });
});

test("a refusal comes back as an error in the server's own words, and a failure that carries none still says what happened", async () => {
  for (const [status, body, expected] of [
    [400, { error: "Preview URL must target localhost or 127.0.0.1" }, "Preview URL must target localhost or 127.0.0.1"],
    [404, { error: "Session not found" }, "Session not found"],
    [401, { error: "Invalid display capability" }, "Invalid display capability"],
    [502, {}, "HTTP 502"],
  ]) {
    await withRoute((response) => json(response, status, body), async ({ endpoint }) => {
      const [tool] = registered(ENV(endpoint)).tools;
      assert.deepEqual(await tool.execute("call-1", { url: "https://example.com" }, undefined), { content: [{ type: "text", text: expected }], isError: true });
    });
  }
  await withRoute((response) => json(response, 200, { accepted: true }), async ({ endpoint }) => {
    const [tool] = registered(ENV(endpoint)).tools;
    const result = await tool.execute("call-1", { url: "http://127.0.0.1:3000" }, undefined);
    assert.equal(result.isError, true, "an answer with no browser in it is not a success");
  });
});

test("an unreachable Cody and a cancelled call are errors the agent can read", async () => {
  const [unreachable] = registered(ENV("http://127.0.0.1:1/api/internal/display")).tools;
  const failed = await unreachable.execute("call-1", { url: "http://127.0.0.1:3000" }, undefined);
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /^Shared browser request failed: /);

  await withRoute(() => new Promise(() => {}), async ({ endpoint }) => {
    const [tool] = registered(ENV(endpoint)).tools;
    const controller = new AbortController();
    const pending = tool.execute("call-2", { url: "http://127.0.0.1:3000" }, controller.signal);
    setTimeout(() => controller.abort(), 30);
    assert.deepEqual(await pending, { content: [{ type: "text", text: "shared_browser was cancelled." }], isError: true });
  });
});

test("an agent with no shell never carries the schema; one with a shell keeps the catalog entry", async () => {
  const handlerOf = (omp) => omp.handlers.find((entry) => entry.event === "session_start").handler;
  for (const [active, label] of [[["read", "grep", "shared_browser"], "a read-only scout"], [["read", "grep", "lsp", "shared_browser"], "a security reviewer"]]) {
    const omp = registered(ENV("http://127.0.0.1:1/x"), active);
    await handlerOf(omp)();
    assert.deepEqual(omp.activations, [active.filter((name) => name !== "shared_browser")], label);
  }
  for (const active of [["read", "bash", "shared_browser"], ["read", "eval", "shared_browser"], ["read", "grep"]]) {
    const omp = registered(ENV("http://127.0.0.1:1/x"), active);
    await handlerOf(omp)();
    assert.deepEqual(omp.activations, [], `${active.join(",")} is left alone`);
  }
});

test("the extension adds no tool_call or tool_result handler, which would turn off omp's speculative launch for every chat", () => {
  const { handlers } = registered(ENV("http://127.0.0.1:1/x"));
  assert.deepEqual(handlers.map((entry) => entry.event), ["session_start"]);
});
