import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { default: install, SAFETY_RULE, SAFETY_RULE_CUSTOM_TYPE } = await jiti.import("./extensions/cody-safety-rule.ts");

function handler() {
  let registered;
  install({ on: (_event, fn) => { registered = fn; } });
  return registered;
}
const noteEntry = { type: "custom_message", id: "n", customType: SAFETY_RULE_CUSTOM_TYPE, content: SAFETY_RULE };
const ctx = (branch) => ({ sessionManager: { getBranch: () => branch } });

test("every agent gets the rule once as a hidden message, and again only after a compaction dropped it", () => {
  const before = handler();
  assert.deepEqual(before({}, ctx([])), { message: { customType: SAFETY_RULE_CUSTOM_TYPE, content: SAFETY_RULE, display: false, attribution: "agent" } });
  assert.deepEqual(before({}, ctx([noteEntry, { type: "message" }])), {}, "already in the conversation");
  assert.deepEqual(before({}, ctx([noteEntry, { type: "compaction", id: "c" }])).message.content, SAFETY_RULE, "a compaction forgot it");
});

test("the rule stays short (it is paid for on every conversation) and says what the person must be asked, and what not", () => {
  assert.ok(Buffer.byteLength(SAFETY_RULE) < 750, `${Buffer.byteLength(SAFETY_RULE)} bytes`);
  for (const word of ["Unraid host", "Home Assistant", "Proxmox", "SSH or Tailscale", "`ask`", "once", "force-push", "CODY_OWNER_OK", "side branches", "trash", "cody-trash restore", "Nothing else needs asking"]) {
    assert.ok(SAFETY_RULE.includes(word), word);
  }
});
