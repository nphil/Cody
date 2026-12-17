import assert from "node:assert/strict";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { ompTestPackageBin, ompTestPackageSkip } from "./omp-test-package.mjs";
import { ompVersionOf, startLab } from "./fixtures/model-controls/rpc-lab.mjs";

/**
 * What every agent of a chat sees of shared_browser on a REAL omp child against a fake Anthropic server (no real
 * model call, a local stand-in for Cody's /api/internal/display): the main chat and a helper with a shell carry ONE
 * catalog line (not a schema in every request), a helper with no shell carries nothing, and a helper's own
 * `shared_browser --url …` call reaches Cody with the chat's token and gets the answer back. The lines' size is
 * what docs/agents/display-preview.md quotes as the per-request cost.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { versionAtLeast } = await jiti.import("./omp-cli.ts");

const bin = ompTestPackageBin();
const version = ompTestPackageSkip() ? null : ompVersionOf(bin);
const realSkip = ompTestPackageSkip() || (version && !versionAtLeast(version, [19, 0, 0]) ? "this proof covers omp 19.0 and later" : false);

const here = path.dirname(new URL(import.meta.url).pathname);
const EXTENSIONS = ["cody-refusal-guard", "cody-local-time", "cody-homelabber-gate", "cody-disk-budget", "cody-context-budget", "cody-on-demand-mcp", "cody-agent-switch", "cody-run-on-worker", "cody-shared-browser"];
const LAYERS = ["cody-launch-defaults.yml", "cody-launch-defaults-async-widgets.yml", "cody-launch-defaults-computer.yml", "cody-launch-defaults-intent-tracing.yml", "cody-launch-defaults-cross-instance.yml"];

/** A request is the agent's own (not omp's small title or intent calls) when it carries a full prompt. */
const isAgentRequest = (request) => JSON.stringify(request.system).length > 5000;
const mentions = (value) => (JSON.stringify(value).match(/shared_browser/g) ?? []).length;

test("the chat and a helper with a shell carry one catalog line, a helper with no shell none, and a helper's call reaches Cody's route", { skip: realSkip, timeout: 180_000 }, async () => {
  const posts = [];
  const route = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    posts.push({ authorization: request.headers.authorization, body: JSON.parse(body) });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ accepted: true, endpoint: "http://127.0.0.1:41337", text: "ROUTE-ANSWER Shared browser is open" }));
  });
  await new Promise((resolve) => route.listen(0, "127.0.0.1", resolve));
  const lab = await startLab(bin, {
    args: EXTENSIONS.flatMap((name) => ["--extension", path.join(here, "extensions", `${name}.ts`)]),
    env: {
      PI_CONFIG_FILES: LAYERS.map((file) => path.join(here, file)).join(path.delimiter),
      CODY_SHARED_BROWSER_ENDPOINT: `http://127.0.0.1:${route.address().port}/api/internal/display`,
      CODY_SHARED_BROWSER_TOKEN: "lab-token",
    },
  });
  try {
    const spawned = new Set();
    lab.mock.setReply((request) => {
      const messages = JSON.stringify(request.messages ?? []);
      const first = JSON.stringify((request.messages ?? [])[0] ?? "");
      const spawn = (agent, marker) => {
        spawned.add(agent);
        return [{ type: "tool_use", id: `toolu_${agent}`, name: "task", input: { agent, task: `${marker} look at the page`, solutionSpace: "none" } }];
      };
      if (first.includes("TASK-HELPER") && isAgentRequest(request) && !messages.includes("tool_use_id")) {
        return [{ type: "tool_use", id: "toolu_browser", name: "bash", input: { command: "shared_browser --url http://127.0.0.1:3000" } }];
      }
      if (!first.includes("-HELPER")) {
        if (!messages.includes("SPAWN-SCOUT") && !spawned.has("task")) return spawn("task", "TASK-HELPER");
        if (messages.includes("SPAWN-SCOUT") && !spawned.has("scout")) return spawn("scout", "SCOUT-HELPER");
      }
      return [{ type: "text", text: "OK" }];
    });
    for (const message of ["SPAWN a helper that has a shell", "SPAWN-SCOUT a helper that only reads"]) {
      const from = lab.frames.length;
      await lab.send({ type: "prompt", message });
      await lab.settled({ from, timeoutMs: 90_000 });
    }

    const requests = lab.mock.requests.map((entry) => entry.body).filter(isAgentRequest);
    const of = (marker) => requests.filter((request) => JSON.stringify((request.messages ?? [])[0] ?? "").includes(marker));
    const [main, helper, scout] = [requests.filter((request) => !JSON.stringify((request.messages ?? [])[0] ?? "").includes("-HELPER")), of("TASK-HELPER"), of("SCOUT-HELPER")];
    for (const [who, list, expected] of [["main chat", main, 1], ["helper with a shell", helper, 1], ["helper with no shell", scout, 0]]) {
      assert.ok(list.length > 0, `${who} made a request`);
      for (const request of list) {
        assert.equal(mentions(request.system), expected, `${who}: catalog lines in the system prompt`);
        assert.ok(!(request.tools ?? []).some((tool) => String(tool.name).includes("shared_browser")), `${who}: no top-level schema`);
      }
    }

    assert.deepEqual(posts, [{ authorization: "Bearer lab-token", body: { url: "http://127.0.0.1:3000", shared: true } }], "the helper's call reached the route once, as the chat");
    const answered = helper.find((request) => JSON.stringify(request.messages).includes("ROUTE-ANSWER"));
    assert.ok(answered, "the route's words reached the helper");
    assert.ok(JSON.stringify(answered.messages).includes("its return value is a file path string, never image bytes"), "with the omp screenshot note after them");
  } finally {
    await lab.stop();
    await new Promise((resolve) => route.close(resolve));
  }
});
