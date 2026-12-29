// The ACP half of "where the person writes from": an ACP agent has no extension
// to add a hidden message, so the line travels as an embedded resource on the
// message, the way a handoff's transcript does — read by the model, not shown in
// the transcript. omp and pi ask for it themselves (lib/omp/extensions/cody-embed-context.ts).
import { EMBED_CONTEXT_URI } from "./embed-chats";
import { untoldEmbedContext } from "./embed-chats-store";
import { engineForSession } from "./harness/session-engine";
import type { EngineSession } from "./harness/types";

const UNCHANGED = () => {};

/** `command` with the line attached when this session's ACP agent has not had it; call `sent` once it was accepted. */
export function withEmbedContext(session: EngineSession, command: Record<string, unknown>): { command: Record<string, unknown>; sent: () => void } {
  if ((command.type !== "prompt" && command.type !== "steer") || !engineForSession(session.sessionId).createSession) return { command, sent: UNCHANGED };
  const untold = untoldEmbedContext(session.sessionId);
  if (!untold) return { command, sent: UNCHANGED };
  const resources = Array.isArray(command.resources) ? command.resources : [];
  return {
    command: { ...command, resources: [...resources, { uri: EMBED_CONTEXT_URI, mimeType: "text/plain", text: untold.line }] },
    sent: untold.sent,
  };
}
