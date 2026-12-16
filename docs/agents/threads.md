# Threads: switching engine inside one chat

A chat can move to another engine (omp, Claude Code, Codex, Antigravity) without
leaving its window. Code: `lib/threads/`.

## Model
- A **thread** is a chain of **segments**. Each segment is a real session (an omp file or an
  engine-index row). Stored in `<agent dir>/cody-threads.json` (0600, atomic, mtime-cached).
  No file exists until a chat switches; lookups cost one failed `stat`.
- Thread id = the first segment's session id. The sidebar row, running state, recent order, usage,
  model chip, context gauge, statistics, notifications, scheduled messages all stay keyed by the
  real session id, so they follow the CURRENT segment (the last one) for free.
- `/api/sessions` folds a thread into one row (the current session) and adds `standsInFor`
  (earlier ids) so a stale URL or another device's selection finds its row.
- Transcript (`GET /api/sessions/:id`, `/context`) is composed on the server: earlier segments,
  a `cody-thread-divider` row ("Continued on X · Model") at every move, then the current session.
  A session resumed later (omp, Antigravity, omp) is split by time (`segmentOwners`); an engine that
  replays its history on resume (Antigravity) stamps it all with the replay moment, so that list is
  split by the message count each segment recorded when the chat left it (`endedCount`). Counting is
  ONLY for engines that declare `replaysHistory` (passed in as a predicate): an omp list shrinks when
  omp compacts, and counting it once put a whole stretch above the other engine's part with nothing
  after the last divider (CatMat Hax, 2026-12-16; test "an omp session compacted after the chat came back…").

## Switching
1. Model menu of an open chat lists other engines' models. Picking one only shows the chip and
   pre-fills "Carry on where we left off." (`hooks/useThreadSwitch.ts`); nothing is created.
2. The person's Send posts `switchTo` with the prompt. `lib/threads/switch.ts` starts (or resumes)
   the target session, attaches the conversation through `lib/handoff` (60k cap), applies the model,
   sends. The move is written as a `pending` note BEFORE the send (nothing is sent if that fails),
   committed after delivery, and dropped on a failed send; a failure rolls back a freshly created
   session and leaves the chat on the previous engine; the text stays in the outbox.
   `settlePendingSwitches` (housekeeping `threads` job, the session list, the next switch) repairs a
   crash or failed commit once the note is 120 s old: delivered (live ledger, then the new session's
   first user message) means commit, not delivered means drop and remove the fresh session. A note
   whose outcome cannot be read is dropped after 24 h. A second switch from the same session is
   refused (409 `switch_in_progress`) while its note is open.
3. Idempotent by `clientMessageId` (in-flight map plus the segment's stored id).
4. A send to an old id answers 409 `session_moved` with `movedTo`.

**Resume vs fresh.** Switching back to an engine used earlier resumes the NEWEST earlier segment
of that engine that still exists, attaching only the messages since it was left. Otherwise a fresh
session gets a seed of the whole composed thread.

## Rules
- Only a person's Send reaches Antigravity; argv stays `agy acp`; no `_meta`.
- `isInteractiveOnlySession` is thread-aware: scheduled messages and `send_to_chat` are refused
  while the CURRENT segment is Antigravity, allowed on omp.
- Delete removes every segment and the record. Rename renames the thread.
- Archive archives every omp segment, or refuses the whole thread (409 `session_not_archivable`, naming the engines) if any segment is engine-owned. Never partial.
- Export is the whole thread: the stitched transcript through `renderEngineMarkdown` (dividers become `---` plus a line). One exporter for ACP chats and threads.
- Held chat-messages and scheduled messages resolve the thread's CURRENT segment when delivered (`currentSegmentId`); a chat-message remembers where it landed (`deliveredTo`).
- Statistics: omp segments' costs stay with their own files; Antigravity coverage is unverified.
- "Continue in a new chat" and `/api/handoff` were removed: in-place switching replaces them.
