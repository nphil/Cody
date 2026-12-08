// Cody's memory worker: one Bun process that reads and writes omp's long-term memory (Mnemopi) for the
// engines omp does not run (Antigravity, Claude Code, Codex). It loads omp's OWN memory modules from the
// installed omp package, so facts are stored and found exactly as in an omp chat, including the vectors
// (omp's embedding service). It never opens omp's agent.db.
//
// Spoken to over stdio, one JSON object per line (lib/memory/client.ts):
//   in:  {"id":1,"op":"recall"|"retain"|"cursor"|"retainTurns", ...}
//   out: {"id":1,"ok":true,...} | {"id":1,"error":"..."}
// The settings arrive as JSON in CODY_MEMORY_CONFIG: {ompDir, dbPath, scoping, bank, noEmbeddings, embeddingModel,
// embeddingQueryPrefix, embeddingInputType, enhancedRecall, recallLimit}. Tests point ompDir at a small stand-in package.
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";

const config = JSON.parse(process.env.CODY_MEMORY_CONFIG ?? "{}");
const src = (file) => join(config.ompDir, "src", file);

const [{ computeMnemopiBankScope }, state, content, redact] = await Promise.all([
  import(src("mnemopi/config.ts")),
  import(src("mnemopi/state.ts")),
  import(src("hindsight/content.ts")),
  import(src("memory-backend/redact.ts")),
]);
await Promise.all([state.loadMnemopi(), state.loadMnemopiCore()]);

const banks = new Map();

/** Bank ids for a chat's folder, by omp's own rules (global: one shared bank; per-project: one per folder). */
function scopeFor(cwd) {
  return computeMnemopiBankScope(config.bank, cwd || process.cwd(), config.scoping);
}

function backendConfig(scope) {
  return {
    dbPath: config.dbPath,
    baseBank: scope.baseBank,
    bank: scope.bank,
    globalBank: scope.globalBank,
    retainBank: scope.retainBank,
    recallBanks: scope.recallBanks,
    scoping: config.scoping,
    providerOptions: {
      noEmbeddings: config.noEmbeddings,
      debug: false,
      embeddingModel: config.embeddingModel,
      embeddingApiUrl: undefined,
      embeddingApiKey: undefined,
      embeddings: { queryPrefix: config.embeddingQueryPrefix, inputType: config.embeddingInputType },
      llm: false,
    },
  };
}

function open(scope, bank) {
  const key = `${config.dbPath}\u0000${bank}`;
  let memory = banks.get(key);
  if (!memory) {
    memory = state.openBankMemory(backendConfig(scope), bank, { proactiveLinking: false, polyphonicRecall: false, enhancedRecall: config.enhancedRecall === true });
    banks.set(key, memory);
  }
  return memory;
}

function line(result) {
  const id = result.id ? ` (id: ${result.id})` : " (id unavailable)";
  const source = result.source ? ` [${result.source}]` : "";
  const date = result.timestamp ? ` (${String(result.timestamp).slice(0, 10)})` : "";
  const score = result.score ?? result.importance;
  const confidence = typeof score === "number" ? ` c:${score.toFixed(1)}` : "";
  return `- ${result.content}${id}${source}${date}${confidence}`;
}

async function recall({ query, cwd }) {
  const scope = scopeFor(cwd);
  const limit = config.recallLimit ?? 8;
  const merged = new Map();
  for (const bank of scope.recallBanks) {
    const memory = open(scope, bank);
    const found = await memory.recallEnhanced(query, limit, { includeFacts: true, channelId: bank });
    for (const result of found) {
      const key = result.id ?? result.content;
      const known = merged.get(key);
      if (!known || (result.score ?? 0) > (known.score ?? 0)) merged.set(key, result);
    }
  }
  const results = [...merged.values()].sort((a, b) => (b.score ?? b.importance ?? 0) - (a.score ?? a.importance ?? 0)).slice(0, limit);
  return { count: results.length, text: results.map(line).join("\n\n") };
}

async function retain({ content: text, context, cwd, sessionId }) {
  const scope = scopeFor(cwd);
  const memory = open(scope, scope.retainBank);
  const [scrubbed, options] = redact.redactRememberWrite(text, {
    source: "coding-agent-retain",
    importance: 0.75,
    metadata: { session_id: sessionId ?? null, cwd: cwd ?? null, context: context ?? null, tool: "retain" },
    scope: "bank",
    extract: true,
    extractEntities: true,
    veracity: "tool",
    memoryType: "fact",
  });
  const id = memory.remember(scrubbed, options);
  // The vector is written in the background; wait for it so the fact is found by meaning as soon as the call returns.
  await memory.flushExtractions?.();
  return { memoryId: id };
}

/** The highest user turn already stored for a chat, so a restart or a second tab never stores a turn twice. */
function cursor({ sessionId, cwd }) {
  const scope = scopeFor(cwd);
  const memory = open(scope, scope.retainBank);
  const statement = memory.beam.db.prepare(`
    SELECT COALESCE(MAX(CAST(json_extract(metadata_json, '$.retained_through_user_turn') AS INTEGER)), 0) AS turns
    FROM working_memory
    WHERE source = 'coding-agent-transcript' AND json_extract(metadata_json, '$.session_id') = ?`);
  try {
    return { turns: Number(statement.get(sessionId)?.turns ?? 0) };
  } finally {
    statement.finalize?.();
  }
}

/** One episode of the finished turns, framed and size-limited by omp's own retention helpers. */
async function retainTurns({ sessionId, cwd, messages, throughTurn }) {
  const { transcript, messageCount } = content.prepareRetentionTranscript(messages, true);
  if (!transcript) return { stored: false };
  const { transcript: embedText } = content.prepareEmbeddableRetentionTranscript(messages);
  const scope = scopeFor(cwd);
  const memory = open(scope, scope.retainBank);
  const [scrubbed, options] = redact.redactRememberWrite(transcript, {
    source: "coding-agent-transcript",
    importance: 0.65,
    metadata: { session_id: sessionId, source_id: `${sessionId}-${Date.now()}`, message_count: messageCount, retained_through_user_turn: throughTurn, cwd },
    scope: "bank",
    extract: false,
    extractEntities: false,
    extractText: null,
    embedText,
    veracity: "unknown",
    memoryType: "episode",
  });
  memory.remember(scrubbed, options);
  await memory.flushExtractions?.();
  return { stored: true };
}

const OPS = { recall, retain, cursor, retainTurns };

function finish() {
  for (const memory of banks.values()) {
    try {
      memory.close?.();
    } catch {
      // Closing is a courtesy; the process is about to end.
    }
  }
  process.exit(0);
}

const input = createInterface({ input: process.stdin });
input.on("close", finish);
process.stdout.write(`${JSON.stringify({ ready: true, dir: dirname(config.dbPath) })}\n`);
input.on("line", async (raw) => {
  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    return;
  }
  try {
    const run = OPS[request.op];
    if (!run) throw new Error(`unknown op ${String(request.op)}`);
    const result = await run(request);
    process.stdout.write(`${JSON.stringify({ ...result, id: request.id, ok: true })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ id: request.id, error: error instanceof Error ? error.message : String(error) })}\n`);
  }
});
