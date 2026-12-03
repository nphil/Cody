import { isAbsolute, relative } from "path";
import { getToolsDir, probeEngineVersion } from "./engine-bin";
import { EngineInstallError, installEngine, isEngineInstalling, packageNameFromSpec, subscribeInstall, uninstallEngine } from "./install";
import type { HarnessAdapter, ProviderLoginSurface, ProviderLoginUi } from "./types";

/**
 * Install and removal for a per-chat engine that is an npm package pair
 * (Claude Code, Codex): the same install the app-wide engine card runs
 * (lib/harness/install.ts), reached through `PerChatEngine.install`/`remove`.
 */

/** Install or update the engine, then prove its binary runs. Progress lines come from npm's own output. */
export async function installNpmPerChatEngine(adapter: HarnessAdapter, onProgress?: (line: string) => void): Promise<{ version: string }> {
  if (!adapter.installSpec) throw new Error(`${adapter.displayName} cannot be installed by Cody.`);
  // An unreadable version is undefined, not null: a retry against a broken engine must not overwrite the recorded revert target.
  const currentVersion = (await adapter.getVersion().catch(() => null)) ?? undefined;
  const currentEngineVersion = adapter.engineCli ? await adapter.engineCli.getVersion().catch(() => null) : null;
  const done = installEngine({
    id: adapter.id,
    installSpec: adapter.installSpec,
    binaryName: adapter.binaryName,
    currentVersion,
    currentEngineVersion,
    installAlso: adapter.installAlso,
    skipNativeOptional: adapter.skipNativeOptional,
    engineEnv: adapter.engineEnv?.bind(adapter),
    versionArgs: adapter.versionArgs,
    healthArgs: adapter.healthArgs,
  });
  let unsubscribe = () => {};
  if (onProgress) {
    let pending = "";
    unsubscribe = subscribeInstall(adapter.id, (event) => {
      if (event.type !== "log") return;
      const lines = (pending + event.chunk).split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) onProgress(line);
    });
  }
  try {
    await done;
  } catch (error) {
    const detail = error instanceof EngineInstallError ? error.detail : "";
    throw new Error(`${error instanceof Error ? error.message : String(error)}${detail ? `\n${detail}` : ""}`);
  } finally {
    unsubscribe();
  }
  const binary = adapter.resolveBinary();
  const probe = binary
    ? await probeEngineVersion(binary, adapter.healthArgs ?? adapter.versionArgs, adapter.engineEnv?.())
    : { version: null, error: `The installer finished but no ${adapter.binaryName} binary is installed.` };
  if (!probe.version) {
    throw new Error(`${adapter.displayName} was installed but its binary does not run: ${probe.error ?? "no version reported"}`);
  }
  onProgress?.(`${adapter.displayName} ${probe.version} runs.`);
  return { version: (await adapter.getVersion()) ?? probe.version };
}

/**
 * Uninstall what Cody installed. A copy on PATH or behind an env override is
 * the operator's, so it is left alone and said so.
 */
export async function removeNpmPerChatEngine(adapter: HarnessAdapter): Promise<{ removed: boolean; detail?: string }> {
  if (!adapter.installSpec) return { removed: false };
  if (isEngineInstalling(adapter.id)) throw new Error(`${adapter.displayName} is installing right now; wait for it to finish.`);
  const bin = adapter.resolveBinary();
  if (!bin) return { removed: false };
  if (!isCodyInstalledBinary(adapter)) {
    return { removed: false, detail: `${adapter.displayName} at ${bin} was not installed by Cody, so it was left alone.` };
  }
  await uninstallEngine({
    id: adapter.id,
    packageName: packageNameFromSpec(adapter.installSpec),
    alsoPackageNames: adapter.installAlso?.map(packageNameFromSpec),
    binaryName: adapter.binaryName,
  });
  return { removed: true };
}

/** Whether Cody's own tools directory holds this engine's binary (so Remove can act on it). */
export function isCodyInstalledBinary(adapter: HarnessAdapter): boolean {
  const bin = adapter.resolveBinary();
  if (!bin) return false;
  const rel = relative(getToolsDir(), bin);
  return !(rel === "" || rel.startsWith("..") || isAbsolute(rel));
}

const SIGN_IN_TTL_MS = 30_000;

/**
 * Sign-in state for a per-chat engine, read from the engine's own login
 * surface (claude-login.ts, codex-login.ts) and remembered for 30 seconds,
 * because /api/info and Settings ask often and the check starts a CLI. The
 * returned `logins` is the same surface with a login/logout that forgets the
 * remembered answer, so the card reads the new state right after.
 */
export function trackSignIn(surface: ProviderLoginSurface): {
  logins: ProviderLoginSurface;
  signInStatus(): Promise<{ signedIn: boolean; account?: string | null }>;
} {
  let cached: { at: number; value: { signedIn: boolean } } | null = null;
  const forget = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    try {
      return await call(...args);
    } finally {
      cached = null;
    }
  };
  const logins: ProviderLoginSurface = {
    list: () => surface.list(),
    login: forget((providerId: string, ui: ProviderLoginUi) => surface.login(providerId, ui)),
    ...(surface.logout ? { logout: forget((providerId: string) => surface.logout!(providerId)) } : {}),
    ...(surface.removeAccount ? { removeAccount: forget((providerId: string, accountId: string) => surface.removeAccount!(providerId, accountId)) } : {}),
  };
  return {
    logins,
    async signInStatus() {
      if (cached && Date.now() - cached.at < SIGN_IN_TTL_MS) return cached.value;
      const list = await surface.list();
      const value = { signedIn: list.providers.some((provider) => provider.authenticated) };
      cached = { at: Date.now(), value };
      return value;
    },
  };
}
