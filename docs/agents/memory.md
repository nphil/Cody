# Shared long-term memory (Mnemopi) for every engine

← Back to [AGENTS.md](../../AGENTS.md)

One store: omp's Mnemopi (`<agent dir>/memories/mnemopi/mnemopi.db`, scoping from omp's `config.yml`). omp uses it itself; Antigravity, Claude Code and Codex reach the SAME store through Cody.

- **Gate** (`lib/memory/settings.ts`): on only when omp's `memory.backend` is `mnemopi` (a remote embedding URL turns it off, with the reason). Off means no worker, no tools, no cost.
- **How** (`lib/memory/worker.mjs`, `client.ts`): a Bun child (spawned on first use, idle-stopped after 180 s) that imports omp's own installed modules (`mnemopi/state.ts`, its redaction and episode code). There is no supported omp command for recall/retain without a model call, and `agent.db` is never opened. This is an exception to "Cody never embeds the Bun-only SDK": it is a separate process loading omp's modules, guarded by `lib/memory/memory.test.mjs` and a check on the real omp binary.
- **Recall settings omp owns** (`lib/memory/settings.ts` reads them from `config.yml`, `client.ts` passes them to the worker in its config JSON, so a change restarts the worker): the embedding query prefix and input type, and (omp 19.5.1) `mnemopi.denseMinCosine`, the cosine floor for dense recall hits. Unset means unset: mnemopi then applies its own env variable and the model default, exactly as inside omp. Test: `lib/memory/memory.test.mjs` "omp's dense-cosine floor reaches its memory, and an unset one stays unset".
- **Read and write**: bridge tools `recall {query}` and `retain {content, context?}` (`lib/memory/definition.ts`, `tools.ts`, registered in `lib/server-host-tools.ts`; omp keeps its own versions). `reflect` is not offered (omp's is recall reformatted). Failures answer "Memory unavailable: …. Carry on without it." and never fail a turn.
- **After-turn retention** (`retention.ts`, called from `acp-session.ts` at turn end and at destroy): every `retainEveryNTurns` turns (omp's setting) the new part of the chat is stored as an episode (`extract:false`, 16,000 chars max) with omp's redaction. The cursor lives in the store, so a restart never duplicates.
- **Token cost**: the two tool definitions are 887 characters, about 222 tokens (the bridge's server+browser list went from about 1,479 to 1,701), only while memory is on. Nothing is injected into any prompt: the engine is told to call `recall` itself.
- **agy's own memory**: nothing readable. `~/.gemini/antigravity-cli` has no `knowledge` folder; `annotations/*.pbtxt` hold only chat titles, `implicit/*.pb` is opaque binary, `conversation_summaries.db` and `brain/` duplicate the chats Cody already stores. So there is no import.
- **Skills**: the one place is `/data/home/.agents/skills/<name>/SKILL.md` (omp and agy both read it). **Rules**: `~/.gemini/config/AGENTS.md` links to `/data/agent/RULES.md`; agy's `GEMINI.md` is where its engine-only lines go.

## omp's memory modules are internal, and they move

`lib/memory/worker.mjs` imports omp's own `src/mnemopi/{config,state,module}.ts`, `src/hindsight/content.ts` and
`src/memory-backend/redact.ts`. They are not a public interface. omp 19.4.9 moved the loaders to
`mnemopi/module.ts`, renamed `openBankMemory` to `openBank`, put the store on a worker thread (every call is
asynchronous) and replaced the direct SQL cursor read with `retentionCursorRows`; the worker written against
19.4.5 then died at start and every `recall`/`retain` of an ACP chat answered "Memory unavailable" (2026-12-09).

- The worker speaks the current shape only (omp 19.4.9; `real-omp.test.mjs` also passes on 19.7.0, whose only drift is `refreshBaseSystemPrompt()` becoming `proposeHeadRefresh()`, which the worker never calls). A package that lacks one of the functions it needs ends
  with one plain sentence ("this omp version keeps its memory modules somewhere Cody does not know"), never a
  TypeError; memory is then unavailable and turns carry on.
- `lib/memory/real-omp.test.mjs` runs the worker against the INSTALLED omp on a throwaway store (retain, recall,
  retention cursor). It is part of every omp update audit: when it fails, adapt `worker.mjs` and the stand-in
  package `lib/fixtures/memory/fake-omp/` together, so the stand-in keeps the shape of the real one. Run it with
  the NEW binary's package (`CODY_OMP_BIN=<staging omp>`, or `CODY_MEMORY_OMP_DIR=<its package dir>`): without
  them it tests the omp that is live, not the one being audited.
- **Load order (omp 19.8+):** the worker imports `mnemopi/module.ts` and runs `loadMnemopi()` /
  `loadMnemopiCore()` FIRST, then `config.ts`, `state.ts`, `content.ts`, `redact.ts`. In 19.8 `config.ts` and
  `state.ts` reach pi-ai through omp's legacy shim; imported before the packages, Bun meets pi-ai half-evaluated in
  that cycle and the worker dies with "Export named 'streamSimple' not found" (every ACP `recall`/`retain` answered
  unavailable on 0.97.0, 2026-12-18). omp's own binary is one bundle with a fixed order and never sees it. Every
  import and loader call is caught, so a future break ends in the plain sentence above, not a bare crash.

