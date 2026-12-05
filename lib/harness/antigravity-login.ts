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

export const ANTIGRAVITY_PROVIDER_ID = "antigravity";
export const ANTIGRAVITY_SIGN_IN_HINT = "Sign in to Antigravity in Settings → Providers";

export interface AgySignIn {
  signedIn: boolean;
  account: string | null;
}

let cached: { at: number; bin: string; value: AgySignIn; raw: string | null } | null = null;
let inFlight: { bin: string; promise: Promise<{ value: AgySignIn; raw: string | null }> } | null = null;

export function invalidateAgySignIn(): void {
  cached = null;
  inFlight = null;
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

/**
 * One `agy usage --json` call, shared. It answers two questions at once: is
 * anyone signed in (it succeeds), and what is the quota (its output). Both
 * readers use this entry, so the Providers hub and the usage ring together
 * cost one spawn per minute, not one each.
 */
async function readAgyUsageCall(bin: string): Promise<{ value: AgySignIn; raw: string | null }> {
  if (cached && cached.bin === bin && Date.now() - cached.at < STATUS_TTL_MS) return cached;
  if (inFlight?.bin === bin) return inFlight.promise;
  const { promise, resolve } = Promise.withResolvers<{ value: AgySignIn; raw: string | null }>();
  inFlight = { bin, promise };
  execFile(bin, ["usage", "--json"], { timeout: STATUS_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: process.env, encoding: "utf8" }, (error, stdout) => {
    const raw = String(stdout);
    resolve(error ? { value: { signedIn: false, account: null }, raw: null } : { value: { signedIn: true, account: readAccount(raw) }, raw });
  });
  const result = await promise;
  // An invalidation (a sign-in just finished) while this ran means the answer describes the old state.
  if (inFlight?.promise === promise) {
    inFlight = null;
    cached = { at: Date.now(), bin, ...result };
  }
  return result;
}

/** Ask agy itself whether an account is signed in. Never throws; no binary means signed out. */
export async function readAgySignIn(bin: string | null): Promise<AgySignIn> {
  if (!bin) return { signedIn: false, account: null };
  return (await readAgyUsageCall(bin)).value;
}

/** agy's own `usage --json` text, or null when there is no binary or nobody is signed in. */
export async function readAgyUsageText(bin: string | null): Promise<string | null> {
  if (!bin) return null;
  return (await readAgyUsageCall(bin)).raw;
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
