import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

interface DisplayCapabilityPayload {
  v: 1;
  sid: string;
  exp: number;
  nonce: string;
}

/**
 * Longer than any engine process lives: the token sits in the environment of a
 * child that cannot be handed a new one, so one that ran out took every Cody
 * tool from the rest of that chat. What really ends a token is the secret (new
 * at every server start) and the session it names (each route looks it up).
 */
const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function secret(): Buffer {
  const value = process.env.CODY_INTERNAL_DISPLAY_SECRET;
  if (!value) throw new Error("CODY_INTERNAL_DISPLAY_SECRET is not configured");
  return Buffer.from(value, "base64url");
}

function sign(encoded: string): string {
  return createHmac("sha256", secret()).update(encoded).digest("base64url");
}

export function issueDisplayCapability(sessionId: string, ttlMs = TOKEN_TTL_MS): string {
  if (!sessionId) throw new Error("Display session is required");
  const payload: DisplayCapabilityPayload = { v: 1, sid: sessionId, exp: Date.now() + ttlMs, nonce: randomBytes(12).toString("base64url") };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${sign(encoded)}`;
}

export function verifyDisplayCapability(token: string): DisplayCapabilityPayload | null {
  const [encoded, supplied, extra] = token.split(".");
  if (!encoded || !supplied || extra) return null;
  const expected = sign(encoded);
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<DisplayCapabilityPayload>;
    if (parsed.v !== 1 || typeof parsed.sid !== "string" || !parsed.sid || typeof parsed.exp !== "number" || parsed.exp <= Date.now() || typeof parsed.nonce !== "string") return null;
    return parsed as DisplayCapabilityPayload;
  } catch {
    return null;
  }
}

function internalEndpoint(pathname: string): string {
  const origin = process.env.CODY_INTERNAL_DISPLAY_ORIGIN;
  if (!origin) throw new Error("CODY_INTERNAL_DISPLAY_ORIGIN is not configured");
  return `${origin.replace(/\/$/, "")}${pathname}`;
}

export function displayInternalEndpoint(): string {
  return internalEndpoint("/api/internal/display");
}

export function sessionsInternalEndpoint(): string {
  return internalEndpoint("/api/internal/sessions");
}

export function devicesInternalEndpoint(): string {
  return internalEndpoint("/api/internal/devices");
}

export function scheduledInternalEndpoint(): string {
  return internalEndpoint("/api/internal/scheduled");
}

export function messagingInternalEndpoint(): string {
  return internalEndpoint("/api/internal/messaging");
}

export function modelSwitchInternalEndpoint(): string {
  return internalEndpoint("/api/internal/model-switch");
}

export function workersInternalEndpoint(): string {
  return internalEndpoint("/api/internal/workers");
}

export function approvalsInternalEndpoint(): string {
  return internalEndpoint("/api/internal/approvals");
}

export function serverToolsInternalEndpoint(): string {
  return internalEndpoint("/api/internal/server-tools");
}

export function extrasInternalEndpoint(): string {
  return internalEndpoint("/api/internal/extras");
}
