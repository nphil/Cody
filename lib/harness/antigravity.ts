import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import path from "path";
import { codyAcpMcpServers } from "./engine-mcp";
import { AcpEngineSession } from "./acp-session";
import { antigravityHelperSource } from "./antigravity-helpers";
import { agyBinLink, installAgy, removeAgy } from "./antigravity-install";
import {
  ANTIGRAVITY_SIGN_IN_HINT,
  antigravityLogins,
  invalidateAgySignIn,
  readAgySignIn,
} from "./antigravity-login";
import { getEngineVersion, getToolsDir, invalidateEngineBinCache, probeEngineVersion, resolveEngineBin } from "./engine-bin";
import type { PerChatAdmin } from "./per-chat";
import { getAgentDir } from "../omp/paths";
import { createPerChatModelCache, probeAcpModels } from "./per-chat-models";
import type { EngineSession, EngineSessionOptions, HarnessAdapter, PerChatEngine, PerChatModel } from "./types";

/**
 * Antigravity (Google's `agy`) as a PER-CHAT engine: it runs single chats
 * beside the active engine and is never the app-wide one.
 *
 * Google's rules for a consumer sign-in (checked 2026-12-02) shape every line
 * here, and lib/harness/antigravity.test.mjs pins them:
 *  - agy is launched UNMODIFIED as `agy acp`: no flags, no agent override.
 *  - Cody sends no system prompt (`_meta`) at session/new or session/load, and
 *    a prompt carries only what the person typed or attached.
 *  - Cody never reads agy's token files and never calls Google itself; agy
 *    alone talks to Google, and signed-in state is asked of agy.
 *  - A person sends every prompt (`interactiveOnly`): the server-side refusal
 *    lives in lib/interactive-only.ts, not here.
 *
 * Nothing in this module runs at import: no probe, no timer, no file read. An
 * instance without Antigravity installed pays nothing.
 */

const ENGINE_ID = "antigravity";
const ENGINE_NAME = "Antigravity";
const MODELS_FILE = "cody-antigravity-models.json";
const MODE_FILE = "cody-antigravity-mode.json";
/** agy's MCP client gives every tool call 3 minutes ("MCP tool call to server ... timed out after 3m0s"); not configurable through ACP. */
const AGY_MCP_CALL_LIMIT_SECONDS = 180;


/** Antigravity's binary: CODY_AGY_BIN, then <toolsDir>/bin/agy, then PATH. */
function agyBin(): string | null {
  return resolveEngineBin("agy", "AGY");
}

// ---------------------------------------------------------------------------
// Model cache

const agyModels = createPerChatModelCache(MODELS_FILE);

/** Remember what the account offers, from the selectors a real session just published. */
export const recordAntigravityOptions = agyModels.record;

function readModelCache(): PerChatModel[] {
  return agyModels.read();
}


/**
 * Ask agy which models its account offers WITHOUT sending a prompt (see
 * probeAcpModels). Resolves with the number of models found.
 */
export function refreshAntigravityModels(): Promise<number> {
  return probeAcpModels({
    name: ENGINE_NAME,
    bin: agyBin(),
    // Exactly `agy acp`, as in a chat.
    args: ["acp"],
    notInstalledMessage: "Antigravity is not installed. Install it in Settings → Engines.",
    signInHint: ANTIGRAVITY_SIGN_IN_HINT,
    record: recordAntigravityOptions,
  });
}

// ---------------------------------------------------------------------------
// Remembered approval mode

/** The mode the person last picked in a Cody chat, kept server-side so the next chat starts there. */
function modeFile(): string {
  return path.join(getAgentDir(), MODE_FILE);
}

function rememberedMode(): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(modeFile(), "utf8"));
    const mode = parsed && typeof parsed === "object" ? (parsed as { mode?: unknown }).mode : null;
    return typeof mode === "string" && mode ? mode : null;
  } catch {
    return null;
  }
}

function rememberMode(mode: string): void {
  try {
    mkdirSync(getAgentDir(), { recursive: true });
    writeFileSync(modeFile(), `${JSON.stringify({ mode })}\n`);
  } catch {
    // The choice still applies to this chat; it just is not remembered.
  }
}

// ---------------------------------------------------------------------------
// Adapter

export function createAntigravitySession(options: EngineSessionOptions): EngineSession {
  const binaryPath = agyBin();
  if (!binaryPath) {
    throw new Error("Antigravity is not installed. Install it in Settings → Engines, or set CODY_AGY_BIN.");
  }
  return new AcpEngineSession(
    {
      id: ENGINE_ID,
      name: ENGINE_NAME,
      binaryPath,
      // Exactly `agy acp`: no --agent, no --dangerously-skip-permissions, no --ide-mcp-port.
      args: ["acp"],
      // Cody's tools through the ONE ACP builder (lib/harness/engine-mcp.ts).
      // None of them can prompt this chat: every tool that targets a chat
      // refuses an Antigravity one where it acts (lib/interactive-only.ts), so
      // there is no list of tools to keep in step with that rule. agy honours
      // tools/list_changed, so the hardware tools wait for hardware. agy ends any one
      // MCP tool call at 3 minutes (its client's fixed deadline, which ACP cannot
      // change), so a worker job is handed back before that and collected with
      // wait_for_worker_job (lib/workers/jobs.ts).
      mcpServers: (id) => codyAcpMcpServers(id, { engineLabel: "Antigravity", extras: true, lazyDeviceTools: true, callLimitSeconds: AGY_MCP_CALL_LIMIT_SECONDS }),
      clientName: "Cody",
      thoughtLevelOption: true,
      planUpdates: true,
      usageUpdates: true,
      titleUpdates: true,
      promptSteers: true,
      // agy's questions arrive as `elicitation/create` forms when the client advertises them; Cody shows each as the
      // question card an omp `ask` gets and answers the request, never with a prompt.
      elicitation: true,
      // agy's own approval modes, set through its `mode` config option. Only a mode the
      // person picked in Cody is re-applied; otherwise agy's own settings decide.
      modeConfigOption: true,
      preferredMode: rememberedMode,
      onModeChosen: rememberMode,
      modeNames: { auto: "Auto: no approvals" },
      // agy's helpers run inside agy and are logged under its own brain directory (antigravity-helpers.ts).
      helperSource: (parentId) => antigravityHelperSource({ provider: ENGINE_ID, parentId }),
      replaysHistory: true,
      traceByDefault: true,
      authRequiredMessage: ANTIGRAVITY_SIGN_IN_HINT,
      setupHint: `${ANTIGRAVITY_SIGN_IN_HINT}, then try again.`,
      onConfigOptions: recordAntigravityOptions,
    },
    options,
  );
}

/**
 * Where agy lists skills from on its own (its bundled docs; `.agents/skills` and
 * `~/.agents/skills` also confirmed in a live session): `~/.agents/skills` for every chat, and the four folder
 * spellings in the chat's directory and each parent up to the repository root.
 * A skill under any other folder (Cody's managed-skills, `.claude/skills`...)
 * reaches the chat through the `skill` tool of the cody_extras bridge.
 */
function agySkillRoots(cwd: string): string[] {
  const roots = [path.join(homedir(), ".agents", "skills")];
  let dir = path.resolve(cwd);
  for (;;) {
    for (const folder of [".agents", "_agents", ".agent", "_agent"]) roots.push(path.join(dir, folder, "skills"));
    const parent = path.dirname(dir);
    if (existsSync(path.join(dir, ".git")) || parent === dir) break;
    dir = parent;
  }
  return roots;
}

const perChat: PerChatEngine & PerChatAdmin = {
  interactiveOnly: true,
  appWide: false,
  loginProviderId: ENGINE_ID,
  async install(onProgress) {
    const toolsDir = getToolsDir();
    const { version } = await installAgy({ toolsDir, onProgress });
    // The link is the bin CODY resolves first; drop what was cached about the old one.
    invalidateEngineBinCache("agy");
    invalidateAgySignIn();
    const bin = resolveEngineBin("agy", "AGY");
    if (!bin) throw new Error("Antigravity was downloaded but could not be found afterwards.");
    const probed = await probeEngineVersion(bin);
    if (!probed.version) throw new Error(`The installed Antigravity does not run: ${probed.error ?? "no version reported"}`);
    onProgress?.(`Antigravity ${probed.version} runs.`);
    return { version };
  },
  signInStatus: () => readAgySignIn(agyBin()),
  cachedModels: () => (agyBin() ? readModelCache() : []),
  nativeSkillRoots: agySkillRoots,
  refreshModels: refreshAntigravityModels,
  async remove() {
    const bin = agyBin();
    const link = agyBinLink(getToolsDir());
    const outcome = await removeAgy(getToolsDir());
    invalidateEngineBinCache("agy");
    invalidateAgySignIn();
    if (!outcome.removed && bin) {
      return { removed: false, detail: `Antigravity at ${bin} was not installed by Cody (expected ${link}), so it was left alone.` };
    }
    return { removed: outcome.removed };
  },
};

export const antigravityHarness: HarnessAdapter = {
  id: ENGINE_ID,
  displayName: ENGINE_NAME,
  shortName: ENGINE_NAME,
  binaryName: "agy",
  tagline: "Google's coding agent. Runs single chats beside your main engine.",
  experimental: true,
  versionArgs: ["--version"],
  // The agy release this Cody build was audited against.
  verifiedVersion: "1.5.22",
  authHint: "Sign in to Antigravity in Settings → Providers. It uses your Google account.",
  capabilities: {
    liveSessions: true,
    models: false,
    skills: false,
    plugins: false,
    mcp: false,
    nativeSettings: false,
    configEditor: false,
    updates: false,
    chatExtras: false,
    fastMode: false,
    advisor: false,
    // Its helper agents ride the Subagents panel (acp-subagents.ts); no other omp extra comes with it.
    subagents: true,
    providerLogin: true,
  },
  resolveBinary: agyBin,
  getVersion: () => getEngineVersion("agy", "AGY"),
  getAgentDir: () => path.join(homedir(), ".gemini", "antigravity-cli"),
  getSessionsDir: () => path.join(homedir(), ".gemini", "antigravity-cli"),
  createSession: createAntigravitySession,
  providerLogins: antigravityLogins(agyBin, () => {
    // First fill of the model list right after a sign-in; best effort.
    void refreshAntigravityModels().catch(() => {});
  }),
  perChat,
  replaysHistory: true,
};
