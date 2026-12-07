import { execFile } from "child_process";
import { homedir } from "os";
import { runCliLogin } from "./cli-login";
import type { ProviderLoginList, ProviderLoginSurface, ProviderLoginUi } from "./types";

/**
 * Sign-in for Antigravity, through agy's own documented headless login:
 * `agy acp --login` prints a link, waits for the code Google shows after the
 * person signs in, stores the credential itself and exits. Cody relays the
 * link out and the pasted code in; it never reads the credential, and the
 * only way it learns whether someone is signed in is by asking agy
 * (`agy usage --json`, agy's own quota command).
 *
 * agy has no sign-out command (checked against `agy --help` 1.5.22), so this
 * surface offers none and Settings shows no button for it.
 */

const STATUS_TIMEOUT_MS = 15_000;
/** How long an answer is trusted: the Providers hub and the usage ring both read it. */
const STATUS_TTL_MS = 60_000;
/** A FAILED probe is retried much sooner (nobody learned anything), but not on every request. */
const FAILURE_TTL_MS = 10_000;

export const ANTIGRAVITY_PROVIDER_ID = "antigravity";
export const ANTIGRAVITY_SIGN_IN_HINT = "Sign in to Antigravity in Settings → Providers";

export interface AgySignIn {
  signedIn: boolean;
  account: string | null;
}

/**
 * What one `agy usage --json` call established. A probe can FAIL (timeout,
 * crash, a network error inside agy) without saying anything about whether
 * anyone is signed in; only a definite "sign in first" answer is `signed-out`.
 * Treating every failure as signed out is what used to blank the ring.
 */
export type AgyUsageRead =
  | { status: "ok"; raw: string; account: string | null }
  | { status: "signed-out" }
  | { status: "failed"; reason: string };

/** What agy prints when nobody is signed in (its documented fix is `agy acp --login`). */
const SIGNED_OUT_OUTPUT = /authentication required|not (?:signed|logged)[ -]?in|(?:sign|log)[ -]?in (?:is )?required|please (?:sign|log) ?in|unauthenticated|agy acp --login/i;

let cached: { at: number; ttl: number; bin: string; read: AgyUsageRead } | null = null;
let inFlight: { bin: string; promise: Promise<AgyUsageRead> } | null = null;
/** The last DEFINITE sign-in answer, kept through failed probes. */
let known: { bin: string; value: AgySignIn } | null = null;

/** Forget the cached probe answer, so the next read asks agy again; what is known is kept. */
export function expireAgyProbe(): void {
  cached = null;
  inFlight = null;
}

/** Forget everything (a sign-in just finished, so the old answers describe the old state). */
export function invalidateAgySignIn(): void {
  expireAgyProbe();
  known = null;
}

/** The first account-looking string in agy's JSON, one level deep; secrets are never read. */
function readAccount(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const keys = ["email", "account", "accountEmail", "user"];
  const scan = (value: unknown, depth: number): string | null => {
    if (!value || typeof value !== "object") return null;
    const record = value as Record<string, unknown>;
    for (const key of keys) {
      if (typeof record[key] === "string" && record[key]) return record[key];
    }
    if (depth === 0) return null;
    for (const child of Object.values(record)) {
      const found = scan(child, depth - 1);
      if (found) return found;
    }
    return null;
  };
  return scan(parsed, 1);
}

/** How long one probe may run; the environment overrides it for tests. */
function probeTimeoutMs(): number {
  const override = Number(process.env.CODY_AGY_PROBE_TIMEOUT_MS);
  return Number.isFinite(override) && override > 0 ? override : STATUS_TIMEOUT_MS;
}

function classifyProbe(error: (Error & { code?: unknown; killed?: boolean; signal?: unknown }) | null, stdout: unknown, stderr: unknown): AgyUsageRead {
  const raw = String(stdout);
  if (!error) return { status: "ok", raw, account: readAccount(raw) };
  if (error.killed || error.signal) return { status: "failed", reason: "the usage read timed out" };
  // A numeric exit code means agy ran and answered; anything else (ENOENT, EACCES) is the spawn failing.
  if (typeof error.code === "number") {
    const said = `${String(stderr)}\n${raw}`;
    if (SIGNED_OUT_OUTPUT.test(said)) return { status: "signed-out" };
    return { status: "failed", reason: said.trim().split("\n")[0]?.slice(0, 200) || `agy usage exited with code ${error.code}` };
  }
  return { status: "failed", reason: error.message.split("\n")[0] ?? "agy usage could not start" };
}

/**
 * One `agy usage --json` call, shared. It answers two questions at once: is
 * anyone signed in (it succeeds), and what is the quota (its output). Both
 * readers use this entry, so the Providers hub and the usage ring together
 * cost one spawn per minute, not one each (a failed one is retried after 10 s).
 */
export async function readAgyUsageCall(bin: string): Promise<AgyUsageRead> {
  if (cached && cached.bin === bin && Date.now() - cached.at < cached.ttl) return cached.read;
  if (inFlight?.bin === bin) return inFlight.promise;
  const { promise, resolve } = Promise.withResolvers<AgyUsageRead>();
  inFlight = { bin, promise };
  execFile(bin, ["usage", "--json"], { timeout: probeTimeoutMs(), maxBuffer: 1024 * 1024, env: process.env, encoding: "utf8" }, (error, stdout, stderr) => {
    resolve(classifyProbe(error, stdout, stderr));
  });
  const read = await promise;
  // An invalidation (a sign-in just finished) while this ran means the answer describes the old state.
  if (inFlight?.promise === promise) {
    inFlight = null;
    cached = { at: Date.now(), ttl: read.status === "failed" ? FAILURE_TTL_MS : STATUS_TTL_MS, bin, read };
    if (read.status === "ok") known = { bin, value: { signedIn: true, account: read.account } };
    else if (read.status === "signed-out") known = { bin, value: { signedIn: false, account: null } };
  }
  return read;
}

/**
 * Ask agy itself whether an account is signed in. Never throws; no binary means
 * signed out. A failed probe says nothing new, so the last definite answer
 * stands (signed out only when there never was one).
 */
export async function readAgySignIn(bin: string | null): Promise<AgySignIn> {
  if (!bin) return { signedIn: false, account: null };
  const read = await readAgyUsageCall(bin);
  if (read.status === "ok") return { signedIn: true, account: read.account };
  if (read.status === "failed" && known?.bin === bin) return known.value;
  return { signedIn: false, account: null };
}

export function antigravityLogins(resolveBin: () => string | null, afterLogin: () => void): ProviderLoginSurface {
  return {
    async list(): Promise<ProviderLoginList> {
      const bin = resolveBin();
      if (!bin) return { providers: [], reason: "Antigravity is not installed. Install it in Settings → Engines." };
      const status = await readAgySignIn(bin);
      return {
        providers: [
          {
            id: ANTIGRAVITY_PROVIDER_ID,
            name: "Antigravity (Google account)",
            authenticated: status.signedIn,
            kind: "oauth",
            canLogout: false,
            hint: status.account
              ? `Signed in as ${status.account}. Antigravity has no sign-out command; remove its sign-in from your Google account to revoke it.`
              : "Sign in with the Google account you use for Antigravity.",
          },
        ],
      };
    },
    async login(providerId: string, ui: ProviderLoginUi): Promise<void> {
      if (providerId !== ANTIGRAVITY_PROVIDER_ID) throw new Error(`Unknown Antigravity provider: ${providerId}`);
      const bin = resolveBin();
      if (!bin) throw new Error("Antigravity is not installed. Install it in Settings → Engines.");
      await runCliLogin(
        {
          bin,
          args: ["acp", "--login"],
          env: { ...process.env, TERM: "xterm-256color" },
          cwd: homedir(),
          url: /(https?:\/\/[^\s"'<>]+)/,
          // The prompt for the code has no newline after it, so it is matched against the tail.
          prompt: /(?:code|verification)[^\n]{0,60}[:>?]\s*$/i,
          instructions: "Open the link, sign in with your Google account, then paste the code Google shows you.",
        },
        ui,
      );
      invalidateAgySignIn();
      afterLogin();
    },
  };
}
