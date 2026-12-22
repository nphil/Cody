/**
 * Which chats are running, as the sidebar's stream (`/api/agent/running/events`) last said. The open chat watches its
 * own id: a run started by another device, a schedule or another chat begins while this page may hold no event stream
 * for it (a chat with no live engine is not attached), and nothing else would tell the page to read the chat again.
 */

let running: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

export function publishRunningSessions(ids: readonly string[]): void {
  running = new Set(ids);
  for (const listener of [...listeners]) listener();
}

/** `onChange` each time `sessionId` starts or stops running, counted from now. Returns the unsubscribe. */
export function watchSessionRun(sessionId: string, onChange: () => void): () => void {
  let was = running.has(sessionId);
  const listener = () => {
    const now = running.has(sessionId);
    if (now === was) return;
    was = now;
    onChange();
  };
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
