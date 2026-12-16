import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { plainToolPreview } = await jiti.import("./tool-preview.ts");

test("a relayed MCP call shows its server, tool and main argument, never [object Object]", () => {
  // Antigravity's relay tool (2026-12-10: the card read "call_mcp_tool [object Object]").
  const input = { Arguments: { query: "garage door sensor" }, ServerName: "cody_display", ToolName: "recall" };
  assert.equal(plainToolPreview(input), "cody_display · recall  garage door sensor");
  assert.equal(plainToolPreview({ ServerName: "cody_extras", ToolName: "mcp__homelabber_list_exposures", Arguments: {} }), "cody_extras · mcp__homelabber_list_exposures");
});

test("a structured first value is shown as compact JSON; the usual keys win", () => {
  assert.equal(plainToolPreview({ options: { a: 1 } }), '{"a":1}');
  assert.equal(plainToolPreview({ extra: { a: 1 }, path: "/x/y.ts" }), "/x/y.ts");
  assert.equal(plainToolPreview({}), "");
});
