import { createHash } from "node:crypto";
import * as path from "path";
import { isAskDoneRow, isAskMultiStep, isAskOtherRow, isToolApprovalTitle } from "../ask-walk";
import { formHeadline, parseNoticeForm, simpleChoice } from "../ask-form-view";
import { readPermissionOptions, describeToolCall } from "../permission-request";
import { providerBrand } from "../provider-brand";
import { replyAsksUser } from "../reply-question";
import { asString, isRecord } from "../type-guards";
import type { NotificationEventId } from "./catalog";

/**
 * Everything about HOW a notification reads and what its buttons can answer —
 * pure functions over the frames a session emits, so the rules are pinned by
 * tests rather than by what a phone happened to show.
 *
 * The server has no locale (the browser's language never reaches it), so all
 * copy here is English, exactly like the Settings page.
 */

/** The start of every title: what kind of notification this is. */
export const EVENT_TITLES: Record<NotificationEventId, string> = {
  approval: "Approval needed",
  question: "Question",
  waiting: "Waiting for your reply",
  agentNote: "Message",
  finished: "Reply finished",
  subagent: "Subagent finished",
  scheduled: "Scheduled message",
  error: "Error",
  fallback: "Model fallback",
  quotaLow: "Quota running low",
  quotaOut: "Quota used up",
  accountSignedOut: "Signed out",
  engineDbDamaged: "Engine database",
  memoryHigh: "Memory high",
  serverBusy: "Server busy",
  workerDiskLow: "Worker disk",
};

/** ntfy turns a tag that is an emoji short code into that emoji in front of the title. */
export const EVENT_TAGS: Record<NotificationEventId, string> = {
  approval: "lock",
  question: "question",
  waiting: "speech_balloon",
  agentNote: "bell",
  finished: "white_check_mark",
  subagent: "robot",
  scheduled: "alarm_clock",
  error: "x",
  fallback: "twisted_rightwards_arrows",
  quotaLow: "warning",
  quotaOut: "no_entry",
  accountSignedOut: "key",
  engineDbDamaged: "floppy_disk",
  memoryHigh: "chart_with_upwards_trend",
  serverBusy: "hourglass_flowing_sand",
  workerDiskLow: "floppy_disk",
};

export const TITLE_MAX_CHARS = 120;
export const BODY_MAX_CHARS = 1500;
/** ntfy treats a message past 4096 bytes as an attachment, so the body stays well inside it however wide its characters are. */
export const BODY_MAX_BYTES = 3500;
export const EXCERPT_MAX_CHARS = 300;
export const BUTTON_LABEL_MAX_CHARS = 24;
/** ntfy shows at most three action buttons. */
export const MAX_ANSWER_BUTTONS = 3;
const TAG_MAX_CHARS = 32;

/** One line, single spaces. */
export function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** At most `max` characters (not UTF-16 units), ending in an ellipsis when cut. */
export function clipChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join("").trimEnd()}…`;
}

/** At most `max` UTF-8 bytes, never splitting a character. */
export function clipBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let end = max;
  // A continuation byte (10xxxxxx) belongs to a character that starts earlier.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.toString("utf8", 0, end);
}

/** The notification title: `<kind> · <chat title>`. */
export function buildTitle(event: NotificationEventId, subject: string): string {
  return clipChars(singleLine(`${EVENT_TITLES[event]} · ${subject}`), TITLE_MAX_CHARS);
}

/** A notification body: trimmed, newlines kept, inside both caps. */
export function buildBody(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return clipBytes(clipChars(normalized, BODY_MAX_CHARS), BODY_MAX_BYTES);
}

/** The first few hundred characters of a reply, on one line of text per paragraph. */
export function replyExcerpt(text: string): string {
  return clipChars(text.replace(/\r\n?/g, "\n").replace(/\n{2,}/g, "\n").trim(), EXCERPT_MAX_CHARS);
}

/**
 * What a "waiting for your reply" notification quotes. The question is usually
 * the END of a long reply, so the last line that asks something is shown
 * (marked with an ellipsis when it is not the start of the reply); a reply
 * whose question cannot be pinned to a line is quoted from its start.
 */
export function questionExcerpt(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (replyAsksUser(lines[index]!)) {
      const asked = clipChars(lines[index]!, EXCERPT_MAX_CHARS);
      return index === 0 ? asked : `… ${asked}`;
    }
  }
  return replyExcerpt(text);
}

/** The project name tag: the working directory's own name, made safe for a tag. */
export function projectTag(cwd: string | undefined): string | null {
  if (!cwd) return null;
  const name = singleLine(path.basename(cwd)).replace(/[^\w .-]/g, "-").slice(0, TAG_MAX_CHARS).trim();
  return name === "" ? null : name;
}

/** A provider as the owner knows it ("Claude", "Codex"), or a tidy version of its engine id ("my-custom_provider" -> "My Custom Provider"). */
export function providerDisplayName(provider: string): string {
  const tidy = provider
    .split(/[-_]/g)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
  return providerBrand(provider)?.name ?? (tidy || provider);
}

/** ntfy's sequence id for a pending request: charset-safe and short, and stable across the notification's life. */
export function sequenceIdFor(sessionId: string, requestKey: string): string {
  return `cody-${createHash("sha256").update(`${sessionId}\0${requestKey}`).digest("hex").slice(0, 24)}`;
}

/** A short digest of a value's JSON, used to bind a button to the exact request it was made for. */
export function digestOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value) ?? "null").digest("hex").slice(0, 16);
}

/** What one button answers with: `answer` is merged into the command the browser would have sent. */
export interface AnswerChoice {
  label: string;
  answer: Record<string, unknown>;
}

/** The buttons offered for one pending request. */
export interface AnswerOffer {
  /** `ui` answers an omp dialog (`extension_ui_response`); `permission` an ACP approval (`respond_permission`). */
  kind: "ui" | "permission";
  requestId: string;
  /** Binds the buttons to this request's content (see uiRequestDigest / permissionDigest). */
  digest: string;
  /** The request's own deadline, when it has one; a button never outlives it. */
  expiresAt?: number;
  choices: AnswerChoice[];
}

/** A tool approval as omp asks it over RPC, reduced to what a notification may do with it. */
export interface ToolApprovalSelect {
  /** The tool's name, from the first line of the title. */
  tool: string;
  /** The rest of the title: where the tool came from, why, and what it will do. */
  details: string;
  /** The one option that approves exactly this call: "Approve", or "Approve Once" when omp also offers grants. */
  once: string;
  deny: string;
  /** omp also offers a session-wide or remembered approval; those are only ever answered in the chat itself. */
  broader: boolean;
}

/** The tool name (the first line after "Allow tool:") and the lines under it of an approval title. */
function approvalTitleParts(title: string): { tool: string; details: string } {
  const [first = "", ...rest] = title.split("\n");
  return { tool: first.replace(/^allow tool\s*:\s*/i, "").trim(), details: rest.join("\n").trim() };
}

/**
 * Reads omp's tool-approval `select` (title "Allow tool: <name>\n<details>").
 * Its options are, in order: grants for this session, grants across sessions,
 * "Approve" (named "Approve Once" as soon as any grant is offered), "Approve
 * <subject> for this session", "Deny". Only the single-call approval and "Deny"
 * are ever picked out; anything broader is left for the person in the chat.
 *
 * Null when the dialog is not recognisably that shape. A caller must then offer
 * no buttons and accept no token answer: not knowing which option is the narrow
 * one is never a reason to guess.
 */
export function toolApprovalSelect(event: Record<string, unknown>): ToolApprovalSelect | null {
  if (event.method !== "select" || !isToolApprovalTitle(event.title)) return null;
  if (!Array.isArray(event.options)) return null;
  const options = strings(event.options);
  if (options.length !== event.options.length) return null;
  const once = options.includes("Approve Once") ? "Approve Once" : "Approve";
  // A label that appears twice cannot say which of its rows a reply meant.
  const only = (label: string) => options.filter((option) => option === label).length === 1;
  if (!only(once) || !only("Deny")) return null;
  // Without "Approve Once" omp offers no grant, so the only other row it may add is "Approve <subject> for this
  // session". Any other row means this is not the list described above, and "Approve" may then be a grant.
  if (once === "Approve" && options.some((option) => option !== "Approve" && option !== "Deny" && !/^approve .+ for this session$/i.test(option))) return null;
  return {
    ...approvalTitleParts(event.title),
    once,
    deny: "Deny",
    broader: options.some((option) => option !== once && option !== "Deny"),
  };
}

/**
 * An engine `select` that offers to switch a protection off for good. omp 19.8.12 asks "Dangerously enable in-band
 * text tool calls?" with "Dangerously enable for this model (saved)", which then holds in every later session
 * (lib/fixtures/omp-19.8.12-text-tools-consent.json). A notification can grant something once and nothing broader,
 * so such a dialog gets no buttons and no token answers it: the person reads it in the chat.
 */
export function isLastingGrantSelect(event: Record<string, unknown>): boolean {
  return event.method === "select" && [event.title, ...strings(event.options)].some((text) => typeof text === "string" && /^\s*dangerously\b/i.test(text));
}

/**
 * The reply Cody's "Extension Tool Requests: Auto approve" setting sends for a tool approval, or null when the
 * request must stay with the person. It allows THIS call once and nothing broader: the `select` form (what omp
 * 18.8.3 and 18.19.0 really send) answers the single-call option picked out by {@link toolApprovalSelect}, and a
 * list that is not recognisably omp's answers nothing; the legacy `confirm` form answers `confirmed: true`.
 *
 * Two prompts are never auto-approved, whatever the setting: omp says "no setting or yolo mode may bypass" a
 * provider safety check, and a restricted folder "asks in every approval mode". Both name themselves in the title.
 */
export function autoApprovalReply(event: Record<string, unknown>): { confirmed: true } | { value: string } | null {
  if (!isToolApprovalTitle(event.title)) return null;
  if (/^(Provider safety checks:|Reason: Restricted folder:)/m.test(event.title)) return null;
  if (event.method === "confirm") return { confirmed: true };
  const approval = toolApprovalSelect(event);
  return approval ? { value: approval.once } : null;
}

/** The string entries of an array field; anything else reads as no options. */
export function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** One question of an omp `ask` dialog, as far as an answer needs it. */
export interface AskQuestionView {
  id: string;
  question: string;
  header: string | null;
  multi: boolean;
  options: string[];
}

export function askQuestions(event: Record<string, unknown>): AskQuestionView[] {
  if (!Array.isArray(event.questions)) return [];
  return event.questions.flatMap((entry): AskQuestionView[] => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.question !== "string") return [];
    const options = Array.isArray(entry.options)
      ? entry.options.flatMap((option) => (isRecord(option) && typeof option.label === "string" ? [option.label] : []))
      : [];
    return [{ id: entry.id, question: entry.question, header: asString(entry.header) ?? null, multi: entry.multi === true, options }];
  });
}

/**
 * A digest of what an omp dialog says and offers. Both ends compute it — the
 * observer from the frame it saw, the answer route from the request still
 * pending — so a button made for one dialog cannot answer a different one that
 * happens to reuse its id.
 */
export function uiRequestDigest(event: Record<string, unknown>): string {
  return digestOf({
    method: asString(event.method) ?? null,
    title: asString(event.title) ?? null,
    message: asString(event.message) ?? null,
    html: asString(event.html) ?? null,
    options: strings(event.options),
    questions: askQuestions(event).map((q) => ({ id: q.id, question: q.question, multi: q.multi, options: q.options })),
  });
}

/** The same, for an ACP approval: the tool call and which options exist. */
export function permissionDigest(toolCall: unknown, options: unknown): string {
  return digestOf({ toolCall: toolCall ?? null, options: readPermissionOptions(options).map((o) => [o.optionId, o.kind]) });
}

function buttonLabel(text: string): string {
  return clipChars(singleLine(text), BUTTON_LABEL_MAX_CHARS);
}

/** One button per option, or none when any option could not be labelled. */
function choicesFromLabels(labels: string[], answer: (label: string) => Record<string, unknown>): AnswerChoice[] {
  if (labels.length === 0 || labels.length > MAX_ANSWER_BUTTONS) return [];
  const shown = labels.map(buttonLabel);
  if (shown.some((label) => label === "")) return [];
  return labels.map((label, index) => ({ label: shown[index]!, answer: answer(label) }));
}

/**
 * The buttons an omp dialog can honestly be answered with:
 *  - confirm: two. "Allow"/"Deny" for a tool approval, otherwise "Yes"/"No".
 *  - select: one per option, when there are at most three — except that a tool
 *    approval gets exactly "Allow once" and "Deny" (never a session-wide or
 *    remembered approval), and the "Other (type your own)" row of omp's
 *    field-by-field `ask` is no button. A multi-choice field of that walk gets
 *    none: a tap would tick the box, not answer. Neither does a dialog that
 *    offers a lasting grant ({@link isLastingGrantSelect}).
 *  - ask: one per option, when it is a single question that takes one answer
 *    and has at most three options.
 * Anything else (typed input, an editor, a link, a form, a long list) needs the
 * chat itself, and gets none.
 */
export function answerOfferForUiRequest(event: Record<string, unknown>): AnswerOffer | null {
  const requestId = asString(event.id);
  if (!requestId) return null;
  const expiresAt = typeof event.expiresAt === "number" ? event.expiresAt : undefined;
  let choices: AnswerChoice[] = [];
  if (event.method === "confirm") {
    const [yes, no] = isToolApprovalTitle(event.title) ? (["Allow", "Deny"] as const) : (["Yes", "No"] as const);
    choices = [
      { label: yes, answer: { confirmed: true } },
      { label: no, answer: { confirmed: false } },
    ];
  } else if (event.method === "select") {
    const options = strings(event.options);
    // A list with an entry that is not text is one this code does not understand: no buttons, not a subset.
    if (Array.isArray(event.options) && options.length === event.options.length) {
      if (isToolApprovalTitle(event.title)) {
        // The list can carry "Approve <tool> for this session" and remembered grants. A button is one tap on a
        // lock screen, so it only ever allows THIS call or denies it, whatever else the dialog offers.
        const approval = toolApprovalSelect(event);
        if (approval) {
          choices = [
            { label: "Allow once", answer: { value: approval.once } },
            { label: "Deny", answer: { value: approval.deny } },
          ];
        }
      } else if (!isLastingGrantSelect(event) && !isAskMultiStep({ title: event.title, options, selectionMarker: event.selectionMarker })) {
        choices = choicesFromLabels(options.filter((option) => !isAskOtherRow(option)), (value) => ({ value }));
      }
    }
  } else if (event.method === "ask") {
    const questions = askQuestions(event);
    const raw = Array.isArray(event.questions) && event.questions.length === 1 ? event.questions[0] : null;
    const only = questions.length === 1 ? questions[0]! : null;
    // Every option must be readable, or the buttons would be a subset of what was asked.
    const readable = only !== null && isRecord(raw) && Array.isArray(raw.options) && raw.options.length === only.options.length;
    if (only && readable && !only.multi) {
      choices = choicesFromLabels(only.options, (label) => ({ answers: [{ id: only.id, selectedOptions: [label] }] }));
    }
  } else if (event.method === "form") {
    // omp 19.1 sends ONE form per `ask`. A notification can only answer a lone single-pick question; any other shape
    // (several fields, ticking, typing, a required text) is a job for the chat, so it gets no buttons.
    const html = asString(event.html);
    const only = html ? simpleChoice(parseNoticeForm(html)) : null;
    const shown = only ? only.options.map((option) => buttonLabel(option.label)) : [];
    if (only && only.options.length <= MAX_ANSWER_BUTTONS && shown.every((label) => label !== "")) {
      choices = only.options.map((option, index) => ({ label: shown[index]!, answer: { data: { [only.name]: option.value } } }));
    }
  }
  if (choices.length === 0) return null;
  return { kind: "ui", requestId, digest: uiRequestDigest(event), ...(expiresAt === undefined ? {} : { expiresAt }), choices };
}

/**
 * The buttons an ACP approval gets: the agent's FIRST "allow once" and FIRST
 * "reject once", under the agent's own names. Never a button for an
 * "always" option — a lasting grant (or a lasting refusal) must not be one tap
 * on a lock screen.
 */
export function answerOfferForPermission(event: Record<string, unknown>): AnswerOffer | null {
  const requestId = asString(event.requestId);
  if (!requestId) return null;
  const options = readPermissionOptions(event.options);
  const picked = [options.find((o) => o.kind === "allow_once"), options.find((o) => o.kind === "reject_once")];
  const choices = picked.flatMap((option): AnswerChoice[] => {
    if (!option) return [];
    const label = buttonLabel(option.name);
    return label === "" ? [] : [{ label, answer: { optionId: option.optionId } }];
  });
  if (choices.length === 0) return null;
  return { kind: "permission", requestId, digest: permissionDigest(event.toolCall, event.options), choices };
}

/** What a notification for an omp dialog says: which kind it is, and its text. */
export interface UiRequestSummary {
  event: "approval" | "question";
  body: string;
}

function optionList(options: string[]): string {
  return options.map((option, index) => `${index + 1}. ${singleLine(option)}`).join("\n");
}

/** The kind and text of a notification for one omp dialog; null for a method that is not a question. */
export function summarizeUiRequest(event: Record<string, unknown>): UiRequestSummary | null {
  const title = asString(event.title)?.trim() ?? "";
  const message = asString(event.message)?.trim() ?? "";
  switch (event.method) {
    case "confirm": {
      if (isToolApprovalTitle(title)) {
        const tool = title.replace(/^allow tool\s*:\s*/i, "").trim();
        return { event: "approval", body: [tool ? `Tool: ${tool}` : "A tool wants to run.", message].filter(Boolean).join("\n") };
      }
      return { event: "question", body: [title, message].filter(Boolean).join("\n") || "The agent asked you to confirm something." };
    }
    case "select": {
      const options = strings(event.options);
      if (isToolApprovalTitle(title)) {
        // The options (grants, "for this session") are not listed: a notification can only allow once or deny, and the chat shows the rest.
        const { tool, details } = approvalTitleParts(title);
        const approval = toolApprovalSelect(event);
        const more = !approval || approval.broader ? "Open the chat to choose how long to allow it." : "";
        return { event: "approval", body: [tool ? `Tool: ${tool}` : "A tool wants to run.", details, more].filter(Boolean).join("\n") };
      }
      if (isLastingGrantSelect(event)) return { event: "approval", body: [title, "Open the chat to answer."].filter(Boolean).join("\n") };
      if (isAskMultiStep({ title, options, selectionMarker: event.selectionMarker })) {
        // A multi-choice field of omp's `ask`: ticking is a chat job, so say so rather than list its control rows.
        return { event: "question", body: [title, optionList(options.filter((option) => !isAskDoneRow(option))), "Open the chat to continue."].filter(Boolean).join("\n") };
      }
      return { event: "question", body: [title || "The agent asked you to choose.", optionList(options)].filter(Boolean).join("\n") };
    }
    case "input":
    case "editor":
      return { event: "question", body: title || "The agent is waiting for you to type something." };
    case "open_url":
      // The link itself stays in Cody: it can carry a one-time sign-in code.
      return { event: "question", body: [title || "The agent wants you to open a link.", "Open the chat to continue."].join("\n") };
    case "ask": {
      const questions = askQuestions(event);
      const lines = questions.flatMap((q, index) => {
        const heading = questions.length > 1 ? `${index + 1}. ` : "";
        return [`${heading}${q.header ? `${q.header}: ` : ""}${q.question}`, ...q.options.map((option) => `   - ${singleLine(option)}`)];
      });
      return { event: "question", body: lines.join("\n") || "The agent asked you some questions." };
    }
    case "form": {
      const html = asString(event.html);
      if (!html) return { event: "question", body: "The agent asked you some questions. Open the chat to answer." };
      const form = parseNoticeForm(html);
      const only = simpleChoice(form);
      const headline = formHeadline(form);
      if (only) {
        const intro = headline && headline !== only.question ? headline : "";
        return { event: "question", body: [intro, only.question, optionList(only.options.map((option) => option.label))].filter(Boolean).join("\n") };
      }
      return { event: "question", body: [headline || "The agent asked you some questions.", "Open the chat to answer."].join("\n") };
    }
    default:
      return null;
  }
}

/** The text of an ACP approval: what the agent says it wants to do. */
export function summarizePermission(event: Record<string, unknown>): string {
  const call = describeToolCall(event.toolCall);
  return call.title ?? "The agent wants permission to use a tool.";
}
