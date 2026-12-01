import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { modelBrand, providerBrand, brandAccountLabel } = await jiti.import("./provider-brand.ts");

// --- providerBrand ----------------------------------------------------------

test("a provider id resolves to its product brand and mark", () => {
  assert.deepEqual(providerBrand("anthropic"), { name: "Claude", icon: "claude" });
  assert.deepEqual(providerBrand("openai-codex"), { name: "Codex", icon: "openai" });
  assert.equal(providerBrand("openrouter").icon, "openrouter");
});

test("regional and plan-scoped ids resolve to the same brand as their parent", () => {
  assert.equal(providerBrand("moonshotai-cn").icon, "moonshot");
  assert.equal(providerBrand("kimi-coding").icon, "moonshot");
  assert.equal(providerBrand("zai-coding-cn").icon, "zhipu");
  assert.equal(providerBrand("azure-openai-responses").icon, "azure");
});

test("Vertex serving Anthropic is a Claude row, not a Gemini one", () => {
  assert.equal(providerBrand("google-vertex").icon, "gemini");
  assert.equal(providerBrand("google-vertex-anthropic").icon, "claude");
});

test("omp 19.4 ids: Antigravity CLI has its own mark, the Kimi products share Moonshot's, and Gemini 4 codenames wear Gemini behind a gateway or on Antigravity", () => {
  assert.deepEqual(providerBrand("antigravity-cli"), { name: "Antigravity", icon: "antigravity" });
  assert.deepEqual(providerBrand("kimi-code"), { name: "Kimi", icon: "moonshot" });
  assert.deepEqual(providerBrand("kimi-code-global"), { name: "Kimi", icon: "moonshot" });
  assert.equal(providerBrand("moonshot").icon, "moonshot");
  assert.equal(modelBrand("kilo", "google/gemini-4-neon-fast").icon, "gemini");
  assert.equal(modelBrand("antigravity-cli", "gemini-4-argon").icon, "gemini", "the model's vendor leads the provider");
  assert.equal(modelBrand("antigravity-cli", "claude-opus-5-5").icon, "claude");
  // refuseless and verda have no vendored mark: the caller draws the neutral fallback.
  assert.equal(providerBrand("refuseless"), null);
  assert.equal(providerBrand("verda"), null);
});

test("an unknown provider resolves to nothing, so the caller draws its fallback", () => {
  assert.equal(providerBrand("some-local-runtime"), null);
  assert.equal(providerBrand(undefined), null);
});

// --- modelBrand: the picker's actual contract -------------------------------
//
// A gateway is not a vendor. Every model behind one OpenRouter key reports
// provider "openrouter"; keying rows off that alone paints one identical mark
// down hundreds of rows, which is the whole reason this resolver exists.

test("behind a gateway, a model wears its vendor's mark and not the gateway's", () => {
  assert.equal(modelBrand("openrouter", "anthropic/claude-sonnet-4").icon, "claude");
  assert.equal(modelBrand("openrouter", "google/gemini-2.5-pro").icon, "gemini");
  assert.equal(modelBrand("openrouter", "meta-llama/llama-3.3-70b").icon, "llama");
});

test("a bare model id is read from its family name", () => {
  assert.equal(modelBrand("openrouter", "gpt-5.3-chat-latest").icon, "openai");
  assert.equal(modelBrand("openrouter", "o3-mini").icon, "openai");
  assert.equal(modelBrand("openrouter", "deepseek-r1").icon, "deepseek");
  assert.equal(modelBrand("openrouter", "mixtral-8x7b").icon, "mistral");
  assert.equal(modelBrand("openrouter", "grok-4").icon, "xai");
  assert.equal(modelBrand("openrouter", "qwen3-coder").icon, "qwen");
  assert.equal(modelBrand("openrouter", "kimi-k2").icon, "moonshot");
  assert.equal(modelBrand("openrouter", "glm-4.6").icon, "zhipu");
});

test("an unrecognized model falls back to the provider serving it", () => {
  assert.equal(modelBrand("anthropic", "some-unreleased-thing").icon, "claude");
  assert.equal(modelBrand("ollama", "my-local-finetune").icon, "ollama");
  assert.equal(modelBrand("some-local-runtime", "my-local-finetune"), null);
});

test("an unknown vendor prefix does not shadow the family name behind it", () => {
  // "cognitivecomputations/dolphin-mistral" — the prefix means nothing to us,
  // but the family after it still does.
  assert.equal(modelBrand("openrouter", "cognitivecomputations/mistral-7b").icon, "mistral");
});

test("Fable — the Claude tier above Opus — brands as Claude in every spelling", () => {
  // Direct, bare ids (the two real shapes: "claude-fable-5" and "claude-fable-5-1").
  assert.equal(modelBrand("anthropic", "claude-fable-5").icon, "claude");
  assert.equal(modelBrand("anthropic", "claude-fable-5-1").icon, "claude");
  // Effort-suffixed variants some gateways expose as separate selectable ids.
  assert.equal(modelBrand("anthropic", "claude-fable-5-1-xhigh").icon, "claude");
  assert.equal(modelBrand("anthropic", "claude-fable-5-1-max").icon, "claude");
  // Dotted aggregator spelling, behind a gateway provider — the vendor prefix
  // states itself before the family regex is ever consulted.
  assert.equal(modelBrand("openrouter", "anthropic/claude-fable-5.1").icon, "claude");
  // The same dotted id with no vendor prefix at all still matches on family.
  assert.equal(modelBrand("openrouter", "claude-fable-5.1").icon, "claude");
});

// --- brandAccountLabel: unchanged by the widened brand table ----------------

test("account labels keep their discriminator while gaining the product name", () => {
  assert.equal(brandAccountLabel("anthropic", "Anthropic (work)"), "Claude (work)");
  assert.equal(brandAccountLabel("anthropic", "Acme Corp"), "Acme Corp");
});
