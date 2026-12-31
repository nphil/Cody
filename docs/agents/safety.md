# Safety: delete guard, trash, audit log

## Delete guard (docker/guard, lib/guard)

An agent that runs `rm -rf $VAR/x` with an empty `$VAR` must not erase the machine. The image replaces
`rm`, `find`, `rsync` and `git` with thin wrappers (`docker/guard/`, installed by `docker/Dockerfile` into
`/usr/lib/cody-guard/`; the real binaries stay beside them as `<tool>.real` via `dpkg-divert`, so apt
upgrades keep the wrappers). `docker/guard/cody_guard.py` is the ONE rules module; wrappers and the Python
hook both call it.

**omp's own shell:** omp's bash tool runs built-in copies of about 90 commands before it looks at `PATH`, `rm`,
`find` and `rsync` among them, so until 0.102.1 a delete an agent typed skipped the guard (scripts, Python and
`git push` never did). The image sets `PI_DISABLE_RM_BUILTIN=1`, which turns off that one built-in: `rm` typed
directly, through `xargs`, `find -exec` or a nested shell reaches the wrapper (`rm` with a `local://` path no longer
works). omp has no switch for `find` or `rsync` alone (`PI_DISABLE_UUTILS_DESTRUCTIVE` also takes `cp`, `mv`, `ln`,
`tar` and `dd` away, `PI_DISABLE_UUTILS_BUILTINS` nearly everything), so **`find -delete` and `rsync --delete` typed
directly are NOT guarded**; the safety note tells every agent to use `rm`. `lib/omp/guard-shell.test.mjs` proves the
switch on the real engine, the smoke test that the image sets it. Engines that use the system's bash (Claude Code,
Codex) are covered by the wrappers alone.

**Rules for `rm` / `find -delete` / `rsync --delete*`**, in order (every target is resolved with symlinks):
1. **Blocked**: a disk root, `/`, `/data` and EVERY direct child of it (`/data/ssh`, `/data/.tailscale_state`, `/data/home`, `/data/agent`, `/data/.zfs`, the trash), everything under `/data/ssh` and `/data/.tailscale_state`, `$HOME`, the agent dir, `agent.db*`, the trash, the
   workspace root itself, anything shallower than depth 2, `.git` of a workspace, and a `$VAR` path that came out
   empty or as `/`. Nothing is deleted; the message names the path and says to check the variable
   (`CODY_SCRATCH` is the chat's scratch folder).
2. **Free** (real delete): inside the chat's scratch (`CODY_SCRATCH`, `CODY_DATA_SCRATCH`, `TMPDIR`), `/tmp`,
   or strictly inside the chat's workspace (`CODY_WORKSPACE`; ignored when it is `/`, `/data`, `$HOME`, ...).
   Also free: strictly inside omp's session `local://` folder (`<agent>/sessions/<slug>/<session>/local`), `PI_EVAL_LOCAL_ROOTS` values (a JSON object); the session folders and `.jsonl` transcripts stay blocked. `PI_ARTIFACTS_DIR` is NOT exempt: it is the session folder itself, holding the helpers' transcripts.
3. **Cache** (`node_modules`, `target`, `.next`, `__pycache__`, ...; same list as `lib/disk/usage-rules.ts`):
   real delete, logged.
4. **Everything else outside the workspace**: moved to the trash (a rename), logged. A path on another
   filesystem is deleted for real and logged.
Unknown flags and `rm -i` pass through to the real `rm` after the block check, with a log line.
`find`, `rsync` and `git` take a shell fast path (no Python) unless `-delete` / `--del*` / `push` is present.

**git push**: a push that may overwrite or delete something (`--force*`, `-f`, `--delete`, `-d`, `--mirror`,
`--prune`, `+refspec`, `:ref`, and their short or abbreviated forms) is judged by WHAT it would overwrite
(`Push` and `judge_push` in `cody_guard.py`; the owner's rule, 23 Dec 2026: 13 of the first 14 cards were about side
branches). Git itself says what that is: the guard runs the same push as `--dry-run --porcelain --no-verify`, then
`ls-remote --symref` for the server's default branch and the present commits.
- **The owner is asked** when a forced push touches the server's default branch, `main`, `master`, `trunk`,
  `production`, `stable`, a release branch (`release/*`, `release-*`, `v1`, `1.2.x`), any tag, any ref that is not
  a branch, or goes in bulk (`--mirror`, `--prune`, `--all`, `--branches`, `*`, `--tags`, `--follow-tags`). Also
  whenever there is doubt: an option the guard does not know, a server that names no default branch, no answer in 60
  seconds, an error in the guard. The card's title says what would be lost ("Overwrite the main version of
  LumaBrowser on git.nateshome.net?").
- **It goes through without a card** when every branch it overwrites or deletes is a named side branch. First the
  audit line `action:"allowed", reason:"side branch"` records `before: {ref: commit}`, and the same is printed, so
  the branch can be put back. Also when nothing is lost: a new branch, an up-to-date one, the caller's own
  `--dry-run`. A push git refuses anyway (no such branch, stale lease, no access) just shows git's error.
- **Asking**: POST `$CODY_APPROVAL_ENDPOINT` (`/api/internal/approvals`, `Bearer $CODY_APPROVAL_TOKEN`, body
  `{kind:"force_push",title,detail}`), waits up to 11 minutes. No token/endpoint (run outside a Cody chat) means
  refused. The outcome is logged as approved / denied, an approved one with `before` (every branch and tag as it
  was). A login inside an address is never shown or logged. When the person allowed the push in the chat, the agent
  puts their words in front (`CODY_OWNER_OK='…' git push --force …`): "Words already typed" below.

**Python hook**: `sitecustomize_cody.py` is imported from `/etc/python3.11/sitecustomize.py` and wraps
`os.remove`, `os.rmdir`, `shutil.rmtree` (outside-workspace trees go to the trash; single files only block
protected names) and shell strings run via `subprocess`/`os.system` that use an unset or empty `$VAR` next to
a destructive word. Bugs in the hook fail open. A Python without the system sitecustomize (uv, conda) is not covered.

**Per-chat environment**: `lib/harness/provider-keys.ts` `engineChildEnv` sets `CODY_WORKSPACE` and
`CODY_SESSION_ID` for a main chat and saves the chat's `CODY_*` values to `<scratch>/.cody-env.json`
(`{v:1, env}`, mode 0600, written by `writeScratchEnvFile` in `lib/disk/scratch.ts`). omp's Python kernel starts
with an allow-list that drops them; the hook refills missing `CODY_*` keys from that file when `TMPDIR` is a
scratch dir. Server variables inherited unchanged are not copied.

**Workers** (`docker/worker/cody-worker`): a job may delete inside its own copy of the project (`CODY_JOB_MAPPED`, `CODY_MAPPED_ROOT`), also when that lies in a chat's data scratch. `CODY_GUARD_MODE=block-only` in the worker's env: blocks stay,
the trash is skipped (a real delete, logged). Cody's own scratch cleanup (`lib/disk/walk.ts` `removeTree`)
uses the kept real `rm` so it is never trashed or blocked.

**Trash**: `/data/.cody-trash/<YYYYMMDDTHHMMSS>-<6hex>/` with `meta.json`
(`{id, at, session, workspace, argv, items:[{original, stored, files, bytes, capped?}]}`). Kept 3 days, 20 GB cap,
and on a low disk (under 15% free, where chats are asked to clean up) emptied oldest first by as much as is missing;
the last 6 hours stay unless it is critical (under 5%). The amount is added up from the entries, not read back:
a ZFS disk reports freed space late and what a snapshot holds never (`lib/guard/trash.ts` `pruneTrash`, run hourly by
`lib/harness/housekeeping.ts`). Env overrides: `CODY_TRASH_DIR`, `CODY_GUARD_DATA`.
- In the container: `cody-trash list`, `cody-trash restore <id> [--alongside]`.
- In the app: `GET/POST /api/trash` (admin; docs/api.md). Restore never overwrites: in place only when the old path
  is free (else 409), `--alongside`/`alongside` writes `<name>.restored-<last 6 of id>`.
- Other Cody code uses `moveToTrash(path, meta)` instead of deleting (it throws `other_filesystem` across devices).

**Audit log**: `<agent dir>/cody-guard/audit.jsonl` (`CODY_GUARD_LOG`), one line per blocked, trashed, deleted,
asked, approved or denied action outside the workspace: `at, session, workspace, tool, argv, targets, files,
action, reason`. Trimmed to 30 days / 20 MB hourly (`lib/guard/audit.ts`).

**Testing**: `lib/guard/*.test.mjs` set the `CODY_GUARD_<TOOL>_REAL` recorder variables so nothing is really
deleted. `docker/guard/smoke-test.sh` (installed at `/usr/lib/cody-guard/smoke-test.sh`) does the real thing
inside a disposable container: `docker run --rm --entrypoint sh <image> /usr/lib/cody-guard/smoke-test.sh`.

**Known gaps**: JS/Bun `fs.rm`, `mv`, `dd`, `> file`, other tools, and Pythons without the system sitecustomize
are not guarded. This stops mistakes, not a determined agent. Overhead: about 18 ms per guarded `rm` over a bare
exec in a loaded container; fast-path `git`/`find`/`rsync` add none measurable.

## Snapshots and restore

"Earlier versions": undo for an edit or delete that happened more than a moment
ago, from the server's ZFS snapshots. Code: `lib/snapshots/` (relative imports,
no `@/`), route `/api/snapshots` (docs/api.md), UI `components/EarlierVersions.tsx`,
`components/SnapshotBanner.tsx`, `components/settings/BackupsSection.tsx`.

**Discovery.** `roots.ts` reads `/proc/self/mountinfo` for zfs mounts and maps
each mount to `<mountpoint>/.zfs/snapshot`. A bind mount of a dataset
subfolder (`/workspace` here) is mapped to the dataset's own root mount, and the
path inside the snapshot is the path relative to that root (`datasetRoot`).
`CODY_SNAPSHOT_ROOTS` (JSON `[{"mountpoint","snapshotDir","datasetRoot?"}]`)
replaces discovery; tests use it with temp dirs. Names are sanoid's
`autosnap_YYYY-MM-DD_HH:MM:SS_<hourly|daily|…>` in server-local time. The time
comes from the name; only a name without one is dated by its folder's mtime (ZFS
creation time), read once per run.

**Versions.** `listVersions(path)` looks the path up in every snapshot, newest
first (max 200), and drops copies identical to the current one (a file: same
size and mtime; a folder: same shallow listing) and identical neighbours. A folder's
size is not summed (that would read the whole tree); its entry count is shown.

**Restore.** `restore(path, snapshot, mode)` copies to a hidden
`.<name>.restoring-<hex>` beside the target (timestamps preserved), then renames
into place, so a half copy never takes the real name.
- `alongside` (default, never loses anything): `<name>.restored-YYYY-MM-DD_HHMM`, `-2`, `-3` … if taken.
- `replace`: the current copy goes to Recently deleted (`moveToTrash` from `lib/guard/trash.ts`) FIRST; if that fails the restore stops and the current copy is untouched.
- `in-place`: only when nothing is at the path (`409 exists` otherwise).
Nothing is ever written into a snapshot, and no restore deletes anything.

**Confinement.** The path must be absolute, must not be, or sit inside, a
`.zfs` directory, must not be a disk root, must live on a snapshotted mount, and
its real path (symlinks resolved) must stay on that mount. Administrators and
an open instance may restore anywhere on a snapshotted mount; anybody else, and
the agent tool, only inside `getAllowedFileRoots()` (the agent tool adds the
chat's working folder).

**Health.** `getSnapshotHealth()`: `visible` (a snapshot is listed), `readable`
(one can be opened), `count`, `newest*`, `ageMs`, `stale` (newest older than
`STALE_AFTER_MS` = 2 h, or none). Hourly snapshots plus sanoid's schedule mean
2 h is "missed at least one". Other slices import this exact name. Every open
page asks every ten minutes, so it lists names and opens ONE snapshot per run of
Cody (once one was readable, the mount is known to work).

**Looking inside a snapshot attaches it on the host.** Any look does it, also a
`stat` of the snapshot's folder (Node's `statSync`/`lstatSync` do not ask the
kernel to leave automounts alone); listing `.zfs/snapshot` does not. What follows
depends on how `/data` is mounted into the container:
- **RW/Slave** (`master:` or `shared:` in `/proc/self/mountinfo`): the files show,
  ZFS keeps track of the snapshot, detaches it after five minutes without use, and
  can delete it at any time.
- **Private** (Docker's default): the container sees an empty folder, and ZFS
  forgets that it attached the snapshot (`zfsctl_snapshot_mount` drops its entry
  when it cannot follow the new mount). It stays attached on the host for good and
  `zfs destroy` answers "dataset is busy". On 20 Dec 2026 thirteen snapshots were
  opened that way while this feature was being built; from 21 to 23 Dec they could
  not be pruned and held 35 GB, until `/data` was full and Cody refused new work.
  Cure on the host, per snapshot: a plain `umount` of its folder, then `zfs destroy`.

So `rootsFromMountinfo` marks a private mount inside a container
`openable: false`, and then nothing opens a snapshot: health says
`visible: true, readable: false`, the banner and Settings card say "Cody can't
read inside snapshots yet", `listVersions` finds nothing and `restore` answers
`409 not_readable`. The fix is on the host: mount `/data` RW/Slave
(docs/unraid.md). Agents must not `ls` into `.zfs/snapshot/<name>` there either.

**Agent tool.** `restore_from_snapshot` (definition in `lib/snapshots/tool.ts`,
registered for omp in `lib/rpc-manager.ts` and for ACP engines through
`lib/server-host-tools.ts`): with `path` only it lists versions (times in the
person's zone); with `snapshot` it restores (default `alongside`).

**UI.** File explorer row menu and the file viewer's History button open
"Earlier versions" (time, size; "Restore next to it" is the default, "Replace
current" sends the current copy to Recently deleted). Settings › System › Backups
& undo shows health and the Recently deleted list (`/api/trash`) with Restore.
Administrators also get ONE quiet banner under the top bar when snapshots are
not visible, not readable or stale: no pop-up or toast, dismissible per
condition (`STORAGE_KEYS.snapshotBannerDismissed`, cleared when the condition
clears), re-checked on page wake and every 10 minutes.

## Approvals (force-push)

The guard asks the person before a force-push that could overwrite a main version,
a release, a tag or a whole project (which pushes: "git push" above). It is
one tap, with no codes and no Face ID, and it comes to the chat that is running
the work. The rest of the guard lives in the sections above and below.

- **The call.** The guard (a script on the agent's side) reads
  `CODY_APPROVAL_ENDPOINT` and `CODY_APPROVAL_TOKEN` from its environment (the
  other slice also writes them to `<scratch>/.cody-env.json`) and does
  `POST` with `Authorization: Bearer $CODY_APPROVAL_TOKEN`, body
  `{kind: "force_push", title, detail}`. Title (160 characters) and detail
  (1200) are shown as the guard wrote them. It is a long-poll of up to 10
  minutes that answers ONCE: `{approved: true}` after Allow once, otherwise
  `{approved: false, reason}` with `denied`, `timeout`, `client_gone` (the
  caller hung up: the card goes), `too_many` (5 cards already open in that chat)
  or `no_chat` (the engine is not running). Treat anything but
  `approved: true` as no. Route: `app/api/internal/approvals/route.ts`
  (`docs/api.md` has the status codes).
- **The token is its own kind.** `approvalEnv(scratchDir)` in
  `lib/approvals/access.ts` is added to the engine's environment where
  `CODY_WORKERS_*` are, for omp main chats (helpers inherit it) and ACP engines.
  It is a display-capability token whose session id is `approval:<scratch key>`,
  valid 90 days, accepted ONLY by this route: a workers or browser token is
  `403` here, and this one cannot call any other route. The chat comes from the
  token (the engine's scratch folder, found with `findRpcSessionByScratch`),
  never from the body. The token can only ASK. An answer needs a signed-in
  person at `POST /api/agent/<id>/approval`.
- **The card.** `lib/approvals/broker.ts` keeps the waiting requests per chat
  (a map is the latch, so each is settled once: tap, deny, timeout, hang-up).
  The route announces `cody_approval_request` on the chat's event stream
  (`session.announce`, which reaches every attached page); `cody_approval_resolved`
  removes the card on any outcome. A page that attaches or reloads while a card
  is open gets it again (`replayApprovals` in each session's `onEvent`, omp and
  ACP), and the card is created even when no page is attached. The page side is
  `lib/approvals/card.ts` (pure list helpers, tested), `useAgentSession`
  (`approvalRequests`, optimistic answer, expiry timer) and
  `components/OneTapApprovalCard.tsx` inside `InputDock`: two buttons, Allow once
  and Don't allow, plus the title and detail. Several cards can wait at once.
- **Words already typed.** "Rewrite the history while I sleep" is a yes, and a card
  nobody taps would stop the night's work. With `CODY_OWNER_OK='<their words>'` in
  front of the push the guard adds `words`, `project` (`github.com/owner/name`, empty
  when it is not exactly one) and `own` (a remote of the folder the chat works in) to
  the question. `lib/approvals/own-words.ts` finds the message in the chat's own file
  and judges the WHOLE message, never the agent's excerpt:
  - the person typed it in this chat in the last 12 hours. A message from another
    chat, from Cody or from an agent's schedule is not theirs, nor are the answers of
    a form (an agent wrote its questions);
  - it speaks of overwriting (`force push`, `overwrite`, `rewrite`, `history`; English
    only), and no sentence that does holds a "not", "never" or "don't";
  - the project is the chat's own, or the message names it;
  - it covers one project and 3 pushes, and Don't allow cancels all that was typed
    before it (`cody-push-permissions.json`: 12 hours, fingerprints, no text).

  Then `{approved: true, by: "own_words"}` comes back at once, and the chat gets a quiet
  line with the project and the quote (`push_allowed` in `lib/engine-crash.ts`). Anything
  else asks with the card as before; the card and the answer's `why` say what was
  missing. Cody proves that the words are the person's and are about overwriting;
  whether they mean THIS push stays the agent's to judge.
- **Push.** The notification observer sends a plain "needs you" notification
  (`approval:<id>`, no button) and retracts it when the card settles. A button
  could grant without the person seeing what it allows, so there is none.
- **Logs.** Every outcome is one `[approvals]` line in the server log: chat,
  kind, outcome, reason. Titles and details are not logged.
- **The standing rule for agents** is Cody-shipped text, never the owner's
  RULES files: `lib/omp/extensions/cody-safety-rule.ts` adds ONE hidden message
  (`cody-safety-rule`, about 720 bytes, the same text at every spawn, once per live
  context, never a `systemPrompt`, no `tool_call` handler) to every omp chat and
  helper. It says: before a destructive action on another machine (Unraid host,
  Home Assistant, Proxmox, any device over SSH or Tailscale), or before
  installing or changing anything on the Unraid host, ask once with the `ask`
  tool; a force-push over a main version asks by the card unless the person allowed it
  in the chat (`CODY_OWNER_OK`), side branches need no card;
  a plain `rm` outside the chat's workspace goes to trash (`cody-trash restore
  <id>`), `find -delete` and `rsync --delete` do not; nothing else needs asking.
  ACP engines (Claude Code, Codex) receive no
  Cody-written notes, so they get the gate only through the guard itself.
- **Tests:** `lib/approvals/own-words.test.mjs` (whose words count, and for what),
  `lib/approvals/broker.test.mjs` (broker, token, card list),
  `lib/approvals/route.test.mjs` (both routes end to end with a fake live chat),
  `lib/omp/cody-safety-rule.test.mjs`.
