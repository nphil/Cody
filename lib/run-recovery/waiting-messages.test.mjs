import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/** The copies of messages a chat has accepted and not read: who gets them back, and when they are gone. */
const root = mkdtempSync(join(tmpdir(), "cody-waiting-messages-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
after(() => rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const waiting = await jiti.import("./waiting-messages.ts");
const message = (clientMessageId, sessionId, acceptedAt, extra = {}) => ({ clientMessageId, sessionId, message: `text of ${clientMessageId}`, images: [], behavior: "followUp", acceptedAt, ...extra });

test("a chat gets back what it had not read, in the order it was sent, and nobody else's", () => {
  assert.deepEqual(waiting.waitingMessages("chat-1"), [], "nothing was ever kept");
  const picture = message("b", "chat-1", 2_000, { images: [{ type: "image", data: "aGk=", mimeType: "image/png" }], behavior: "steer" });
  waiting.keepWaitingMessage(picture);
  waiting.keepWaitingMessage(message("a", "chat-1", 1_000));
  waiting.keepWaitingMessage(message("c", "chat-2", 1_500));
  assert.deepEqual(waiting.waitingMessages("chat-1"), [message("a", "chat-1", 1_000), picture]);
  assert.ok(readdirSync(waiting.waitingMessagesDir()).every((name) => (statSync(join(waiting.waitingMessagesDir(), name)).mode & 0o777) === 0o600), "nobody but Cody reads them");

  waiting.dropWaitingMessage("a");
  waiting.dropWaitingMessage("never-kept");
  assert.deepEqual(waiting.waitingMessages("chat-1").map((item) => item.clientMessageId), ["b"]);
  waiting.moveWaitingMessages("chat-1", "chat-1b");
  assert.deepEqual(waiting.waitingMessages("chat-1"), []);
  assert.deepEqual(waiting.waitingMessages("chat-1b").map((item) => item.clientMessageId), ["b"], "they follow a chat that moves to a new id");
});

test("messages that have a store of their own are not kept twice", () => {
  waiting.keepWaitingMessage(message("sched-12", "chat-3", 1));
  waiting.keepWaitingMessage(message("recover-chat-3-99", "chat-3", 1));
  assert.deepEqual(waiting.waitingMessages("chat-3"), []);
});

test("a damaged copy is skipped, and one nobody sent for three days goes", () => {
  waiting.keepWaitingMessage(message("old", "chat-4", 1));
  writeFileSync(join(waiting.waitingMessagesDir(), "junk.json"), "{");
  const longAgo = new Date(Date.now() - 4 * 24 * 3_600_000);
  for (const name of readdirSync(waiting.waitingMessagesDir())) if (name !== "junk.json") utimesSync(join(waiting.waitingMessagesDir(), name), longAgo, longAgo);
  waiting.keepWaitingMessage(message("new", "chat-4", 2));
  assert.deepEqual(waiting.waitingMessages("chat-4").map((item) => item.clientMessageId), ["old", "new"]);
  waiting.pruneWaitingMessages();
  assert.deepEqual(waiting.waitingMessages("chat-4").map((item) => item.clientMessageId), ["new"]);
});
