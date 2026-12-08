import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { renderEngineMarkdown } = await jiti.import("./engine-markdown.ts");
const { upsertEngineSession, clearEngineSessionsCache } = await jiti.import("./harness/engine-sessions.ts");
const { invalidateEngineBinCache } = await jiti.import("./harness/engine-bin.ts");
const { invalidateAgySignIn } = await jiti.import("./harness/antigravity-login.ts");
const { invalidatePerChatEngines } = await jiti.import("./harness/session-engine.ts");
const { writeEngineTranscript } = await jiti.import("./harness/engine-transcript-cache.ts");
const exportRoute = await jiti.import("../app/api/sessions/[id]/export/route.ts");

const STUB = fileURLToPath(new URL("./harness/acp-agent-stub.mjs", import.meta.url));

const messages = [
  { role: "user", content: [{ type: "text", text: "fix the build" }, { type: "image", data: "AAAA", mimeType: "image/png" }], timestamp: 1 },
  {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "private reasoning" },
      { type: "text", text: "On it." },
      { type: "toolCall", toolCallId: "t1", toolName: "Edit file", input: { path: "/a.ts" } },
    ],
    model: "m",
    provider: "p",
    timestamp: 2,
  },
  { role: "toolResult", toolCallId: "t1", toolName: "Edit file", content: [{ type: "text", text: "ok" }], details: { diff: "--- /a.ts\n+++ /a.ts\n@@ -1,1 +1,1 @@\n-x\n+y" }, timestamp: 3 },
  { role: "toolResult", toolCallId: "t2", content: [{ type: "text", text: "```\nboom\n```" }], isError: true, timestamp: 4 },
  { role: "assistant", content: [{ type: "text", text: "Fixed." }], model: "m", provider: "p", timestamp: 5 },
];

test("a chat becomes Markdown: speakers once per run, edits as diff blocks, no private reasoning, no image bytes", () => {
  const markdown = renderEngineMarkdown({ title: "  Fix  the\nbuild ", engineName: "Antigravity", cwd: "/work/app", messages, exportedAt: new Date("2026-11-12T00:00:00Z") });
  assert.equal(
    markdown,
    [
      "# Fix the build",
      "Engine: Antigravity  \nFolder: `/work/app`  \nExported: 2026-11-12T00:00:00.000Z",
      "## You\n\nfix the build\n\n_[image]_",
      '## Antigravity\n\nOn it.\n\n**Tool call:** `Edit file`\n\n```json\n{\n  "path": "/a.ts"\n}\n```',
      "**Tool result:**\n\n```diff\n--- /a.ts\n+++ /a.ts\n@@ -1,1 +1,1 @@\n-x\n+y\n```",
      "**Tool error:**\n\n````\n```\nboom\n```\n````",
      "Fixed.",
    ].join("\n\n") + "\n",
  );
  assert.equal(markdown.includes("private reasoning"), false);
  assert.equal(markdown.includes("AAAA"), false);
});

async function withChat(body) {
  const dir = mkdtempSync(join(tmpdir(), "cody-engine-markdown-"));
  const bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${STUB}' "$@"\n`);
  chmodSync(bin, 0o755);
  const vars = { PI_CODING_AGENT_DIR: join(dir, "agent"), CODY_TOOLS_DIR: join(dir, "tools"), CODY_AGY_BIN: bin, CODY_SECONDARY_ENGINES: undefined };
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
    return await body(dir);
  } finally {
    apply(saved);
    rmSync(dir, { recursive: true, force: true });
  }
}

const exportOf = (id, query = "") => exportRoute.GET(new Request(`http://cody.test/api/sessions/${id}/export${query}`), { params: Promise.resolve({ id }) });

test("the existing export entry point answers an engine chat with its Markdown, as a download or inside the history panel", async () => {
  await withChat(async (dir) => {
    const id = `antigravity-${randomUUID()}`;
    upsertEngineSession(id, { engine: "antigravity", engineSessionId: "s1", cwd: dir, title: "Fix the build" });
    const empty = await exportOf(id);
    assert.equal(empty.status, 404, "nothing saved yet is said plainly, not exported empty");
    assert.match(await empty.text(), /Nothing to export yet/);

    writeEngineTranscript(id, messages);
    const file = await exportOf(id);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.match(file.headers.get("content-disposition"), /^attachment; filename="antigravity-chat-antigravity-[0-9a-f-]+\.md"/);
    const text = await file.text();
    assert.match(text, /^# Fix the build\n/);
    assert.match(text, /## You\n\nfix the build/);

    const panel = await exportOf(id, "?inline=1");
    assert.equal(panel.headers.get("content-type"), "text/html; charset=utf-8");
    const html = await panel.text();
    assert.ok(html.includes("<pre>") && html.includes("## You") && html.includes('<a href="export" download>'));
    assert.ok(!html.includes("<script"), "the panel runs no script");

    assert.equal((await exportOf(`antigravity-${randomUUID()}`)).status, 404, "a chat that is not there is a 404");
  });
});
