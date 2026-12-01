import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

/**
 * The `ask` form of omp 19.4, drawn to static markup from the forms recorded from the real 19.4.0
 * (lib/fixtures/omp-19.4.0-ask-form-cases.json): a `<booldeck>` is one card at a time with No / Skip / Yes and Undo,
 * Submit waits until every card has a verdict, and Mermaid blocks and <mark> draw. What each decision does to the
 * answer is tested on its own in lib/ask-form-view.test.mjs; here it is what the person sees and can press.
 */
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { AskFormView } = await jiti.import("./AskHtmlForm.tsx");
const { parseHtmlForm } = await jiti.import("../lib/ask-form.ts");
const view = await jiti.import("../lib/ask-form-view.ts");
const recorded = JSON.parse(readFileSync(new URL("../lib/fixtures/omp-19.4.0-ask-form-cases.json", import.meta.url), "utf8"));

const render = (name, decks, id = `req-${name}-${decks}`) =>
  renderToStaticMarkup(React.createElement(AskFormView, { request: { id, method: "form", html: recorded.forms[name] }, onRespond: () => {}, decks, enforceRules: false }));

/** The id of a request whose drafts already hold `actions` (what a page that was minimised mid-deck gets back). */
function decided(name, actions) {
  const form = parseHtmlForm(recorded.forms[name], true);
  const drafts = actions.reduce((before, action) => view.applyDeckAction(form, before, action), view.initialDrafts(form));
  const id = `seeded-${name}-${actions.join("-")}`;
  view.rememberDrafts(id, recorded.forms[name], drafts, true);
  return id;
}

test("a deck shows the first card with progress, its question and No / Skip / Yes; Undo and Submit wait", () => {
  const html = render("deck", true);
  assert.match(html, /data-testid="ask-form-deck"/);
  assert.match(html, /Card 1 of 3/);
  assert.match(html, /Review these findings/, "the form's own text stays above the deck");
  assert.match(html, /Fix the N\+1 query in the orders list\?/);
  assert.match(html, /It runs 40 queries per page\./);
  assert.doesNotMatch(html, /Add a retry to the sync job\?/, "the other cards wait their turn");
  for (const action of ["no", "skip", "yes"]) assert.match(html, new RegExp(`<button[^>]*data-testid="ask-form-deck-${action}"`), action);
  assert.match(html, /data-testid="ask-form-deck-undo"[^>]*disabled=""/, "nothing to take back yet");
  assert.match(html, /data-testid="ask-form-submit"[^>]*disabled=""/, "omp's deck is sent once every card is decided");
  assert.match(html, /data-input-autofocus="true"/, "the dock puts the focus on the deck");
});

test("a deck's own side labels name its buttons, the card's own labels winning over the deck's", () => {
  const first = render("deckLabels", true);
  assert.match(first, />Fix</);
  assert.match(first, />Ignore</);
  assert.match(first, />Skip</);
  assert.doesNotMatch(first, />Yes</);
  const second = render("deckLabels", true, decided("deckLabels", ["yes"]));
  assert.match(second, /Card 2 of 3/);
  assert.match(second, />Fix now</);
  assert.match(second, />Later</);
});

test("once every card has a verdict the deck lists them, Undo is open and Submit is allowed", () => {
  const html = render("deckLabels", true, decided("deckLabels", ["yes", "no", "skip"]));
  assert.match(html, /data-testid="ask-form-deck-review"/);
  assert.doesNotMatch(html, /data-testid="ask-form-card"/);
  assert.match(html, /Card 3 of 3|Card 4 of 3|Every card has an answer/);
  for (const text of ["Fix 12 lint warnings?", "Tighten the loose types in api.ts?", "Update the README?"]) assert.match(html, new RegExp(text.replace(/[?.]/g, "\\$&")));
  assert.match(html, />Fix</);
  assert.match(html, />Later</);
  assert.match(html, />Skipped</);
  assert.doesNotMatch(html, /data-testid="ask-form-deck-undo"[^>]*disabled/);
  assert.doesNotMatch(html, /data-testid="ask-form-submit"[^>]*disabled/);
});

test("read without decks (an engine before omp 19.4) the same form has no deck to press", () => {
  const html = render("deck", false);
  assert.doesNotMatch(html, /ask-form-deck/);
  assert.doesNotMatch(html, /data-testid="ask-form-submit"[^>]*disabled/);
});

test("a diagram draws as a Mermaid block between the form's text and its fields, and <mark> draws as a mark", () => {
  const diagrams = render("mermaidForm", false);
  assert.ok((diagrams.match(/mermaid-block/g) ?? []).length >= 2, "both diagrams of the form are drawn");
  assert.match(diagrams, /plain code/, "a <pre> without a mermaid class stays code");
  const marked = render("mark", false);
  assert.match(marked, /<mark[^>]*>strict<\/mark>/);
  assert.match(marked, /<mark[^>]*>now<\/mark>/, "the legend of a fieldset can carry a mark too");
});

test("a card that holds a diagram draws it inside the card", () => {
  const html = render("deckMermaid", true);
  assert.match(html, /data-testid="ask-form-card"/);
  assert.match(html, /mermaid-block/);
  assert.match(html, /Is this the flow you want\?/);
});
