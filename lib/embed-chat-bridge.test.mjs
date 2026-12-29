import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { readHostMessage, resolveLook, contrast } = await jiti.import("./embed-chat-bridge.ts");

const frame = {};
const origin = "https://app.example.net";
const message = (data, over = {}) => readHostMessage({ source: frame, origin, data: { source: "cody-chat-host", v: 1, ...data }, ...over }, { frame, origin });

test("only the parent window on the registered origin, speaking this protocol, is heard", () => {
  const open = { type: "open", key: "part:7", title: "Bracket" };
  assert.deepEqual(message(open), { type: "open", key: "part:7", title: "Bracket", note: "" });
  assert.equal(message({ ...open, same: true }).same, true);
  assert.equal("same" in message({ ...open, same: "yes" }), false);
  assert.equal(message(open, { origin: "https://evil.example.net" }), null);
  assert.equal(message(open, { source: {} }), null);
  assert.equal(readHostMessage({ source: null, origin, data: { source: "cody-chat-host", v: 1, ...open } }, { frame: null, origin }), null);
  assert.equal(message({ ...open, source: "cody-host" }), null);
  assert.equal(message({ ...open, v: 2 }), null);
});

test("open refuses oversize or missing fields and strips control characters", () => {
  assert.equal(message({ type: "open", key: "k".repeat(201), title: "" }), null);
  assert.equal(message({ type: "open", key: "", title: "" }), null);
  assert.equal(message({ type: "open", key: "a", title: 4 }), null);
  assert.equal(message({ type: "open", key: "a", title: "", note: {} }), null);
  const opened = message({ type: "open", key: "a\u0000b", title: `t\n${"x".repeat(400)}`, note: "one\ntwo\u0007" });
  assert.equal(opened.key, "a b");
  assert.equal(opened.title.length, 200);
  assert.equal(opened.note, "one\ntwo");
});

test("a compose over the panel bridge's limits is answered, never applied", () => {
  const image = { name: "a.png", mime: "image/png", dataUrl: "data:image/png;base64,aGk=" };
  assert.deepEqual(message({ type: "compose", id: "c1", text: "hi", images: [image] }), { type: "compose", id: "c1", text: "hi", images: [{ name: "a.png", mime: "image/png", base64: "aGk=" }] });
  for (const over of [{ text: "x".repeat(8001) }, { images: [image, image, image] }, { images: [{ ...image, mime: "image/svg+xml" }] }]) {
    assert.deepEqual(message({ type: "compose", id: 2, text: "hi", ...over }), { type: "rejected", id: 2 });
  }
});

test("look keeps only hex colours and needs a mode", () => {
  assert.equal(message({ type: "look" }), null);
  assert.equal(message({ type: "look", mode: "sepia" }), null);
  assert.deepEqual(message({ type: "look", mode: "dark", colors: { page: "#10101000", text: "red", border: "#FFFFFF", panel: "url(x)", accent: "#12345", other: "#000000" } }), {
    type: "look", mode: "dark", colors: { page: "#10101000", border: "#ffffff" },
  });
});

const theme = { page: "#1e1e2e", panel: "#181825", text: "#cdd6f4", textMuted: "#bac2de", border: "#45475a", accent: "#cba6f7", accentText: "#1e1e2e" };

test("host colours apply only while text stays readable at 4.5:1", () => {
  const good = resolveLook({ page: "#000000", panel: "#111111", text: "#ffffff", textMuted: "#cccccc", accent: "#66aaff", accentText: "#000000" }, theme);
  assert.equal(good.variables["--bg"], "#000000");
  assert.equal(good.variables["--text"], "#ffffff");
  assert.equal(good.variables["--accent"], "#66aaff");
  assert.equal(good.variables["--on-accent"], "#000000");
  assert.equal(good.background, null);
  // Grey-on-grey text is dropped for the theme's.
  const dim = resolveLook({ page: "#202020", text: "#555555" }, theme);
  assert.equal(dim.variables["--text"], undefined);
  assert.equal(dim.variables["--bg"], "#202020");
  // A background no theme or host text can be read on is left alone.
  const impossible = resolveLook({ page: "#888888", panel: "#888888" }, theme);
  assert.deepEqual(impossible.variables, {});
  const accent = resolveLook({ accent: "#222233", accentText: "#333344" }, theme);
  assert.equal(accent.variables["--accent"], undefined);
  assert.equal(accent.variables["--on-accent"], undefined);
});

test("a see-through page background is passed on, and text is judged over what it shows", () => {
  const look = resolveLook({ page: "#00000000", panel: "#0a0a0a", text: "#eeeeee", textMuted: "#aaaaaa" }, theme);
  assert.equal(look.background, "#00000000");
  assert.equal(look.variables["--bg"], "#0a0a0a");
  assert.ok(contrast(look.variables["--text"], look.variables["--bg"]) >= 4.5);
});
