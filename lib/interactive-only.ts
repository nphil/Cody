import { isInteractiveOnlySession } from "./harness/session-engine";

/** Error code and wording for a server-originated prompt aimed at an interactive-only chat (Antigravity). */
export const INTERACTIVE_ONLY_CODE = "interactive_only";
export const INTERACTIVE_ONLY_MESSAGE = "This chat runs on Antigravity, which only takes messages you type yourself.";

type Predicate = (sessionId: string) => boolean;

/** The refusal sentence when the chat takes only typed messages, else null. `isOnly` is injectable for tests. */
export function interactiveOnlyRefusal(sessionId: string, isOnly: Predicate = isInteractiveOnlySession): string | null {
  return isOnly(sessionId) ? INTERACTIVE_ONLY_MESSAGE : null;
}
