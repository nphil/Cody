import {
  type FieldProblem,
  type HtmlFormData,
  type HtmlFormValue,
  cardQuestion,
  choiceValue,
  fieldProblem,
  fieldQuestions,
  formDataError,
  parseHtmlForm,
  textValue,
} from "./ask-form";
import { type ChoiceField, type FormField, type FormSpan, type HtmlForm, spansText } from "./ask-form-parse";
import { resolveLocalFileHref } from "./file-links";
import { encodeFilePathForApi } from "./file-paths";

/**
 * What the browser's view of omp 19.1's `ask` form keeps between renders, and the data it sends back. Pure: the
 * React view (components/AskHtmlForm.tsx) only draws these, so the rules are tested without a browser. omp 19.4's
 * `<booldeck>` cards keep their verdicts in the same list, right after the fields.
 */

/** A radio / checkbox group or select: the ticked option indices, plus the "Other" answer typed behind it. */
export interface ChoiceDraft {
  kind: "choice";
  checked: readonly number[];
  other: string;
}

export interface TextDraft {
  kind: "text";
  text: string;
}

/** How a `<booldeck>` card was decided: its yes side, its no side, or skipped. */
export type CardVerdict = "yes" | "no" | "skip";

/** One card's verdict so far, null while nobody has decided it. */
export interface CardDraft {
  kind: "card";
  verdict: CardVerdict | null;
}

export type FieldDraft = ChoiceDraft | TextDraft | CardDraft;

/** The one form omp is asking about, parsed once: the dock header and the view both read it. `decks`: the engine reads `<booldeck>` (omp 19.4+). */
let lastParsed: { html: string; decks: boolean; form: HtmlForm } | undefined;
export function parseFormCached(html: string, decks: boolean): HtmlForm {
  if (lastParsed?.html !== html || lastParsed.decks !== decks) lastParsed = { html, decks, form: parseHtmlForm(html, decks) };
  return lastParsed.form;
}

/**
 * A form as a notification reads it. The server does not know which omp is running, so it reads `<booldeck>` as omp 19.4
 * does: a notification never answers a deck (`simpleChoice` is null) and names it by its first card (`formHeadline`).
 */
export const parseNoticeForm = (html: string): HtmlForm => parseFormCached(html, true);

/** Where every field starts: the options and text the form's HTML preselected (disabled options never count). Every card starts undecided. */
export function initialDrafts(form: HtmlForm): FieldDraft[] {
  const fields = form.fields.map((field): FieldDraft => {
    if (field.kind === "text") return { kind: "text", text: field.value };
    const preselected = field.options.flatMap((option, index) => (option.checked && !option.disabled ? [index] : []));
    return { kind: "choice", checked: field.multi ? preselected : preselected.slice(0, 1), other: "" };
  });
  return [...fields, ...form.cards.map((): FieldDraft => ({ kind: "card", verdict: null }))];
}

/** A tap on option `index`: a radio / select takes it (and drops the typed Other answer), a checkbox flips it. */
export function pickOption(field: ChoiceField, draft: ChoiceDraft, index: number): ChoiceDraft {
  if (field.options[index]?.disabled !== false) return draft;
  if (!field.multi) return { ...draft, checked: [index], other: "" };
  const checked = draft.checked.includes(index) ? draft.checked.filter((entry) => entry !== index) : [...draft.checked, index].sort((a, b) => a - b);
  return { ...draft, checked };
}

/** Typing an Other answer: a radio's pick gives way to it (a blank answer leaves the pick alone); a checkbox group keeps both. */
export function typeOther(field: ChoiceField, draft: ChoiceDraft, other: string): ChoiceDraft {
  return { ...draft, other, checked: !field.multi && other.trim() !== "" ? [] : draft.checked };
}

/** What `draft` contributes to the answer, exactly as omp builds it from the same choices. */
export function draftValue(field: FormField, draft: FieldDraft | undefined): HtmlFormValue | undefined {
  if (!draft) return undefined;
  if (field.kind === "text") return draft.kind === "text" ? textValue(field, draft.text) : undefined;
  return draft.kind === "choice" ? choiceValue(field, new Set(draft.checked), draft.other) : undefined;
}

const isBlank = (value: HtmlFormValue) => value === "" || (Array.isArray(value) && value.length === 0);

/**
 * The `data` of the reply: one entry per named field, then one per card swiped yes (`true`) or no (`false`). A choice
 * nobody made and a skipped card are left out (omp reads that as nothing ticked / skipped); hidden inputs are left
 * to omp, which fills them in itself.
 */
export function buildFormData(form: HtmlForm, drafts: readonly FieldDraft[]): HtmlFormData {
  const data: HtmlFormData = Object.create(null);
  form.fields.forEach((field, index) => {
    if (!field.name) return;
    const value = draftValue(field, drafts[index]);
    if (value === undefined) return;
    // Two controls under one name: a later empty one must not wipe an earlier answer.
    if (Object.hasOwn(data, field.name) && isBlank(value)) return;
    data[field.name] = value;
  });
  form.cards.forEach((card, index) => {
    const verdict = cardVerdict(form, drafts, index);
    if (card.name && (verdict === "yes" || verdict === "no")) data[card.name] = verdict === "yes";
  });
  return data;
}

/** The verdict of card `index`, null while it is undecided. */
export function cardVerdict(form: HtmlForm, drafts: readonly FieldDraft[], index: number): CardVerdict | null {
  const draft = drafts[form.fields.length + index];
  return draft?.kind === "card" ? draft.verdict : null;
}

/** The card the deck shows: the first one nobody has decided; `form.cards.length` once every card has a verdict. */
export function deckPosition(form: HtmlForm, drafts: readonly FieldDraft[]): number {
  const open = form.cards.findIndex((_, index) => cardVerdict(form, drafts, index) === null);
  return open < 0 ? form.cards.length : open;
}

/** How many cards still wait for a verdict; omp's deck only submits once this is 0. */
export function undecidedCards(form: HtmlForm, drafts: readonly FieldDraft[]): number {
  return form.cards.filter((_, index) => cardVerdict(form, drafts, index) === null).length;
}

/** What a deck can be told to do: decide the card shown, or take back the latest verdict. */
export type DeckAction = CardVerdict | "undo";

/** The drafts after `action`: yes / no / skip decide the card shown (nothing once every card is decided), undo clears the latest verdict (nothing before the first card). */
export function applyDeckAction(form: HtmlForm, drafts: FieldDraft[], action: DeckAction): FieldDraft[] {
  const shown = deckPosition(form, drafts);
  const target = action === "undo" ? shown - 1 : shown;
  if (target < 0 || target >= form.cards.length) return drafts;
  const verdict = action === "undo" ? null : action;
  return drafts.map((draft, at): FieldDraft => (at === form.fields.length + target ? { kind: "card", verdict } : draft));
}

/** The keys a focused deck answers to, as in omp's own deck: right / y = yes, left / n = no, up / s = skip, down / backspace / u = undo. */
const DECK_KEYS: Record<string, DeckAction> = {
  ArrowRight: "yes",
  y: "yes",
  ArrowLeft: "no",
  n: "no",
  ArrowUp: "skip",
  s: "skip",
  ArrowDown: "undo",
  Backspace: "undo",
  u: "undo",
};

/** What a pressed key does to a deck (`KeyboardEvent.key`, letters in either case), or null for a key the deck leaves alone. */
export function deckKeyAction(key: string): DeckAction | null {
  const name = key.length === 1 ? key.toLowerCase() : key;
  return Object.hasOwn(DECK_KEYS, name) ? DECK_KEYS[name] : null;
}

/** The problem of every field (undefined = fine; a field with no name is never sent, so never wrong). */
export function fieldProblems(form: HtmlForm, drafts: readonly FieldDraft[]): (FieldProblem | undefined)[] {
  return form.fields.map((field, index) => (field.name ? fieldProblem(field, draftValue(field, drafts[index])) : undefined));
}

/** Whether omp would take what the view would send now, and if not why (omp's own words). `enforceRules`: the engine refuses a broken field rule (omp 19.1 and earlier). */
export function submitError(form: HtmlForm, drafts: readonly FieldDraft[], enforceRules = true): string | undefined {
  return formDataError(form, buildFormData(form, drafts), enforceRules);
}

const clip = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1).trimEnd()}\u2026` : text);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * One line for the dock header: the form's own heading, else its first fieldset title or first paragraph, else the
 * question of its first field, else the question of its first card. The dock clamps it to two lines.
 */
export function formHeadline(form: HtmlForm): string {
  const blocks = form.sections.flatMap((section) => section.blocks);
  const heading = blocks.find((block) => block.kind === "text" && block.heading && spansText(block.spans).trim() !== "");
  if (heading?.kind === "text") return clip(oneLine(spansText(heading.spans)), 200);
  const titled = form.sections.find((section) => section.fieldset && spansText(section.title).trim() !== "");
  if (titled) return clip(oneLine(spansText(titled.title)), 200);
  const text = blocks.find((block) => block.kind === "text" && spansText(block.spans).trim() !== "");
  if (text?.kind === "text") return clip(oneLine(spansText(text.spans)), 200);
  const first = form.fields.find((field) => field.name);
  if (first) return clip(fieldQuestions(form).get(first) ?? first.name, 200);
  const card = form.cards[0];
  return card ? clip(cardQuestion(card), 200) : "";
}

/** One question with a handful of option buttons, the only shape a notification can answer without opening the chat. */
export interface SimpleChoice {
  name: string;
  question: string;
  options: { value: string; label: string }[];
}

/**
 * The form's only field when it is a single-pick choice (a radio group or a select) and nothing else on the form
 * takes an answer (a deck's cards do), else null. Each listed option is checked against the same rules omp applies,
 * so a button offered here is always an answer omp accepts.
 */
export function simpleChoice(form: HtmlForm): SimpleChoice | null {
  const named = form.fields.filter((field) => field.name);
  const [field] = named;
  if (named.length !== 1 || form.fields.length !== 1 || form.cards.length > 0 || field?.kind !== "choice" || field.multi) return null;
  const options = field.options.flatMap((option) => {
    if (option.disabled) return [];
    return formDataError(form, { [field.name]: option.value }) === undefined ? [{ value: option.value, label: oneLine(spansText(option.label)) || option.value }] : [];
  });
  if (options.length < 2) return null;
  return { name: field.name, question: oneLine(fieldQuestions(form).get(field) ?? field.name), options };
}

/**
 * The URL the browser loads for an `<img src>` of the form: http(s) and `data:image/...` as written, a `file:` URL or
 * absolute path through Cody's file route (it serves the machine omp runs on). Anything else (scripts, blobs, a
 * relative path with no folder to resolve against) is not shown.
 */
export function formImageUrl(src: string): string | null {
  const text = src.trim();
  if (/^https?:\/\//i.test(text) || /^data:image\//i.test(text)) return text;
  const path = resolveLocalFileHref(text);
  return path ? `/api/files/${encodeFilePathForApi(path)}?type=read` : null;
}

/** A `data:` URL for an inline `<svg>`: as an image it cannot run scripts or load anything, and it keeps working in the lightbox. */
export function svgDataUrl(markup: string): string {
  let svg = markup.trim();
  if (!/^<svg[^>]*\sxmlns\s*=/i.test(svg)) svg = svg.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  if (/xlink:/i.test(svg) && !/xmlns:xlink\s*=/i.test(svg)) svg = svg.replace(/^<svg/i, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** The text of a run of spans on one line. */
export function plainText(spans: readonly FormSpan[]): string {
  return oneLine(spansText(spans));
}

/** What was typed into forms still open: the dock unmounts the view while it is minimised, and the answers must survive that. `decks` marks which reading of the form (see `parseFormCached`) the drafts belong to. */
const remembered = new Map<string, { html: string; decks: boolean; drafts: FieldDraft[] }>();
const REMEMBERED_LIMIT = 12;

export function rememberDrafts(id: string, html: string, drafts: FieldDraft[], decks = false): void {
  remembered.delete(id);
  remembered.set(id, { html, decks, drafts });
  for (const key of remembered.keys()) {
    if (remembered.size <= REMEMBERED_LIMIT) break;
    remembered.delete(key);
  }
}

/** The drafts kept for this exact form (same request id, HTML and reading), if any. */
export function recalledDrafts(id: string, html: string, decks = false): FieldDraft[] | undefined {
  const entry = remembered.get(id);
  return entry?.html === html && entry.decks === decks ? entry.drafts : undefined;
}

export function forgetDrafts(id: string): void {
  remembered.delete(id);
}
