import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * A preview is captured only while somebody can see it: an unwatched one with a
 * spinner cost most of a processor core. What must hold: no viewer or only viewers
 * in background tabs = no capture; a viewer that comes (back) gets pictures
 * again; a new size never starts a capture nobody sees.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { RasterWebProvider } = await jiti.import("./provider.ts");
const { H264WebProvider } = await jiti.import("./h264-provider.ts");

const REQUEST = { id: "r1", source: { kind: "web", url: "http://127.0.0.1:1/" } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

class Viewer extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  send() {}
  close() {}
  say(frame) { this.emit("message", Buffer.from(JSON.stringify(frame)), false); }
  leave() { this.readyState = 3; this.emit("close"); }
}

/** A raster preview whose page is open; `state()` is what Chromium was last told. */
function openRaster() {
  const provider = new RasterWebProvider("chat", REQUEST);
  let casting = false;
  provider.starting = Promise.resolve();
  provider.page = { setViewport: async () => {} };
  provider.cdp = { send: async (command) => { if (command.endsWith("Screencast")) casting = command === "Page.startScreencast"; } };
  provider.navigated = true;
  return { provider, state: async () => { await settle(); return casting; } };
}

test("a preview is captured only while a viewer's tab is in front", async (t) => {
  const { provider, state } = openRaster();
  t.after(() => clearTimeout(provider.idleTimer));
  assert.equal(await state(), false, "an agent alone in the shared browser");

  const first = new Viewer();
  provider.attach(first);
  assert.equal(await state(), true, "the panel is open");
  first.say({ type: "watching", on: false });
  assert.equal(await state(), false, "its tab went to the background");
  first.say({ type: "resize", width: 800, height: 600 });
  assert.equal(await state(), false, "a new size does not wake it");

  const second = new Viewer();
  provider.attach(second);
  assert.equal(await state(), true, "a second window that is in front");
  second.leave();
  assert.equal(await state(), false, "closed again, the first is still in the background");
  first.say({ type: "watching", on: true });
  assert.equal(await state(), true, "back in front");
  first.leave();
  assert.equal(await state(), false, "the panel is closed");
});

test("switching tabs quickly ends in the state of the last switch", async (t) => {
  const { provider, state } = openRaster();
  t.after(() => clearTimeout(provider.idleTimer));
  const viewer = new Viewer();
  provider.attach(viewer);
  for (const on of [false, true, false, true]) viewer.say({ type: "watching", on });
  assert.equal(await state(), true);
  for (const on of [false, true, false]) viewer.say({ type: "watching", on });
  assert.equal(await state(), false);
});

test("the video preview stops its encoder with the last viewer in front and starts it again", async (t) => {
  const provider = new H264WebProvider("chat", REQUEST);
  t.after(() => clearTimeout(provider.idleTimer));
  let starts = 0;
  provider.starting = Promise.resolve();
  provider.rect = { x: 0, y: 0, width: 640, height: 480 };
  provider.encoder = {};
  provider.stopEncoder = async () => { provider.encoder = null; };
  provider.restartEncoder = async () => { starts += 1; provider.encoder = {}; };

  const viewer = new Viewer();
  provider.attach(viewer);
  assert.equal(starts, 0, "a running encoder is joined, not restarted");
  viewer.say({ type: "watching", on: false });
  await settle();
  assert.equal(provider.encoder, null);
  viewer.say({ type: "watching", on: true });
  await settle();
  assert.ok(provider.encoder);
  viewer.leave();
  await settle();
  assert.equal(provider.encoder, null);
  const next = new Viewer();
  provider.attach(next);
  assert.ok(provider.encoder, "the panel is opened again before the browser is closed");
  assert.equal(starts, 2);
});
