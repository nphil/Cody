import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createAppPanelAutoOpener, findAppPanelUrl } = await jiti.import("./app-panel-autoopen.ts");

const panels = [{ id: "app", name: "App", url: "http://app.lan:8080/", icon: "app" }];

test("only a registered app's exact origin is found, on the last Viewer line", () => {
  assert.equal(findAppPanelUrl("Viewer: http://app.lan:8081/x\nViewer: https://app.lan:8080/x", panels), null);
  assert.equal(findAppPanelUrl("Viewer: http://app.lan:8080.evil.example/x", panels), null);
  assert.deepEqual(findAppPanelUrl("Viewer: http://app.lan:8080/v/1\r\nViewer: http://app.lan:8080/v/2\r\nfits the bed", panels), { panelId: "app", url: "http://app.lan:8080/v/2" });
});

test("an address that only occurs in a result does not take the panel from Preview", () => {
  for (const text of [
    "His own app on his server (`http://app.lan:8080/`), read the guide first.",
    '{"host":"app.lan","url":"http://app.lan:8080/v/2"}',
    "url: http://app.lan:8080/v/2",
    "12: Viewer: http://app.lan:8080/v/2",
    "It ends with `Viewer: http://app.lan:8080/v/2`.",
    "Viewer: http://app.lan:8080/v/2 is what it prints",
  ]) assert.equal(findAppPanelUrl(text, panels), null, text);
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
