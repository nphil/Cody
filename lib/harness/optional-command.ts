import { EngineCommandError } from "./errors";

/**
 * Send a setup command an engine may not offer: "unsupported" is a no-op, and
 * so is a thinking level the chosen model does not offer (a stale picker row
 * for a model without levels): the chat starts on that model's own default
 * instead of failing the whole first message.
 */
export async function sendOptionalSetup(session: { send(command: Record<string, unknown>): Promise<unknown> }, command: Record<string, unknown>): Promise<void> {
  try {
    await session.send(command);
  } catch (error) {
    if (error instanceof EngineCommandError && (error.code === "unsupported" || (error.code === "invalid_level" && command.type === "set_thinking_level"))) return;
    throw error;
  }
}
