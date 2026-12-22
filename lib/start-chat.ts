/**
 * Start a chat with its first message already typed: any part of the app (a
 * settings row, say) asks with a window event, and AppShell opens the new-chat
 * page of that folder with the text in the box. The person reads it and presses
 * Send; nothing is ever sent for them.
 */
export const START_CHAT_EVENT = "cody:start-chat";

export interface StartChatRequest {
  cwd: string;
  text: string;
}

export function requestStartChat(request: StartChatRequest): void {
  window.dispatchEvent(new CustomEvent<StartChatRequest>(START_CHAT_EVENT, { detail: request }));
}
