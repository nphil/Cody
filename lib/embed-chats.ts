// The embedded chat (app/embed/chat): browser-safe shapes its page, route and
// store share. The server half is lib/embed-chats-store.ts.
import type { SessionInfo } from "./types";

export const EMBED_CHAT_PATH = "/embed/chat";
export const EMBED_CHATS_ROUTE = "/api/embed/chats";

export const MAX_EMBED_KEY = 200;
export const MAX_EMBED_TITLE = 200;
export const MAX_EMBED_NOTE = 2_000;

/** The part of the host app a chat belongs to. `key` "" is a chat about the app as a whole. */
export interface EmbedThing {
  key: string;
  title: string;
  note: string;
}

export interface EmbedChatsPayload {
  /** The workspace folder new chats of this panel start in. */
  cwd: string;
  /** This thing's chats the viewer may see, newest first. */
  chats: SessionInfo[];
}

/** A key, title or note as stored: control characters (a note keeps its line breaks) out, length capped. */
export function cleanEmbedText(value: unknown, max: number, multiline = false): string {
  if (typeof value !== "string") return "";
  const stripped = value.replace(multiline ? /[\u0000-\u0009\u000B-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g, " ");
  return stripped.trim().slice(0, max);
}

/** The embedded resource an ACP engine gets the "where the person writes from" line in (lib/embed-context-resource.ts). */
export const EMBED_CONTEXT_URI = "cody://embed-context";

/** A replayed user chunk without that resource, in any form an agent may hand it back: the block
 *  itself, or inlined into the text as a link and a `<context>` element. */
export function replayedUserContent(content: unknown): unknown {
  if (typeof content !== "object" || content === null) return content;
  const block = content as { type?: unknown; text?: unknown; resource?: { uri?: unknown } };
  if (block.type === "resource" && block.resource?.uri === EMBED_CONTEXT_URI) return null;
  if (block.type !== "text" || typeof block.text !== "string" || !block.text.includes(EMBED_CONTEXT_URI)) return content;
  return {
    type: "text",
    text: block.text.replace(/\s*<context ref="cody:\/\/embed-context">[\s\S]*?<\/context>/g, "").replace(/\s*\[[^\]\n]*\]\(cody:\/\/embed-context\)/g, ""),
  };
}
