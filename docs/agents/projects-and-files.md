# Projects, worktrees and file access

← Back to [AGENTS.md](../../AGENTS.md) · Full text of the sections AGENTS.md summarizes, moved verbatim; AGENTS.md keeps a short summary of each.

Sections in this file:
- Worktrees and project grouping
- A new chat starts in an up-to-date folder
- Managed projects sidebar (`lib/project-registry.ts`, `/api/projects`)
- File access allow-list

### Worktrees and project grouping
- `lib/worktree.ts` resolves linked worktree top-levels back to the main repo `projectRoot`; `listAllSessions()` attaches that to each `SessionInfo` so all worktrees for one repo are grouped together in the sidebar.
- Worktree operations are served by `/api/worktrees` and guarded by the same allowed-root rules as `/api/files`.
- New worktrees are created under `<repoRoot>-worktrees/<sanitized-branch>`. Existing branches are reused; otherwise `git worktree add -b` creates the branch.
- Removing a dirty worktree returns `409` with `{ dirty: true }` so the UI can ask before retrying with `force`.
- Sessions whose cwd points at a removed worktree are inferred back into the main project instead of becoming a phantom project row.

### A new chat starts in an up-to-date folder (`lib/fresh-checkout.ts`)
Agents work in worktrees and push, so nobody pulls a project's main folder. A new chat reads that folder first: one
followed rules that were a day old, and 17 of the owner's folders lagged behind (2026-12-28). `POST /api/agent/new`
therefore calls `freshenCheckout(cwd)` before the undo snapshot and before the engine starts (it reads AGENTS.md then).
- **Only a plain fast-forward, only where nothing can be lost:** the repository's main checkout (a chat below it counts,
  a linked worktree does not), on a branch with an upstream, no changed or staged file, no commit of its own, no
  submodules, no chat in the middle of a turn in it (`isRunning()` of the live sessions; a chat at rest is no reason).
  Untracked files stay. A merge under way or an untracked file in the way makes git itself refuse, whole.
- Everything else is left as it is without a word to the person; the server log says what was taken over or refused.
- **It never fails or holds up the start:** no login prompt, 5 s per look, 8 s for the download. A slower download goes
  on by itself (2 min at most) and serves the next chat; a remote that did not answer is left alone for 10 min. The
  merge itself is never cut short: a killed one leaves half a folder.
- The project's git hooks do not run: nobody asked for an install or a build.
- omp's own Git Guard (`bash.gitGuard`) stops AGENTS from doing this in a shared folder; the server is not an agent.
- `CODY_FRESH_CHECKOUT=0` turns it off. Tests: `lib/fresh-checkout.test.mjs` (real git, every case above).

### Managed projects sidebar (`lib/project-registry.ts`, `/api/projects`)
- The sidebar lists **managed projects**: explicitly added directories (registered in
  `~/.omp/agent/projects.json`, written atomically as temp-file + rename) plus
  session-discovered ones — hidden entries excluded. Removing a project only
  marks it hidden (reversible via re-adding); hidden entries suppress session
  re-discovery.
- Registry paths are canonical `projectRoot`s: `POST` resolves worktrees to
  their main repo via `resolveProject`, and `resolveProject` returns the
  symlink-free on-disk form for plain directories so registered and
  session-discovered paths compare equal on Windows casing.
- `GET /api/projects` re-authorizes registered roots with `allowFileRoot()` —
  the in-memory browse allowlist does not survive restarts, and empty managed
  projects derive no root from sessions.
- The client sorts the merged list by most-recently-added (registration
  order), then by path for session-discovered projects
  (`lib/project-ordering.ts`); the order deliberately does NOT depend on
  session activity, so project rows never jump around while sessions refresh.
  Expanded project paths live
  in `localStorage` (`cody:expanded-projects`, see `lib/storage-keys.ts`), defaulting to only the
  active/restored project expanded, and stale keys are pruned against the
  current project list (only after the first project fetch — an empty
  still-loading list must never wipe storage).
- Each project's session tree is capped at 5 roots with a show-more toggle;
  project rows are cards matching the session items' height/margins/accent
  treatment, and the active project's worktree selector renders directly
  below its row.

### File access allow-list
- `/api/files` is intentionally not a general filesystem browser. Allowed roots come from session cwds, their resolved project roots, `~/omp-cwd-*`, and roots explicitly added with `allowFileRoot()`.
- `/api/cwd/validate`, `/api/cwd/browse`, `/api/cwd/mkdir`, `/api/default-cwd`, and `/api/worktrees` call `allowFileRoot()` when they make a new location browsable.
- **Authorization rule for `/api/cwd/mkdir`**: if a path is browsable via `/api/cwd/browse` (i.e., reachable through user's directory-picker navigation), it can be written to. The old mkdir flow POST'd to `/api/files/ops` (action="mkdir"), which required the parent to already be in `allowedFileRoots` — but a freshly-browsed directory outside allowed-roots would 403. The new route uses the same parent-resolution logic as browse (`resolveDirectory` + authorization), so "Add project" → "browse /tmp" → "New folder" succeeds immediately, registering the created folder as a new allowed root, unifying the authorization model: **one rule for every cwd operation**.

