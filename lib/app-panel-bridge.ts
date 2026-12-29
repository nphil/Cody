// The panel bridge: what a registered app may say to Cody from its iframe.
// Pure and browser-safe; components/AppPanel.tsx wires it to the window.
//
// Every message is `{source, v: 1, type}`. The app sends `ready`, `title` and
// `compose`; Cody answers `hello`, `theme` and `composed`. A message counts only
// when it comes from the frame Cody made AND from the registered origin.
import { isRecord } from "./type-guards";

export const BRIDGE_VERSION = 1;
export const APP_SOURCE = "cody-panel";
export const HOST_SOURCE = "cody-host";
export const MAX_COMPOSE_TEXT = 8_000;
export const MAX_COMPOSE_IMAGES = 2;
export const MAX_COMPOSE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_ID = 128;
const MAX_NAME = 120;
const MAX_TITLE = 80;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export interface ComposeImage {
  name: string;
  mime: string;
  base64: string;
}

export type PanelMessage =
  | { type: "ready" }
  | { type: "title"; title: string }
  /** A compose, or one that broke a limit: that one is answered `ok: false`. */
  | ComposeMessage;

function parseImage(value: unknown): ComposeImage | null {
  if (!isRecord(value)) return null;
  const { name, mime, dataUrl } = value;
  if (typeof name !== "string" || !name || name.length > MAX_NAME) return null;
  if (typeof mime !== "string" || !IMAGE_TYPES.has(mime) || typeof dataUrl !== "string") return null;
  const prefix = `data:${mime};base64,`;
  if (!dataUrl.startsWith(prefix)) return null;
  // Refuse on length before looking at the characters of something far too big.
  if (dataUrl.length - prefix.length > Math.ceil(MAX_COMPOSE_IMAGE_BYTES / 3) * 4) return null;
  const base64 = dataUrl.slice(prefix.length);
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  if ((base64.length / 4) * 3 - padding > MAX_COMPOSE_IMAGE_BYTES) return null;
  return { name, mime, base64 };
}

/** The message, or null for anything that is not this frame's, this origin's or this protocol's. */
export function readPanelMessage(
  event: { source: unknown; origin: string; data: unknown },
  expected: { frame: unknown; origin: string },
): PanelMessage | null {
  if (!expected.frame || event.source !== expected.frame || event.origin !== expected.origin) return null;
  const data = event.data;
  if (!isRecord(data) || data.source !== APP_SOURCE || data.v !== BRIDGE_VERSION) return null;
  if (data.type === "ready") return { type: "ready" };
  if (data.type === "title") {
    return typeof data.title === "string" ? { type: "title", title: data.title.trim().slice(0, MAX_TITLE) } : null;
  }
  return data.type === "compose" ? readComposeMessage(data) : null;
}

export type ComposeMessage =
  | { type: "compose"; id: string | number; text: string; images: ComposeImage[] }
  | { type: "rejected"; id: string | number };

/** The body of a `compose` message, with its limits. Shared with lib/embed-chat-bridge. */
export function readComposeMessage(data: Record<string, unknown>): ComposeMessage | null {
  const id = data.id;
  if (!(typeof id === "number" && Number.isFinite(id)) && !(typeof id === "string" && id.length <= MAX_ID)) return null;
  const rejected: ComposeMessage = { type: "rejected", id };
  const { text = "", images: raw = [] } = data;
  if (typeof text !== "string" || text.length > MAX_COMPOSE_TEXT) return rejected;
  if (!Array.isArray(raw) || raw.length > MAX_COMPOSE_IMAGES) return rejected;
  const images: ComposeImage[] = [];
  for (const entry of raw) {
    const image = parseImage(entry);
    if (!image) return rejected;
    images.push(image);
  }
  if (!text && images.length === 0) return rejected;
  return { type: "compose", id, text, images };
}

/** A composed image as the composer takes it. */
export function composeImageFile({ name, mime, base64 }: ComposeImage): File {
  return new File([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], name, { type: mime });
}
