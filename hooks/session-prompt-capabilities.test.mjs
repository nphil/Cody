import assert from "node:assert/strict";
import test from "node:test";
import {
  SESSION_PROMPT_IMAGE,
  NO_HELD_PROMPT_CAPABILITIES,
  SESSION_PROMPT_STEERING,
  adoptPromptCapabilityBits,
  promptCapabilityBitsFor,
  sessionPromptCapabilityBits,
} from "./session-prompt-capabilities.ts";

test("session steering and image controls stay off until the engine explicitly enables each", () => {
  assert.equal(sessionPromptCapabilityBits(undefined), 0);
  assert.equal(sessionPromptCapabilityBits({ imageSupported: true, steeringSupported: false }), SESSION_PROMPT_IMAGE);
  assert.equal(sessionPromptCapabilityBits({ imageSupported: false, steeringSupported: true }), SESSION_PROMPT_STEERING);
  assert.equal(
    sessionPromptCapabilityBits({ imageSupported: true, steeringSupported: true }),
    SESSION_PROMPT_IMAGE | SESSION_PROMPT_STEERING,
  );
});

test("what a new chat learned at creation is still there once the page swaps to its real id", () => {
  // Nothing is open yet; the chat is created and its engine state read for the real id.
  let held = NO_HELD_PROMPT_CAPABILITIES;
  held = adoptPromptCapabilityBits(held, "chat-1", sessionPromptCapabilityBits({ steeringSupported: true }));
  // The page now opens that chat: the composer must already allow a mid-run send.
  assert.equal(promptCapabilityBitsFor(held, "chat-1"), SESSION_PROMPT_STEERING);
  // Another chat never inherits it, and going back to the first one still has it.
  assert.equal(promptCapabilityBitsFor(held, "chat-2"), 0);
  assert.equal(promptCapabilityBitsFor(held, null), 0);
  held = adoptPromptCapabilityBits(held, "chat-2", 0);
  assert.equal(promptCapabilityBitsFor(held, "chat-2"), 0);
  assert.equal(promptCapabilityBitsFor(held, "chat-1"), 0);
});

test("an unchanged read returns the same object so the composer does not re-render", () => {
  const held = adoptPromptCapabilityBits(NO_HELD_PROMPT_CAPABILITIES, "chat-1", SESSION_PROMPT_IMAGE);
  assert.equal(adoptPromptCapabilityBits(held, "chat-1", SESSION_PROMPT_IMAGE), held);
});
