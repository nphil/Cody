import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createAppPanelAutoOpener, findAppPanelUrl, viewerResult, viewerResultsOfLastTurn } = await jiti.import("./app-panel-autoopen.ts");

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
  const say = (path, session = "s1") => opener.offer({ text: `Viewer: http://app.lan:8080/${path}`, at: 1, live: true }, panels, session);
  say("a");
  say("a");
  say("b");
  say("b", "s2");
  assert.deepEqual(opened, ["http://app.lan:8080/a", "http://app.lan:8080/b", "http://app.lan:8080/b"]);
});

test("a page that was away catches up on the newest turn's results, oldest first, and on nothing older", () => {
  const result = (path, timestamp, extra = {}) => ({ role: "toolResult", toolCallId: path, toolName: "x", content: [{ type: "text", text: `Built.\nViewer: http://app.lan:8080/${path}` }], timestamp, ...extra });
  const done = { role: "assistant", content: [], timestamp: 9 };
  const turn = [{ role: "user", content: "again", timestamp: 3 }, result("b", 4), result("failed", 5, { isError: true }), result("c", 6, { content: [{ type: "text", text: "no page" }] }), result("d", 7), done];
  assert.deepEqual(viewerResultsOfLastTurn([result("a", 2), ...turn]).map(({ at, live }) => [at, live]), [[4, false], [7, false]]);
  assert.deepEqual(viewerResultsOfLastTurn([...turn, { role: "user", content: "a web page now", timestamp: 10 }, done]), []);
  // Without a time it cannot be ordered against what this device has shown.
  assert.equal(viewerResult(result("e", undefined), false), null);
});
