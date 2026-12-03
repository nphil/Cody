import { spawn, type ChildProcess } from "child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import path from "path";
import { Readable, Writable } from "stream";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import packageJson from "../../package.json";
import { interactiveBridgeServers } from "../display/engine-tools";
import { getAgentDir as getCodyAgentDir } from "../omp/paths";
import {
  AcpEngineSession,
  readConfigOptionModels,
  readThoughtSurface,
  type AcpModelSurface,
} from "./acp-session";
import { agyBinLink, installAgy, removeAgy } from "./antigravity-install";
import {
  ANTIGRAVITY_SIGN_IN_HINT,
  antigravityLogins,
  invalidateAgySignIn,
  readAgySignIn,
} from "./antigravity-login";
import { engineChildEnv } from "./provider-keys";
import { getEngineVersion, getToolsDir, invalidateEngineBinCache, probeEngineVersion, resolveEngineBin } from "./engine-bin";
import type { PerChatAdmin } from "./per-chat";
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
const PROBE_TIMEOUT_MS = 30_000;

/** Antigravity's binary: CODY_AGY_BIN, then <toolsDir>/bin/agy, then PATH. */
function agyBin(): string | null {
  return resolveEngineBin("agy", "AGY");
}

// ---------------------------------------------------------------------------
// Model cache

interface ModelCache {
  models: PerChatModel[];
}

let modelCache: { file: string; mtimeMs: number; value: PerChatModel[] } | null = null;

function modelsFile(): string {
  return path.join(getCodyAgentDir(), MODELS_FILE);
}

function readModelCache(): PerChatModel[] {
  const file = modelsFile();
  let mtimeMs: number;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return [];
  }
  if (modelCache && modelCache.file === file && modelCache.mtimeMs === mtimeMs) return modelCache.value;
  let value: PerChatModel[] = [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    const list = parsed && typeof parsed === "object" ? (parsed as { models?: unknown }).models : null;
    if (Array.isArray(list)) {
      value = list.flatMap((entry): PerChatModel[] => {
        if (!entry || typeof entry !== "object") return [];
        const { id, name, thinkingLevels } = entry as Record<string, unknown>;
        if (typeof id !== "string" || !id) return [];
        return [{
          id,
          name: typeof name === "string" && name ? name : id,
          thinkingLevels: Array.isArray(thinkingLevels) ? thinkingLevels.filter((level): level is string => typeof level === "string") : [],
        }];
      });
    }
  } catch {
    value = [];
  }
  modelCache = { file, mtimeMs, value };
  return value;
}

/**
 * Remember what the account offers, from the selectors a real session just
 * published. Thinking levels are only published for the model the session runs,
 * so a model never seen running borrows the ladder of the one that was.
 * Written only when something changed.
 */
export function recordAntigravityOptions(surface: { models: AcpModelSurface | null; thought: AcpModelSurface | null }): void {
  if (!surface.models || surface.models.options.length === 0) return;
  const previous = new Map(readModelCache().map((model) => [model.id, model]));
  const ladder = surface.thought?.options.map((option) => option.value) ?? [];
  const next: PerChatModel[] = surface.models.options.map((option) => {
    const known = previous.get(option.value)?.thinkingLevels ?? [];
    const levels = option.value === surface.models?.current && ladder.length > 0
      ? ladder
      : known.length > 0 ? known : ladder;
    return { id: option.value, name: option.name, thinkingLevels: levels };
  });
  const body: ModelCache = { models: next };
  const text = JSON.stringify(body, null, 2);
  const file = modelsFile();
  try {
    if (existsSync(file) && readFileSync(file, "utf8") === text) return;
    mkdirSync(path.dirname(file), { recursive: true });
    const staged = `${file}.${process.pid}.tmp`;
    writeFileSync(staged, text);
    renameSync(staged, file);
  } catch {
    // A cache that cannot be written is only a slower picker.
  }
}

// ---------------------------------------------------------------------------
// Prompt-less probe: initialize + session/new + close, to learn the models.

/**
 * Ask agy which models its account offers WITHOUT sending a prompt:
 * initialize, session/new, then close. It touches no chat row, sends no
 * `_meta` and no MCP servers, and kills the process afterwards. Resolves with
 * the number of models found; rejects with agy's own words when it cannot.
 */
export async function refreshAntigravityModels(): Promise<number> {
  const bin = agyBin();
  if (!bin) throw new Error("Antigravity is not installed. Install it in Settings → Engines.");
  const child = spawn(bin, ["acp"], { cwd: tmpdir(), env: engineChildEnv(), stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), PROBE_TIMEOUT_MS);
  // A binary that cannot start (missing, not executable) is an 'error' event, not an exception.
  const spawnFailed = Promise.withResolvers<never>();
  spawnFailed.promise.catch(() => {});
  child.once("error", (error) => spawnFailed.reject(error));
  try {
    return await Promise.race([probeModels(child), spawnFailed.promise]);
  } catch (error) {
    const detail = stderr.trim();
    throw new Error(`${error instanceof Error ? error.message : String(error)}${detail ? `\n${detail}` : ""}`);
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
  }
}

async function probeModels(child: ChildProcess): Promise<number> {
  if (!child.stdout || !child.stdin) throw new Error("agy has no stdio pipes");
  const app = new ClientApp();
  const connection = app.connect(ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  ));
  await connection.agent.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: "Cody", title: "Cody", version: packageJson.version },
  });
  let created: unknown;
  try {
    created = await connection.agent.request("session/new", { cwd: tmpdir(), mcpServers: [] });
  } catch (error) {
    const failure = error as { code?: unknown } | null;
    if (failure?.code === -32000) throw new Error(ANTIGRAVITY_SIGN_IN_HINT);
    throw error;
  }
  const sessionId = (created as { sessionId?: unknown } | null)?.sessionId;
  const configOptions = (created as { configOptions?: unknown } | null)?.configOptions;
  const models = readConfigOptionModels(configOptions);
  if (typeof sessionId === "string") {
    await connection.agent.request("session/close", { sessionId }).catch(() => {});
  }
  connection.close();
  if (!models) throw new Error("Antigravity did not list any models.");
  recordAntigravityOptions({ models, thought: readThoughtSurface(configOptions) });
  return models.options.length;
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
      // Cody's own bridge, narrowed to the tools that make sense for a chat a
      // person drives by hand (lib/display/engine-tools.ts).
      mcpServers: (id) => interactiveBridgeServers(id),
      clientName: "Cody",
      thoughtLevelOption: true,
      planUpdates: true,
      usageUpdates: true,
      titleUpdates: true,
      promptSteers: true,
      authRequiredMessage: ANTIGRAVITY_SIGN_IN_HINT,
      setupHint: `${ANTIGRAVITY_SIGN_IN_HINT}, then try again.`,
      onConfigOptions: recordAntigravityOptions,
    },
    options,
  );
}

const perChat: PerChatEngine & PerChatAdmin = {
  interactiveOnly: true,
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
    subagents: false,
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
};
