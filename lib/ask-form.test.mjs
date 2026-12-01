import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * omp 19.1's `ask` sends the model's HTML form as ONE `form` request and THROWS (failing the model's tool call) on
 * any answer that does not fit the form it parsed itself. These tests replay verdicts recorded from the real
 * omp 19.1.0 binary (lib/fixtures/omp-19.1.0-ask-form-cases.json) against Cody's port of the parser and the
 * acceptance rules, so a drift between the two shows up here instead of as a failed tool call in a chat. omp 19.2.0
 * and 19.4.0 are replayed the same way. omp 19.4.0 adds `<booldeck>` cards: lib/fixtures/omp-19.2.1-ask-deck-cases.json
 * holds the answers an engine WITHOUT decks gives to the cases 19.4.0 added, and the parser's `decks` flag is what
 * tells the two readings apart.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { parseHtmlForm, parseFormSubmission, formDataError, formAnswers, defaultFormData, choiceValue, textValue, fieldError, fieldQuestions, isArrayChoice, cardQuestion, cardTitle } = await jiti.import("./ask-form.ts");
const { spansText } = await jiti.import("./ask-form-parse.ts");
const { parseHtml, decodeEntities, outerHtml } = await jiti.import("./ask-form-dom.ts");
const recorded = JSON.parse(readFileSync(new URL("./fixtures/omp-19.1.0-ask-form-cases.json", import.meta.url), "utf8"));

const recorded192 = JSON.parse(readFileSync(new URL("./fixtures/omp-19.2.0-ask-form-cases.json", import.meta.url), "utf8"));
const recorded194 = JSON.parse(readFileSync(new URL("./fixtures/omp-19.4.0-ask-form-cases.json", import.meta.url), "utf8"));
const recorded1921 = JSON.parse(readFileSync(new URL("./fixtures/omp-19.2.1-ask-deck-cases.json", import.meta.url), "utf8"));

/**
 * omp 19.1.0 refuses a broken required / pattern / min / max answer; omp 19.2.0 flags it and sends it on. omp 19.4.0
 * reads `<booldeck>` cards and a `<label for>` around its own control, which `decks` switches on in Cody's parser.
 */
const GENERATIONS = [
  { label: "19.1.0", file: recorded, enforceRules: true, decks: false },
  { label: "19.2.0", file: recorded192, enforceRules: false, decks: false },
  { label: "19.2.1 (the cases 19.4.0 added)", file: recorded1921, enforceRules: false, decks: false },
  { label: "19.4.0", file: recorded194, enforceRules: false, decks: true },
];

for (const { label, file, enforceRules, decks } of GENERATIONS) {
  test(`Cody's check gives the verdict, the text and the answers the real omp ${label} gave, for every recorded case`, () => {
    assert.ok(file.cases.length >= 59);
    for (const recordedCase of file.cases) {
      // A form the engine answered by itself (no named controls, a deck it cannot ask) never reached the view.
      if (recordedCase.cancel || recordedCase.formRequested === false) continue;
      const form = parseHtmlForm(file.forms[recordedCase.form], decks);
      const parsed = parseFormSubmission(form, recordedCase.data, enforceRules);
      if (recordedCase.isError) {
        assert.ok("error" in parsed, `${recordedCase.id}: omp rejected it, Cody accepted it`);
        assert.equal(parsed.error, recordedCase.text, recordedCase.id);
        continue;
      }
      assert.ok("data" in parsed, `${recordedCase.id}: omp accepted it, Cody rejected it: ${parsed.error}`);
      assert.equal(`User answers:\n${JSON.stringify(parsed.data, null, 2)}`, recordedCase.text, recordedCase.id);
      assert.deepEqual(formAnswers(form, parsed.data), recordedCase.details.answers, recordedCase.id);
    }
  });

  test(`the data the view starts from is what was recorded, and omp ${label}'s verdict on it is Cody's`, () => {
    for (const recordedCase of file.cases.filter((entry) => entry.id.startsWith("view-default-"))) {
      const form = parseHtmlForm(file.forms[recordedCase.form], decks);
      assert.deepEqual({ ...defaultFormData(form) }, recordedCase.data, recordedCase.id);
      assert.equal(formDataError(form, defaultFormData(form), enforceRules), recordedCase.isError ? recordedCase.text : undefined, recordedCase.id);
    }
  });
}

test("omp 19.2.0 takes every answer omp 19.1.0 refused for a broken field rule, and refuses the rest the same way", () => {
  const refusedBefore = recorded.cases.filter((entry) => entry.isError);
  const changed = refusedBefore.filter((entry) => !recorded192.cases.find((other) => other.id === entry.id).isError);
  assert.equal(changed.length, 18);
  for (const entry of changed) assert.match(entry.text, /^Form field "\w+": /, entry.id);
  for (const entry of refusedBefore.filter((candidate) => !changed.includes(candidate))) {
    assert.equal(recorded192.cases.find((other) => other.id === entry.id).text, entry.text, entry.id);
  }
});

const caseOf = (file, id) => file.cases.find((entry) => entry.id === id);

test("omp 19.4.0 answers every case omp 19.2.0 recorded exactly as 19.2.0 did", () => {
  assert.equal(recorded192.cases.length, 77);
  const answer = ({ formRequested, isError, text, details }) => ({ formRequested, isError, text, details });
  for (const entry of recorded192.cases) assert.deepEqual(answer(caseOf(recorded194, entry.id)), answer(entry), entry.id);
});

test("omp 19.4.0 refuses a deck it cannot ask before asking: the model reads a result that says how to fix it", () => {
  const refused = recorded194.cases.filter((entry) => entry.formRequested === false);
  assert.deepEqual(refused.map((entry) => entry.id), ["deck-nameless", "deck-duplicate-names", "deck-with-input", "deck-with-required", "deck-empty-deck"]);
  for (const entry of refused) {
    assert.equal(entry.isError, false, entry.id);
    assert.deepEqual(entry.details, { answers: [] }, entry.id);
  }
  assert.match(caseOf(recorded194, "deck-nameless").text, /^Error: the <booldeck> deck cannot be asked:\n- Cards without a `name`: Ship the fix\?\./);
  assert.match(caseOf(recorded194, "deck-duplicate-names").text, /^Error: the <booldeck> deck cannot be asked:\n- Cards sharing a name: same\./);
  assert.match(caseOf(recorded194, "deck-with-input").text, /^Error: the <booldeck> deck cannot be asked:\n- The form also has other controls \(why\)\./);
  assert.match(caseOf(recorded194, "deck-with-required").text, /^Error: the <booldeck> deck cannot be asked:\n- The form also has other controls \(reason\)\./);
  assert.match(caseOf(recorded194, "deck-empty-deck").text, /^Error: the form has no named controls\./);
  for (const id of ["deck-nameless", "deck-duplicate-names", "deck-with-input", "deck-with-required"]) assert.match(caseOf(recorded194, id).text, /\nThen call ask again\.$/, id);
});

test("omp 19.2.1, which has no decks, refuses a form of cards itself and reads a card beside a control as an unknown field", () => {
  for (const id of ["deck-all-yes", "deck-labels-yes", "deck-hidden-default", "deck-two-yes", "deck-nested-yes", "deck-fieldset-yes"]) {
    assert.equal(caseOf(recorded1921, id).formRequested, false, id);
    assert.match(caseOf(recorded1921, id).text, /^Error: the form has no named controls\./, id);
    assert.equal(caseOf(recorded194, id).formRequested, true, id);
  }
  for (const id of ["deck-with-input", "deck-with-required"]) {
    assert.equal(caseOf(recorded1921, id).formRequested, true, id);
    assert.equal(caseOf(recorded1921, id).text, 'Form dialog data carries unknown field "a"', id);
  }
  for (const id of ["mark-radio", "mermaid-form-valid", "label-for-detached-valid", "deck-stray-card-field"]) {
    const [old, now] = [caseOf(recorded1921, id), caseOf(recorded194, id)];
    assert.deepEqual([old.formRequested, old.isError, old.text, old.details], [now.formRequested, now.isError, now.text, now.details], id);
  }
});

test("a label wrapped around its own control and named by `for`: omp 19.4.0 keeps the field, omp 19.2.1 drops it", () => {
  const wrapped = recorded194.forms.labelForWrap;
  assert.deepEqual(parseHtmlForm(wrapped, true).fields.map((field) => [field.name, spansText(field.label)]), [["who", "Who is asking?"]]);
  assert.deepEqual(parseHtmlForm(wrapped, false).fields, []);
  assert.equal(caseOf(recorded194, "label-for-wrap-valid").formRequested, true);
  assert.equal(caseOf(recorded1921, "label-for-wrap-valid").formRequested, false);
  const beside = recorded194.forms.labelForDetached;
  for (const decks of [true, false]) assert.deepEqual(parseHtmlForm(beside, decks).fields.map((field) => [field.name, spansText(field.label)]), [["who", "Who is asking?"]]);
});

test("cancelling is recorded as omp's aborting error (the view answers it with {cancelled:true})", () => {
  const cancelled = recorded.cases.find((entry) => entry.cancel);
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.text, /cancelled/i);
});

const FORM = (body) => parseHtmlForm(`<form>${body}</form>`);

test("sections, blocks and groups: fieldsets titled by their legend, one group per type+name, text between options kept", () => {
  const form = parseHtmlForm(recorded.forms.rich);
  const [loose, ...fieldsets] = form.sections;
  assert.equal(loose.fieldset, false);
  assert.deepEqual(loose.blocks.map((block) => block.kind), ["text", "text", "list", "list", "pre", "table", "image"]);
  assert.equal(loose.blocks[0].heading, true);
  assert.deepEqual(loose.blocks[1].spans.map((span) => span.style ?? "plain"), ["plain", "strong", "plain", "em", "plain", "code", "plain"]);
  assert.equal(loose.blocks[2].ordered, false);
  assert.equal(loose.blocks[3].ordered, true);
  assert.equal(loose.blocks[4].text, "ALTER TABLE users ADD COLUMN plan text;\nUPDATE users SET plan = 'free';");
  assert.equal(loose.blocks[5].headerRows, 1);
  assert.equal(loose.blocks[5].rows.length, 3);
  assert.equal(loose.blocks[6].alt, "Diagram of the two paths");
  assert.match(loose.blocks[6].src, /^data:image\/png;base64,/);
  assert.deepEqual(fieldsets.filter((section) => section.fieldset).map((section) => spansText(section.title)), ["How should we migrate?", "Which checks should run?"]);
  assert.equal(fieldsets.at(-1).fieldset, false, "the textarea after the last fieldset sits in a loose section");
  assert.deepEqual(form.fields.map((field) => [field.name, field.kind, field.kind === "choice" ? field.multi : field.multiline]), [["path", "choice", false], ["checks", "choice", true], ["comments", "text", true]]);
  const split = FORM(`<p>Pick</p><input type="radio" name="a" value="1"> One <p>between</p><input type="radio" name="a" value="2"> Two`);
  assert.equal(split.fields.length, 1);
  assert.equal(split.fields[0].options.length, 2);
  const block = split.sections[0].blocks.find((entry) => entry.kind === "field");
  assert.equal(block.optionsEnd, 4);
});

test("Other: added to radio/checkbox groups of 2+ options unless one is already labelled Other", () => {
  const form = parseHtmlForm(recorded.forms.other);
  assert.deepEqual(form.fields.map((field) => [field.name, field.other]), [["db", true], ["langs", false], ["own", false]]);
  assert.equal(FORM(`<label><input type="checkbox" name="solo" value="x"> Only</label>`).fields[0].other, false);
  assert.equal(FORM(`<select name="s"><option>a</option><option>b</option></select>`).fields[0].other, false);
});

test("labels: wrapping label, label for, aria-label, title, then the name", () => {
  const form = FORM(`
    <label for="a">From for</label><input id="a" name="a">
    <label>Wrapped <input name="b"></label>
    <input name="c" aria-label="From aria">
    <input name="d" title="From title">
    <input name="sentry_dsn-url">`);
  assert.deepEqual(form.fields.map((field) => spansText(field.label)), ["From for", "Wrapped", "From aria", "From title", "sentry dsn url"]);
});

test("the question of a field: own label, preceding text, section title, lone option, name", () => {
  const form = parseHtmlForm(recorded.forms.req);
  const questions = fieldQuestions(form);
  assert.deepEqual(form.fields.map((field) => questions.get(field)), ["Environment", "Regions", "Contact email", "Replicas (1 to 10)", "Service slug", "Size", "Notes"]);
  const lone = FORM(`<p>Intro</p><input type="checkbox" name="agree" value="y"> I agree`);
  assert.equal(fieldQuestions(lone).get(lone.fields[0]), "Intro");
  const alone = FORM(`<label><input type="checkbox" name="agree" value="y"> I agree</label>`);
  assert.equal(fieldQuestions(alone).get(alone.fields[0]), "I agree");
});

test("controls: select defaults, hidden inputs, ignored input types, disabled options", () => {
  const form = parseHtmlForm(recorded.forms.sel);
  const [size, tags, role] = form.fields;
  assert.equal(size.select, true);
  assert.deepEqual(size.options.map((option) => option.checked), [true, false, false]);
  assert.equal(tags.multi, true);
  assert.deepEqual(tags.options.map((option) => option.checked), [false, true, false]);
  assert.equal(role.required, true);
  assert.deepEqual(role.options.map((option) => [option.checked, option.disabled]), [[true, true], [false, false], [false, false]]);
  const mixed = FORM(`<input type="hidden" name="h" value="1"><input type="submit"><input type="file" name="f"><button name="b">Go</button><input name="">`);
  assert.deepEqual(mixed.hidden, [["h", "1"]]);
  assert.deepEqual(mixed.fields.map((field) => field.name), [""]);
});

test("values: choiceValue / textValue / isArrayChoice follow omp", () => {
  const group = FORM(`<input type="checkbox" name="g" value="a"><input type="checkbox" name="g" value="b" disabled><input type="checkbox" name="g" value="c">`).fields[0];
  assert.equal(isArrayChoice(group), true);
  assert.deepEqual(choiceValue(group, new Set([0, 1, 2])), ["a", "c"]);
  assert.deepEqual(choiceValue(group, new Set(), "  free "), ["free"]);
  const radio = FORM(`<input type="radio" name="r" value="a"><input type="radio" name="r" value="b">`).fields[0];
  assert.equal(choiceValue(radio, new Set([1])), "b");
  assert.equal(choiceValue(radio, new Set([1]), "typed"), "typed");
  assert.equal(choiceValue(radio, new Set([1]), "   "), "b");
  assert.equal(choiceValue(radio, new Set()), undefined);
  const lone = FORM(`<input type="checkbox" name="one" value="yes">`).fields[0];
  assert.equal(isArrayChoice(lone), false);
  assert.equal(choiceValue(lone, new Set([0])), "yes");
  const number = FORM(`<input type="number" name="n">`).fields[0];
  assert.equal(textValue(number, " 4 "), 4);
  assert.equal(textValue(number, ""), "");
  assert.equal(textValue(number, "x"), "x");
});

test("field rules: required, range, length, email, url, pattern (anchored; an invalid pattern is ignored like omp does)", () => {
  const f = (attrs, type = "text") => FORM(`<input type="${type}" name="x" ${attrs}>`).fields[0];
  assert.equal(fieldError(f("required"), "  "), "Required");
  assert.equal(fieldError(f(""), "  "), undefined);
  assert.equal(fieldError(f("min=2 max=4", "number"), 5), "Must be at most 4");
  assert.equal(fieldError(f("min=2 max=4", "number"), "x"), "Enter a number");
  assert.equal(fieldError(f("minlength=3"), "ab"), "Needs at least 3 characters");
  assert.equal(fieldError(f("", "email"), "a@b"), undefined);
  assert.equal(fieldError(f("", "email"), "a b"), "Enter an email address");
  assert.equal(fieldError(f("", "url"), "nope"), "Enter a full URL");
  assert.equal(fieldError(f("", "url"), "https://example.com/x"), undefined);
  assert.equal(fieldError(f('pattern="[a-z]+"'), "abc"), undefined);
  assert.equal(fieldError(f('pattern="[a-z]+"'), "abc1"), "Must match [a-z]+");
  assert.equal(fieldError(f('pattern="[a-z0-9-]+"'), "My Service"), undefined, "invalid under the v flag: omp ignores it");
  assert.equal(fieldError(f('pattern="(["'), "anything"), undefined);
});

test("the HTML reader: implicit closing, void tags, entities, svg case, comments, raw script text", () => {
  const form = FORM(`<p>One<p>Two<ul><li>a<li>b</ul><table><tr><td>1<td>2<tr><td>3</table><select name="s"><option>x<option>y</select>`);
  assert.deepEqual(form.sections[0].blocks.map((block) => block.kind), ["text", "text", "list", "table", "field"]);
  assert.equal(form.sections[0].blocks[3].rows.length, 2);
  assert.deepEqual(form.fields[0].options.map((option) => option.value), ["x", "y"]);
  assert.equal(decodeEntities("a &amp; b &#x41; &#65; &eacute; &unknown; &#0;"), "a & b A A \u00e9 &unknown; \ufffd");
  const [svgBlock] = FORM(`<svg viewBox="0 0 10 10"><title>Dot</title><circle cx="5" cy="5" r="4"/><linearGradient id="g"/></svg>`).sections[0].blocks;
  assert.equal(svgBlock.kind, "svg");
  assert.equal(svgBlock.alt, "Dot");
  assert.match(svgBlock.markup, /^<svg viewBox="0 0 10 10"><title>Dot<\/title><circle cx="5" cy="5" r="4"><\/circle><linearGradient id="g"><\/linearGradient><\/svg>$/);
  const root = parseHtml(`<!-- hi --><script>if (a < b) { x = "</p>"; }</script><p>after</p>`);
  assert.equal(root.children.length, 3);
  assert.equal(outerHtml(root.children[2]), "<p>after</p>");
  const loose = FORM(`line one\nline two<br>after break`);
  assert.deepEqual(loose.sections[0].blocks[0].spans, [{ text: "line one line two\nafter break" }]);
});

test("a table of controls becomes lines of text plus labelled fields (a decision matrix)", () => {
  const form = parseHtmlForm(recorded.forms.matrix);
  assert.deepEqual(form.fields.map((field) => [field.name, field.options.map((option) => spansText(option.label))]), [["a", ["Keep", "Drop"]], ["b", ["Keep", "Drop"]]], "each control borrows its column header");
  assert.deepEqual(form.sections[0].blocks.filter((block) => block.kind === "text").map((block) => spansText(block.spans)), ["Rate each option.", "Feature A", "Feature B"]);
});

test("decks: cards in document order, a card's own side labels over the deck's, and the question each card asks", () => {
  const labelled = parseHtmlForm(recorded194.forms.deckLabels, true);
  assert.deepEqual(labelled.fields, []);
  assert.deepEqual(labelled.cards.map(({ name, yes, no }) => ({ name, yes, no })), [
    { name: "lint", yes: "Fix", no: "Ignore" },
    { name: "types", yes: "Fix now", no: "Later" },
    { name: "docs", yes: "Update docs", no: "Ignore" },
  ]);
  assert.deepEqual(labelled.cards.map(cardQuestion), ["Fix 12 lint warnings?", "Tighten the loose types in api.ts?", "Update the README?"]);
  const plain = parseHtmlForm(recorded194.forms.deck, true);
  assert.deepEqual(plain.cards.map((card) => [card.name, card.yes, card.no]), [["n_plus_one", "Yes", "No"], ["retry", "Yes", "No"], ["rename", "Yes", "No"]]);
  assert.deepEqual(plain.cards[0].blocks.map((block) => block.kind), ["text", "text"]);
  assert.deepEqual(plain.cards[2].blocks.map((block) => block.kind), ["text", "list"]);
  assert.deepEqual(parseHtmlForm(recorded194.forms.deckTwo, true).cards.map((card) => [card.name, card.yes]), [["a", "Yes"], ["b", "Go"]]);
  assert.deepEqual(parseHtmlForm(recorded194.forms.deckNested, true).cards.map((card) => card.name), ["outer", "inner"]);
});

test("decks: a card asks its first text, else a picture's alt, else its name; a diagram or code is not a question", () => {
  const pictures = parseHtmlForm(recorded194.forms.deckPictures, true).cards;
  assert.deepEqual(pictures.map(cardQuestion), ["Use this logo?", "Logo B", "Spark", "bare"]);
  assert.deepEqual(pictures.map(cardTitle), [1, -1, -1, -1]);
  const diagrams = parseHtmlForm(recorded194.forms.deckMermaid, true).cards;
  assert.deepEqual(diagrams.map(cardQuestion), ["Is this the flow you want?", "seq", "Keep it?"]);
  assert.deepEqual(diagrams[0].blocks.map((block) => block.kind), ["mermaid", "text"]);
  assert.equal(diagrams[0].blocks[0].source, "graph TD\n  A[Client] --> B[API]\n  B --> C[(DB)]");
  assert.equal(diagrams[1].blocks[0].source, "sequenceDiagram\n  A->>B: hi");
  assert.deepEqual(diagrams[2].blocks.map((block) => block.kind), ["pre", "text"], "a plain <pre> stays code");
  const fieldset = parseHtmlForm(recorded194.forms.deckFieldset, true).cards[0];
  assert.deepEqual(fieldset.blocks.map((block) => block.kind), ["text", "text"], "a fieldset in a card is plain blocks, its legend the question");
  assert.equal(cardQuestion(fieldset), "Which one?");
});

test("decks: what a deck does NOT make of other markup, as omp 19.4.0 answered it", () => {
  const inCard = parseHtmlForm(recorded194.forms.deckControlInCard, true);
  assert.deepEqual(inCard.fields, [], "a control inside a card is no field: its name is an unknown answer");
  assert.deepEqual(inCard.cards.map((card) => card.name), ["c"]);
  const stray = parseHtmlForm(recorded194.forms.strayCard, true);
  assert.deepEqual(stray.cards, [], "a <card> outside a <booldeck> is content, not a card");
  assert.deepEqual(stray.fields.map((field) => field.name), ["store"]);
  const hidden = parseHtmlForm(recorded194.forms.deckHidden, true);
  assert.deepEqual(hidden.hidden, [["run", "7"]]);
  assert.deepEqual(hidden.cards.map((card) => card.name), ["n"]);
});

test("decks off (omp 19.2 and earlier): a deck is plain content, so a form made only of cards has no controls", () => {
  for (const name of ["deck", "deckLabels", "deckPictures", "deckMermaid", "deckHidden"]) {
    const form = parseHtmlForm(recorded194.forms[name], false);
    assert.deepEqual([form.cards, form.fields], [[], []], name);
  }
  const beside = parseHtmlForm(recorded194.forms.deckControls, false);
  assert.deepEqual(beside.cards, []);
  assert.deepEqual(beside.fields.map((field) => field.name), ["why"]);
});

test("Mermaid and <mark> are display-only: a diagram keeps its source and ends a field's caption, a mark keeps its text", () => {
  for (const decks of [true, false]) {
    const form = parseHtmlForm(recorded194.forms.mermaidForm, decks);
    assert.deepEqual(form.sections.flatMap((section) => section.blocks.map((block) => block.kind)), ["text", "mermaid", "field", "text", "mermaid", "field", "text", "pre", "field"], `decks ${decks}`);
    const [first, , third] = form.sections;
    assert.equal(first.blocks[1].source, "graph LR\n  A --> B");
    assert.equal(third.blocks[1].source, "flowchart TD\n  S --> T");
    assert.equal(third.blocks[4].text, "plain code");
    const questions = fieldQuestions(form);
    assert.deepEqual(form.fields.map((field) => questions.get(field)), ["route", "why", "other why"], "the text before a diagram or code block is not the field's question");
    const marked = parseHtmlForm(recorded194.forms.mark, decks);
    assert.deepEqual(marked.sections[0].blocks[0].spans, [{ text: "Is " }, { text: "strict", style: "mark" }, { text: " mode on?" }]);
    assert.equal(spansText(marked.sections[1].title), "Mode now");
    assert.equal(fieldQuestions(marked).get(marked.fields[0]), "Mode now");
  }
});
