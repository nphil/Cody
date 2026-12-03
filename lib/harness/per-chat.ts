import { getHarnessById } from "./index";
import type { HarnessAdapter, HarnessCapabilities, PerChatModel } from "./types";

/**
 * What an engine that runs per chat can do beyond `PerChatEngine`, for the
 * admin route (/api/engines/per-chat). Kept out of types.ts so the shared
 * contract stays small: an adapter that offers these simply carries the
 * methods on its `perChat` object.
 */
export interface PerChatAdmin {
  /** Ask the engine what models its account offers, without sending any prompt. Resolves with how many. */
  refreshModels(): Promise<number>;
  /** Remove what Cody installed under its own tools directory. `removed:false` when there was nothing of Cody's to remove. */
  remove(): Promise<{ removed: boolean; detail?: string }>;
  /** Whether Remove would act on something of Cody's (omitted: always). npm engines answer false for a copy Cody did not install. */
  canRemove?(): boolean;
}

/** One row of GET /api/engines/per-chat (and of /api/info `secondaryEngines`). */
export interface PerChatEngineInfo {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  signedIn: boolean;
  account: string | null;
  interactiveOnly: boolean;
  /** One line for the Settings card. */
  tagline: string;
  /** Whether Settings should offer Remove (an admin action; false for a copy Cody did not install). */
  removable: boolean;
  /** The provider id the sign-in card starts a login for. */
  loginProviderId: string;
  capabilities: HarnessCapabilities;
  models: PerChatModel[];
}

/** The per-chat adapter with this id, or null for an unknown id or an engine that is not per-chat. */
export function perChatAdapterById(id: string): HarnessAdapter | null {
  const adapter = getHarnessById(id);
  return adapter?.perChat ? adapter : null;
}

export function perChatAdminOf(adapter: HarnessAdapter): PerChatAdmin | null {
  const perChat = adapter.perChat as Partial<PerChatAdmin> | undefined;
  return perChat && typeof perChat.refreshModels === "function" && typeof perChat.remove === "function"
    ? { refreshModels: () => perChat.refreshModels!(), remove: () => perChat.remove!(), canRemove: perChat.canRemove?.bind(perChat) }
    : null;
}

/**
 * The facts about one per-chat engine. An engine that is not installed costs
 * nothing: no process is started and no file is read.
 */
export async function describePerChatEngine(adapter: HarnessAdapter): Promise<PerChatEngineInfo> {
  const perChat = adapter.perChat;
  const base = {
    id: adapter.id,
    name: adapter.displayName,
    interactiveOnly: perChat?.interactiveOnly === true,
    tagline: adapter.tagline,
    loginProviderId: perChat?.loginProviderId ?? adapter.id,
    capabilities: adapter.capabilities,
  };
  if (!perChat || adapter.resolveBinary() === null) {
    return { ...base, installed: false, version: null, signedIn: false, account: null, models: [], removable: false };
  }
  const [version, status] = await Promise.all([adapter.getVersion(), perChat.signInStatus()]);
  const admin = perChatAdminOf(adapter);
  return {
    ...base,
    installed: true,
    version,
    signedIn: status.signedIn,
    account: status.account ?? null,
    models: [...perChat.cachedModels()],
    removable: admin !== null && (admin.canRemove?.() ?? true),
  };
}
