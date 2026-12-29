import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createChatPanels } = await jiti.import("./panel-focus.ts");

function setup(value = null) {
  const store = { value };
  const make = () => createChatPanels({ read: () => store.value, write: (next) => { store.value = next; } });
  return { store, make };
}

test("a preview that arrived while the phone slept is missed once, also across a reload", () => {
  const { make } = setup();
  const page = make();
  page.note("chat", "app:cad");
  assert.equal(page.isMissed("chat", 100), true);
  page.note("chat", "preview", 100);
  assert.equal(page.isMissed("chat", 100), false);
  // The person goes back to the app: the old request must not win again.
  page.note("chat", "app:cad");
  assert.equal(make().isMissed("chat", 100), false);
  assert.equal(make().tabFor("chat"), "app:cad");
  assert.equal(make().isMissed("chat", 200), true);
});

test("of a preview and an app's page that were both missed, the newer one stays, whichever arrives first", () => {
  for (const order of [[["app:cad", 100], ["preview", 200]], [["preview", 200], ["app:cad", 100]]]) {
    const page = setup().make();
    for (const [tab, shownAt] of order) if (page.isMissed("chat", shownAt)) page.note("chat", tab, shownAt);
    assert.equal(page.tabFor("chat"), "preview");
  }
});

test("a result that was seen live does not take the tab back after a reload", () => {
  const { make } = setup();
  const page = make();
  page.note("chat", "app:cad", 100);
  page.note("chat", "preview");
  page.seen("chat", 150);
  assert.equal(make().tabFor("chat"), "preview");
  assert.equal(make().isMissed("chat", 150), false);
  // A chat that never showed anything has no tab of its own to remember.
  page.seen("new", 150);
  assert.equal(page.tabFor("new"), null);
});

test("rows written by an older Cody keep their tab", () => {
  const page = setup('[["web","preview","request-id"],["cad","app:cad",null]]').make();
  assert.equal(page.tabFor("web"), "preview");
  assert.equal(page.tabFor("cad"), "app:cad");
  assert.equal(page.isMissed("web", 1), true);
});

test("one chat's app does not become another chat's tab", () => {
  const { make } = setup();
  const page = make();
  page.note("web", "preview", 100);
  page.note("cad", "app:cad");
  assert.equal(page.tabFor("web"), "preview");
  assert.equal(page.tabFor("cad"), "app:cad");
  assert.equal(page.tabFor("new"), null);
});

test("damaged storage reads as empty, and the oldest chat is forgotten first", () => {
  for (const bad of ["{", "null", '{"a":1}', '[["x","terminal",null],["x"],7]']) {
    assert.equal(setup(bad).make().tabFor("x"), null, bad);
  }
  const { store, make } = setup("[");
  const page = make();
  for (let index = 0; index < 70; index += 1) page.note(`c${index}`, "preview");
  page.note("c10", "app:cad");
  page.note("c70", "preview");
  assert.equal(JSON.parse(store.value).length, 64);
  assert.equal(page.tabFor("c6"), null);
  assert.equal(page.tabFor("c7"), "preview");
  assert.equal(page.tabFor("c10"), "app:cad");
});
