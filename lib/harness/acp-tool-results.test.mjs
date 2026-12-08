import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

/**
 * What an ACP agent's tool call hands back besides text: file edits (drawn by
 * the chat's coloured diff card) and images (deferred behind the media route
 * exactly like omp's tool-result images).
 */

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { unifiedPatch } = await jiti.import("./acp-diff.ts");
const { translateSessionUpdate } = await jiti.import("./acp-translate.ts");
const { parseUnifiedPatch } = await jiti.import("../patch.ts");
const { upsertEngineSession, clearEngineSessionsCache } = await jiti.import("./engine-sessions.ts");
const { invalidateEngineBinCache } = await jiti.import("./engine-bin.ts");
const { invalidateAgySignIn } = await jiti.import("./antigravity-login.ts");
const { invalidatePerChatEngines } = await jiti.import("./session-engine.ts");
const cache = await jiti.import("./engine-transcript-cache.ts");
const { readEngineMessages, engineMediaKey } = await jiti.import("../engine-transcript.ts");
const { getRpcSession } = await jiti.import("../rpc-manager.ts");
const contextRoute = await jiti.import("../../app/api/sessions/[id]/context/route.ts");
const mediaRoute = await jiti.import("../../app/api/sessions/[id]/media/route.ts");

const STUB = fileURLToPath(new URL("./acp-agent-stub.mjs", import.meta.url));
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function finish(content, extra = {}) {
  const tools = new Map([["t1", { name: "Edit file", input: {}, done: false }]]);
  const events = translateSessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content, ...extra }, { messageId: null }, { provider: "x", tools });
  return events.find((event) => event.type === "message_end")?.message;
}

test("an edit becomes a unified patch the diff card can colour, with context and numbered hunks", () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
  const after = before.replace("line 3\n", "line three\n").replace("line 18\n", "line 18\nline 18b\n");
  const patch = unifiedPatch("src/a.ts", before, after);
  const [file] = parseUnifiedPatch(patch);
  assert.deepEqual([file.oldPath, file.newPath], ["src/a.ts", "src/a.ts"]);
  const hunks = file.rows.filter((row) => row.type === "hunk");
  assert.equal(hunks.length, 2, "two far-apart edits are two hunks");
  const changed = file.rows.filter((row) => row.type === "line" && (row.left.type === "removed" || row.right.type === "added"));
  assert.deepEqual(changed.map((row) => [row.left.type, row.left.text, row.right.type, row.right.text]), [
    ["removed", "line 3", "added", "line three"],
    ["empty", "", "added", "line 18b"],
  ]);
  assert.equal(changed[0].left.lineNo, 3);
  assert.equal(unifiedPatch("a", "same\n", "same\n"), "", "no change, no card");
  const created = parseUnifiedPatch(unifiedPatch("new.txt", "", "one\ntwo\n"))[0];
  assert.equal(created.oldPath, "/dev/null");
  assert.deepEqual(created.rows.filter((row) => row.type === "line").map((row) => row.right.type), ["added", "added"]);
});

test("a finished tool call carries its edit as details.diff and its picture as an image block, keeping the plain text too", () => {
  const message = finish([
    { type: "diff", path: "/a.ts", oldText: "x", newText: "y" },
    { type: "content", content: { type: "image", data: PNG, mimeType: "image/png" } },
    { type: "content", content: { type: "image", data: PNG, mimeType: "image/svg+xml" } },
    { type: "content", content: { type: "image", mimeType: "image/png" } },
  ]);
  assert.match(message.details.diff, /^--- \/a\.ts\n\+\+\+ \/a\.ts\n@@ -1,1 \+1,1 @@\n-x\n\+y$/);
  assert.deepEqual(message.content.map((block) => block.type), ["text", "image"], "an SVG or a picture with no bytes is not drawn");
  assert.equal(message.content[0].text, "/a.ts\n- x\n+ y");
  assert.deepEqual(message.content[1], { type: "image", data: PNG, mimeType: "image/png" });
  const plain = finish([{ type: "content", content: { type: "text", text: "ok" } }]);
  assert.equal("details" in plain, false);
  const huge = finish([{ type: "diff", path: "/a.ts", oldText: "", newText: `${"line\n".repeat(30_000)}` }]);
  assert.equal("details" in huge, false, "a patch too large to draw is left to the clipped text");
});

const getContext = (id) => contextRoute.GET(new Request(`http://cody.test/api/sessions/${id}/context`), { params: Promise.resolve({ id }) });
const getMedia = (id, path) => mediaRoute.GET(new Request(`http://cody.test${path}`), { params: Promise.resolve({ id }) });

async function withEnv(vars, body) {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  const apply = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateEngineBinCache();
    invalidateAgySignIn();
    invalidatePerChatEngines();
    clearEngineSessionsCache();
  };
  apply(vars);
  try {
    return await body();
  } finally {
    apply(saved);
  }
}

async function waitFor(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await predicate();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a tool-result image leaves the history payload for the media route, from the live chat and from the saved copy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cody-acp-tool-results-"));
  const bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${STUB}' "$@"\n`);
  chmodSync(bin, 0o755);
  const sessionId = `antigravity-${randomUUID()}`;
  const frames = [
    { sessionUpdate: "tool_call", toolCallId: "shot-1", title: "Screenshot", kind: "other", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "shot-1", status: "completed", content: [{ type: "content", content: { type: "image", data: PNG, mimeType: "image/png" } }] },
  ];
  try {
    await withEnv(
      { PI_CODING_AGENT_DIR: join(dir, "agent"), CODY_TOOLS_DIR: join(dir, "tools"), CODY_AGY_BIN: bin, CODY_SECONDARY_ENGINES: undefined, ACP_STUB_RECORD: undefined, ACP_STUB_FRAMES: JSON.stringify(frames) },
      async () => {
        upsertEngineSession(sessionId, { engine: "antigravity", engineSessionId: "stub-session-1", cwd: dir, title: "shots" });
        await readEngineMessages(sessionId, { coldStart: true });
        const live = getRpcSession(sessionId);
        await live.send({ type: "prompt", message: "take a screenshot" });
        const settled = await waitFor(async () => {
          const { messages } = await live.send({ type: "get_messages" });
          return messages.some((message) => message.role === "toolResult") && messages;
        }, "the tool result");
        assert.equal(settled.find((message) => message.role === "toolResult").content[0].data, PNG, "the live list keeps the picture itself");

        const body = await (await getContext(sessionId)).json();
        const result = body.context.messages.find((message) => message.role === "toolResult");
        const key = engineMediaKey("shot-1");
        assert.deepEqual(result.content, [{ type: "image", source: { type: "url", url: `/api/sessions/${sessionId}/media?entryId=${key}&index=0` } }]);
        assert.equal(JSON.stringify(body).includes(PNG), false, "no base64 in the history payload");

        const image = await getMedia(sessionId, result.content[0].source.url);
        assert.equal(image.status, 200);
        assert.equal(image.headers.get("content-type"), "image/png");
        assert.equal(Buffer.from(await image.arrayBuffer()).toString("base64"), PNG);
        assert.equal((await getMedia(sessionId, `/api/sessions/${sessionId}/media?entryId=nope&index=0`)).status, 404);
        assert.equal((await getMedia(sessionId, `/api/sessions/${sessionId}/media?entryId=${key}&index=3`)).status, 404);

        // Once the chat is closed the saved copy answers, and no engine is started for a picture.
        await live.destroyAndWait();
        await waitFor(() => !getRpcSession(sessionId)?.isAlive(), "the session to be gone");
        assert.ok(cache.readEngineTranscript(sessionId), "the turn left a saved copy");
        const saved = await getMedia(sessionId, result.content[0].source.url);
        assert.equal(saved.status, 200);
        assert.equal(Buffer.from(await saved.arrayBuffer()).toString("base64"), PNG);
        assert.equal(getRpcSession(sessionId)?.isAlive() ?? false, false, "a picture fetch never starts the engine");
      },
    );
  } finally {
    await getRpcSession(sessionId)?.destroyAndWait();
    rmSync(dir, { recursive: true, force: true });
  }
});
