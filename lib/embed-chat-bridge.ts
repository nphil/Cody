// The embedded chat's bridge: what the app framing Cody's chat (app/embed/chat)
// may say to it, and what it is told. Pure and browser-safe;
// components/embed/EmbedChat.tsx wires it to the window.
//
// Every message is `{source, v: 1, type}`. The host sends `open`, `compose` and
// `look`; Cody answers `ready`, `state`, `composed` and `opened`. A message
// counts only when it comes from the parent window AND from the registered
// origin of the panel.
import { BRIDGE_VERSION, readComposeMessage, type ComposeMessage } from "./app-panel-bridge";
import { cleanEmbedText, MAX_EMBED_KEY, MAX_EMBED_NOTE, MAX_EMBED_TITLE, type EmbedThing } from "./embed-chats";
import { isRecord } from "./type-guards";

export const EMBED_SOURCE = "cody-chat";
export const EMBED_HOST_SOURCE = "cody-chat-host";

export const LOOK_COLORS = ["page", "panel", "text", "textMuted", "border", "accent", "accentText"] as const;
export type LookColor = (typeof LOOK_COLORS)[number];
export type LookColors = Partial<Record<LookColor, string>>;

export interface HostLook {
  mode: "dark" | "light";
  colors: LookColors;
}

export type EmbedHostMessage =
  /** `same`: the conversation on screen goes on; only the open thing is another one. */
  | ({ type: "open"; same?: true } & EmbedThing)
  | ({ type: "look" } & HostLook)
  | ComposeMessage;

export type EmbedFrameMessage =
  | { type: "ready" }
  | { type: "state"; running: boolean; waiting: boolean; title: string }
  | { type: "composed"; id: string | number; ok: boolean }
  | { type: "opened"; key: string; chat: string | null };

const HEX_COLOR = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** The message, or null for anything that is not the parent window's, the panel origin's or this protocol's. */
export function readHostMessage(
  event: { source: unknown; origin: string; data: unknown },
  expected: { frame: unknown; origin: string },
): EmbedHostMessage | null {
  if (!expected.frame || event.source !== expected.frame || event.origin !== expected.origin) return null;
  const data = event.data;
  if (!isRecord(data) || data.source !== EMBED_HOST_SOURCE || data.v !== BRIDGE_VERSION) return null;
  if (data.type === "compose") return readComposeMessage(data);
  if (data.type === "open") {
    if (typeof data.key !== "string" || data.key.length > MAX_EMBED_KEY || typeof data.title !== "string") return null;
    if (data.note !== undefined && typeof data.note !== "string") return null;
    const key = cleanEmbedText(data.key, MAX_EMBED_KEY);
    if (!key) return null;
    return { type: "open", key, title: cleanEmbedText(data.title, MAX_EMBED_TITLE), note: cleanEmbedText(data.note, MAX_EMBED_NOTE, true), ...(data.same === true ? { same: true } : {}) };
  }
  if (data.type !== "look" || (data.mode !== "dark" && data.mode !== "light")) return null;
  const colors: LookColors = {};
  if (isRecord(data.colors)) {
    for (const name of LOOK_COLORS) {
      const value = data.colors[name];
      if (typeof value === "string" && HEX_COLOR.test(value)) colors[name] = value.toLowerCase();
    }
  }
  return { type: "look", mode: data.mode, colors };
}

/** A message as posted to the host. */
export function frameMessage(message: EmbedFrameMessage): EmbedFrameMessage & { source: string; v: number } {
  return { source: EMBED_SOURCE, v: BRIDGE_VERSION, ...message };
}

// ---------------------------------------------------------------------------
// The host's colours, on this page only

/** The theme's own values of what a host may replace: opaque `#rrggbb`. */
export type ThemeColors = Record<LookColor, string>;

export interface ResolvedLook {
  /** Custom properties to set on the root element. */
  variables: Record<string, string>;
  /** The page background as the host gave it, when it lets its own surface show through. */
  background: string | null;
}

type Rgba = [number, number, number, number];

function parseColor(value: string): Rgba {
  const hex = value.replace("#", "");
  return [0, 2, 4, 6].map((at) => at === 6 && hex.length < 8 ? 1 : parseInt(hex.slice(at, at + 2), 16) / (at === 6 ? 255 : 1)) as Rgba;
}

/** `value` as it shows over the opaque `under`. */
function over(value: string, under: string): string {
  const [r, g, b, a] = parseColor(value);
  const base = parseColor(under);
  return `#${[r, g, b].map((channel, i) => Math.round(channel * a + base[i] * (1 - a)).toString(16).padStart(2, "0")).join("")}`;
}

function luminance(color: string): number {
  const [r, g, b] = parseColor(color).slice(0, 3).map((channel) => {
    const share = channel / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast of a (possibly translucent) foreground on an opaque background. */
export function contrast(foreground: string, background: string): number {
  const a = luminance(over(foreground, background));
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const MIN_CONTRAST = 4.5;

/**
 * What the host's colours become here. Text must stay at 4.5:1 on what it is
 * drawn on: a colour that does not is left to the theme, and a background that
 * would leave no readable text is left to the theme with it.
 */
export function resolveLook(colors: LookColors, theme: ThemeColors): ResolvedLook {
  const readable = (color: string | undefined, backgrounds: string[]): color is string =>
    color !== undefined && backgrounds.every((under) => contrast(color, under) >= MIN_CONTRAST);
  // Backgrounds: both of the host's, else only one of them, else none, whichever first leaves text readable.
  const choices: [string | undefined, string | undefined][] = [
    [colors.page, colors.panel], [colors.page, undefined], [undefined, colors.panel], [undefined, undefined],
  ];
  let page = theme.page;
  let panel = theme.panel;
  let text: string | undefined;
  let muted: string | undefined;
  let chosen: [string | undefined, string | undefined] = [undefined, undefined];
  for (const [hostPage, hostPanel] of choices) {
    chosen = [hostPage, hostPanel];
    // A see-through page shows the host's own surface, so it is judged over that.
    page = hostPage ? over(hostPage, hostPanel ? over(hostPanel, theme.page) : theme.page) : theme.page;
    panel = hostPanel ? over(hostPanel, page) : theme.panel;
    const backgrounds = [page, panel];
    text = [colors.text, theme.text].find((color) => readable(color, backgrounds));
    muted = [colors.textMuted, theme.textMuted].find((color) => readable(color, backgrounds));
    if (text && muted) break;
  }
  const variables: Record<string, string> = {};
  const [hostPage, hostPanel] = chosen;
  if (hostPage) variables["--bg"] = page;
  if (hostPanel) {
    variables["--bg-panel"] = panel;
    variables["--tool-bg"] = panel;
  }
  if (hostPage || hostPanel) {
    variables["--bg-subtle"] = panel;
    variables["--bg-hover"] = "color-mix(in srgb, var(--text) 7%, var(--bg-panel))";
    variables["--bg-selected"] = "color-mix(in srgb, var(--text) 13%, var(--bg-panel))";
    variables["--user-bg"] = "color-mix(in srgb, var(--accent) 10%, var(--bg-panel))";
  }
  if (text && text === colors.text) variables["--text"] = text;
  if (muted && muted === colors.textMuted) {
    variables["--text-muted"] = muted;
    variables["--text-dim"] = muted;
  }
  if (colors.border) variables["--border"] = colors.border;
  // The accent is link text on the page and the fill under its own text.
  const accent = [colors.accent, theme.accent].find((color) => readable(color, [page, panel])) ?? theme.accent;
  const accentText = [colors.accentText, theme.accentText].find((color) => readable(color, [over(accent, page)]));
  if (accent === colors.accent && accentText) {
    variables["--accent"] = accent;
    variables["--accent-strong"] = accent;
    variables["--accent-hover"] = "color-mix(in srgb, var(--accent) 85%, var(--text))";
    variables["--on-accent"] = accentText;
  } else if (!colors.accent && accentText && accentText === colors.accentText) {
    variables["--on-accent"] = accentText;
  }
  return { variables, background: hostPage && parseColor(hostPage)[3] < 1 ? hostPage : null };
}
