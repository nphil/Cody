import { isRecord } from "../type-guards";

/**
 * ACP `elicitation/create` (form mode) <-> Cody's existing question card.
 *
 * An agent that asks the person something sends a JSON-Schema form. Cody already draws an HTML `<form>` as a card
 * (`method: "form"` dialogs: `lib/ask-form*`, `AskHtmlForm`, the input dock, notification buttons), so the schema is
 * written as that HTML and the card's answer is turned back into the typed `content` the protocol wants. One card,
 * one set of rules; nothing here draws anything.
 *
 * Only what a card can answer faithfully is accepted: strings (plain, `enum`/`oneOf`, with length, pattern and the
 * `email`/`uri`/`date` formats), numbers and integers (with bounds), booleans and string multi-selects. A schema with
 * anything else, or with no field at all, is not rendered: `elicitationCard` returns null and the caller declines the
 * request, because a card that left a property out would send an answer the agent never asked for.
 */

type Json = Record<string, unknown>;

/** One field of the schema, normalised. */
interface Prop {
  key: string;
  title: string;
  description: string;
  required: boolean;
  kind: "string" | "number" | "integer" | "boolean" | "select" | "multi";
  schema: Json;
  options: { value: string; label: string }[];
}

export interface ElicitationCard {
  /** The `<form>` HTML for an `extension_ui_request` `form` dialog. */
  html: string;
  /** What the card's data means: lets `elicitationContent` turn an answer back into typed values. */
  props: readonly Prop[];
}

const escape = (value: string): string => value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] as string);

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** `enum` (plain strings) or `oneOf`/`anyOf` (`{const, title}`) as option rows; null when the list is unreadable. */
function optionList(source: unknown, titled: unknown): { value: string; label: string }[] | null {
  if (Array.isArray(titled)) {
    const rows = titled.flatMap((entry) => (isRecord(entry) && typeof entry.const === "string" ? [{ value: entry.const, label: text(entry.title) || entry.const }] : []));
    return rows.length === titled.length && rows.length > 0 ? rows : null;
  }
  if (Array.isArray(source)) {
    const rows = source.flatMap((entry) => (typeof entry === "string" ? [{ value: entry, label: entry }] : []));
    return rows.length === source.length && rows.length > 0 ? rows : null;
  }
  return null;
}

function readProp(key: string, raw: unknown, required: boolean): Prop | null {
  if (!isRecord(raw)) return null;
  const base = { key, title: text(raw.title) || key, description: text(raw.description), required, schema: raw };
  switch (raw.type) {
    case "string": {
      const options = optionList(raw.enum, raw.oneOf);
      if (raw.enum !== undefined || raw.oneOf !== undefined) return options ? { ...base, kind: "select", options } : null;
      return { ...base, kind: "string", options: [] };
    }
    case "number":
    case "integer":
      return { ...base, kind: raw.type, options: [] };
    case "boolean":
      return { ...base, kind: "boolean", options: [] };
    case "array": {
      const items = isRecord(raw.items) ? raw.items : null;
      const options = items ? optionList(items.enum, items.anyOf) : null;
      return options ? { ...base, kind: "multi", options } : null;
    }
    default:
      return null;
  }
}

/** The ordered fields of a schema, or null when it has none or one that cannot be answered. */
function readProps(schema: unknown): Prop[] | null {
  if (!isRecord(schema) || !isRecord(schema.properties)) return null;
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((entry): entry is string => typeof entry === "string") : []);
  const props: Prop[] = [];
  for (const [key, raw] of Object.entries(schema.properties)) {
    const prop = readProp(key, raw, required.has(key));
    if (!prop) return null;
    props.push(prop);
  }
  return props.length > 0 ? props : null;
}

/** An attribute, or nothing when the value is absent. */
const attr = (name: string, value: string | number | undefined): string => (value === undefined || value === "" ? "" : ` ${name}="${escape(String(value))}"`);

const INPUT_TYPE: Record<string, string> = { email: "email", uri: "url", date: "date" };

function control(prop: Prop, id: string): string {
  const { schema } = prop;
  const required = prop.required ? " required" : "";
  const name = attr("name", prop.key);
  switch (prop.kind) {
    case "boolean":
      return `<label><input type="checkbox"${name} value="true"${schema.default === true ? " checked" : ""}> ${escape(prop.title)}</label>`;
    case "select": {
      const chosen = typeof schema.default === "string" ? schema.default : undefined;
      const rows = prop.options.map((option) => `<option value="${escape(option.value)}"${option.value === chosen ? " selected" : ""}>${escape(option.label)}</option>`);
      return `<select id="${id}"${name}${required}>${rows.join("")}</select>`;
    }
    case "multi": {
      const chosen = new Set(Array.isArray(schema.default) ? schema.default.filter((entry): entry is string => typeof entry === "string") : []);
      const rows = prop.options.map((option) => `<option value="${escape(option.value)}"${chosen.has(option.value) ? " selected" : ""}>${escape(option.label)}</option>`);
      return `<select id="${id}" multiple${name}${required}>${rows.join("")}</select>`;
    }
    case "number":
    case "integer": {
      const step = prop.kind === "integer" ? ' step="1"' : ' step="any"';
      return `<input id="${id}" type="number"${name}${required}${step}${attr("min", num(schema.minimum))}${attr("max", num(schema.maximum))}${attr("value", num(schema.default))}>`;
    }
    case "string": {
      const format = typeof schema.format === "string" ? INPUT_TYPE[schema.format] : undefined;
      return `<input id="${id}" type="${format ?? "text"}"${name}${required}${attr("minlength", num(schema.minLength))}${attr("maxlength", num(schema.maxLength))}${attr("pattern", text(schema.pattern))}${attr("value", text(schema.default))}>`;
    }
  }
}

/** The card for one `elicitation/create` form request, or null when it cannot be shown faithfully. */
export function elicitationCard(message: string, requestedSchema: unknown): ElicitationCard | null {
  const props = readProps(requestedSchema);
  if (!props) return null;
  const heading = isRecord(requestedSchema) ? text(requestedSchema.title) : "";
  const intro = isRecord(requestedSchema) ? text(requestedSchema.description) : "";
  const parts: string[] = [];
  if (heading) parts.push(`<h3>${escape(heading)}</h3>`);
  if (message.trim()) parts.push(`<p>${escape(message.trim())}</p>`);
  if (intro) parts.push(`<p>${escape(intro)}</p>`);
  props.forEach((prop, index) => {
    const id = `elicit-${index}`;
    const limits = prop.kind === "multi"
      ? [num(prop.schema.minItems) !== undefined ? `at least ${num(prop.schema.minItems)}` : "", num(prop.schema.maxItems) !== undefined ? `at most ${num(prop.schema.maxItems)}` : ""].filter(Boolean).join(", ")
      : "";
    const note = [prop.description, limits ? `Choose ${limits}.` : ""].filter(Boolean).join(" ");
    // A boolean is one checkbox that carries its own label; every other control gets the title as its label.
    const label = prop.kind === "boolean" ? "" : `<label for="${id}">${escape(prop.title)}</label>`;
    parts.push(`<fieldset>${label}${note ? `<p>${escape(note)}</p>` : ""}${control(prop, id)}</fieldset>`);
  });
  return { html: `<form>${parts.join("")}</form>`, props };
}

/** The card's answer (`data` by field name) as the typed `content` an accepted elicitation carries. */
export function elicitationContent(card: ElicitationCard, data: unknown): Record<string, string | number | boolean | string[]> {
  const given = isRecord(data) ? data : {};
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const prop of card.props) {
    const value = given[prop.key];
    switch (prop.kind) {
      case "boolean":
        content[prop.key] = value === true || value === "true";
        break;
      case "multi": {
        const chosen = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && prop.options.some((option) => option.value === entry)) : [];
        if (chosen.length > 0 || prop.required) content[prop.key] = chosen;
        break;
      }
      case "select":
        if (typeof value === "string" && prop.options.some((option) => option.value === value)) content[prop.key] = value;
        break;
      case "number":
      case "integer": {
        const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
        if (Number.isFinite(number)) content[prop.key] = prop.kind === "integer" ? Math.trunc(number) : number;
        break;
      }
      case "string":
        if (typeof value === "string" && value !== "") content[prop.key] = value;
        break;
    }
  }
  return content;
}
