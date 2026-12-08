// A stand-in for omp's hindsight/content.ts retention framing.
export function prepareRetentionTranscript(messages) {
  const parts = messages.map((message) => `[role: ${message.role}]\n${message.content}\n[${message.role}:end]`);
  return { transcript: parts.length ? parts.join("\n\n") : null, messageCount: parts.length };
}
export function prepareEmbeddableRetentionTranscript(messages) {
  return { transcript: messages.map((message) => message.content).join("\n\n") || null, messageCount: messages.length };
}
