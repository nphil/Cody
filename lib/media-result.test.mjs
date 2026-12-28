import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * A video or a sound file an agent read, as omp 19.8.15 hands it over to a model that takes both (recorded from the
 * real binary): the video's contact sheet sits INSIDE a `video` block, and the sound's bytes in an `audio` block.
 * The page shows the sheet as a picture, live and from history, and never carries the sound.
 */
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "cody-media-result-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.CODY_ACCOUNTS_DIR = path.join(agentDir, "accounts");
process.on("exit", () => fs.rmSync(agentDir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { normalizeToolCalls } = await jiti.import("./normalize.ts");
const { getBlobsDir } = await jiti.import("./omp/paths.ts");
const { cacheSessionPath } = await jiti.import("./session-reader.ts");
const { readSubagentTranscriptImage, readSubagentTranscriptPage } = await jiti.import("./subagent-history.ts");
const sessionRoute = await jiti.import("../app/api/sessions/[id]/route.ts");
const mediaRoute = await jiti.import("../app/api/sessions/[id]/media/route.ts");

const recorded = JSON.parse(fs.readFileSync(new URL("./fixtures/omp-19.8.15-media-read.json", import.meta.url), "utf8"));
const [videoFrame, audioFrame] = recorded.frames.map((frame) => frame.message);
const sheet = videoFrame.content.find((block) => block.type === "video").preview;
const sheetBytes = Buffer.from(sheet.data, "base64");

test("live: the video's contact sheet is the picture, and the sound's bytes are not kept", () => {
  assert.deepEqual(normalizeToolCalls(videoFrame).content.map((block) => block.type), ["text", "image"]);
  assert.equal(normalizeToolCalls(videoFrame).content[1].data, sheet.data);
  assert.deepEqual(normalizeToolCalls(audioFrame).content.map((block) => block.type), ["text"]);
});

test("a result without either is passed on as it is", () => {
  const plain = { role: "toolResult", toolCallId: "c", content: [{ type: "text", text: "a" }, sheet] };
  assert.equal(normalizeToolCalls(plain), plain);
});

/** The recorded chat on disk, with the sheet in the blob store its entry points into. */
function writeChat(id) {
  const ref = createHash("sha256").update(sheetBytes).digest("hex");
  assert.ok(JSON.stringify(recorded.entries).includes(`blob:sha256:${ref}`), "the entry names the very sheet the live frame carried");
  fs.mkdirSync(getBlobsDir(), { recursive: true });
  fs.writeFileSync(path.join(getBlobsDir(), ref), sheetBytes);
  const dir = path.join(agentDir, "sessions", "-work");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const header = { type: "session", id, timestamp: "2026-12-28T19:40:00.000Z", cwd: "/work", version: 3 };
  let parentId = null;
  const entries = recorded.entries.map((entry) => { const linked = { ...entry, parentId }; parentId = entry.id; return linked; });
  fs.writeFileSync(file, [header, ...entries].map((line) => `${JSON.stringify(line)}\n`).join(""));
  cacheSessionPath(id, file);
  return file;
}

test("history: the sheet is a deferred picture, and its url serves exactly its bytes", async () => {
  const id = "media-history";
  writeChat(id);
  const params = { params: Promise.resolve({ id }) };
  const page = await (await sessionRoute.GET(new Request(`http://cody.test/api/sessions/${id}?page=1&deferMedia=1`), params)).json();
  const results = page.context.messages.filter((message) => message.role === "toolResult");
  assert.deepEqual(results.map((message) => message.content.map((block) => block.type)), [["text", "image"], ["text"]]);
  const url = new URL(results[0].content[1].source.url, "http://cody.test");
  const picture = await mediaRoute.GET(new Request(url), { params: Promise.resolve({ id }) });
  assert.equal(picture.status, 200);
  assert.equal(picture.headers.get("content-type"), sheet.mimeType);
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), sheetBytes);
});

test("a helper's transcript shows and serves it the same way", () => {
  const file = writeChat("media-helper");
  const imageUrl = (offset, entryId, index) => `${offset}|${entryId}|${index}`;
  const pictures = readSubagentTranscriptPage(file, 0, { imageUrl }).messages
    .filter((message) => message.role === "toolResult")
    .flatMap((message) => message.content.filter((block) => block.type === "image"));
  assert.equal(pictures.length, 1);
  const [offset, entryId, index] = pictures[0].source.url.split("|");
  assert.deepEqual(readSubagentTranscriptImage(file, Number(offset), entryId, Number(index)).bytes, sheetBytes);
});
