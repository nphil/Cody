import { existsSync, readFileSync } from "fs";
import { parse } from "yaml";
import { getAgentDir, getSettingsPath } from "../omp/paths";
import { isRecord } from "../type-guards";
import path from "path";

/**
 * The omp memory settings Cody follows when an engine other than omp reads or writes the same long-term
 * memory (docs/agents/memory.md). Read from omp's own config.yml, the way the rest of
 * Cody reads it; defaults are omp's own (a fresh install has the backend off, so nothing is offered).
 */
export interface MemorySettings {
  /** Only `mnemopi` is shared; every other backend (off, local, hindsight, sharpshooter) means this feature is off. */
  enabled: boolean;
  scoping: "global" | "per-project" | "per-project-tagged";
  /** Configured bank prefix, omp's `mnemopi.bank`. */
  bank: string | undefined;
  /** Where the database lives: omp's `mnemopi.dbPath`, else `<agent dir>/memories/mnemopi/mnemopi.db`. */
  dbPath: string;
  noEmbeddings: boolean;
  embeddingModel: string;
  embeddingQueryPrefix: string | undefined;
  embeddingInputType: boolean;
  /** omp 19.5.1 `mnemopi.denseMinCosine`: the cosine floor for dense recall hits. Unset leaves it to mnemopi (its own env variable, then the model's default). */
  denseMinCosine: number | undefined;
  enhancedRecall: boolean;
  recallLimit: number;
  autoRetain: boolean;
  retainEveryNTurns: number;
  /** Set when the config asks for something this reader does not do (a remote embedding service): the feature is then off, with this as the reason. */
  unsupported: string | undefined;
}

const SCOPINGS = new Set(["global", "per-project", "per-project-tagged"]);

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function whole(value: unknown, fallback: number, min: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;
}

function expandTilde(value: string): string {
  return value === "~" || value.startsWith("~/") ? path.join(process.env.HOME ?? "", value.slice(1)) : value;
}

export function readMemorySettings(): MemorySettings {
  let data: unknown = {};
  try {
    const file = getSettingsPath();
    if (existsSync(file)) data = parse(readFileSync(file, "utf8"));
  } catch {
    data = {};
  }
  const root = isRecord(data) ? data : {};
  const memory = isRecord(root.memory) ? root.memory : {};
  const mnemopi = isRecord(root.mnemopi) ? root.mnemopi : {};
  const scoping = typeof mnemopi.scoping === "string" && SCOPINGS.has(mnemopi.scoping) ? (mnemopi.scoping as MemorySettings["scoping"]) : "per-project";
  const embeddingModel = str(mnemopi.embeddingModel) ?? (mnemopi.embeddingVariant === "multilingual" ? "intfloat/multilingual-e5-large" : "BAAI/bge-base-en-v1.5");
  const configuredDb = str(mnemopi.dbPath);
  return {
    enabled: memory.backend === "mnemopi",
    scoping,
    bank: str(mnemopi.bank),
    dbPath: configuredDb ? expandTilde(configuredDb) : path.join(getAgentDir(), "memories", "mnemopi", "mnemopi.db"),
    noEmbeddings: mnemopi.noEmbeddings === true,
    embeddingModel,
    embeddingQueryPrefix: typeof mnemopi.embeddingQueryPrefix === "string" && mnemopi.embeddingQueryPrefix ? mnemopi.embeddingQueryPrefix : undefined,
    embeddingInputType: mnemopi.embeddingInputType === true,
    denseMinCosine: typeof mnemopi.denseMinCosine === "number" && Number.isFinite(mnemopi.denseMinCosine) ? mnemopi.denseMinCosine : undefined,
    enhancedRecall: mnemopi.enhancedRecall === true,
    recallLimit: whole(mnemopi.recallLimit, 8, 1),
    autoRetain: mnemopi.autoRetain !== false,
    retainEveryNTurns: whole(mnemopi.retainEveryNTurns, 4, 1),
    unsupported: str(mnemopi.embeddingApiUrl) ? "omp is set to a remote embedding service, which Cody does not call" : undefined,
  };
}
