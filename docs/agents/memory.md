# Shared long-term memory (Mnemopi) for every engine

← Back to [AGENTS.md](../../AGENTS.md)

One store: omp's Mnemopi (`<agent dir>/memories/mnemopi/mnemopi.db`, scoping from omp's `config.yml`). omp uses it itself; Antigravity, Claude Code and Codex reach the SAME store through Cody.

- **Gate** (`lib/memory/settings.ts`): on only when omp's `memory.backend` is `mnemopi` (a remote embedding URL turns it off, with the reason). Off means no worker, no tools, no cost.
- **How** (`lib/memory/worker.mjs`, `client.ts`): a Bun child (spawned on first use, idle-stopped after 180 s) that imports omp's own installed modules (`mnemopi/state.ts`, its redaction and episode code). There is no supported omp command for recall/retain without a model call, and `agent.db` is never opened. This is an exception to "Cody never embeds the Bun-only SDK": it is a separate process loading omp's modules, guarded by `lib/memory/memory.test.mjs` and a check on the real omp binary.
- **Read and write**: bridge tools `recall {query}` and `retain {content, context?}` (`lib/memory/definition.ts`, `tools.ts`, registered in `lib/server-host-tools.ts`; omp keeps its own versions). `reflect` is not offered (omp's is recall reformatted). Failures answer "Memory unavailable: …. Carry on without it." and never fail a turn.
- **After-turn retention** (`retention.ts`, called from `acp-session.ts` at turn end and at destroy): every `retainEveryNTurns` turns (omp's setting) the new part of the chat is stored as an episode (`extract:false`, 16,000 chars max) with omp's redaction. The cursor lives in the store, so a restart never duplicates.
- **Token cost**: the two tool definitions are 887 characters, about 222 tokens (the bridge's server+browser list went from about 1,479 to 1,701), only while memory is on. Nothing is injected into any prompt: the engine is told to call `recall` itself.
- **agy's own memory**: nothing readable. `~/.gemini/antigravity-cli` has no `knowledge` folder; `annotations/*.pbtxt` hold only chat titles, `implicit/*.pb` is opaque binary, `conversation_summaries.db` and `brain/` duplicate the chats Cody already stores. So there is no import.
- **Skills**: the one place is `/data/home/.agents/skills/<name>/SKILL.md` (omp and agy both read it). **Rules**: `~/.gemini/config/AGENTS.md` links to `/data/agent/RULES.md`; agy's `GEMINI.md` is where its engine-only lines go.
