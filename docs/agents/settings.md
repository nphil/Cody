# Settings: the shell and the schema-driven panels

← Back to [AGENTS.md](../../AGENTS.md) · Full text of the sections AGENTS.md summarizes, moved verbatim; AGENTS.md keeps a short summary of each.

Sections in this file:
- Settings shell (`components/settings/`)
- Settings: schema-driven, not hand-listed

## Settings shell (`components/settings/`)

Settings is one dialog built from a single table, not ad hoc panels. Ten
hubs exist today: **Account**, **Preferences**, **Notifications**, **Code
hosts** (`you`); **Providers**, **Models**, **Behavior**, **Extensions** (the
active engine, named by its short name); **Storage**, **System** (the server).

- **`registry.ts`** is the source of truth: `SETTINGS_SECTIONS`, one entry per
  hub with its label, `group`, icon, `needsCapability` gate (ANY-of over a
  list — a hub whose sub-surfaces gate individually stays as long as one of
  them can render), `phoneOrder`, optional `subViews` (Models ›
  Catalog/Assignments; Extensions › MCP/Skills/Plugins) and the
  dynamically-imported panel component. A hub not in this table does not
  exist. `getVisibleSections`/`getVisibleSubViews` are the ONLY places
  capability gating happens for the rail — a panel never re-decides its own
  visibility.
- **`SettingsShell.tsx`** owns the open hub/segment, the search query, the
  highlight (a `data-search-id` to scroll to and outline once), the visited
  set (a hub stays MOUNTED once opened — a Providers sign-in SSE survives a
  look at System), the phone stack's levels and a `busy` register a login SSE
  or a dirty form holds so a navigation confirms before cutting work off.
  Desktop is a 230px rail (`SettingsSidebar.tsx`) over a pane; phone is a
  full-bleed `MobileStack.tsx` whose levels mirror browser history through
  `hooks/useSettingsHistory.ts`, so a back gesture, Escape and the ‹ button
  all pop exactly one level (`requestPop`). Both widths render the same hubs
  under the same ids (`settings-tab-<id>` / `settings-panel-<id>`).
- **The dialog-wide search** (`SettingsSearch.tsx` + `search-index.ts`) unions
  two kinds of entry: STATIC ones, each panel module's own `SEARCH_ENTRIES`
  export (a card, a toggle, a whole hub as a fallback result), and DYNAMIC
  ones, the active engine's schema rows from `hooks/useSchemaIndex.ts` — so
  typing a setting's name jumps to it even when it has no hand-built card.
  `components/settings-search-index.test.mjs` pins that a hidden hub or a
  gated card DROPS from the union entirely (never shown dimmed) and that a
  schema row a curated card already owns collapses into that one result
  instead of appearing twice.
- **The data layer.** `hooks/useSettingsData.ts` is the route cache every
  panel and every rail status line reads through (`useSettingsRoute` /
  `useSettingsRoutes`): one in-flight request serves every concurrent caller,
  an `{code:"unsupported"}` answer is cached as a VALUE so the hub hides and
  nothing retries a route the engine refused, and `invalidateSettingsRoutes`
  marks a prefix stale so mounted hooks re-fetch while the stale body keeps
  painting (no flash). `hooks/useConfigWriter.ts` is the one writer for omp's
  config.yml — per-family FIFO queues (`settings`/`schema`/`roles`/`plan`/
  `delete`) so a slow write in one family cannot starve another,
  `patchSettingsSchema` coalesces rapid writes (a slider) into one PUT every
  350 ms, and every settled write invalidates the same cached reads the
  panels above read through. See the `patchSection` trap note under Model
  orchestration below — it now lives here, not in `SettingsConfig.tsx`.
- **Shared nested-surface primitives**, so no hub reaches for a second
  `Dialog` (which would stack a second portal, backdrop and focus trap, and
  break Escape): `Drawer.tsx` (side panel on desktop, a pushed phone-stack
  level on narrow screens, or a centred dialog — the caller picks, the shell
  overrides on phone), `Directory.tsx` (the sectioned-row-list every hub's
  own list renders through — Providers' Connected/Discovered, the engine
  roster, MCP servers), and `DangerZone.tsx` (the confirmed-destructive-row
  block, always last in a hub).
- **Storage** (`panels/StoragePanel.tsx`, `components/settings/storage/`): the
  disk meter stays on top of three tabs, Free up / Projects / Machines (rule 21
  of the `design-language` skill). Everything on screen comes from one read,
  `GET /api/disk/storage` (`useStorage.ts`, polled only while a scan or a
  clean-up runs); what may be cleared or deleted is decided by the server
  (disk.md), the page only offers it. Its rail line needs just the meters
  (`/api/disk`), so a person who is not an administrator still sees them.
  "Move to hard drive" never moves anything itself: it opens a chat with the
  request written out (`START_CHAT_EVENT`, `lib/start-chat.ts`, handled in
  `AppShell.tsx`).
- **Design decision — a new model is never silently hidden.** Three
  mechanisms work together so curation cannot make "new" invisible: (1) the
  "seen" ledger (`lib/model-catalog-seen.ts`, `cody-model-catalog-seen.json`)
  records what the catalog looked like last time it was SHOWN, not what is
  currently allowed, so a model excluded by curation still diffs as new;
  (2) omp's allow-list is written with whole-provider globs (`provider/**`,
  `lib/model-allow-list.ts`) rather than frozen id lists whenever a provider
  is left open, so a provider the user has not restricted keeps admitting
  models it did not have yet; (3) personal and instance hides
  (`lib/model-visibility.ts`) are a HIDE set, not an allowlist — the
  inversion means a model neither list names stays visible by default,
  instead of needing to be added to something before it can be seen. Losing
  any one of the three turns curation into a trap: without the ledger,
  "new" is a guess; without globs, curating a provider once freezes its
  roster forever; without the inversion, every model would need an explicit
  add.
- **Design decision — a new engine setting is badged once, per person, and
  fades with use.** An engine update adds settings and the Behavior hub
  renders whatever schema the engine declares, so nothing said a setting was
  new. `lib/settings-seen.ts` (`cody-settings-seen.json`, instance data dir,
  0600, atomic temp+rename) keeps, per engine, the key set Cody saw the LAST
  time it looked (the normalized schema, `harness.settings.readSchema()
  .schema.settings[].key`, terminal-only rows included) plus the keys
  introduced since, each with the engine version that brought it. A key in
  the schema that the last snapshot lacked is new; the snapshot then moves to
  the current set, new keys accumulate across upgrades while unfaded and drop
  out when the engine stops declaring them. The FIRST look at an engine only
  records its keys (a fresh install or a lost ledger never badges ~550
  settings); a missing or corrupt file reads the same way. The rules are pure,
  browser-safe functions in `lib/settings-new-keys.ts` (`FADE_AFTER_SEEN = 3`)
  and are unit-tested without a browser. Fading is per person (`user.id`; one
  fixed `__instance` key on an open instance): the chip fades after it was
  seen in 3 separate Settings opens, or the first time the key is changed
  through Settings, and one person's views never fade another's chip — so
  `/api/settings-seen` is NOT admin-only. "Seen" means the "New" chip was at
  least half on screen for ~600 ms in a visible page (`NewChip` →
  `observeSeen` in `lib/settings-new-reporter.ts`); a hub kept mounted under
  `display:none` never intersects. Counting is once per (person, key, OPEN):
  the dialog sends one random `openId` per Settings open
  (`hooks/useSettingsNewKeys.ts`) and the ledger stores the last counted
  `openId` beside each counter, so a retried POST, or the same key shown in
  two panels, cannot count twice. The answer is read once per open, so a chip
  is never pulled from under the cursor because the count reached 3; it fades
  at the next open. A CHANGE hides it at once: every settled write in
  `hooks/useConfigWriter.ts` announces its keys through
  `subscribeSettingsWritten`. Terminal-only rows never badge (the route
  leaves them out of `newKeys`; `isBadgedRow` in
  `components/settings/new-badges.ts` double-checks) though their keys are
  still recorded. Surfaces: the chip in the label row of `NativeSetting`
  (`newKey` prop) on the All-settings rows and on the curated, MCP and retry
  cards; a dot on the hub rows of the rail and the phone root list and on the
  Models › Assignments / Extensions sub-view tabs, where a key's home is
  resolved by `settingHome()` in `search-index.ts` (it reuses `cardHome()`:
  retry cards → Models › Assignments, MCP cards → Extensions › MCP, every
  other key → Behavior); `N new` counts on the All-settings tab buttons, group
  headers and phone contents; and a chip on dialog-wide search results
  (`SearchEntry.isNew`). Settings copy is English-only, so no `lib/i18n`
  entries, except the "New in this update" group below.
- **Design decision — new settings are listed FIRST, from the same ledger
  and the same rule as the chip.** The All-settings list
  (`SchemaSettingsList`) opens with a "New in this update" group: the rows
  `isBadgedRow` marks, in the engine's own row order, each captioned with its
  section (`Tab › Group`; the group alone for a one-tab engine), the count in
  the heading. There is no second ledger. The pure rules are in
  `components/settings/engine/new-first.ts` (`newFirstSnapshot`,
  `newFirstEntries`, `liftNewFirst`, `nextNewFirstSnapshot`; tests in
  `new-first.test.mjs`). The badged keys are SNAPSHOT once per open, when both
  the schema and the server's answer are in (`SettingsNewKeysState.loaded`;
  an empty `newKeys` before that only means "not known yet"). A setting is in
  the group for that whole open even after its chip is gone (changed, or seen
  enough): it leaves by the chip's own rule (3 opens seen, or changed) at the
  NEXT open, so nothing jumps while being read or edited. Group rows are
  MOVED, never shown twice (`liftNewFirst` removes them from their sections,
  counts follow), so each setting keeps one set of DOM ids and the dialog
  search highlight lands on it. No new settings: no group, no phone entry,
  nothing changes. The group is hidden while the filter box has text (the
  filter runs over every row as before; search is otherwise untouched). On a
  phone the group is the first row of the contents and opens its own level
  (`NewFirstLevel`); `SchemaLevel` takes the snapshot keys as a prop because a
  pushed level is captured at push time. Rail and phone-root dots, the
  heading's `N new` and dialog-search chips are unchanged. Copy:
  `settings.newFirst.*` in en/ja/zh-CN. Only engine settings: the new-models
  badges are a separate mechanism.
- **Safety & approvals cards (Settings > Behavior).** The Recommended "Safety & approvals" group has seven cards: `tools.approvalMode`, `tools.approval.bash`, `tools.approval.extension`, `tools.restrictedFolders`, `bash.gitGuard`, `session.warnCost`, `session.maxCost`. `tools.approvalMode` also takes `always-ask-cached` ("Ask and remember", omp 18.12.3+). Cody offers it only when the installed schema lists it, but the typed config read/write (`lib/omp/settings-config.ts`) always accepts it. The typed read keeps EVERY `tools.approval.<tool>` entry holding allow/prompt/deny (e.g. `computer.control`, omp 18.14+), so a save never drops one; the Settings UI has no editor for them. `tools.restrictedFolders` and `bash.gitGuard` are schema-declared (18.13.1 / 18.8.7) so their cards hide on older engines like the other versioned cards (`INTRODUCED_IN` in `components/recommended-cards.test.mjs`). `session.warnCost` / `session.maxCost` have no UI metadata in omp, so they are `CURATED_ONLY` number cards (section `session`, `unset: true`, `minVersion: "18.13.0"`, hidden below that version by `curatedSupported`). omp accepts only POSITIVE USD amounts for them (0 is rejected), so "off" means the key is absent: the card starts empty and Reset removes it. Cody has no /forget-approvals button; the card hint says to type the slash command in the composer. The `ask.timeout` note in `SETTING_NOTES` describes 18.19 behaviour (submit the form's current values) and says older engines pick the recommended answer; the cfg:// approval part is left out because only the terminal UI registers a host for it.

  The `tools.approval.extension` card ("Extension Tool Requests") is Cody's own: omp reads no such key. Its one consumer is the auto-approve branch of `trackExtensionUiRequest` in `lib/rpc-manager.ts`, which, when the value is `allow`, answers a tool approval through `autoApprovalReply` (`lib/notifications/compose.ts`, built on the same `toolApprovalSelect` / `isToolApprovalTitle` the notification buttons use). omp 18.8.3 and 18.19.0 ask the approval as a `select` titled `Allow tool: <name>…`, so the reply is the option that allows THIS call once (`Approve`, or `Approve Once` beside grants), never a session-wide, remembered or `Deny` option; a list it cannot recognise is left for the person. The legacy `confirm` form still gets `confirmed: true`. Provider safety-check prompts (`Provider safety checks:` in the title) and restricted-folder prompts (`Reason: Restricted folder:`) are never auto-approved. Tests: `lib/rpc-manager.test.mjs` ("auto approve …").

## Settings: schema-driven, not hand-listed

Cody renders each engine's settings from the ENGINE's own declaration, so a
setting added upstream appears without a Cody change.

- **The route is engine-neutral; the derivation is per engine.**
  `HarnessAdapter.settings` (`EngineSettingsSurface` in `lib/harness/types.ts`)
  is one pair of methods — `readSchema()` → `{path, schema, values, reason?}`
  and `write(patch)` → `{written, rejected, values}` — implemented two ways:
  omp from its TypeScript schema (`lib/harness/omp.ts`, the one adapter the
  seam lets import `lib/omp`), and pi from the four-column settings
  tables in its installed package's `docs/settings.md`
  (`lib/harness/pi-settings.ts`, writing `<pi agent dir>/settings.json`).
  `/api/omp-settings/schema` gates on `nativeSettings`, reads the hook, and
  refuses `unsupported` when there is none. It used to switch on engine ids,
  which made "no branch of mine" mean "omp's branch" — every other engine got
  omp's ~550-key schema back under its own name, and its PUT wrote omp's
  `config.yml` while another engine was active, reporting success. A hook
  cannot do that. Adding the panel to an engine is now: implement the
  surface, hang it off the adapter, flip the flag.
- **Derived, never hand-listed — even when there is no schema to read.** That
  is the whole property: pi has no schema, but ships every setting's type, default and description in
  `docs/settings.md`, which is regular enough to parse (pi's
  `dist/core/settings-manager.js` carries the same defaults in imperative
  code with no types, descriptions or grouping — a hand-written key list
  dressed up as a pipeline). A prose source means failing soft at every step:
  a row that yields no renderable control is skipped, a documented `object`
  or object-bearing `array` is left out rather than rendered as a control
  that would destroy it on save, and a missing file answers `schema: null`
  plus a `reason` the panel prints — the same answer an engine that is not
  installed yet gives, which is an answer and not an error.
- **A write is read → mutate → write the WHOLE file.** pi's settings.json
  holds keys the panel never lists (`thinkingBudgets`, `packages` object
  entries, anything a newer pi added); a writer that rebuilt the file from
  the schema would delete every one of them. Dotted keys persist nested, a
  `null` patch entry is the panel's Reset and prunes the parent it empties,
  and the file's existing mode and trailing newline survive.
- `lib/omp/package-source.ts` — the shared way to read one of OMP's own source
  files out of the installed package. Bun-only imports are aliased to a
  permissive Proxy stub and jiti transpiles what is left. The stub must return
  `undefined` for `then`, or the module becomes thenable and the load hangs
  forever on an unsettled top-level await.
  Two loader rules for omp's newer source layout. (1) Import attributes: a
  `import x from "./f.md" with { type: "text" };` line is now recognised by the
  one `sourceImports` regexp (it used to be missed and could swallow the next
  import), so a prompt-text import is aliased to the stub like any other.
  (2) `SETTINGS_DATA_MODULES` (a `Record<string, true>`, today only
  `magic-keywords.ts`): a settings domain file's relative import of one of
  these in-package data tables is loaded for real (its own imports stubbed,
  `depth` 1) and handed to the domain as an override, because rows derived
  from the table at load time (`magicKeywords.<id>` per keyword, and the
  master switch's "standalone ultrathink, chillax, … keywords" text) came back
  empty under the stub. A table that fails to load falls back to the stub (no
  per-keyword rows), never to an error. Covered by the "derives the
  per-keyword magic switches" test in `lib/omp/settings-schema.test.mjs`; the
  18.19.0 key snapshot `lib/harness/fixtures/omp-schema-keys.json` now lists the
  five `magicKeywords.*` rows (440 keys).
- **Upstream keeps moving modules into sibling packages, and the stub destroys
  data.** 18.2.5 moved the whole terminal UI into `@oh-my-pi/pi-tui`, leaving
  `export { MODEL_ROLE_IDS } from "@oh-my-pi/pi-tui/…"` behind and enum values
  like `treeFilterMode`'s in that package. pi-tui is Bun-only (a real import
  dies on `Bun is not defined`), so two mechanisms read the data anyway, both
  in `package-source.ts`:
  - `loadOmpPackageSymbol(root, segments, symbol, isValid)` follows a
    re-export — load the file, and when the symbol is not what the caller
    expects, resolve the specifier it is re-exported from and read the
    declaring file. Without it `getOmpModelRoleIds` silently fell back to its
    frozen copy, which is the exact failure reading the source prevents.
  - A BARE import is bridged rather than stubbed: the dependency's own source
    is loaded (with all of ITS imports stubbed, one hop only) and handed to
    the parent through a generated CJS module (which reads the value off
    `globalThis`, never `require(__filename)`: in the built server that is a
    webpack chunk, and requiring it back blanked the schema in production
    while every jiti-run test passed). This is what keeps
    `treeFilterMode` in the panel at all — under the plain stub its enum had
    no values and the row dropped out. Relative imports stay stubbed on
    purpose: their behaviour is unchanged from before the split, and
    stub-loading dozens of in-package modules is a far larger blast radius.
  - Both resolve a specifier through the dependency's own `exports` map
    (`resolveSourceSpecifier`), because these packages publish `src/*.ts`
    under it. Every failure returns null; every caller has a fallback.
- `lib/omp/settings-schema.ts` — reads `<omp package>/src/config/settings-schema.ts`
  through it. There is **no settings-schema RPC command**, so it goes through the
  installed package's source. Credentials, `ui.secret` settings, and settings
  without `ui` metadata never reach the browser.
- **The model-role list is read the same way, not hand-listed**
  (`lib/omp/model-roles.ts` `getOmpModelRoleIds`, from
  `<omp package>/src/config/model-roles.ts` `MODEL_ROLE_IDS`). The vocabulary
  changes between releases — omp removed `designer` in 18.1.5 — and a frozen
  copy kept writing `modelRoles.designer` into `config.yml` for a role the
  resolver no longer had, while the plan editor kept offering it. `/api/model-roles`
  and `/api/model-plan` serve the live list as `roleNames`; the Models panels,
  the fallback-chain editor and the planner prompt all render from that, and
  `heuristicPlan`/`validatePlan` take it as an argument so a role the engine
  dropped is never assigned. `FALLBACK_MODEL_ROLE_IDS` applies only when the
  package cannot be read.
- `lib/omp/settings-values.ts` — generic read/write for any schema-declared path.
  Dotted paths persist nested (`prewalk.enabled` → `prewalk: { enabled }`), the
  form OMP's own resolver reads. Unknown paths are rejected, not written.
  `readPersistedBoolean`/`readPersistedStringList` are the side door for the
  schema-declared settings that carry no `ui` metadata: the panel must not
  render them, but their values still change what OMP does, and Cody has to
  mirror those decisions (`skills.enableClaudeUser` / `skills.enableCodexUser`
  gate which foreign user-level skill roots `lib/skills-service.ts` lists, on
  omp before 19.3.0 only: 19.3.0 removed those roots, see `lib/omp/foreign-config.ts`).
  **A list of rule objects is read-only.** `bash.patterns` holds `{match,
  approval}` / `{path, patterns}` objects (engine declares `pathScoped.itemType:
  "object"`), which a list of lines cannot hold; the panel used to show it
  empty and a save replaced the rules with plain strings. `settings-schema.ts`
  (`holdsObjects`) now marks such rows `readOnly` with a config.yml reason,
  `coerce` shows the items as JSON lines, and `writeSchemaSettings` refuses a
  write to any `readOnly` key (HTTP 400). Engines ≤ 18.19 do not declare the
  item type, so they stay unguarded; the test is gated to ≥ 18.20.1.
- `lib/omp/settings-conditions.ts` — restates OMP's value-derived `ui.condition`
  predicates so Cody hides the same rows OMP hides.
- `lib/omp/settings-surface.ts` — **the one hand-maintained list in this
  pipeline**: which settings only configure the harness's terminal UI and so do
  nothing in a browser. The schema carries no metadata for it (the harness has
  no notion of a second front end), so those rows get a "Terminal only" chip
  rather than being hidden — the same file still drives the CLI.
  `settings-surface.test.mjs` fails if a rule stops matching the installed
  schema, so an upstream rename surfaces as a test failure, not a vanished
  chip — with one necessary refinement: a rule that names a setting the
  installed engine does not declare is ambiguous (renamed away, or targeting a
  NEWER engine), so the unmatched-rule check only judges an engine at least as
  new as `HarnessAdapter.verifiedVersion`.
  Terminal-only list, 18.8.6-18.19.0 additions (checked against the 18.19.0
  source: none is read under `src/modes/rpc` or `src/modes/acp`):
  `update.auto`, `session.worktreeScope`, `composer.predictions`,
  `composer.predictionAlternatives`, `terminal.programStatus`,
  `worktree.onStart`, `worktree.onExit`, `extensionHandlers.modeControl`,
  `extensionRenderers.assistantText`, `extensionRenderers.transcriptPresenters`,
  `btw.inject`, `async.printWake`, `title.refreshAfterPrompts`. `steeringMode`,
  `followUpMode` and `interruptMode` are NOT terminal-only any more: the engine
  core reads them for rpc-ui sessions too and Cody drives their live values
  through `set_steering_mode` / `set_follow_up_mode` / `set_interrupt_mode`.
  `SETTING_NOTES` gained Cody notes for `out.enabled`,
  `providers.openaiLiveSteering` (18.14 default flipped to Off: a message sent
  during a GPT reply waits for the next tool call), `task.autoParallel` (one
  extra request to the `judge` role per new prompt), `task.perCallModel`,
  `async.widgets` (background-job widgets cost extra small-model calls that
  Cody never shows; the `widget` role resolves like `smol`), and a refreshed
  memory-store note (omp 18.9 made the per-memory scoring much cheaper but it is
  still per stored memory). `settings-surface.test.mjs` keeps every rule and note
  matching the installed schema.

  `lib/omp/settings-schema.ts` `CODY_DEFAULT_OVERRIDES` (`Record<string,
  boolean | number | string>`): the value a Cody chat has while nothing
  configures it, for settings whose engine default follows the host — `out.enabled`
  (off under rpc-ui, on in the terminal) and `display.shellVisualization` (Cody
  launches with it off, `lib/omp/cody-launch-defaults.yml`). The panel shows that
  value instead of the declared default so a switch never reads On while the
  engine keeps the feature off.

  `lib/omp/settings-conditions.ts`: `composerPredictionsEnabled` (a
  `SETTING_CONDITIONS` rule on `composer.predictions`) and
  `GLOBAL_LAYER_CONDITIONS` (`Record<string, true>`: `contextFilesExtraNotProject`,
  `restrictedFoldersNotProject`, `perCallModelAllowNotProject`). The engine hides
  those three list editors while a project file supplied the list; Cody reads and
  writes the global layer only, so they are always satisfied (no "only takes
  effect when…" hint). `hooks/useSchemaIndex.ts` `describeCondition` knows the
  set.
  `task.autoParallel` (omp 18.19.0) and `task.perCallModel` (18.14.2) carry cost /
  behaviour notes in `SETTING_NOTES`; the settings themselves, and `task.steps`,
  `task.structured`, `task.agentSoftRequestBudget`, appear in the panel through the
  engine's own schema with its own descriptions.
- **This whole pipeline is tested against a REAL omp package, and for a long
  time it was not.** Six test files (`settings-schema`, `settings-values`,
  `settings-surface`, `model-roles`, `recommended-roundtrip`,
  `recommended-cards`) looked for `/tmp/ompkg/package/bin/omp`, which nothing
  in this repo creates, so every one of them SKIPPED — locally and in CI — and
  18.2.5's package split went undetected until it was read by hand.
  `lib/omp/omp-test-package.mjs` now resolves whatever omp is actually
  available (`CODY_OMP_BIN`, that extraction, the tools prefix, PATH), so they
  run; point `CODY_OMP_BIN` at an unpacked newer engine to audit it before
  updating. Two consequences for what these tests may assert: the curated-card
  split (schema-declared vs curated-only) and the settings-tab ORDER are
  DERIVED from whichever engine is installed — 18.2.5 moved two keys and
  reordered every tab — so they are asserted as invariants ("every card can
  render", "these tabs exist"), never as counts or positions.
- `components/settings/engine/SchemaSettingsList.tsx` — the Behavior hub's
  "All settings" list: the complete schema, chip-grouped, secrets masked.
  Indexed for search by `hooks/useSchemaIndex.ts`, the one component-facing
  module that reads `lib/omp/settings-conditions`, so a Recommended card and
  its schema row can never disagree about visibility.
- `lib/omp/settings-config.ts` stays: it backs the server-side reset paths
  (`/api/omp-settings`'s section deletes, `/api/model-plan`) that
  `RetryFallbackPanel`/`ModelPlanPanel` and the config writer's "Reset to
  defaults" calls hit — see "Model orchestration" below for its
  `RESETTABLE_SECTIONS`/`RESETTABLE_PATHS`. It writes the same config.yml the
  schema route does; `useConfigWriteSeq` is what tells a panel holding its
  own copy of the file (the schema list) to reload once a reset lands,
  without bouncing on its own save.
- `jiti` must remain in `serverExternalPackages` — bundling it breaks its
  runtime file resolution.
- **Trap — `ui` fields can be getters that throw.** In omp 18.3 some
  descriptions are computed (`get description() { … formatKeyHint(…) }`) from
  an import the source loader stubs, so reading one throws. Uncaught, that one
  throw made `getOmpSettingsSchema()` return null and blanked the whole
  settings panel (and every Cody note). `readText` in
  `lib/omp/settings-schema.ts` reads each text field defensively and drops only
  the field that failed.
- Behavior sits with the other engine-scoped hubs in the registry, named from
  the active harness (`HarnessAdapter.shortName`, served by the schema
  route), so switching `CODY_HARNESS` renames it rather than requiring a UI
  edit — see "Settings shell" below for where it sits among the other hubs.
- **"Terminal only" is per engine, and deliberately not shared.**
  `lib/omp/settings-surface.ts` lists omp's keys; `PI_TERMINAL_ONLY_KEYS` in
  `lib/harness/pi-settings.ts` lists pi's. The two engines' key names only
  partly overlap, so one shared list would mislabel whichever renamed a key
  first. Both are conservative: a row is chipped only when it is clearly
  terminal chrome, and it is chipped rather than hidden because the same file
  drives the CLI the user runs in a Cody terminal.
- There is no "Native OMP" chip: it labelled the majority of rows and named a
  harness. Only the exceptions carry a chip — "Cody only" for browser-local
  preferences, "Workspace", and "Terminal only" above.

- **Recommended cards for newer engine keys.** `defaultThinkingLevel` is now a
  card (it left `CURATED_ONLY`); `textVerbosity` carries the "omp 18.17+ defaults
  to Low" hint; `advisor.continueSeverity` (18.12.1) is an Advisor card; the
  retry cards gained `retry.fallbackOn` (18.9) and `retry.rateLimitWalksChain`
  (18.13.3), rendered by `RetrySchemaCard` in
  `components/settings/RetryFallbackPanel.tsx` and shown only when the installed
  schema declares the key, so 18.8.3 shows neither. `advisor.syncBacklog` also
  accepts `strict` (`lib/omp/settings-config.ts`, `BACKLOGS`;
  `hooks/useConfigWriter.ts`).
- **List settings accept pasted lists.** `ArrayControl` in
  `components/settings/engine/SchemaSettingsList.tsx` takes a pasted JSON array
  (or newline text) through `components/settings/engine/list-draft.ts` (pure,
  tested in `list-draft.test.mjs`) instead of making the user add each entry.
  `lib/omp/settings-values.ts` validates `contextFiles.extra` as bare file names
  (no path separators), which is what the engine accepts (18.14.2).
- **Web-search order.** The setup wizard writes the full engine order
  (`WEB_SEARCH_FULL_ORDER` in `components/setup-wizard-steps.tsx`, now also
  `deepseek`, `keenable`, `sofya`). omp migrates `providers.webSearchOrder`
  into its `web` model role and fallback chain on load (18.8.3 too; ids the
  engine does not know are dropped), so one list serves both; `hackernews` is
  left out on purpose (omp routes `site:news.ycombinator.com` there itself).

**Notes for maintainers (omp 19.0.0 schema).** Read from the real 19.0.0 and 18.20.1 binaries (Cody's own schema reader), then checked in a browser at 390 px and desktop against an isolated dev instance.
- **What changed.** 461 declared keys (18.20.1: 446): 18 added, 3 removed (`ida.enabled`, `ida.maxOpen`, `ida.idleCloseSec`; no hand-listed file names them, only the 18.19.0 floor fixture does). The "New" diff flags 14 rows: `disassembler.*`, `ghidra.*`, `mcp.builtinTransforms`, `mcp.evalNamespaces`, `mnemopi.embeddingInputType` / `embeddingQueryPrefix` / `recallRelevance`, `providers.cacheWarmingStrategy` / `...CompactPercent` / `...CompactTokens` and `providers.webKeyless`. `live.endpoint`, `live.voice`, `tui.renderEmbeds` and `task.crossInstance` are terminal-only, so they are recorded but never badged. `lib/settings-new-keys.ts` needed no change.
- **`task.crossInstance` is terminal-only up to omp 19.4.0 (Cody's own entry in `TERMINAL_ONLY_KEYS`).** omp bound the agent mesh only for an interactive terminal; under rpc-ui `agentMesh()` was undefined, so switching it on only added one prompt sentence about `agent://peers`. From 19.4.1 rpc sessions join the mesh, so the key is no longer terminal-only there (see "Settings in omp 19.4.1").
- **`composer.predictions` now defaults to on in 19.** Still read only by omp's terminal UI (nothing under `src/modes/rpc` reads it); Cody's word completion is `spelling.autocomplete` / RPC `predict_word`. In an omp terminal opened from Cody the default costs one extra billed request after each reply; `composer: {predictions: false}` in config.yml turns it off.
- **Cache warming is already ON by default (`providers.cacheWarming: idle`).** 19 replaces the 60-minute streaming cap with a cost rule (refresh only while the spend so far plus the next refresh stays under the cheapest buy-out, then, for `auto` / `compact`, summarise the older history once the prompt passes `cacheWarmingCompactPercent` 60% of the window or `cacheWarmingCompactTokens` 150000, whichever is lower). The panel notes for `providers.cacheWarming` and `providers.cacheWarmingStrategy` (`NOTE_SINCE` 19.0.0) say what each costs; `keepalive` never summarises on its own. The RPC command and events are unchanged on 18.20.1 (docs/agents/session-runtime.md has the frames).
- **Description-only changes** (`tools.intentTracing`, `task.enableLsp` = "LSP Edit Checks in Subagents", `worktree.onExit` gains `force`) come straight from the schema. Cody launches every chat with intent tracing ON (`lib/omp/cody-launch-defaults-intent-tracing.yml`), so the panel's declared default is right.


### Renamed keys: `tools.xdev*` to `tools.commands*` (omp 19.1)
- `tools.xdev`, `xdevDocs`, `xdevInlineDevices`, `xdevNotices` became `tools.commands`, `commandDocs`, `commandInline`, `commandNotices`; `tui.completeScrollback` was removed (Cody never referenced it). The panel follows the engine's schema, so each engine shows the keys it has; the Cody note for the notices exists under both names (`NOTE_REMOVED_IN` in `lib/omp/settings-surface.test.mjs` judges the old name only where the engine still has it).
- An engine IGNORES a settings key it does not know (measured on 19.0.0 and 19.1.0, in `config.yml` and in a `PI_CONFIG_FILES` layer), so the minimal local profile's overlay writes both names (`lib/local-model-profile.ts`). Do the same for any other renamed key written from sync code. `lib/harness/fixtures/omp-schema-keys.json` is the 18.19.0 floor, so the old names there are right.

### Settings in omp 19.1.1 (467 keys; 19.1.0 had 466)
- `computer.backgroundFallback` became `computer.takeover` (enum `fallback` / `foreground` / `always` / `refuse`, default `fallback`); the engine migrates an old `refuse` value in memory and drops the old key. Cody reads only `computer.enabled` (kept off by default, on-demand), so no code changed; the panel follows the schema, and the 18.19.0 floor fixture still names the old key correctly. 19.1.0 and older engines ignore `computer.takeover`, as they ignore any key they lack.
- `todo.backend` is new (string, default `native`, a runtime option). It names an extension (`pi.registerTodoBackend`) that mirrors the todo list to an outside store. Cody installs none, so the panel shows a text box with a Cody note (`SETTING_NOTES` in `lib/omp/settings-surface.ts`, judged from 19.1.1 by `NOTE_SINCE` in `settings-surface.test.mjs`). The `tree` status-line segment is terminal-only. `lib/settings-new-keys.ts` needed no change.

### Settings in omp 19.2.0 (470 keys; 19.1.0 had 466, 19.1.1 had 467)
- **Added:** `tui.vimShowCommand`, `tui.vimYankToClipboard`, `tui.vimStartMode` (all terminal-only through the `tui.` prefix, so recorded in the "New" ledger but never badged), and, against a 19.1.0 ledger, the 19.1.1 pair `todo.backend` and `computer.takeover` (both badged in "New in this update"; against a 19.1.1 ledger only the three `tui.vim*` keys are new and none is badged). **Removed:** `computer.backgroundFallback` (renamed in 19.1.1). Value changes the panel follows from the schema: `prewalk.auto` gains `escalate`, `prewalk.autoTarget` accepts `@initial`, `tui.vimModeDisplay` gains `none`. Many descriptions changed. Default changes: `task.crossInstance` false to true (terminal-only; Cody launches with it off, see `cody-launch-defaults-cross-instance.yml`) and `eval.tools.enabled` true to false (Cody never reads it).
- **The schema loader needed five fixes before the diff was honest** (`lib/omp/package-source.ts`; details in session-runtime.md "omp 19.2.0"). Before them the loader showed 468 keys instead of 470, with `advisor.syncBacklog` and `treeFilterMode` "removed" (which tripped `recommended-roundtrip.test.mjs` and `settings-surface.test.mjs`), lowercase tab labels, no `auto` in the default thinking level, `tui.maxFps` with no default, and descriptions with holes where a key name belonged. Lesson for the next engine: when an engine moves an import from `@oh-my-pi/pi-tui/*` to a relative path, the loader stubs it; a settings row that loses its options or a whole key after an update is this, not an engine change. Check with the key-set diff (`getOmpSettingsSchema()` on both binaries) and add the module to `SETTINGS_DATA_MODULES`.
- `lib/settings-new-keys.ts`, `components/settings/new-badges.ts` and `components/settings/engine/new-first.ts` needed no change (run on the real key sets: badged `computer.takeover`, `todo.backend`; unbadged the three `tui.vim*`).

### Settings in omp 19.2.1 (471 keys, up from 470)
- `bash.reapBackground` is the only added settings row. The engine disables leftover-process cleanup in RPC mode, so Cody labels it terminal-only and does not feature it in “New in this update.” No keys disappeared.

### Settings in omp 19.4.0 (485 keys; 19.2.1 had 471; 19.3.0 sits between)
- **Audited on the real 19.4.0 package, and the schema loader needed no change** (10 tabs with the same ids). The 19.2.0 lesson held: the key-set diff against the 19.2.1 dump was the check, and it came out clean. **Added (20):** `git.childRepoDiscovery`, `composer.providerIcon`, `tui.screen`, `tui.copyOnSelect`, `tui.wheelLines`, `tui.fullscreenMouse`, `tui.exitTranscript`, `tui.scrollbar`, `tui.codeFrame`, `tui.showLinkUrl`, `display.toolActivity`, `startup.modelScopeNotice`, `speech.cloud`, `codexResets.expirySalvage`, `compaction.handoffTimeoutSeconds`, `act.enabled`, `find.timeoutMs`, `images.questionRouting`, `gitlab.enabled`, `wait.idleTimeout`. **Terminal-only (11):** the eight `tui.*` keys, `display.toolActivity` and `startup.modelScopeNotice` through their prefixes, plus `composer.providerIcon`, which is in `TERMINAL_ONLY_KEYS` because its only reader is the Tern native composer bar (`modes/interactive-mode.ts`). **Reach a Cody chat (9, all badged in "New in this update"):** `git.childRepoDiscovery`, `speech.cloud`, `codexResets.expirySalvage` (still consent-gated: unset, the engine asks and never spends unasked), `compaction.handoffTimeoutSeconds`, `act.enabled`, `find.timeoutMs`, `images.questionRouting`, `gitlab.enabled`, `wait.idleTimeout`.
- **Removed (6):** `display.hideToolActivity` (omp migrates a configured value to `display.toolActivity`: `true` becomes `hidden`, anything else `detailed`), `providers.antigravityEndpoint` (the provider is gone), `tools.speculativeExecution.enabled` and `.maxInFlight` (the feature is gone; nothing migrates a stale value, the engine just ignores it), `commands.enableClaudeUser` and `commands.enableOpencodeUser` (the foreign-config import was removed). None of them appears anywhere in Cody except the 18.19 floor fixture `lib/harness/fixtures/omp-schema-keys.json`, and nphil's `config.yml` sets none of them.
- **Changed defaults and options the panel follows from the schema:** `task.maxRecursionDepth` 2 to 1 (options Unlimited, Disabled, Single, Double, Triple), `async.printWake` false to true, `tools.commandNotices` true to false, `tui.titleSpinner` `braille` to `centered`, `model.toolCallLoopGuard.exemptTools` gains `vibe_wait`, `providers.fetch` options are now `auto`, `local`, `parallel`, `firecrawl`, `jina` (`native`, `trafilatura` and `lynx` are gone; `providers.parallelFetch` is dropped by the engine's migration), and `snapcompact.shape` `silver16-bw` becomes `cjk16-bw`. nphil's `config.yml` sets none of these keys, so he gets the new defaults.
- **Cody changes.** `task.maxRecursionDepth` has a `SETTING_NOTES` entry (the default means a subagent can no longer start subagents; Double or higher brings that back and Cody's nested-helper cards already draw it). `composer.providerIcon` is terminal-only. `wait.idleTimeout` (ladder, 1m, 5m, 15m, 30m, 1h, none) shows in the Tools tab; the default ladder stays under 30 minutes. The foreign-config removal is mirrored by engine version (`lib/omp/foreign-config.ts`, `FOREIGN_CONFIG_REMOVED_IN`): `lib/skills-service.ts` stops listing `~/.claude/skills`, `~/.codex/skills` and `.github/skills` from 19.3.0, `lib/omp/mcp-config.ts` `readDiscoveredMcpServers` reads only the project-level `.claude`, `.codex` and `mcp.json` files, and `contextFiles.extra` may list `GEMINI.md` and `copilot-instructions.md` (`lib/omp/settings-values.ts`). `lib/settings-new-keys.ts`, `components/settings/new-badges.ts` and `components/settings/engine/new-first.ts` needed no change.
- **Not settings-schema keys, still worth knowing.** `auth.encrypt` (env `OMP_AUTH_ENCRYPT`, read by the auth broker from the environment and the global `config.yml`) seals stored credentials with an operating-system vault key (`omp auth key`); a headless Linux host has no vault, so credentials stay as they were, and Cody's credential helper (`bin/cody-omp-credentials.mjs`) uses the same `AuthStorage.create` in its automatic mode. models.yml gains a top-level `providerIcons.<id>` map (written by the terminal's /model hub): `lib/omp/models-config.ts` validates only `providers` and keeps every other field, so no change was needed.

### Settings in omp 19.4.1 (487 keys; 19.4.0 had 485)
- **Audited on the real 19.4.1 package, and the schema loader needed no change** (same 10 tabs, no key removed; the `SETTINGS_DATA_MODULES` list still loads). **Added in the UI schema (2), both shown:** `toolInterceptor.enabled` (Approvals, default off; enforced for every session including rpc-ui, before the approval prompt; a `SETTING_NOTES_SINCE` note says a rule with a question asks the `judge` model role, one extra request when its pattern matches, and lets the call through with no judge) and `ssh.multiplexing` (Execution, default on; affects `ssh://` reads, writes and probes; no note needed). **Not in the UI schema:** `toolInterceptor.rules` (an object list with no `ui` block, so it never reaches the panel; it would be read-only through the generic `holdsObjects` check) and `hindsight.mentalModelMaxTokens` (a validated number with no row). Description-only changes: `statusLine.separator`, `tui.titleState`, `tui.motion`, `startup.showSplash`. `tier.devin`, `compaction.summaryMaxTokens`, `display.toolActivity`, `wait.idleTimeout` and `tui.titleSpinner` were already in 19.4.0.
- **Cody change: `task.crossInstance` follows the engine version.** `isTerminalOnlySetting(key, engineVersion)` and `settingNoteFor(key, engineVersion)` (`lib/omp/settings-surface.ts`; `lib/omp/settings-schema.ts` passes `source.version`) treat the key as terminal-only below 19.4.1 (`RPC_MESH_SINCE`) and as a shown row with a note from 19.4.1. Cody still starts chats with it off through `lib/omp/cody-launch-defaults-cross-instance.yml`: on 19.4.1 turning it on in an rpc-ui child spawns the detached omp daemon (measured with a temp `OMP_DAEMON_DIR`), and the layer saves 188 bytes a request. No `CODY_DEFAULT_OVERRIDES` entry (the note carries it, as with `async.widgets`). Tests: `lib/omp/settings-surface.test.mjs` (version-aware assertions and a schema-level check) run on 19.4.0 and 19.4.1.

### Settings in omp 19.4.4 (501 keys; 19.4.1 had 487)
- **Audited on the real 19.4.4 package against 19.4.1 with Cody's own loader; it needed no change** (same 10 tabs, `SETTINGS_DATA_MODULES` still loads). **Added in the UI schema (15):** `images.noAutoResize` (Appearance, replaces `images.autoResize`), `tui.titlePrefix`, `input.confirmExit`, `input.confirmClear`, `input.confirmInterrupt`, `prewalk.escalateTimeoutMs`, `thinkingProgressUpdates`, `providers.anthropic.cacheKeepalive`, `providers.openaiExternalWebAccess`, `live.sleepPrevention`, `tools.approvalKeys`, `lsp.projectConfig`, `lsp.localBinaries`, `lsp.workspaceDiagnostics`, `task.peerMessaging`. **Removed (1):** `images.autoResize`. **Changed (1):** `secrets.enabled` went from a boolean (default off) to an enum `auto`/`on`/`off` (default `auto`). **Not in the UI schema** (no `ui` block, so the loader never lists them, as for `toolInterceptor.rules`): `launch.ownerNotifications`, `mcp.allowedServers`, `mcp.acpServers`, `task.maxEffortByModel`, `eval.envPassthrough.*`.
- **`images.autoResize` is not hand-listed anywhere** except the recorded floor fixture `lib/harness/fixtures/omp-schema-keys.json` (18.19 keys; the old key is right for that floor). Cody writes neither key and no launch layer sets it. omp does not migrate the old key: a hand-edited `images.autoResize: false` simply stops doing anything on 19.4.2+.
- **`secrets.enabled` (Cody change):** omp migrates a boolean to `on`/`off` when it loads the file, but the file keeps the boolean until omp saves it, and Cody reads the file directly. `coerce()` in `lib/omp/settings-values.ts` now maps a boolean for that one key to `on`/`off` instead of dropping it (which showed the default `auto`). Test: `lib/omp/settings-values.test.mjs` "a boolean `secrets.enabled`...".
- **Terminal-only (Cody change, `TERMINAL_ONLY_KEYS`):** `input.confirmExit`, `input.confirmClear`, `input.confirmInterrupt` (read only by `modes/controllers/input-controller.ts`), `tools.approvalKeys` (only `ui/overlays/panels/approval-dialog.tsx`), `live.sleepPrevention` (only `live-command-controller.ts`). `tui.titlePrefix` already rides the `tui.` prefix. Shown and working for a Cody chat: `images.noAutoResize`, `thinkingProgressUpdates` (`session/settings-stream-fn.ts`), `providers.anthropic.cacheKeepalive`, `task.peerMessaging`, `lsp.*`, `providers.openaiExternalWebAccess`, `prewalk.escalateTimeoutMs`.
- **`providers.anthropic.cacheKeepalive` (note added in `SETTING_NOTES_SINCE`, from 19.4.3):** it is omp's own renewal, not a Cody feature. pi-ai `providers/anthropic-cache-keepalive.ts`: for a Claude subscription request on the 1-hour cache that the server marks `anthropic-cache-keepalive: active`, a `POST /v1/messages/cache_touch` goes out every 30 seconds while a request or activity happened in the last hour. It does not duplicate or conflict with `providers.cacheWarming` (that re-sends the conversation); Cody has no cache warmer of its own (rpc-manager only stops warming refreshes from counting as agent activity). Not exercised live (needs a real subscription).
- **New badges:** the seen-set is key based (`/api/settings-seen`), so the 15 new keys show "New" on first view with no code change.

### Settings in omp 19.4.5 (688 definitions by Cody's loader; 19.4.4 had 686)
- **Audited on the real 19.4.5 package against 19.4.4 with Cody's own loader (`loadOmpRegistrySettings`); no code change** (`SETTINGS_DATA_MODULES` still loads, no error). **Added (2):** `usage.refreshInterval` (enum `30s`/`1m`/`5m`/`off`, default `5m`, Providers tab, Services group: how often omp polls provider usage endpoints for the status-line quota and account ranking; `off` stops background polls, usage then comes from response headers, `/usage` and resets) and `autolearn.maxTurns` (number, default 10, no UI entry: caps one Auto-Learn capture). **Removed:** none. **Changed (1):** `treeFilterMode` gained a `branches` choice and it is now the default (was `default`); it is already in `TERMINAL_ONLY_KEYS`, so Cody does not show it.
- **`usage.refreshInterval`** appears in Cody's settings page on its own (generic enum, Providers tab) and its "New" badge comes from the key-based seen-set. It governs omp's own polling only; Cody's account quota readers are separate.
- **`models.yml` `fallbackImageCountBudget`** (default 5, or `off`): Cody never writes it.

### Settings in omp 19.4.9 (692 definitions by Cody's loader; 19.4.5 had 688)
- **Audited on the real 19.4.9 package against 19.4.5 with Cody's own loader (`loadOmpRegistrySettings`)** (`SETTINGS_DATA_MODULES` still loads, no error; no existing definition changed). **Added (5):** `input.continueShortcuts` (array of `.` / `c`, default both, Interaction tab: submitting exactly one resumes the agent without a message; **now in `TERMINAL_ONLY_KEYS`**: over rpc-ui it is only reported by `get_state` and Cody's composer has no such shortcut), `relocateForeignReasoning` (boolean, default off, Model > Thinking: keep code blocks and technical notes from another model's reasoning in tool results after switching to Claude), `task.pendingJobs` (`handoff`/`block`, default `handoff`, Tasks > Subagents: see session-runtime.md), `task.agentMcp` (record, no UI entry: per-agent MCP server lists, e.g. `scout: none`) and `exa.searchMode` (`lite`/`full`, default `lite`, Providers > Services: only for Exa with an API key). **Removed (1):** `encourageEdits` (the edit rule is always on; nothing in Cody names it). The four visible keys appear on Cody's settings page through the generic renderers and their "New" badge from the key-based seen-set; no other code change.

### Settings in omp 19.7.0 (707 definitions by Cody's loader; 19.4.9 had 692)
- **Audited on the real 19.7.0 package against 19.4.9 with Cody's own loader (`loadOmpRegistrySettings`)** (`SETTINGS_DATA_MODULES` still loads, no error). 26 added, 11 removed, the rest changed as below. The "New" badge comes from the key-based seen-set, so every visible new key shows it on first view with no code.
- **Added, visible on Cody's page through the generic renderers (16):** `modelPreset`, `images.evictionStep`, `providers.anthropic.dumpRefusals`, `providers.geminiStreamToolArguments`, `providers.webSearchProviderChoice`, `context.applyToolChangesImmediately` (false: a mid-chat tool or prompt change waits for the next refresh while the cache is warm; Cody's `load_tools` still works, see session-runtime.md), `compaction.idleMethodOrder`, `compaction.spotlightTargetTokens` (64000), `mnemopi.denseMinCosine` (read by the memory worker too), `hindsight.conversationTags`, `computer.agentCursor`, `task.maxIdleAgents` (16), `task.agentCacheRetentionOverrides`, `enabledExtensions`, `browser.relayBrowser`, `dev.perfSampling`.
- **Added, terminal-only (`lib/omp/settings-surface.ts`, 10):** `composer.bar` and `composer.predictionTimeoutMs` (`TERMINAL_ONLY_KEYS`); `live.inputDevice`, `live.outputDevice`, `live.echoCancellation`, `live.noiseSuppression`, `live.autoGain` (and the older `live.voice`, `live.endpoint`, `live.sleepPrevention`) now ride one `live.` entry in `TERMINAL_ONLY_PREFIXES` (the `/live` voice mode reads them in the terminal UI only); `display.usage.enabled`, `display.usage.items` and `display.stepSummaries` are covered by the existing `display.` prefix.
- **Removed (11):** `display.showTokenUsage` and `display.showTurnTime` (replaced by `display.usage.items`), `relocateForeignReasoning`, `provider.appendOnlyContext` (its behaviour is now the default), `out.enabled` (the `out://` scheme is gone), `async.enabled`, `bash.autoBackground.{enabled,thresholdMs}`, `eval.autoBackground.{enabled,thresholdMs}`, `bash.reapBackground`. `lib/omp/settings-surface.ts` keeps the old rules for them (older engines still have the keys); `lib/omp/settings-surface.test.mjs` skips a removed key on the engine that dropped it (`REMOVED_IN`, `NOTE_REMOVED_IN`). The 18.19 floor fixture `lib/harness/fixtures/omp-schema-keys.json` keeps them on purpose.
- **Changed:** `defaultThinkingLevel` gains `persistent` (Cody's thinking lists come from engine data and keep provider-defined levels, so nothing to add). **Defaults flipped:** `providers.anthropic.cacheKeepalive` false to true, `compaction.idleEnabled` false to true, `edit.mode` hashline to sloppy; `live.voice` is now empty. `disabledExtensions` merges across layers (append). Description-only: `providers.maxInFlightRequests`, `async.printWake`, `task.agentIdleTtlMs`, `extensionHandlers.modeControl`, `browser.enabled`.
- **`compaction.methodOrder` and `compaction.idleMethodOrder` options:** the schema's list of methods is a function, so the loader cannot read it. Cody's own list is `lib/omp/compaction-methods.ts` (7 methods since 19.7.0: remote, snapcompact, handoff, spotlight, shake, smolscan, soft; 19.4.9 had 5), shared by the server (`settings-config.ts`), `hooks/useConfigWriter.ts` and the Recommended card. The default order depends on the engine version (`defaultCompactionMethodOrder`). A future method or order needs one line there.
- **`disabledExtensions`:** since 19.4.11 a project or `--config` layer appends to the global list. Cody's own union in `lib/local-model-profile-runtime.ts` (`disabledExtensionsFrom` / `profileOverlay`) is therefore redundant but harmless.

### Settings in omp 19.7.1 (708 definitions by Cody's loader; 19.7.0 had 707)
- Audited with `loadOmpRegistrySettings` on both real packages: one added, none removed. **Added:** `providers.antigravity-cli.conversationSweep` (boolean, default true; config-file only, no `ui` block, so Cody's page does not show it). **Text only:** `speech.cloud` now names `xiaomi-tts`; `context.applyToolChangesImmediately` says `/reload` where it said `/refresh`. No type or default changed.

### Settings in omp 19.8.15
- **Added:** `btw.ternActions` (terminal-only here: `/btw` answers may open blocks in the Tern terminal, and Cody's engine never runs in one).
- **No longer offered (any version): `thinkingTitles` and `omitThinking`.** Cody starts every chat with both off, because they make the provider withhold what the agent writes to the person (session-runtime.md "Whole answers"); they are in `TERMINAL_ONLY_KEYS`, and a value in config.yml only reaches omp's own terminal.

### Settings in omp 19.8.14 (727 definitions by the audit's loader; 19.8.12 had 725)
- **Added:** `spotlight.experiment.find` (boolean, default true) and `task.agentSpotlightOverrides` (config-only record, agent name to on/off). **Changed defaults:** `steeringTarget` back to `steer` (terminal-only here) and `compaction.methodOrder`, which now tries `handoff` before `snapcompact` (computed upstream, so the audit's settings diff does not list it; `lib/omp/compaction-methods.test.mjs` does).

### Settings in omp 19.8.12
- **Added (four, none shown as a row):** `auth.broker.extensions`, `auth.gateway.extensions`, `plugins.doctor.loadExtensions` (each only for an omp command line) and `tools.textToolCallModels` (written by omp's own question, see session-runtime.md "omp 19.8.12"). **Changed defaults:** `tools.textToolCalls` false, `steeringTarget` `aside`, `btw.inject` true (the last two are terminal-only here).

### Settings in omp 19.8.9 (530 definitions by Cody's loader; 19.8.2 had 523)
- Audited with `getOmpSettingsSchema` on both real packages. **Added:** `display.requestStatusDelaySeconds` and `live.idleStopMinutes` (terminal-only by prefix), `paste.autoFileThreshold` (terminal paste handling; added to the terminal-only list), `thinkingTitles`, `tools.agentCursorStyle`, `task.capEffortAtParent` (default true; subagents.md), `task.promptCacheFanout` (default false), `providers.deltaTunnel`. **Removed:** `providers.stencilDeltaTunnel` (renamed to `providers.deltaTunnel`; Cody hand-lists neither). Other changes are text only.

### Settings in omp 19.8.2 (713 definitions by Cody's loader; 19.7.1 had 708)
- Audited with `loadOmpRegistrySettings` on both real packages: five added, none removed. **Added:** `steeringTarget` (enum `steer`/`aside`, default `steer`, Interaction tab; read only by the TUI, so it is in the terminal-only list), `providers.stencilDeltaTunnel` (boolean, default true; uploads context deltas over a WebSocket to omp's own Stencil provider), `live.provider` (`auto`/`codex`/`stencil`; covered by the `live.` terminal-only prefix), `tools.textToolCalls` (boolean, default true, Context/Experimental; a tool call the model writes as plain text is run, and `edit.recoverInlineEdits` now depends on it) and **`mcp.namespaceThreshold`** (number, default 12, Tools "Discovery & MCP"; an MCP server with more tools than this becomes ONE command `mcp-<server>`, 0 turns it off; the generic number renderer draws it). **Text only:** `live.voice`, `live.endpoint`, `edit.recoverInlineEdits`, `mcp.evalNamespaces` (a server over the threshold is namespaced whatever it says). **Changed:** `spotlight.url` default is now the relative `/v1/spotlight` (was `https://cloud.stencil.so/v1/spotlight`); `spotlight.model` gained a `ui` block (string, Developer tab, empty `options` that `normalizeOptions` drops, so a plain text field).
