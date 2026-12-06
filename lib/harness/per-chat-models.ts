import { spawn, type ChildProcess } from "child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { Readable, Writable } from "stream";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import packageJson from "../../package.json";
import { getAgentDir as getCodyAgentDir } from "../omp/paths";
import { readModelSurface, readThoughtSurface, type AcpModelSurface } from "./acp-session";
import { engineChildEnv } from "./provider-keys";
import type { PerChatModel } from "./types";

/**
 * What a per-chat engine offers in the new-chat picker, remembered from the
 * selectors a real session published (so nothing is asked of the engine until
 * a chat has run), plus the prompt-less probe behind "Refresh models". Shared
 * by every per-chat engine that speaks ACP; each keeps its own cache file.
 */

export interface PerChatModelSurface {
  models: AcpModelSurface | null;
  thought: AcpModelSurface | null;
}

export interface PerChatModelCache {
  /** The cached list, re-read only when the file changed. */
  read(): PerChatModel[];
  /** Remember what the account offers, from a session's published selectors. Written only when something changed. */
  record(surface: PerChatModelSurface): void;
}

export function createPerChatModelCache(fileName: string): PerChatModelCache {
  let memo: { file: string; mtimeMs: number; value: PerChatModel[] } | null = null;
  const modelsFile = () => path.join(getCodyAgentDir(), fileName);

  function read(): PerChatModel[] {
    const file = modelsFile();
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      return [];
    }
    if (memo && memo.file === file && memo.mtimeMs === mtimeMs) return memo.value;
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
    memo = { file, mtimeMs, value };
    return value;
  }

  /**
   * Thinking levels are only published for the model the session runs: that
   * model's answer is the truth, including "none" (Antigravity's Orchestrator
   * has no levels). A model never seen running borrows the ladder of the one
   * that was.
   */
  function record(surface: PerChatModelSurface): void {
    if (!surface.models || surface.models.options.length === 0) return;
    const previous = new Map(read().map((model) => [model.id, model]));
    const ladder = surface.thought?.options.map((option) => option.value) ?? [];
    const next: PerChatModel[] = surface.models.options.map((option) => {
      const seen = previous.get(option.value);
      const levels = option.value === surface.models?.current
        ? ladder
        : seen ? seen.thinkingLevels : ladder;
      return { id: option.value, name: option.name, thinkingLevels: levels };
    });
    const text = JSON.stringify({ models: next }, null, 2);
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

  return { read, record };
}

const PROBE_TIMEOUT_MS = 30_000;

export interface ModelProbeSpec {
  /** Display name, for error text. */
  name: string;
  /** Resolved binary; null means not installed. */
  bin: string | null;
  args: readonly string[];
  /** Extra environment on top of the sanitised engine child env. */
  env?: Record<string, string>;
  notInstalledMessage: string;
  /** Said instead of the raw error when session/new answers -32000 (not signed in). */
  signInHint?: string;
  record(surface: PerChatModelSurface): void;
}

/**
 * Ask an ACP engine which models its account offers WITHOUT sending a prompt:
 * initialize, session/new, then close. It touches no chat row, sends no `_meta`
 * and no MCP servers, and kills the process afterwards. Resolves with the
 * number of models found; rejects with the engine's own words when it cannot.
 */
export async function probeAcpModels(spec: ModelProbeSpec): Promise<number> {
  if (!spec.bin) throw new Error(spec.notInstalledMessage);
  const child = spawn(spec.bin, [...spec.args], { cwd: tmpdir(), env: { ...engineChildEnv(), ...spec.env }, stdio: ["pipe", "pipe", "pipe"] });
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
    return await Promise.race([probe(child, spec), spawnFailed.promise]);
  } catch (error) {
    const detail = stderr.trim();
    throw new Error(`${error instanceof Error ? error.message : String(error)}${detail ? `\n${detail}` : ""}`);
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
  }
}

async function probe(child: ChildProcess, spec: ModelProbeSpec): Promise<number> {
  if (!child.stdout || !child.stdin) throw new Error(`${path.basename(spec.bin ?? spec.name)} has no stdio pipes`);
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
    if (spec.signInHint && failure?.code === -32000) throw new Error(spec.signInHint);
    throw error;
  }
  const sessionId = (created as { sessionId?: unknown } | null)?.sessionId;
  const models = readModelSurface(created);
  if (typeof sessionId === "string") {
    await connection.agent.request("session/close", { sessionId }).catch(() => {});
  }
  connection.close();
  if (!models) throw new Error(`${spec.name} did not list any models.`);
  spec.record({ models, thought: readThoughtSurface((created as { configOptions?: unknown } | null)?.configOptions) });
  return models.options.length;
}
