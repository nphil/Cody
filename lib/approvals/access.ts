import { basename } from "node:path";
import { approvalsInternalEndpoint, issueDisplayCapability } from "../display/capability";
import { SCRATCH_SESSION_PREFIX, scratchKeyOf } from "../workers/access";

/**
 * How code running inside a chat (the git guard, a helper's shell) asks the
 * person for a one-tap approval: `POST /api/internal/approvals` with a token
 * that speaks for the chat (docs/agents/safety.md "Approvals").
 *
 * The token is a scratch capability like the workers and shared-browser ones
 * (lib/workers/access.ts): a chat has no session id when its engine starts, so
 * it names the chat's scratch folder instead. It carries its OWN prefix, so a
 * leaked workers or browser token cannot raise a card and this one cannot run
 * a job. It can only ASK: the answer comes from the person's tap, through a
 * route that needs a signed-in user.
 */

export const APPROVAL_SESSION_PREFIX = "approval:";

/** Longer than any engine process lives; a respawned engine is handed a new one. */
const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** The scratch folder name inside an approval capability's `sid`, or null when it is any other kind of session id. */
export function approvalKeyOf(sid: string): string | null {
  if (!sid.startsWith(APPROVAL_SESSION_PREFIX)) return null;
  const key = sid.slice(APPROVAL_SESSION_PREFIX.length);
  return scratchKeyOf(`${SCRATCH_SESSION_PREFIX}${key}`) === null ? null : key;
}

/**
 * The environment an engine running in `scratchDir` gets so a guard in it can
 * ask: where the route is and the proof. Empty when this process has no
 * internal secret or origin (anything but the running server) or the folder is
 * not one of Cody's scratch folders; the guard then has no way to ask and
 * refuses what needs an answer.
 */
export function approvalEnv(scratchDir: string): Record<string, string> {
  const key = basename(scratchDir);
  if (scratchKeyOf(`${SCRATCH_SESSION_PREFIX}${key}`) === null) return {};
  try {
    return {
      CODY_APPROVAL_ENDPOINT: approvalsInternalEndpoint(),
      CODY_APPROVAL_TOKEN: issueDisplayCapability(`${APPROVAL_SESSION_PREFIX}${key}`, TOKEN_TTL_MS),
    };
  } catch {
    return {};
  }
}
