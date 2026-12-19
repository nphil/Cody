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

// omp's memory modules are internal to omp and have moved between releases (19.4.9 put the loaders in
// mnemopi/module.ts and the store on a worker thread: openBank, async calls, retentionCursorRows). This worker
// speaks that shape only; anything else ends with one plain sentence instead of a TypeError, and
// lib/memory/real-omp.test.mjs runs this file against the installed omp so an engine update that moves
// them again fails a test, not a chat.
//
// Order matters: the memory packages (pi-mnemopi and what it pulls in, pi-ai among them) are loaded and
// evaluated BEFORE omp's own modules. From omp 19.8 mnemopi/config.ts and state.ts reach pi-ai through
// omp's legacy shim, and when they come first Bun meets pi-ai half-evaluated inside that import cycle and
// fails with "Export named 'streamSimple' not found". omp's binary is one bundle with a fixed order, so it
// never sees this; a worker importing the source files must keep the packages first.
const failed = (error) => unsupported(error instanceof Error ? error.message : String(error));
const loader = await import(src("mnemopi/module.ts")).catch(failed);
if (typeof loader.loadMnemopi !== "function" || typeof loader.loadMnemopiCore !== "function") unsupported("loadMnemopi is missing");
await Promise.all([loader.loadMnemopi(), loader.loadMnemopiCore()]).catch(failed);
const [{ computeMnemopiBankScope }, state, content, redact] = await Promise.all([
  import(src("mnemopi/config.ts")),
  import(src("mnemopi/state.ts")),
  import(src("hindsight/content.ts")),
  import(src("memory-backend/redact.ts")),
]).catch(failed);
for (const [name, value] of Object.entries({
  computeMnemopiBankScope,
  openBank: state.openBank,
  loadMnemopi: loader.loadMnemopi,
  loadMnemopiCore: loader.loadMnemopiCore,
  prepareRetentionTranscript: content.prepareRetentionTranscript,
  prepareEmbeddableRetentionTranscript: content.prepareEmbeddableRetentionTranscript,
  redactRememberWrite: redact.redactRememberWrite,
})) {
  if (typeof value !== "function") unsupported(`${name} is missing`);
}

/** Ends the worker with the one line lib/memory/client.ts shows the agent (it reports the last line of stderr). */
function unsupported(detail) {
  process.stderr.write(`this omp version keeps its memory modules somewhere Cody does not know (${detail}); update Cody\n`);
  process.exit(1);
}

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
      embeddings: { queryPrefix: config.embeddingQueryPrefix, inputType: config.embeddingInputType, denseMinCosine: config.denseMinCosine },
      llm: false,
    },
  };
}

function open(scope, bank) {
  const key = `${config.dbPath}\u0000${bank}`;
  let memory = banks.get(key);
  if (!memory) {
    memory = state.openBank(backendConfig(scope), bank, { proactiveLinking: false, polyphonicRecall: false, enhancedRecall: config.enhancedRecall === true });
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
  const id = await memory.remember(scrubbed, options);
  // The vector is written in the background; wait for it so the fact is found by meaning as soon as the call returns.
  await memory.flushExtractions();
  return { memoryId: id };
}

/** The highest user turn already stored for a chat, so a restart or a second tab never stores a turn twice. */
async function cursor({ sessionId, cwd }) {
  const scope = scopeFor(cwd);
  const rows = await open(scope, scope.retainBank).retentionCursorRows(sessionId);
  // Every row this worker writes names its turn (retainTurns below), so the explicit numbers are the whole answer.
  return { turns: Math.max(0, ...rows.map((row) => row.retainedThroughUserTurn).filter(Number.isInteger)) };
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
  await memory.remember(scrubbed, options);
  await memory.flushExtractions();
  return { stored: true };
}

const OPS = { recall, retain, cursor, retainTurns };

async function finish() {
  // Closing is a courtesy (the process is about to end), so one bank that will not close holds nothing up.
  await Promise.allSettled([...banks.values()].map((memory) => memory.close()));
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
