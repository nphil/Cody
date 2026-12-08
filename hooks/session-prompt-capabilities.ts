export const SESSION_PROMPT_IMAGE = 1;
export const SESSION_PROMPT_STEERING = 2;

/** Derive session-scoped prompt flags directly from the ACP state extension. */
export function sessionPromptCapabilityBits(
  state: { imageSupported?: boolean; steeringSupported?: boolean } | null | undefined,
): number {
  return (state?.imageSupported === true ? SESSION_PROMPT_IMAGE : 0)
    | (state?.steeringSupported === true ? SESSION_PROMPT_STEERING : 0);
}

/** Capability bits held WITH the session they were read for. Nothing is shared
 *  between chats, and nothing is blindly reset when the open chat changes: a
 *  brand-new chat reads its engine's state while it is created, before the page
 *  swaps the open chat to its real id, and that read must survive the swap. */
export type HeldPromptCapabilities = { forSession: string | null; bits: number };

export const NO_HELD_PROMPT_CAPABILITIES: HeldPromptCapabilities = { forSession: null, bits: 0 };

/** What the open chat may use: its own bits, or none when the held read is for another chat. */
export function promptCapabilityBitsFor(held: HeldPromptCapabilities, sessionId: string | null): number {
  return held.forSession === sessionId ? held.bits : 0;
}

/** Fold one state read for `sessionId`; returns `held` itself when nothing changed so React skips the render. */
export function adoptPromptCapabilityBits(held: HeldPromptCapabilities, sessionId: string, bits: number): HeldPromptCapabilities {
  return held.forSession === sessionId && held.bits === bits ? held : { forSession: sessionId, bits };
}
