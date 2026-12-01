import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The Providers hub files every id of the engine's roster under exactly one
 * group. The roster is omp's own `/login` list: 70 entries at 18.1.10 (checked in
 * as lib/harness/fixtures/omp-login-providers.json) and 102 at 19.4.0 (recorded
 * from the real binary in omp-login-roster-19.4.0.json). An entry upstream adds
 * lands under "Other" rather than vanishing, and this test is what turns that
 * into a named failure so the tables get the new id.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const groups = await jiti.import("./settings/providers/provider-groups.ts");
const readFixture = (name) => JSON.parse(readFileSync(new URL(`../lib/harness/fixtures/${name}`, import.meta.url), "utf8"));
const ids = readFixture("omp-login-providers.json").providers.map((provider) => provider.id);
const ids194 = readFixture("omp-login-roster-19.4.0.json").providers.map((provider) => provider.id);
/** The Google sign-ins omp's roster dropped between 18.22.2 and 19.2.1. An older engine still lists them; no table files them any more. */
const RETIRED_IDS = ["google-antigravity", "google-gemini-cli"];

test("the checked-in omp roster is the 70-entry list the tables were written against", () => {
  assert.equal(ids.length, 70);
  assert.equal(new Set(ids).size, 70, "roster ids are unique");
});

test("the omp 19.4.0 roster is the 102-entry list recorded from the real binary, without the retired Google sign-ins", () => {
  assert.equal(ids194.length, 102);
  assert.equal(new Set(ids194).size, 102, "roster ids are unique");
  assert.deepEqual(RETIRED_IDS.filter((id) => ids194.includes(id)), []);
});

test("every roster id lands in exactly one named group, none under Other", () => {
  for (const [label, list, retired] of [["omp 18.1.10", ids, RETIRED_IDS], ["omp 19.4.0", ids194, []]]) {
    const unplaced = [];
    for (const id of list) {
      const group = groups.groupForProviderId(id);
      assert.ok(groups.GROUP_ORDER.includes(group), `${id}: ${group} is not a group`);
      if (group === "other") unplaced.push(id);
    }
    assert.deepEqual(unplaced, retired.filter((id) => list.includes(id)), `${label}: roster ids without a group (add them to provider-groups.ts)`);
  }
});

test("the classification tables are disjoint except for the gateway-over-key rule", () => {
  const tables = {
    subscription: groups.SUBSCRIPTION_IDS,
    key: groups.KEY_IDS,
    gateway: groups.GATEWAY_IDS,
    local: groups.LOCAL_IDS,
    search: groups.SEARCH_TOOL_IDS,
  };
  const names = Object.keys(tables);
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      const overlap = [...tables[names[i]]].filter((id) => tables[names[j]].has(id));
      // OpenRouter takes a key AND is a router; the router wins the group.
      const allowed = new Set(names[i] === "key" && names[j] === "gateway" ? ["openrouter"] : []);
      assert.deepEqual(overlap.filter((id) => !allowed.has(id)), [], `${names[i]} ∩ ${names[j]}`);
    }
  }
  assert.equal(groups.groupForProviderId("openrouter"), "gateway");
});

test("a sample of ids reads the way a user would file them", () => {
  assert.equal(groups.groupForProviderId("anthropic"), "subscription");
  assert.equal(groups.groupForProviderId("github-copilot"), "subscription");
  assert.equal(groups.groupForProviderId("deepseek"), "key");
  assert.equal(groups.groupForProviderId("vercel-ai-gateway"), "gateway");
  assert.equal(groups.groupForProviderId("ollama"), "local");
  assert.equal(groups.groupForProviderId("tavily"), "search");
  assert.equal(groups.groupForProviderId("never-heard-of-it"), "other");
});

test("a joined row is a subscription when any of its sign-ins is one, and a custom endpoint always custom", () => {
  // Anthropic: Claude Pro/Max sign-in plus ANTHROPIC_API_KEY → Subscriptions.
  assert.equal(groups.groupForRow({ id: "anthropic", loginIds: ["anthropic"] }), "subscription");
  // Bedrock: key only → API key.
  assert.equal(groups.groupForRow({ id: "bedrock", loginIds: [] }), "key");
  // OpenRouter: the router rule wins even though its sign-in is a key entry.
  assert.equal(groups.groupForRow({ id: "openrouter", loginIds: ["openrouter"] }), "gateway");
  assert.equal(groups.groupForRow({ id: "mock", custom: true }), "custom");
  // An unknown row id falls through to its first placed login id.
  assert.equal(groups.groupForRow({ id: "unknown-row", loginIds: ["exa"] }), "search");
});

test("variants point at a card that is also a roster id, and popular ids are known", () => {
  for (const [variant, canonical] of Object.entries(groups.PROVIDER_VARIANTS)) {
    assert.notEqual(variant, canonical);
    assert.ok(ids194.includes(variant) || ["openai-codex-device", "xai-oauth", "zai-coding-plan", "minimax-code-cn"].includes(variant), `${variant} is not in the roster`);
    assert.ok(ids194.includes(canonical), `${canonical} (card for ${variant}) is not in the roster`);
  }
  assert.ok(groups.POPULAR_ORDER.length > 0);
  assert.equal(groups.popularityRank("anthropic"), 0);
  assert.equal(groups.popularityRank("unknown"), groups.POPULAR_ORDER.length);
});
