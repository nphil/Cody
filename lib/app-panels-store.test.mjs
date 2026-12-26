import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = mkdtempSync(join(tmpdir(), "cody-app-panels-"));
process.env.PI_CODING_AGENT_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const store = await jiti.import("./app-panels-store.ts");
const { buildContentSecurityPolicy } = await jiti.import("./display/csp.ts");

const file = join(dir, "cody-app-panels.json");
const write = (value) => writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
const stored = () => JSON.parse(readFileSync(file, "utf8"));
const entry = (id, url = `http://${id}.lan`) => ({ id, name: id, url, icon: "app" });

test("only whole, safe entries are accepted", () => {
  rmSync(file, { force: true });
  for (const bad of [
    entry("Bad Id"),
    { ...entry("a"), name: "x".repeat(25) },
    { ...entry("a"), icon: "rocket" },
    entry("a", "ftp://a.lan"),
    entry("a", "http://user:pw@a.lan"),
    entry("a", "/relative"),
    entry("a", "http://*.example.com"),
    entry("a", "http://a;script-src.lan"),
  ]) assert.throws(() => store.putAppPanel(bad), { code: "invalid_panel" }, JSON.stringify(bad));
  assert.deepEqual(store.readAppPanels(), []);
});

test("a change keeps unknown fields and entries, and six is the limit", () => {
  write({ version: 1, note: "mine", panels: [{ ...entry("a"), pinned: true }, { id: "later", kind: "native" }] });
  store.putAppPanel({ ...entry("a"), name: "Renamed" });
  assert.equal(stored().note, "mine");
  assert.deepEqual(stored().panels[0], { id: "a", name: "Renamed", url: "http://a.lan/", icon: "app", pinned: true });
  assert.deepEqual(stored().panels[1], { id: "later", kind: "native" });
  for (const id of ["b", "c", "d", "e", "f"]) store.putAppPanel(entry(id));
  assert.throws(() => store.putAppPanel(entry("g")), { code: "panel_limit" });
  assert.deepEqual(store.removeAppPanel("a").map((panel) => panel.id), ["b", "c", "d", "e", "f"]);
  assert.deepEqual(stored().panels[0], { id: "later", kind: "native" });
});

test("a corrupt or newer file reads as empty and is never overwritten", () => {
  for (const text of ["{ nope", JSON.stringify({ version: 2, panels: [] })]) {
    write(text);
    assert.deepEqual(store.readAppPanels(), []);
    assert.throws(() => store.putAppPanel(entry("a")), { code: "corrupt_file" });
    assert.throws(() => store.removeAppPanel("a"), { code: "corrupt_file" });
    assert.equal(readFileSync(file, "utf8"), text);
  }
});

test("a registered origin joins frame-src only, as soon as the list changes", () => {
  rmSync(file, { force: true });
  const directive = (csp, name) => csp.split("; ").find((part) => part.startsWith(`${name} `)).split(" ");
  assert.ok(!buildContentSecurityPolicy().includes("maps.example.com"));
  store.putAppPanel(entry("maps", "https://maps.example.com:8443/view?x=1"));
  const csp = buildContentSecurityPolicy();
  assert.ok(directive(csp, "frame-src").includes("https://maps.example.com:8443"));
  assert.equal(csp.split("maps.example.com").length, 2, "in no other directive");
  store.removeAppPanel("maps");
  assert.ok(!buildContentSecurityPolicy().includes("maps.example.com"));
});
