// A stand-in for omp's memory-backend/redact.ts: hides anything shaped like an API key.
export function redactRememberWrite(memory, options) {
  return [String(memory).replace(/\b(sk|ghp|AKIA)[A-Za-z0-9_-]{12,}/g, "[redacted]"), options];
}
