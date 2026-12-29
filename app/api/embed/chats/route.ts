import { mkdirSync } from "fs";
import { NextResponse } from "next/server";
import { jsonError, requireUserOrOpenInstance } from "@/lib/auth/http";
import { canAccessSession } from "@/lib/auth/session-owners";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { cleanEmbedText, MAX_EMBED_KEY, MAX_EMBED_NOTE, MAX_EMBED_TITLE, type EmbedChatsPayload } from "@/lib/embed-chats";
import { chatPanel, embedChatCwd, embedThingChats, noteEmbedThing } from "@/lib/embed-chats-store";
import { allowFileRoot } from "@/lib/file-access";
import { getRpcSession } from "@/lib/rpc-manager";
import { listVisibleSessions } from "@/lib/session-list";
import type { SessionInfo } from "@/lib/types";

/**
 * The chats of one part of a host app, for the embedded chat (app/embed/chat).
 * Only for a panel an admin allowed to show Cody's chat; a person sees and
 * records only their own.
 *
 * GET ?app=&key= answers the panel's workspace folder (created on first use) and
 * that thing's chats, newest first. POST {app, key, title, note?, sessionId?}
 * records what the host says about the thing and, with a sessionId, that the
 * chat belongs to it.
 */

export const dynamic = "force-dynamic";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const refused = () => jsonError("That app may not show Cody's chat", 403, "chat_not_allowed");

export async function GET(request: Request) {
  const resolved = requireUserOrOpenInstance(request);
  if ("response" in resolved) return resolved.response;
  const params = new URL(request.url).searchParams;
  const panel = chatPanel(params.get("app"));
  if (!panel) return refused();
  const cwd = embedChatCwd(panel);
  try {
    mkdirSync(cwd, { recursive: true });
  } catch {
    return jsonError("That app's chat folder cannot be created", 500, "chat_folder_unavailable");
  }
  allowFileRoot(cwd);
  const ids = embedThingChats(panel.id, cleanEmbedText(params.get("key"), MAX_EMBED_KEY), resolved.user?.id ?? null)
    .filter((id) => canAccessSession(id, resolved.user));
  const chats: SessionInfo[] = [];
  if (ids.length > 0) {
    const listed = new Map((await listVisibleSessions(resolved.user)).map((session) => [session.id, session]));
    for (const id of ids) {
      const session = listed.get(id);
      if (session) {
        chats.push(session);
        continue;
      }
      // A chat that has started and not yet written its transcript is not listed yet.
      const live = getRpcSession(id);
      if (live?.isAlive()) {
        const now = new Date().toISOString();
        chats.push({ path: "", id, cwd: live.cwd, created: now, modified: now, messageCount: 0, firstMessage: "", projectRoot: live.cwd });
      }
    }
    chats.sort((a, b) => b.modified.localeCompare(a.modified));
  }
  return NextResponse.json({ cwd, chats } satisfies EmbedChatsPayload, NO_STORE);
}

export async function POST(request: Request) {
  const resolved = requireUserOrOpenInstance(request);
  if ("response" in resolved) return resolved.response;
  let body: { app?: unknown; key?: unknown; title?: unknown; note?: unknown; sessionId?: unknown };
  try {
    body = await parseJsonWithinLimit(request, 16_384);
  } catch {
    return jsonError("Invalid request body", 400, "invalid_request");
  }
  const panel = chatPanel(typeof body?.app === "string" ? body.app : null);
  if (!panel) return refused();
  const { sessionId } = body;
  if (sessionId !== undefined && (typeof sessionId !== "string" || !sessionId || sessionId.length > 200)) {
    return jsonError("sessionId must be a session id", 400, "invalid_request");
  }
  if (sessionId !== undefined && !canAccessSession(sessionId, resolved.user)) return jsonError("Session not found", 404, "not_found");
  noteEmbedThing({
    app: panel.id,
    key: cleanEmbedText(body.key, MAX_EMBED_KEY),
    title: cleanEmbedText(body.title, MAX_EMBED_TITLE),
    note: cleanEmbedText(body.note, MAX_EMBED_NOTE, true),
    owner: resolved.user?.id ?? null,
    ...(sessionId !== undefined ? { sessionId } : {}),
  });
  return NextResponse.json({ ok: true }, NO_STORE);
}
