import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createAppPanelAutoOpener, findAppPanelUrl } = await jiti.import("./app-panel-autoopen.ts");

const panels = [{ id: "app", name: "App", url: "http://app.lan:8080/", icon: "app" }];

test("only a registered app's exact origin is found, the last one, without punctuation", () => {
  assert.equal(findAppPanelUrl("see http://app.lan:8081/x and https://app.lan:8080/x", panels), null);
  assert.equal(findAppPanelUrl("http://app.lan:8080.evil.example/x", panels), null);
  assert.deepEqual(findAppPanelUrl("Was http://app.lan:8080/old\nViewer: (http://app.lan:8080/v/2).", panels), { panelId: "app", url: "http://app.lan:8080/v/2" });
});

test("the same address does not reopen a panel the person closed", () => {
  const opened = [];
  const opener = createAppPanelAutoOpener((panelId, url) => opened.push(url));
  const say = (path, session = "s1") => opener.offer(`Viewer: http://app.lan:8080/${path}`, panels, session);
  say("a");
  say("a");
  say("b");
  say("b", "s2");
  assert.deepEqual(opened, ["http://app.lan:8080/a", "http://app.lan:8080/b", "http://app.lan:8080/b"]);
});
