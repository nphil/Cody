// A stand-in for omp's mnemopi/state.ts: a small JSON file instead of SQLite, shared by every process that
// points at the same dbPath, so two engines can read each other's facts in a test without touching a real store.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function openBank(config, bank) {
  const file = `${config.dbPath}.${bank}.json`;
  const read = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
  return {
    async remember(content, options) {
      const rows = read();
      const id = `m${rows.length + 1}`;
      rows.push({ id, content, source: options.source, timestamp: new Date().toISOString(), importance: options.importance, metadata: options.metadata });
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(rows));
      return id;
    },
    async recallEnhanced(query, limit) {
      if (String(query).includes("__hang__")) await new Promise(() => {});
      // Echo what the worker handed omp's memory so a test can see the settings that reached it.
      if (String(query).includes("__options__")) return [{ id: "options", content: JSON.stringify(config.providerOptions.embeddings), score: 1 }];
      const words = String(query).toLowerCase().split(/\W+/).filter((word) => word.length > 2);
      return read()
        .map((row) => ({ ...row, score: words.filter((word) => row.content.toLowerCase().includes(word)).length / Math.max(1, words.length) }))
        .filter((row) => row.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
    },
    async flushExtractions() {},
    async close() {},
    async retentionCursorRows(sessionId) {
      return read()
        .filter((row) => row.source === "coding-agent-transcript" && row.metadata?.session_id === sessionId)
        .map((row) => ({ content: row.content, sourceId: row.metadata.source_id ?? null, retainedThroughUserTurn: row.metadata.retained_through_user_turn ?? null }));
    },
  };
}
