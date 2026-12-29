import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = mkdtempSync(join(tmpdir(), "cody-embed-"));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.CODY_PASSWORD;
delete process.env.CODY_REQUIRE_ACCOUNTS;
delete process.env.CODY_ON_DEMAND_MCP_FILE;
after(() => rmSync(dir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const panels = await jiti.import("./app-panels-store.ts");
const store = await jiti.import("./embed-chats-store.ts");
const csp = await jiti.import("./display/csp.ts");
const extension = await jiti.import("./omp/extensions/cody-embed-context.ts");
const route = await jiti.import("../app/api/embed/chats/route.ts");
const perimeter = await jiti.import("../proxy.ts");
const security = await jiti.import("./request-security.ts");
const { NextRequest } = await jiti.import("next/server");

panels.putAppPanel({ id: "cad", name: "Sketch", url: "https://cad.example.net/app", icon: "box", chat: true });
panels.putAppPanel({ id: "maps", name: "Maps", url: "https://maps.example.net", icon: "map" });

const ancestors = (policy) => policy.split("; ").find((part) => part.startsWith("frame-ancestors "));
const policyFor = (path) => {
  const url = new URL(path, "http://cody.local");
  return ancestors(csp.buildContentSecurityPolicy(csp.embedFrameAncestor(url.pathname, url.searchParams)));
};

test("only the embed page, and only by an allowed panel's exact origin, may be framed", () => {
  assert.equal(policyFor("/embed/chat?app=cad"), "frame-ancestors https://cad.example.net");
  for (const path of ["/", "/login", "/embed/chat", "/embed/chat?app=maps", "/embed/chat?app=nope", "/embed/other?app=cad", "/embed/chat/x?app=cad"]) {
    assert.equal(policyFor(path), "frame-ancestors 'none'", path);
  }
  const response = perimeter.proxy(new NextRequest("http://cody.local/embed/chat?app=cad"));
  assert.equal(ancestors(response.headers.get("content-security-policy")), "frame-ancestors https://cad.example.net");
});

test("the framed page's own API calls pass the origin check, the host's do not", () => {
  const call = (origin) => new Request("https://cody.example.net/api/embed/chats", { method: "POST", headers: { host: "cody.example.net", origin, cookie: "cody_session=x" } });
  assert.equal(security.isApiRequestOriginAllowed(call("https://cody.example.net")), true);
  assert.equal(security.isApiRequestOriginAllowed(call("https://cad.example.net")), false);
});

test("a panel that may not show the chat is refused", async () => {
  assert.equal(store.chatPanel("maps"), null);
  const get = await route.GET(new Request("http://cody.local/api/embed/chats?app=maps&key=a"));
  assert.equal(get.status, 403);
  const post = await route.POST(new Request("http://cody.local/api/embed/chats", { method: "POST", body: JSON.stringify({ app: "maps", key: "a", title: "A", sessionId: "s" }) }));
  assert.equal(post.status, 403);
  assert.deepEqual(store.embedThingChats("maps", "a", null), []);
});

test("each thing lists its own chats, newest first, and each person only theirs", () => {
  const thing = { app: "cad", key: "part:1", title: "Bracket", note: "" };
  store.noteEmbedThing({ ...thing, owner: "ann", sessionId: "ann-1" });
  store.noteEmbedThing({ ...thing, owner: "ann", sessionId: "ann-2" });
  store.noteEmbedThing({ ...thing, owner: "bob", sessionId: "bob-1" });
  store.noteEmbedThing({ ...thing, key: "part:2", owner: "ann", sessionId: "ann-3" });
  assert.deepEqual(store.embedThingChats("cad", "part:1", "ann"), ["ann-2", "ann-1"]);
  assert.deepEqual(store.embedThingChats("cad", "part:1", "bob"), ["bob-1"]);
  assert.deepEqual(store.embedThingChats("cad", "part:1", "admin"), [], "an admin sees no one else's");
  store.renameEmbedChat("ann-1", "ann-1b");
  assert.deepEqual(store.embedThingChats("cad", "part:1", "ann"), ["ann-2", "ann-1b"]);
  store.forgetEmbedChat("ann-2");
  assert.deepEqual(store.embedThingChats("cad", "part:1", "ann"), ["ann-1b"]);
});

test("the line about where the person writes from is given once, and again only when it changes", async () => {
  const thing = { app: "cad", key: "part:9", title: "Lid", note: "Units are mm." };
  store.noteEmbedThing({ ...thing, owner: null, sessionId: "s9" });
  const line = "The person writes from Sketch, with Lid (part:9) open. Units are mm.";
  assert.equal(store.embedContextFor("s9"), line);
  assert.equal(store.embedContextFor("elsewhere"), null);

  // omp and pi: the extension adds it as a hidden message only when the branch does not end with it.
  let hook;
  extension.default({ on: (_event, handler) => { hook = handler; } });
  const branch = [];
  const ctx = { agent: { kind: "main" }, ui: { input: async () => store.embedContextFor("s9") ?? "" }, sessionManager: { getBranch: () => branch } };
  const first = await hook({}, ctx);
  assert.deepEqual(first.message, { customType: "cody-embed-context", content: line, display: false, attribution: "agent" });
  branch.push({ type: "custom_message", ...first.message });
  assert.equal(await hook({}, ctx), undefined);
  branch.push({ type: "compaction" });
  assert.equal((await hook({}, ctx)).message.content, line, "again once compaction has folded it away");
  assert.equal(await hook({}, { ...ctx, agent: { kind: "sub" } }), undefined);

  // ACP engines: attached to one message, then not again until it changes.
  const untold = store.untoldEmbedContext("s9");
  assert.equal(untold.line, line);
  untold.sent();
  assert.equal(store.untoldEmbedContext("s9"), null);
  store.noteEmbedThing({ ...thing, note: "Units are inches.", owner: null });
  assert.equal(store.untoldEmbedContext("s9").line, "The person writes from Sketch, with Lid (part:9) open. Units are inches.");
});

test("toolsets are preloaded only for a panel's chats, and only names the registry knows", () => {
  assert.deepEqual(store.embedPreloadTools("s9"), []);
  assert.deepEqual(store.unknownPanelTools({ tools: ["no-such-toolset"] }), ["no-such-toolset"]);
});

test("records of deleted chats are forgotten after a day", async () => {
  const thing = { app: "cad", key: "old", title: "", note: "", owner: null };
  store.noteEmbedThing({ ...thing, sessionId: "gone" });
  store.noteEmbedThing({ ...thing, sessionId: "kept" });
  const exists = async (id) => id === "kept";
  await store.pruneEmbedChats(exists);
  assert.deepEqual(store.embedThingChats("cad", "old", null), ["kept", "gone"], "a new chat has not written its file yet");
  await store.pruneEmbedChats(exists, Date.now() + 2 * 24 * 60 * 60 * 1000);
  assert.deepEqual(store.embedThingChats("cad", "old", null), ["kept"]);
});

test("a chat carried to another thing belongs to both, and is about the one opened last with it on screen", async () => {
  const a = { app: "cad", key: "part:a", title: "Plate", note: "", owner: null };
  const b = { ...a, key: "part:b", title: "Bracket" };
  const about = (thing) => `The person writes from Sketch, with ${thing.title} (${thing.key}) open.`;
  const lists = () => [a, b].map((thing) => store.embedThingChats("cad", thing.key, null));
  store.noteEmbedThing({ ...a, sessionId: "run" });
  store.untoldEmbedContext("run").sent();

  // The agent made part B while it works.
  store.noteEmbedThing({ ...b, sessionId: "run" });
  assert.deepEqual(lists(), [["run"], ["run"]]);
  assert.equal(store.embedContextFor("run"), about(b));
  assert.equal(store.untoldEmbedContext("run").line, about(b));
  store.untoldEmbedContext("run").sent();
  assert.equal(store.untoldEmbedContext("run"), null, "once");

  // What the host says without the chat on screen marks nothing.
  store.noteEmbedThing(a);
  assert.equal(store.embedContextFor("run"), about(b));

  // Back to A, nothing about it changed.
  store.noteEmbedThing({ ...a, sessionId: "run" });
  assert.equal(store.embedContextFor("run"), about(a));
  assert.equal(store.untoldEmbedContext("run").line, about(a));
  assert.deepEqual(lists(), [["run"], ["run"]]);

  // "Nothing open" is a thing like any other.
  store.noteEmbedThing({ ...a, key: "", title: "", sessionId: "run" });
  assert.equal(store.embedContextFor("run"), "The person writes from Sketch.");

  store.renameEmbedChat("run", "run-2");
  assert.deepEqual(lists(), [["run-2"], ["run-2"]]);
  await store.pruneEmbedChats(async (id) => id !== "run-2", Date.now() + 2 * 24 * 60 * 60 * 1000);
  assert.deepEqual(lists(), [[], []]);
  assert.equal(store.embedContextFor("run-2"), null);
});

// Last: a password creates the environment account, which keeps auth on for the rest of the process.
test("signed out, the embed page answers itself while every other page goes to /login", () => {
  process.env.CODY_PASSWORD = "test-only";
  try {
    const embed = perimeter.proxy(new NextRequest("http://cody.local/embed/chat?app=cad"));
    assert.equal(embed.headers.get("location"), null);
    assert.equal(embed.status, 200);
    assert.match(perimeter.proxy(new NextRequest("http://cody.local/")).headers.get("location"), /\/login$/);
    assert.equal(perimeter.proxy(new NextRequest("http://cody.local/api/embed/chats?app=cad&key=a")).status, 401);
  } finally {
    delete process.env.CODY_PASSWORD;
  }
});
