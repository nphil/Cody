/**
 * omp's provider sign-in, behind the engine-neutral `ProviderLoginSurface`.
 *
 * omp keeps subscription credentials in its own encrypted store and runs the
 * OAuth flows itself; over rpc-ui they surface as extension UI frames on a
 * dedicated `omp --mode rpc-ui` child: `open_url` carries the sign-in URL,
 * `input` asks for the pasted code or redirect URL, `notify` reports
 * progress, `cancel` withdraws an input request, and the `login` command
 * resolves once the credential is stored. The list comes from omp's own
 * `get_login_providers` (its /login list), so nothing here names a provider.
 *
 * omp's own store keeps every credential for a provider, not just one —
 * `list()` enumerates them (lib/harness/omp-credentials.ts, a Bun bridge to
 * omp's installed AuthStorage) and ranks each by the state omp itself would
 * report were it routing that provider right now (lib/usage/select.ts).
 * `logout` and `removeAccount` edit that same store directly; neither goes
 * through a running rpc-ui child.
 */
import { homedir } from "os";
import type { ProviderLoginAccount, ProviderLoginList, ProviderLoginSurface, ProviderLoginUi } from "../harness/types";
import { listOmpCredentials, makeOmpCredentialPrimary, removeOmpCredential, removeOmpProvider, type OmpCredentialRemoval, type OmpCredentialRow, type OmpCredentialsSnapshot } from "../harness/omp-credentials";
import { claudeCreditsSlot } from "../claude-credits";
import { invalidateModelsCache } from "../models-cache";
import { accountBlockedUntil } from "../usage/block-scope";
import { getUsageSnapshot } from "../usage/cache";
import { isSignedOutCause } from "../usage/credential-health";
import { rankProviderAccounts } from "../usage/select";
import type { UsageAccount, UsageAccountService } from "../usage/types";
import { enableProvider } from "./model-roles";
import { getOmpVersion, versionAtLeast } from "./omp-cli";
import { RpcProcess, type RpcFrame } from "./rpc-process";
import { disposeUtilityRpc, type OmpLoginProvider, runUtilityCommand } from "./rpc-utility";

const LOGIN_EXTRA_ARGS = ["--no-session", "--no-extensions", "--no-skills", "--no-lsp"];
const READY_TIMEOUT_MS = 60_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;

/**
 * Sign-ins omp's RPC mode cannot complete, keyed by provider: `since` is the
 * FIRST omp release that refuses them, `fixedIn` the first that no longer does
 * (null: none yet). omp's roster does not flag these (it lists id, name,
 * available and authenticated only), and the refusal is a failed `login`
 * command, so the version is what lets the Providers list say so BEFORE a click.
 *
 * Every one is a provider with an at-your-own-risk warning: omp makes the user
 * type "yes" first, a prompt asked before any URL, which RPC mode rejected at
 * once. omp 18.22.1 passes that warning on as an ordinary `input` request
 * (`riskAcknowledgement`), which the prompt flow below shows and answers; it
 * does NOT make these sign-ins finish. Re-checked on omp 19.4.0 (and 19.2.1)
 * against a fake `agy`: antigravity-cli shows the warning, then the Google
 * link, then asks for the pasted code as a SECRET prompt, which RPC mode
 * still refuses, and the provider reports that as a bare "Antigravity CLI
 * sign-in failed". So it has no `fixedIn` yet.
 * - antigravity-cli: new in 18.20.2, warned from the start.
 * google-antigravity and google-gemini-cli, the older Google sign-ins, are
 * not in omp's roster any more (listed by 18.22.2, gone by 19.2.1), so they need no entry.
 */
export const TERMINAL_ONLY_LOGINS: Readonly<Record<string, { since: readonly [number, number, number]; fixedIn: readonly [number, number, number] | null }>> = {
  "antigravity-cli": { since: [18, 20, 2], fixedIn: null },
};

/** Whether this omp refuses to sign `providerId` in over RPC. An unreadable version flags nothing: the sign-in stays offered and the engine's own refusal (see `explainLoginError`) decides. */
export function isTerminalOnlyLogin(providerId: string, version: string | null | undefined): boolean {
  const refused = TERMINAL_ONLY_LOGINS[providerId];
  if (refused === undefined || !versionAtLeast(version, refused.since)) return false;
  return refused.fixedIn === null || !versionAtLeast(version, refused.fixedIn);
}

/** The sign-in error code the route forwards so the panel can show its own words. */
export const TERMINAL_ONLY_CODE = "terminal_only";

/** omp's words when a sign-in needs a typed answer or a secret before any URL:
 * "Provider 'x' requires interactive prompts which are not supported in RPC mode.
 * Use the terminal UI to log in." (and "...requires secret input, which is not
 * supported in RPC mode..."). */
const RPC_REFUSAL = /requires (?:interactive prompts|secret input)[^]*?not supported in RPC mode/i;

/** What the Providers row and a refused sign-in say for omp's own `antigravity-cli` provider. */
export const ANTIGRAVITY_VIA_OMP_NOTE = "Not available: Google's terms don't allow Antigravity sign-in through omp. Use Antigravity chats instead.";

/** A refused sign-in, in words a person can act on. `code` is `terminal_only`. */
export class TerminalOnlyLoginError extends Error {
  readonly code = TERMINAL_ONLY_CODE;
  constructor(providerId: string) {
    // Google's terms do not allow Antigravity sign-in through omp at all, so for it the answer is not "use the terminal".
    super(providerId === "antigravity-cli"
      ? ANTIGRAVITY_VIA_OMP_NOTE
      : `Cody cannot sign you in to "${providerId}": omp asks a question here that Cody cannot pass on. Open a terminal on the server, run omp, type /login and choose this provider.`);
    this.name = "TerminalOnlyLoginError";
  }
}

/** `error` as a TerminalOnlyLoginError when omp refused the login over RPC, else unchanged. */
export function explainLoginError(providerId: string, error: unknown): unknown {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return RPC_REFUSAL.test(message) ? new TerminalOnlyLoginError(providerId) : error;
}

/** The slice of RpcProcess the login flow drives; a test hands in a fake. */
export interface LoginRpcChild {
  waitReady(timeoutMs: number): Promise<unknown>;
  sendCommand(command: { type: string; [key: string]: unknown }, timeoutMs: number): Promise<unknown>;
  sendFrame(frame: RpcFrame): void;
  dispose(): Promise<void> | void;
}

export interface OmpProviderLoginDeps {
  /** Spawn the dedicated login child; `onFrame` receives its extension UI frames. */
  createChild?: (onFrame: (frame: RpcFrame) => void) => LoginRpcChild;
  /** Read omp's /login roster. */
  listProviders?: () => Promise<OmpLoginProvider[]>;
  /** What a stored credential changes on Cody's side. */
  afterLogin?: (providerId: string) => void;
  /** Every stored credential, active and disabled, across every provider. */
  listCredentials?: () => Promise<OmpCredentialsSnapshot>;
  /** Quota snapshot used to rank which stored credential is actually serving. */
  listUsage?: () => Promise<{ accounts: UsageAccount[] }>;
  /** Remove exactly one stored credential. */
  removeCredential?: (provider: string, credentialId: number) => Promise<OmpCredentialRemoval>;
  /** Put one stored credential first among its provider's. */
  makePrimary?: (provider: string, credentialId: number) => Promise<boolean>;
  /** Remove every credential stored for a provider. */
  removeProvider?: (provider: string) => Promise<OmpCredentialRemoval>;
  /** The installed omp's bare version; decides which sign-ins are terminal-only. */
  engineVersion?: () => Promise<string | null>;
}

const defaultDeps: Required<OmpProviderLoginDeps> = {
  createChild: (onFrame) => new RpcProcess({ cwd: homedir(), extraArgs: LOGIN_EXTRA_ARGS, onFrame }),
  listProviders: async () => (await runUtilityCommand<{ providers: OmpLoginProvider[] }>({ type: "get_login_providers" }, 30_000)).providers,
  afterLogin: (providerId) => {
    // The new credential changes which models resolve: drop every cached
    // answer that predates it, and make sure the provider is not disabled in
    // config.yml, or the sign-in would change nothing visible.
    enableProvider(providerId);
    invalidateModelsCache();
    disposeUtilityRpc();
  },
  listCredentials: () => listOmpCredentials(),
  listUsage: () => getUsageSnapshot(),
  removeCredential: (provider, credentialId) => removeOmpCredential(provider, credentialId),
  makePrimary: (provider, credentialId) => makeOmpCredentialPrimary(provider, credentialId),
  removeProvider: (provider) => removeOmpProvider(provider),
  engineVersion: () => getOmpVersion(),
};

/** Every credential stored for one provider, with the state omp reports for
 * it. With no conversation in scope, "in use" is the account that most
 * recently served a live request. `position` is the index in the owner's
 * order (account-order.ts). An account omp disabled itself (a failed token refresh)
 * keeps its slot until it is removed, so it never renumbers its neighbours;
 * a REMOVED account is gone — the list never carries "deleted by user"
 * leftovers (bin/cody-omp-credentials.mjs) — and the ones after it move up. */
function buildProviderAccounts(
  credentials: readonly OmpCredentialRow[],
  usageAccounts: readonly UsageAccount[],
  providerId: string,
  providerName: string,
): ProviderLoginAccount[] {
  const rows = credentials.filter((row) => row.provider === providerId);
  const ranks = rankProviderAccounts([...usageAccounts], providerId, undefined, { recent: true });
  return rows.map((row, position) => {
    // Only a block on the whole login makes it "limited": a refused Fast lane
    // or one model family leaves it serving.
    const blockedUntil = accountBlockedUntil(row);
    // The credential row id is exact; identity is the fallback for a
    // snapshot read before the credential store was.
    const rank = ranks.find((entry) => entry.account.credentialId === row.id)
      ?? (row.identity !== null
        ? ranks.find((entry) => entry.account.id === row.identity || entry.account.identity === row.identity)
        : undefined);
    // AuthStorage's own disabled/blocked state is authoritative — it is the
    // source lib/usage's snapshot itself was built from — and only falls
    // through to the ranked quota state when neither applies. A disabled row
    // whose login ended reads "signed_out": signing in again is the one fix,
    // which a bare "disabled" never said.
    const state: UsageAccountService = row.disabledCause !== null
      ? (isSignedOutCause(row.disabledCause) ? "signed_out" : "disabled")
      : blockedUntil !== null ? "limited" : (rank?.state ?? "standby");
    return {
      id: String(row.id),
      label: row.identity ?? providerName,
      position,
      state,
      planType: rank?.account.planType ?? null,
      resetsAt: state === "limited" ? (blockedUntil ?? rank?.binding?.resetsAt ?? null) : null,
      loginEndsAt: row.loginEndsAt ?? null,
      canRemove: true,
    };
  });
}

export function createOmpProviderLogins(overrides: OmpProviderLoginDeps = {}): ProviderLoginSurface {
  const deps = { ...defaultDeps, ...overrides };

  async function list(): Promise<ProviderLoginList> {
    try {
      const providers = await deps.listProviders();
      let credentials: OmpCredentialRow[] | null = null;
      try {
        const snapshot = await deps.listCredentials();
        if (snapshot.available) credentials = snapshot.credentials;
      } catch {
        // accounts stays undefined below — the row renders exactly as it did
        // before per-account listing existed.
      }
      let usageAccounts: UsageAccount[] = [];
      if (credentials) {
        try { usageAccounts = (await deps.listUsage()).accounts; } catch {
          // Every stored credential still lists; without quota it just ranks
          // as "standby" instead of naming which one is actually serving.
        }
      }
      // An unreadable version flags nothing: the engine's own refusal (explainLoginError) still decides.
      const version = await deps.engineVersion().catch(() => null);
      const listed = providers
        .filter((provider) => provider.available !== false)
        .map((provider) => {
          const accounts = credentials ? buildProviderAccounts(credentials, usageAccounts, provider.id, provider.name) : undefined;
          return {
            id: provider.id,
            name: provider.name,
            authenticated: provider.authenticated,
            kind: "oauth" as const,
            // omp's AuthStorage is Cody's own to edit (lib/harness/omp-credentials.ts);
            // logout only offers itself when there is a stored credential to remove.
            canLogout: accounts !== undefined && accounts.length > 0,
            ...(accounts ? { accounts, multiAccount: accounts.length > 1 } : {}),
            // The sign-in needs a typed answer omp cannot take over RPC: the panel
            // points at the omp terminal instead of offering a button that fails.
            ...(isTerminalOnlyLogin(provider.id, version) ? { terminalOnly: true } : {}),
          };
        });
      // A stored credential whose provider the roster does not list at all (the Gemini CLI and
      // Antigravity sign-ins an older omp saved, absent from the roster since 19.2.1) would be invisible
      // and could never be removed. List it as what it is: a connected account with a Remove button.
      // Cody's own Claude API credits keys (`anthropic-api`, `anthropic-api-2`, …) are never in omp's
      // roster on purpose: they belong to the Anthropic row's "API credits (backup)" section, and a
      // Remove here would silently break the backup chain.
      const rostered = new Set(providers.map((provider) => provider.id));
      const stored = credentials ?? [];
      const stranded = [...new Set(stored.map((row) => row.provider))]
        .filter((providerId) => !rostered.has(providerId) && claudeCreditsSlot(providerId) === null)
        .map((providerId) => {
          const accounts = buildProviderAccounts(stored, usageAccounts, providerId, providerId);
          return {
            id: providerId,
            name: `${providerId} (no longer offered by omp)`,
            authenticated: true,
            kind: "oauth" as const,
            canLogout: true,
            accounts,
            multiAccount: accounts.length > 1,
          };
        });
      return { providers: [...listed, ...stranded] };
    } catch (error) {
      return { providers: [], reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async function login(providerId: string, ui: ProviderLoginUi): Promise<void> {
    // The user has ONE paste box, and two things can be waiting on it: omp's
    // input request, and the watch for a value pasted before omp asks. The
    // route's channel is first-come-first-served, so a value can land on the
    // watch while an input request is outstanding — it must answer that
    // request, not sit in a buffer while omp waits fifteen minutes.
    let pendingInputId: string | null = null;
    let bufferedValue: string | null = null;
    let child: LoginRpcChild | null = null;

    const answer = (id: string, value: string) => {
      child?.sendFrame({ type: "extension_ui_response", id, value });
    };
    const deliver = (value: string) => {
      if (pendingInputId !== null) {
        const id = pendingInputId;
        pendingInputId = null;
        answer(id, value);
      } else {
        bufferedValue = value;
      }
    };
    const watchForPaste = () => {
      ui.onManualInput().then((value) => { deliver(value); watchForPaste(); }).catch(() => {});
    };

    const handleFrame = (frame: RpcFrame) => {
      if (frame.type !== "extension_ui_request") return;
      const method = frame.method;
      if (method === "open_url") {
        ui.onUrl(String(frame.url ?? ""), typeof frame.instructions === "string" ? frame.instructions : null);
        watchForPaste();
      } else if (method === "input") {
        const id = String(frame.id);
        if (bufferedValue !== null) {
          const value = bufferedValue;
          bufferedValue = null;
          answer(id, value);
          return;
        }
        pendingInputId = id;
        void ui.onPrompt(
          typeof frame.title === "string" ? frame.title : "Enter the authorization code",
          typeof frame.placeholder === "string" ? frame.placeholder : null,
        ).then((value) => {
          // The prompt's own answer, unless the paste watch already answered
          // it. A prompt answered that way is left waiting on the channel and
          // would take the NEXT submission: that value belongs to whichever
          // request is outstanding now (a second `input` in the same login,
          // like Cloudflare's account id), or is held for the next one.
          deliver(value);
        }).catch(() => {});
      } else if (method === "notify") {
        if (typeof frame.message === "string") ui.onProgress(frame.message);
      } else if (method === "cancel") {
        // omp withdrew its request (it got the code another way); a value
        // typed for it later is kept for the next request.
        if (pendingInputId !== null && String(frame.targetId) === pendingInputId) pendingInputId = null;
      }
    };

    child = deps.createChild(handleFrame);
    const running = child;
    const onAbort = () => { void running.dispose(); };
    ui.signal.addEventListener("abort", onAbort);
    try {
      await running.waitReady(READY_TIMEOUT_MS);
      try {
        await running.sendCommand({ type: "login", providerId }, LOGIN_TIMEOUT_MS);
      } catch (error) {
        throw explainLoginError(providerId, error);
      }
      deps.afterLogin(providerId);
    } finally {
      ui.signal.removeEventListener("abort", onAbort);
      void running.dispose();
    }
  }

  async function logout(providerId: string): Promise<{ removed: boolean; count: number }> {
    const outcome = await deps.removeProvider(providerId);
    if (outcome.code) throw new Error(outcome.message ?? `Cody could not disconnect "${providerId}".`);
    disposeUtilityRpc();
    return { removed: outcome.removed, count: outcome.count ?? 0 };
  }

  function credentialIdOf(accountId: string): number {
    const credentialId = Number(accountId);
    if (!Number.isSafeInteger(credentialId)) throw new Error(`"${accountId}" is not a valid account id.`);
    return credentialId;
  }

  async function removeAccount(providerId: string, accountId: string): Promise<{ removed: boolean; providerRemoved: boolean }> {
    const outcome = await deps.removeCredential(providerId, credentialIdOf(accountId));
    if (outcome.code) throw new Error(outcome.message ?? `Cody could not remove that ${providerId} account.`);
    disposeUtilityRpc();
    return { removed: outcome.removed, providerRemoved: outcome.providerRemoved };
  }

  const makeAccountPrimary = async (providerId: string, accountId: string) => deps.makePrimary(providerId, credentialIdOf(accountId));

  return { list, login, logout, removeAccount, makeAccountPrimary };
}

export const ompProviderLogins: ProviderLoginSurface = createOmpProviderLogins();
