import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { readPanelMessage, MAX_COMPOSE_TEXT, MAX_COMPOSE_IMAGE_BYTES } = await jiti.import("./app-panel-bridge.ts");

const frame = {};
const origin = "http://app.lan:8080";
const png = (bytes) => ({ name: "a.png", mime: "image/png", dataUrl: `data:image/png;base64,${Buffer.alloc(bytes).toString("base64")}` });
const read = (data, event = {}) => readPanelMessage(
  { source: frame, origin, data: { source: "cody-panel", v: 1, type: "compose", id: 1, text: "hi", ...data }, ...event },
  { frame, origin },
);

test("a message counts only from the panel's own frame and registered origin", () => {
  assert.equal(read().type, "compose");
  assert.equal(read({}, { source: {} }), null);
  assert.equal(read({}, { origin: "http://app.lan:8081" }), null);
  assert.equal(read({}, { origin: "null" }), null);
  assert.equal(readPanelMessage({ source: null, origin, data: {} }, { frame: null, origin }), null);
});

test("another protocol, version or type is ignored", () => {
  assert.equal(read({ source: "other" }), null);
  assert.equal(read({ v: 2 }), null);
  assert.equal(read({ type: "send" }), null);
  assert.equal(read({ id: {} }), null);
  assert.deepEqual(read({ type: "ready" }), { type: "ready" });
});

test("a compose within the limits carries its text and image bytes", () => {
  const message = read({ text: "x".repeat(MAX_COMPOSE_TEXT), images: [png(3), png(MAX_COMPOSE_IMAGE_BYTES)] });
  assert.equal(message.type, "compose");
  assert.equal(message.images[0].base64, "AAAA");
});

test("a compose over a limit or with a foreign image is refused by id", () => {
  const refused = { type: "rejected", id: 1 };
  assert.deepEqual(read({ text: "x".repeat(MAX_COMPOSE_TEXT + 1) }), refused);
  assert.deepEqual(read({ text: "", images: [] }), refused);
  assert.deepEqual(read({ images: [png(3), png(3), png(3)] }), refused);
  assert.deepEqual(read({ images: [png(MAX_COMPOSE_IMAGE_BYTES + 1)] }), refused);
  assert.deepEqual(read({ images: [{ ...png(3), mime: "image/svg+xml" }] }), refused);
  assert.deepEqual(read({ images: [{ ...png(3), mime: "image/jpeg" }] }), refused, "the data URL must be of the stated type");
  assert.deepEqual(read({ images: [{ ...png(3), dataUrl: "http://elsewhere/a.png" }] }), refused);
});
