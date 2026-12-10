import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * On-demand MCP servers and skills for engines that cannot load them into a
 * live session: the store that keeps one connection per (chat, server), the
 * verbs the cody_extras bridge calls, and the skills the engine's own folders
 * miss. Servers are faked; nothing connects anywhere.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { Mounts, IDLE_MS } = await jiti.import("./mounts.ts");
const { handleExtras } = await jiti.import("./service.ts");
const { gapSkills, readSkill, MAX_SKILL_BYTES } = await jiti.import("./skills.ts");

const REGISTRY = {
  version: 1,
  servers: {
    homelabber: { purpose: "Change the homelab", config: { url: "https://h.example/mcp", headers: { Authorization: "Bearer TOKEN" } } },
    rea: { purpose: "Reverse engineering", config: { command: "npx", args: ["rea"] } },
  },
};

function fakeClients() {
  const made = [];
  const connect = async (config, options) => {
    const client = {
      config,
      options,
      closed: 0,
      instructions: "Use me carefully.",
      calls: [],
      listTools: async () => [
        { name: "list_hosts", description: "List hosts", inputSchema: { $schema: "x", type: "object", properties: { a: { type: "string" } } } },
        { name: "list_hosts", description: "duplicate" },
        { name: "ping" },
      ],
      callTool: async (name, args, callOptions) => {
        client.calls.push({ name, args, callOptions });
        return { content: [{ type: "text", text: `ran ${name}` }] };
      },
      close: async () => {
        client.closed += 1;
      },
      onClose: (handler) => {
        client.exit = handler;
      },
    };
    made.push(client);
    return client;
  };
  return { made, connect };
}

function setup(registry = REGISTRY) {
  const clients = fakeClients();
  let now = 1_000_000;
  const mounts = new Mounts({ registry: () => registry, connect: clients.connect, env: () => ({ ONLY: "engine-env" }), now: () => now });
  return { mounts, clients, advance: (ms) => (now += ms) };
}

test("loading a toolset mounts its tools under mcp__<server>_<tool> and keeps its credentials on the server", async () => {
  const { mounts, clients } = setup();
  const view = await mounts.load("chat", "homelabber", "/work");
  assert.deepEqual(view.tools.map((tool) => [tool.name, tool.tool]), [["mcp__homelabber_list_hosts", "list_hosts"], ["mcp__homelabber_ping", "ping"]]);
  assert.equal(view.tools[0].inputSchema.$schema, undefined);
  assert.equal(view.tools[1].inputSchema.type, "object");
  assert.ok(!JSON.stringify(view).includes("TOKEN"), "what the engine sees never holds the server's headers");
  assert.deepEqual(clients.made[0].options.env, { ONLY: "engine-env" });
  assert.equal(clients.made[0].options.cwd, "/work");
  await Promise.all([mounts.load("chat", "rea", "/w"), mounts.load("chat", "rea", "/w")]);
  assert.equal(clients.made.length, 2, "two asks for one server start one connection");
  await assert.rejects(mounts.load("chat", "nope", "/w"), /no on-demand toolset "nope"/);
});

test("a call reaches the server's own tool name, and says how to recover when the toolset is not running", async () => {
  const { mounts, clients } = setup();
  await assert.rejects(mounts.call("chat", "homelabber", "ping", {}), /not running.*load_tools/s);
  await mounts.load("chat", "homelabber", "/w");
  const result = await mounts.call("chat", "homelabber", "ping", { x: 1 });
  assert.deepEqual(result.content, [{ type: "text", text: "ran ping" }]);
  assert.deepEqual(clients.made[0].calls[0].args, { x: 1 });
  await assert.rejects(mounts.call("chat", "homelabber", "reboot", {}), /no tool "reboot"/);
  assert.equal(await mounts.unload("chat", "homelabber"), true);
  assert.equal(clients.made[0].closed, 1);
  await assert.rejects(mounts.call("chat", "homelabber", "ping", {}), /unloaded/);
});

test("a server that exits on its own is reported as stopped, and a chat's toolsets are its own", async () => {
  const { mounts, clients } = setup();
  await mounts.load("chat", "rea", "/w");
  assert.equal(mounts.state("other").loaded.length, 0);
  clients.made[0].exit("process exited (1)");
  assert.equal(mounts.state("chat").loaded.length, 0);
  assert.equal(mounts.state("chat").available.find((entry) => entry.name === "rea").stopped, "process exited (1)");
  await assert.rejects(mounts.call("chat", "rea", "ping", {}), /process exited/);
});

test("connections of a quiet chat are closed, and a busy one is kept", async () => {
  const { mounts, clients, advance } = setup();
  await mounts.load("quiet", "rea", "/w");
  await mounts.load("busy", "rea", "/w");
  advance(IDLE_MS - 1000);
  await mounts.call("busy", "rea", "ping", {});
  advance(2000);
  await mounts.sweep();
  assert.equal(clients.made[0].closed, 1);
  assert.equal(clients.made[1].closed, 0);
  await mounts.closeAll();
  assert.equal(clients.made[1].closed, 1);
});

function deps(overrides = {}) {
  const { mounts } = setup();
  return { mounts, registry: () => REGISTRY, cwd: () => "/w", skills: async () => [], readFile: async () => "", ...overrides };
}

test("a chat is offered load_tools only when toolsets exist and skill only when skills are missing from the engine", async () => {
  const empty = deps({ registry: () => ({ version: 1, servers: {} }) });
  assert.deepEqual(await handleExtras("chat", { op: "start" }, empty), { tools: [] });
  const skill = { name: "design", description: "Design UIs", baseDir: "/s/design", filePath: "/s/design/SKILL.md" };
  const full = deps({ skills: async () => [skill] });
  const start = await handleExtras("chat", { op: "start" }, full);
  assert.match(start.loadTools.description, /homelabber: Change the homelab/);
  assert.match(start.loadTools.description, /rea: Reverse engineering/);
  assert.equal(start.loadTools.inputSchema.type, "object");
  assert.match(start.skill.description, /- design: Design UIs/);
});

test("a chat that comes back is handed the toolsets it had loaded", async () => {
  const d = deps();
  const loaded = await handleExtras("chat", { op: "load", server: "rea" }, d);
  assert.match(loaded.text, /Loaded "rea": 2 tools/);
  // An engine that calls MCP tools by server and tool name is told both, so it does not guess "rea" + a short name.
  assert.match(loaded.text, /the server is "cody_extras" and the tool is the whole name \(for example "mcp__rea_/);
  assert.match(loaded.text, /Server notes: Use me carefully/);
  const restart = await handleExtras("chat", { op: "start" }, d);
  assert.deepEqual(restart.tools.map((tool) => tool.name), ["mcp__rea_list_hosts", "mcp__rea_ping"]);
  const relayed = await handleExtras("chat", { op: "call", server: "rea", tool: "ping", arguments: {} }, d);
  assert.equal(relayed.result.content[0].text, "ran ping");
  const gone = await handleExtras("chat", { op: "unload", server: "rea" }, d);
  assert.deepEqual(gone.removed, ["mcp__rea_list_hosts", "mcp__rea_ping"]);
  assert.equal((await handleExtras("chat", { op: "start" }, d)).tools.length, 0);
});

test("asking for a toolset that is not there lists the ones that are, and a failed call is an error result, not a crash", async () => {
  const d = deps();
  const missing = await handleExtras("chat", { op: "load", server: "ghost" }, d);
  assert.equal(missing.isError, true);
  assert.match(missing.text, /no on-demand toolset "ghost"/);
  assert.match((await handleExtras("chat", { op: "list" }, d)).text, /homelabber: Change the homelab/);
  const failed = await handleExtras("chat", { op: "call", server: "rea", tool: "ping" }, d);
  assert.equal(failed.isError, true);
  assert.match(failed.text, /not running/);
});

test("skills the engine lists itself are left out, hidden ones too, and one is read where it lives", async () => {
  const skills = [
    { name: "native", description: "d", baseDir: "/home/.agents/skills/native", filePath: "/home/.agents/skills/native/SKILL.md", disableModelInvocation: false },
    { name: "managed", description: "d", baseDir: "/agent/managed-skills/managed", filePath: "/agent/managed-skills/managed/SKILL.md", disableModelInvocation: false },
    { name: "hidden", description: "d", baseDir: "/agent/skills/hidden", filePath: "/agent/skills/hidden/SKILL.md", disableModelInvocation: true },
    { name: "claude", description: "d", baseDir: "/work/.claude/skills/claude", filePath: "/work/.claude/skills/claude/SKILL.md", disableModelInvocation: false },
  ];
  const gap = gapSkills(skills, ["/home/.agents/skills", "/work/.agents/skills"]);
  assert.deepEqual(gap.map((skill) => skill.name), ["managed", "claude"]);

  const d = deps({ skills: async () => gap, readFile: async (file) => `# managed\nfrom ${file}` });
  const read = await handleExtras("chat", { op: "skill", name: "managed" }, d);
  assert.match(read.text, /from \/agent\/managed-skills\/managed\/SKILL.md/);
  assert.match(read.text, /relative to \/agent\/managed-skills\/managed/);
  assert.match((await handleExtras("chat", { op: "skill" }, d)).text, /- claude: d/);
  const unknown = await handleExtras("chat", { op: "skill", name: "../../etc/passwd" }, d);
  assert.equal(unknown.isError, true, "only a listed skill can be read, never a path");
});

test("an oversized skill is cut and says so; an unreadable one is an error", async () => {
  const gap = [{ name: "big", description: "d", baseDir: "/b", filePath: "/b/SKILL.md" }];
  const big = await readSkill(gap, "big", async () => "x".repeat(MAX_SKILL_BYTES * 2));
  assert.equal(big.isError, false);
  assert.match(big.text, /Cut at 64 KB/);
  assert.ok(big.text.length < MAX_SKILL_BYTES + 500);
  const broken = await readSkill(gap, "big", async () => {
    throw new Error("EACCES");
  });
  assert.equal(broken.isError, true);
});
