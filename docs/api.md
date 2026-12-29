# Cody HTTP + streaming API

Status: **contract document for consumers outside this repository.** The first
such consumer is the native Android client (`docs/android.md`), whose
`RemoteBackend` is written against this surface.

Everything below was verified against a running server; the examples are real
responses with ids and hostnames replaced. Where a shape is passed through from
the underlying agent engine rather than owned by Cody, it is labelled
**Incidental** and you should treat it as unversioned.

## Stability

| Label | Meaning |
| --- | --- |
| **Stable** | Cody owns this shape. Fields may be added; existing fields will not change meaning or disappear without a migration path. |
| **Incidental** | The shape originates in the active engine (or in a passthrough library) and Cody only forwards it. Parse defensively, ignore unknown fields, and never branch on the absence of one. |

Two rules make the difference concrete:

- The **envelope** of every response is Stable — status code, the error shape,
  and the top-level keys named here.
- The **agent event vocabulary** on the SSE stream is Incidental in its
  entirety, except for the few frames documented as Stable below. It is the
  engine's vocabulary; a different engine emits a different subset.

There is no `/api/version` and no API version prefix. `GET /api/info` reports
the server build, and `capabilities` there is the supported way to discover what
the deployment can actually do.

## Authentication

Three credentials are accepted. All of them resolve through one function
(`lib/auth/guard.ts`), so every route and both WebSocket endpoints accept any of
them identically, and all of them attach the same account identity — including
session ownership.

| Credential | Header / mechanism | Intended client |
| --- | --- | --- |
| Session cookie | `Cookie: cody_session=<signed token>` | browsers |
| **Personal access token** | `Authorization: Bearer cody_pat_<secret>` | native and scripted clients |
| HTTP Basic | `Authorization: Basic <base64 cody:CODY_PASSWORD>` | health probes, pre-account scripts |

Authentication is **required** once any account exists, or `CODY_PASSWORD` is
set, or `CODY_REQUIRE_ACCOUNTS=1` (the container entrypoint sets this). A bare
local `npm run dev` with none of those is open, and `GET /api/accounts/state`
reports which situation you are in.

### Unauthenticated responses — Stable

An unauthenticated request to anything under `/api/` gets `401` and this body:

```
HTTP/1.1 401 Unauthorized
cache-control: no-store

{"error":"Authentication required","code":"auth_required"}
```

Two deliberate properties:

- **There is never a `WWW-Authenticate` header.** A challenge would summon the
  browser's native Basic dialog over the login screen. Do not wait to be
  challenged; send your credential proactively.
- Unauthenticated **HTML** navigation redirects instead: `307` to
  `/login?next=<encoded path>`. Only `/api/**` and `/_next/**` answer JSON.

An invalid, revoked, expired or deleted-account credential is indistinguishable
from no credential at all — the same `401 auth_required`. A client should treat
any `401` on `/api/**` as "this credential is dead, re-authenticate", and not
try to parse a reason out of it.

Public paths that never require a credential: `/login`,
`/api/accounts/state`, `/api/accounts/login`, `/api/accounts/signup`, the PWA
manifest and icons, and `/_next/static`.

### Personal access tokens

A token is `cody_pat_` followed by 43 URL-safe base64 characters (32 random
bytes). It belongs to exactly one account, carries that account's full
authority, and is **shown once, at creation** — the server stores only a
SHA-256 digest, so a lost secret is revoked and replaced, never recovered.

Revocation works two ways:

1. `DELETE /api/accounts/me/tokens/<id>` removes that one token.
2. Anything that bumps the account's `tokenVersion` — notably a password change
   — invalidates every token **and** every session cookie for that account at
   once. This is the same mechanism the cookie uses; tokens are not a side door
   around it.

Minting a token requires an *interactive* credential (cookie or Basic). A
bearer credential is refused with `403 bearer_forbidden`, because a leaked token
that could issue a successor would outlive its own revocation and make the
revoke button a lie. Listing and revoking do work with a bearer, so a native
client can show and forget its own token.

Recommended onboarding for a native client, which needs no web detour:

```bash
# 1. sign in, keep the cookie in memory only
curl -sS -c jar -X POST https://cody.example/api/accounts/login \
  -H 'content-type: application/json' \
  -d '{"username":"nphil","password":"…"}'

# 2. mint a token named after the device
curl -sS -b jar -X POST https://cody.example/api/accounts/me/tokens \
  -H 'content-type: application/json' -d '{"name":"Pixel tablet"}'
# → {"token":{"id":"…","name":"Pixel tablet","preview":"xTedAU",
#     "createdAt":"…","lastUsedAt":null},
#    "secret":"cody_pat_xTedAUIjoU5MWjH4HKJXDUTLZfF6H8_hXHnDUatPRL4"}

# 3. persist `secret`, discard the cookie, use bearer from here on
curl -sS -H "Authorization: Bearer $SECRET" https://cody.example/api/accounts/me
```

### Cross-origin and WebSocket credentials

Browser cross-site API requests are rejected with `403` when the request
carries an `Origin` or `Sec-Fetch-Site` header that does not match. A client
that sends neither header (any non-browser client) is not subject to that check.

The WebSocket upgrade gate is stricter, and the rule matters for native clients:

| Handshake | Result |
| --- | --- |
| `Origin` matches the server origin, any credential | upgrade proceeds |
| `Origin` present but foreign, any credential | `403 Forbidden` |
| **no `Origin`, `Authorization: Bearer …`** | **upgrade proceeds** |
| no `Origin`, cookie or Basic | `403 Forbidden` |
| any origin, no valid credential | `401 Unauthorized` |

Browsers always send `Origin` on a handshake, so a missing one means a
non-browser client. Ambient credentials stay refused there because a cookie
rides along on a cross-site upgrade the page never consented to; a bearer token
is never attached automatically, so it cannot be replayed from someone else's
page. Native clients therefore **must** authenticate sockets with a bearer
token and **must not** send an `Origin` header.

## Error conventions — Stable

Failures are JSON: `{"error": "<human-readable message>"}`, plus
`"code": "<machine-readable token>"` wherever a client might reasonably branch.
Branch on `code`, never on `error`, which is prose and is not localized.

Codes you will meet across the surface:

| Code | Status | Meaning |
| --- | --- | --- |
| `auth_required` | 401 | no valid credential |
| `no_accounts` | 409 | account route on an instance with no accounts at all |
| `admin_required` | 403 | route needs `role: "admin"` |
| `bad_credentials` | 401 | wrong username or password on login |
| `bad_password` | 403 | wrong current password on a password change |
| `signup_disabled` | 403 | `CODY_ALLOW_SIGNUP=0` and a human account already exists |
| `env_managed` | 400 | mutating the `CODY_PASSWORD` bootstrap account's password |
| `bearer_forbidden` | 403 | a bearer credential tried to mint a token |
| `token_limit` | 403 | 32 tokens per account already exist |
| `invalid_token_name` | 400 | empty, over 60 characters, or containing control characters |
| `token_not_found` | 404 | no such token on **this** account |
| `access_denied` | 403 | path outside the workspace allow-list |
| `cwd_must_be_absolute`, `path_must_be_absolute` | 400 | a path parameter was relative |
| `directory_not_found`, `not_a_directory`, `file_not_found`, `not_a_file` | 404 / 400 | filesystem shape mismatch |
| `invalid_action` | 400 | unknown `action` in a mutation body |
| `invalid_json`, `invalid_body` | 400 | unparseable request body |
| `internal_error` | 500 | unexpected server failure |

Two conventions that are easy to get wrong:

- **A resource you may not see answers `404`, not `403`.** Someone else's
  session is indistinguishable from a session that does not exist. This is
  deliberate; do not treat `404` as "definitely deleted".
- Most routes send `Cache-Control: no-store`. `GET /api/sessions` additionally
  sends a strong `ETag` and honours `If-None-Match` with `304` — the intended
  way to poll the session list cheaply.

## Session ownership

Every agent session has at most one owning account, stamped when the session is
created or imported.

- A session **with** an owner is visible only to that owner.
- A session with **no** owner — created before accounts existed, from a
  terminal, or by a since-deleted account — is visible to everyone.

Ownership is enforced on read and on write, so a session list is already
filtered and a direct fetch of an invisible session is a `404`. Ownership is not
affected by which credential you used.

## `GET /api/info` — Stable

Read-only runtime facts. No workspace, no path checks, cheap.

```json
{"codyVersion":"0.7.1","ompVersion":"17.3.5","nodeVersion":"v22.23.2",
 "platform":"linux x64","agentDir":"/data/agent",
 "harness":{"id":"omp","name":"OMP runtime"},
 "capabilities":{"liveSessions":true,"models":true,"skills":true,"plugins":true,
                 "mcp":true,"nativeSettings":true,"updates":true,"chatExtras":true},
 "engine":{"id":"omp","displayName":"OMP runtime","shortName":"OMP","experimental":false},
 "platformInfo":{"desktop":false}}
```

`capabilities` is the discovery mechanism: **gate your UI on it**, exactly as
the web client does. A deployment running a lesser engine reports fewer
capabilities and the corresponding routes will refuse or return empty. The set
of capability keys grows over time; an unknown key means a newer server, and a
missing key must be read as `false`.

`ompVersion` is a runtime probe of the engine binary and is `null` when absent.
Error: `500` with `code: "info_unavailable"`.

## Accounts

| Route | Method | Auth | Notes |
| --- | --- | --- | --- |
| `/api/accounts/state` | GET | public | what flows exist; safe to call signed-out |
| `/api/accounts/login` | POST | public | `{username, password}` → `Set-Cookie` |
| `/api/accounts/signup` | POST | public | `{username, fullName?, password}`; first human account becomes admin |
| `/api/accounts/logout` | POST | any | clears the cookie; not on the public list, so a signed-out call is `401` |
| `/api/accounts/me` | GET, PATCH | any | read profile (includes `theme`); `PATCH {fullName?, theme?}` — the theme is a `lib/theme-catalog.ts` id, saved per account so it follows the user to every device |
| `/api/accounts/me/password` | POST | any | `{currentPassword, newPassword}`; bumps `tokenVersion` |
| `/api/accounts/me/avatar` | POST, DELETE | any | upload / clear avatar image |
| `/api/accounts/avatar/<id>` | GET | any | an account's avatar bytes |
| `/api/accounts/me/tokens` | GET, POST | any / non-bearer | list / mint access tokens |
| `/api/accounts/me/tokens/<id>` | DELETE | any | revoke one token |
| `/api/accounts/users` | GET, POST | admin | roster; create an account |
| `/api/accounts/users/<id>` | PATCH, DELETE | admin | role change; delete |

All **Stable**.

### `GET /api/accounts/state`

```json
{"authRequired":true,"firstRun":false,"signupAllowed":true,"user":null}
```

`firstRun: true` means no account exists at all and the login screen should
present first-run setup. `user` is the `PublicUser` when the request carried a
credential, else `null` — which makes this the cheapest "am I signed in" probe,
and the only one that is safe to call without a credential.

### The `PublicUser` shape — Stable

Returned by `login`, `signup`, `state`, `accounts/me` and the admin roster. It
never contains a password hash.

```json
{"id":"7ab8b0fc-…","username":"nphil","fullName":"nphil","role":"admin",
 "envManaged":false,"hasAvatar":false,"avatarKey":null,
 "createdAt":"2026-08-18T04:25:49.319Z"}
```

`role` is `"admin"` or `"member"`. `envManaged` marks the `CODY_PASSWORD`
bootstrap account, whose password lives in the container environment and cannot
be changed through the API (`400 env_managed`). `avatarKey` changes on every
upload, so `GET /api/accounts/avatar/<id>?v=<avatarKey>` is immutably cacheable.

`GET /api/accounts/me` is the recommended connectivity-and-identity check for a
native client: it is the cheapest authenticated route, does no session or engine
work, and returns the account behind whatever credential you sent.

### `GET /api/accounts/me/tokens`

```json
{"tokens":[{"id":"eb212e62-…","name":"Pixel tablet","preview":"xTedAU",
            "createdAt":"2026-08-18T04:25:55.673Z",
            "lastUsedAt":"2026-08-18T04:26:06.839Z"}]}
```

`preview` is the first six characters of the secret — enough to tell two tokens
apart in a list, useless as a guess. `lastUsedAt` is recorded at five-minute
resolution (verification runs on every request; the write does not) and is
`null` until first use. **The secret never appears here.**

### `POST /api/accounts/me/tokens`

Body `{"name": "<1–60 characters, no control characters>"}`. Returns `201`:

```json
{"token":{"id":"…","name":"Pixel tablet","preview":"xTedAU","createdAt":"…","lastUsedAt":null},
 "secret":"cody_pat_…"}
```

`secret` appears in this response and never again. Errors: `400
invalid_token_name`, `403 bearer_forbidden`, `403 token_limit`.

### `DELETE /api/accounts/me/tokens/<id>`

`{"success":true}`, or `404 token_not_found` — which is also the answer for a
token id that belongs to a different account, so the route cannot be used to
probe other accounts. Revocation takes effect on the next request.

## `GET|PUT /api/time-zone` — Incidental

The time zone agents run in. The zone of a message is the zone of the BROWSER
that sent it, read when it was sent (a tablet changes zones while its tab stays
open); this route holds the two other things that decide it. Per account, or —
on an instance with no accounts, where whoever is looking is the administrator —
one instance-level record in `<accounts dir>/time-zone.json`.

```json
{"zone":"Europe/Paris","source":"explicit","explicit":"Europe/Paris",
 "deviceZone":"Asia/Tokyo","serverZone":"America/New_York"}
```

- `explicit` is the zone the person chose in Settings → Preferences, or `null`
  for **Automatic** (follow the sending device).
- `deviceZone` is the last browser zone seen for them, saved without asking. It
  is the fallback for a message that carries no zone of its own (a script, a
  scheduled job, a child started with nobody typing).
- `zone` is what such a message would use right now, and `source` says why:
  `explicit`, `last-seen`, `server` (the server's `TZ`, then its system zone) or
  `utc`. A message that does carry a browser zone resolves it live: chosen >
  that browser > last seen > server > UTC.
- `PUT {"timeZone"?: string | null, "deviceTimeZone"?: string}` answers the same
  shape. `timeZone: null` returns to Automatic. A name the server does not know
  is `400 invalid_time_zone` and changes nothing; a bad `deviceTimeZone` is
  silently ignored (the page reports it unasked). An empty body is `400
  invalid_body`. Zones are IANA names and are stored canonically (`asia/tokyo`
  → `Asia/Tokyo`).

Message-bearing agent commands (`prompt`, `steer`, `follow_up`,
`abort_and_prompt`, and the first prompt of `POST /api/agent/new`) take an
optional `"timeZone": "<IANA zone of the sending browser>"`; so does `POST
/api/terminals`. The route resolves it as above and hands the session only the
result — a value that is not a zone is ignored, never an error. A message from
a new zone restarts an idle engine child before it is delivered (a child that
is mid-turn is never restarted; the agent is told its shell still reports the
old zone).

## `GET /api/homelabber` — Incidental

Where HomeLabber's web UI lives, for the chat's approval card. HomeLabber (an
MCP server named `homelabber`) can hold a tool call until its owner approves it
with Face ID on his phone; the card under that call links to the HomeLabber
app and to the web page that shows the request in full, and this route says
which origin that page is on. Any signed-in user (or an open instance).

```json
{"base":"https://homelabber.example.test","source":"mcp"}
```

- `base` is an ORIGIN — scheme, host and port, nothing else. Never a path, a
  query, a user:password or a header: an MCP server's URL can itself be a
  credential, and only the origin leaves the server.
- `source` is where it came from, in this order: `env` (`CODY_HOMELABBER_URL`),
  `mcp` (the `homelabber` server in omp's user-level `mcp.json`; read only
  while omp is the active engine) or `default` (the built-in
  `https://homelabber.nateshome.net`). A value that names an IP address,
  `localhost` or anything but http(s) is skipped: it is not a place a person
  signs in.
- `Cache-Control: no-store`. Nothing is written.

## `/api/daily-limit` — Incidental

The personal daily screen-time limit (Settings › Preferences › Daily time
limit; the circle in the composer). It counts only ACTIVE use of Cody — the page
visible and focused with real input in the last 60 s — and the total is shared
by every device on the account. Per account, or one `__instance` record on an
open instance, in `<accounts dir>/daily-limit.json` (0600, atomic; the last 14
days of wall-clock intervals). Off by default. Every route needs the usual
credential and answers `Cache-Control: no-store`. Nothing here ever blocks a
chat or stops a run.

Every route answers today's state:

```json
{"enabled":true,"limitMinutes":120,"day":"2026-10-13","zone":"Europe/Paris",
 "dayStartsAt":1760306400000,"dayEndsAt":1760392800000,"serverNow":1760330000000,
 "usedSeconds":2880,"extraSeconds":0,"limitSeconds":7200,"remainingSeconds":4320,
 "noticeDue":false}
```

`usedSeconds` is every device together; `remainingSeconds` is zero or negative
once the limit is reached (`-720` is "12m over"); `noticeDue` is whether the
"you've reached today's limit" notice should show.

- `GET /api/daily-limit?timeZone=<IANA zone of the asking browser>` → state. The
  day is the local date in the zone the person chose in Preferences, else
  `timeZone`, else where they were last seen, else the server's (as `GET
  /api/time-zone` resolves it); usage resets at that zone's midnight. A read
  never writes.
- `PUT /api/daily-limit` — any of `{enabled?: boolean, limitMinutes?: 5…1440,
  addMinutes?: 1…240, dismissNotice?: true, timeZone?: string}` → state.
  `addMinutes` raises TODAY's limit only; `dismissNotice` ("Done for today")
  hides the notice at the current limit, so it comes back only when a larger one
  is reached. Turning the limit off keeps today's usage. A bad value is `400
  invalid_daily_limit` and changes nothing; an unreadable body or one over 1 KB
  is `400 invalid_body`.
- `POST /api/daily-limit/beat` `{activeSeconds, endedSecondsAgo?, timeZone?}` →
  state. One finished stretch of active use, measured on the browser's own clock
  (so a wrong device clock cannot move it): how long it was (capped at 90 s) and
  how long before this request it ended (≤ 120 s, 0 while the person is active
  right now). The server places it on ITS clock and merges it into the account's
  ledger as a union, so a second tab or device reporting the same seconds adds
  nothing. Ignored while the limit is off. `400 invalid_beat` for a missing or
  non-positive `activeSeconds`; body ≤ 1 KB, any content type (a `sendBeacon` is
  accepted).

## `/api/notifications` — Incidental

Push notifications to the account's own ntfy topic (Settings › Notifications).
Every route but `action` needs the usual credential; on an open instance (no
accounts) they act for the instance. Responses are `Cache-Control: no-store`.

- `GET /api/notifications` → `{prefs, defaults}`: the settings
  (`server`, `topic`, `codyUrl`, `enabled`, `answerButtons`, `skipWhenViewing`,
  `finishedMinSeconds`, `quotaLowPercent`, `events: {<kind>: {enabled, priority}}`)
  and what Reset restores. The ntfy access token is write-only: it is reported
  as `hasToken` and never returned.
- `PUT /api/notifications` — any subset of the settings; `token`: a string stores
  it, `null` clears it, absent keeps it; `events` merges per kind and per field.
  Answers `{prefs}`. Anything invalid is `400 {error, code:
  "invalid_notification_settings"}` and nothing is saved. Body ≤ 8 KB.
- `POST /api/notifications/test` → `{ok:true}` or `{ok:false, error, status?}`
  (HTTP 200 either way): sends "Test from Cody" to the SAVED server and topic,
  ignoring the master switch, and reports ntfy's own refusal (`forbidden` / 403
  means the topic wants a token).
- `POST /api/notifications/presence` `{sessionId: string | null}` → `{ok:true}`:
  the chat on screen (≤ 200 chars) or null. Body ≤ 1 KB, any content type (a
  `sendBeacon` is accepted).
- `POST /api/notifications/action` `{t: "<token>"}` — PUBLIC (no cookie, no
  login; CORS `*`, `OPTIONS` answered): what an answer button on a notification
  posts. `200 {ok:true}` answered; `401 invalid_token` (altered, expired or
  already used); `403 forbidden` (the person it was issued to no longer may);
  `410 gone` (the request is no longer waiting, or has changed); `503
  session_restarting` (tap again). A token is single-use and answers one request
  with one answer; it is never issued for an "always" option.

## `/api/machines` — Incidental

The machines whose CPU and memory the top bar shows: the server Cody runs on
plus any machine it reaches over ssh (Settings › System › Machines). Responses
are `Cache-Control: no-store`; on an open instance (no accounts) the writes are
open too.

- `GET /api/machines` → `{machines, canEdit, sshAvailable, workerChecks?}`.
  `machines[0]` is always `{id:"local", kind:"local", name}` (default name
  `This server`); the rest are `{id, kind:"ssh", name, destination, worker,
  workerFacts?, onCall?}` (`onCall: true`, only on a worker: it may sleep and is
  used when the always-on workers are full). `destination` (an ssh alias or `user@host`) is present only
  when `canEdit` is true, and so are the worker fields: `worker` (the "Use as
  worker" switch, a boolean), `workerFacts` (only on a worker: what its
  `/etc/cody-worker.json` said at the last good check, `{name, arch, cpus,
  memMB, slots, tools, onlyWhenIdle}`, or null before one) and `workerChecks`
  (`{<machine id>: {ok:true, at, diskFreeMB?, diskLow?} | {ok:false, reason, at}}`,
  the newest check of each worker since the server started; not saved;
  `diskLow` = too little free disk for new jobs). `sshAvailable` is false
  when the server has no `ssh` program.
- `PUT /api/machines` — admin only. `{localName?, add?, change?, remove?}`: one
  change that names the machine it changes, applied to the list as it is now; a
  field left out is left alone. `add` is `{name, destination, worker?, onCall?}`;
  `change` is `{id, name?, destination?, worker?, onCall?}` (`worker` is the "Use as
  worker" switch, `onCall` "Only when needed"; saved facts are dropped when the destination changes); `remove`
  is a machine id, and the only way a machine leaves the list. The list itself is
  never sent: a `machines` field (a page loaded before this) or a `change` of an
  id that is gone is `400 machine_unknown`. Answers like `GET`. Anything invalid
  is `400 {error, code}` and nothing is saved: `machine_name_required`
  / `_too_long` / `_invalid`, `machine_destination_required` / `_too_long` /
  `_invalid` (letters, digits and `. _ - : @` only, one optional `user@`),
  `machine_duplicate_name`, `machine_duplicate_destination`,
  `too_many_machines` (12 in all), `invalid_request` (also a `worker` that is
  not a boolean). Body ≤ 16 KB.
- `POST /api/machines/test` `{destination}` — admin only. Connects and takes one
  real reading; HTTP 200 either way: `{ok:true, ms, cpuPercent, cores, load1,
  memPercent, memTotalBytes, memUsedBytes}` or `{ok:false, reason, detail}`
  (`reason` is one of `no_ssh auth host_key unknown_host refused unreachable
  dropped failed not_linux`; `detail` is ssh's own first line). `400
  machine_destination_*` for a bad destination, `429 machine_test_busy` while
  two tests are already running.
- `GET /api/machines/storage` — admin only (anyone, on an open instance). The
  disks of the machines used as workers, read over ssh and reused for a minute:
  `{machines: [{id, name, totalBytes, availableBytes, systemAvailableBytes,
  clearableBytes, jobs, clearing, error?}], measuredAt}`. `clearableBytes` is
  what finished jobs left behind; `systemAvailableBytes` is set only when a
  separate system disk is nearly full; a worker that does not answer has
  `error` and null sizes.
- `POST /api/machines/storage` `{id}` — same access. Removes those leftovers on
  one worker (never a running job's) and answers `{freedBytes}`. `404
  machine_unknown`, `409 busy` while it is being cleared, `502 failed` with the
  reason, `400 invalid_request`. Body ≤ 1 KB.
- `POST /api/machines/worker-check` `{id}` — admin only. `id` is a saved ssh
  machine (its address comes from the server, never from the request). Reads the
  machine's `/etc/cody-worker.json` over ssh once and, on success, keeps the
  facts as the machine's `workerFacts`; HTTP 200 either way: `{ok:true, facts,
  ms, at}` or `{ok:false, reason, detail, at}`, where `reason` is a connection
  reason as for `/test` or one of `not_a_worker bad_facts no_work_root` (the
  file is missing, is not valid facts, or the work root `/srv/cody-work` cannot
  be written) and `detail` is ssh's or the file's own first line. `404
  machine_unknown` for an id that is not in the list, `429 worker_check_busy`
  while another check is running, `400 invalid_request`. Body ≤ 1 KB.
  This and `/test` answer `409 worker_on_call_not_ready`, without connecting,
  for a machine on call the workers page does not call ready.
- `GET /api/machines/page` — any signed-in account. `{url, state, canEdit}`:
  `state` is `off | connecting | connected | not_answering`; `url` is null when
  none is set and for someone who may not change it.
- `PUT /api/machines/page` — admin only. `{url, token?}` saves the workers page
  (https, or http on a private network; a token left out keeps the saved one for
  the same origin); `{url:""}` removes it. Answers like `GET`; `400
  workers_page_url | workers_page_token | invalid_request`. Body ≤ 4 KB. The
  token is never returned. What Cody sends the page: `docs/agents/workers.md`.
- `GET /api/machines/stream` — SSE, any signed-in account. `data:` frames of
  `{type:"machines", at, machines:[{id, name, kind, status, reason, metrics,
  worker?}]}`
  (the first frame at once, then one whenever a reading lands) and
  `{type:"heartbeat", at}` every 10 s. `status` is `online | connecting |
  offline | unavailable | standby` (`standby`: a machine on call that is not
  ready; it also carries `onCall: asleep|waking|ready|paused|no`); `reason` is a code or null; `metrics` is `{cpuPercent
  (null until a second reading), cores, load1, memTotalBytes, memUsedBytes,
  memPercent, at}` or null. A machine used as a worker also carries `worker:
  {jobs, ready}`: how many of Cody's jobs run on it now, and whether its newest
  check passed (false before the first one). No address and no ssh output ever
  appear in it. Holding the stream open is what makes the server sample (and
  keeps the periodic worker check going): it starts with the first viewer and
  stops a minute after the last one leaves. `503 too_many_viewers` past 64 open
  streams.

## `GET /api/statistics` — Incidental

What the Statistics page (`/statistics`) reads: usage and cost across every
chat the viewer owns, built from the omp transcripts plus Cody's own
background-job log (`<agent dir>/cody-statistics/`). Any signed-in account (or
anyone, on an open instance). Never cached (`Cache-Control: no-store`).

- `GET /api/statistics?preset=today|7d|30d|90d` or `?from=YYYY-MM-DD&to=YYYY-MM-DD`
  (both together; pulled in to the last 400 days and to today), plus
  `&groupBy=provider|project|model|worker` (default `provider`; the order of
  the rings) and `&refresh=1` (ask for a fresh pass over the transcripts; at
  most one per 20 s). With no period the last 7 days. Answers
  `{zone, generatedAt, updating, indexedAt, progress, indexError, dataFrom,
  dataTo, period, previous, totals, previousTotals, groupBy, dims, tree, series,
  timeline, insights, unpricedModels}`. `period`/`previous` are `{from, to,
  days, preset}` (`previous` is the same length straight before it); `totals` is
  `{cost, paygCost, tokens, input, output, cacheRead, cacheWrite,
  unpricedTokens, chats, messages, cacheHitRate}`. `tree` is the ring tree: every
  node carries both `cost` and `tokens`, so the page's Cost/Tokens switch needs
  no second request. `cost` is what the usage would cost on the API;
  `paygCost` is the part of it that is real pay-as-you-go money, and a node's
  `billing` (`subscription | payg | local | unknown`) says which kind of figure
  it is. `insights` are `{id, values}` pairs the page words itself.
- `GET /api/statistics?session=<chat id>` (optionally with the same period
  query) — one chat's deep dive: `{chat, openable, title, cwd, project,
  lifetime, inPeriod, topTurns, workers, subagents, updating}`. Without a
  period `inPeriod` is null. A chat the viewer does not own answers like one
  that does not exist.
- The index is built in the background. A request waits about 300 ms for a
  running pass, otherwise answers with what is on file and `updating: true`;
  the page asks again until it clears. Usage that belongs to no chat (the
  planner, Distill or research without a chat) is shown only on an open
  instance or to an admin.
- Errors: `400` with `code` `invalid_range`, `invalid_preset`,
  `invalid_group_by` or `invalid_session`; `404 not_found` for an unknown or
  not-yours chat.

## `/api/app-panels` — Incidental

The web apps registered as tabs of the right panel, instance-wide, in
`<agent dir>/cody-app-panels.json` (`{version: 1, panels}`).

- `GET` (any signed-in person) → `{"panels": [{"id","name","url","icon","chat"?,"chatCwd"?,"tools"?}], "canEdit"}`.
- `GET ?check=<id>` (any signed-in) → `{"answered": bool}`: the server asked that
  panel's registered address (5 s; a network error or 502/503/504 is `false`).
  `404 not_found` for an unknown id.
- `PUT` (admin, or an open instance) with one whole entry: adds it, or replaces
  the one with that `id`. `id` is a slug, `name` at most 24 characters, `url`
  absolute http(s) without credentials and with a plain host name or IPv4
  address, `icon` one of `box|chart|map|music|image|app` (default `app`).
  At most 6. Optional: `chat` (boolean; the app may show Cody's chat),
  `chatCwd` (absolute folder for those chats), `tools` (up to 10 on-demand
  toolset names; a name not in the registry is `400 invalid_panel`). Leaving one
  out removes it. → the same shape as `GET`.
- `DELETE ?id=<id>` (admin, or an open instance) → the same shape as `GET`.

Errors: `400 invalid_panel`, `409 panel_limit`, `409 corrupt_file` (the file
cannot be read as version 1; it is left as it is and `GET` answers no panels).

## `/api/embed/chats` — Incidental

Which chats belong to which part of a host app, for the embedded chat
(`/embed/chat`, `docs/agents/display-preview.md`). Only for a panel with `chat`;
a person sees and records only their own (admins too).

- `GET ?app=&key=` → `{"cwd", "chats": [SessionInfo]}`: the panel's chat folder
  (created on first use) and that thing's chats, newest first.
- `POST {"app","key","title","note"?,"sessionId"?}` → `{"ok": true}`: records
  what the host says about the thing and, with `sessionId`, that the chat belongs
  to it.

Errors: `401`, `403 chat_not_allowed`, `404 not_found` (a session that is not
yours), `400 invalid_request`, `500 chat_folder_unavailable`.

`POST /api/agent/new` takes `embed: {app, key, title, note?}` for a chat started
there: the server sets `cwd` to the panel's chat folder, whatever was sent
(`403 chat_not_allowed` otherwise).

## `GET /api/engines` — Stable

The engine roster, in one authenticated round trip.

```json
{"engines":[{"id":"omp","name":"OMP runtime","shortName":"OMP",
             "tagline":"…","experimental":false,"installed":true,
             "installing":false,"version":"17.3.5","installable":true,
             "authHint":null,"binaryName":"omp"}],
 "active":"omp","onboarded":true,"setupDone":true,"canManage":true}
```

`canManage` mirrors `role === "admin"`; the install/select routes
(`/api/engines/install`, `/api/engines/install/events`, `/api/engines/select`,
`/api/engines/setup-complete`, `/api/engines/updates`) are admin-only. The
roster itself — the set of engine ids — is **Incidental**: engines come and go.

/api/engines/updates rows also carry latestBeyondVerified /
installedBeyondVerified: whether the latest or installed version is newer
than this Cody build's exact verified semver version, including patch and
minor releases, so clients can warn when newer engine features may be absent.

### `GET /api/engines/changelog?id=omp` — Incidental

Any signed-in user. Release notes for an engine: while the npm registry knows a
newer version than the installed binary the entries come from the **latest
published package** (fetched from the registry tarball, cached per version) —
that is what an update would install — otherwise from the installed package's
own `CHANGELOG.md`.

```json
{"entries":[{"heading":"[18.0.0] - 2026-08-22","body":"…","isNew":true}],
 "reason":null,"source":"latest","updatePending":true,
 "installedVersion":"17.4.2","latestVersion":"18.0.0"}
```

`isNew` marks sections strictly newer than the installed version. `source` is
`"installed"` when up to date — or when the registry fetch failed and the
installed file is the honest fallback; `source:"installed"` together with
`updatePending:true` is the payload's own admission that the pending release's
notes are missing, and is what clients should key any "stale" caveat off.
`entries` is `null` with a `reason` when no changelog is available at all.

## Sessions

| Route | Method | Notes |
| --- | --- | --- |
| `/api/sessions` | GET | list; ownership-filtered; `ETag` + `304` |
| `/api/sessions/<id>` | GET | transcript, tree and context |
| `/api/sessions/<id>` | PATCH | `{name}` — rename |
| `/api/sessions/<id>` | DELETE | delete session and artifacts, and the earlier copies its row stands in for (see `continuationOf`) |
| `/api/sessions/<id>/state` | GET | `{running}` (+ `state` when live). `?fast=1`: a live session answers at once from the server's own run phase (`stale: true`, `state` = `isStreaming`/`isPromptRunning`/`isBashRunning`/`isCompacting` only), never waiting on `get_state` |
| `/api/sessions/<id>/context` | GET | context window accounting |
| `/api/sessions/<id>/export` | GET | transcript export. An omp chat: omp's own HTML export. An engine-owned chat (Claude Code, Codex, Antigravity) or a chat that moved between engines (a thread): Markdown rendered by Cody from the saved transcript (`Content-Type: text/markdown`, attachment); `?inline=1` returns the same text in a small HTML page for an iframe. `404` page when there is nothing saved yet |
| `/api/sessions/<id>/auto-name` | POST | name a session: engine title, else a short model-written name, else a first-message truncation |
| `/api/sessions/<id>/subagents` | GET | `subagentUsage`: tokens/cost summed from the subagents' own transcripts (usage only; the live roster is `get_subagents`) |
| `/api/sessions/<id>/subagents/<subagentId>` | GET | one subagent's transcript, read by byte range (never the whole file): `?tail=1` newest page, `?beforeByte=N` the page before offset N, `?fromByte=N` the page from offset N; `?mode=completion` the final output |
| `/api/sessions/<id>/btw` | GET | side-question (`/btw`) topics, newest first; never starts an engine (omp only) |
| `/api/sessions/<id>/media` | GET | attachments referenced by the transcript |
| `/api/sessions/<id>/detail` | GET | one 64 KiB page of an oversized thinking / tool-result / tool-argument text: `?entryId=&kind=thinking\|result\|arg&blockIndex=` (+ `&pointer=` for `arg`, `&page=`, `&limit=`); returns `{text, page, pages, total}`; `Cache-Control: private, no-store` |
| `/api/sessions/<id>/archive` | POST | archive the session and its artifacts, and the earlier copies its row stands in for |
| `/api/sessions/import` | POST | `{fileName, content}` (≤10 MB); the imported session becomes yours |

A chat that moved to another engine in place (a *thread*, `lib/threads/`) is **one row** in `GET /api/sessions`: the row is the current session, and `standsInFor` lists the earlier session ids so a stale URL still finds it. `GET /api/sessions/<id>` and `/context` return one transcript composed on the server with a `cody-thread-divider` row at every move. Delete and rename act on the whole thread; Archive refuses (`409 session_not_archivable`, naming the engines) when any segment is engine-owned.

### `GET /api/sessions` — Stable envelope

```json
{"sessions":[{"path":"/data/agent/sessions/…jsonl","id":"01a00e5c-…",
              "cwd":"/data/home/Cody","name":"Cody",
              "created":"2026-08-17T06:15:28.558Z",
              "modified":"2026-08-18T04:22:19.384Z",
              "messageCount":444,"firstMessage":"…",
              "projectRoot":"/data/home/Cody"}],
 "runningSessionIds":[]}
```

`runningSessionIds` is the subset with a live agent process and changes on every
turn, which is why the response is `no-store`; poll with `If-None-Match`.

Engines that keep their transcripts privately cannot supply `messageCount` or
`firstMessage`; those degrade to `0` and the title rather than being guessed.
Do not compute anything load-bearing from them.

`continuationOf` (optional, omp 18.13.2+) is the id of the chat a row carries on
from in a new file: omp moves a chat to a sibling file when it cannot keep writing
the first, and the new file holds the whole transcript again. The list shows that
as **one row**: the earlier copy is left out once a listed row continues it and
nothing was said in it after the new file began (a copy that went on afterwards
holds turns the other lacks, so both stay). A chat that moved more than once is
one row too. Forks of an earlier copy have the row shown as their
`parentSessionId`, and the row takes the earlier copy's place in the tree. The
earlier copies stay readable by their own id (`GET /api/sessions/<id>`), and
Delete and Archive of the row take them along, so none comes back as a chat.

### `GET /api/sessions/<id>` — Stable envelope, Incidental contents

Top-level keys: `sessionId`, `filePath`, `info`, `leafId`, `tree`, `context`, and
(optional) `modelUsage`.

- `info` is the same row shape as a `sessions` list entry.
- `tree` is the branch-navigation tree: nodes of `{entry, children}` where
  `entry` carries at least `{type, id, parentId, timestamp}`. **Incidental** —
  entry types are the engine's transcript vocabulary.
- `context` is `{messages, entryIds, thinkingLevel, model, todoPhases}`;
  `messages` is the rendered transcript. **Incidental.**
- `leafId` is the head entry omp resumes at, which is what a client resumes
  from. It is the last entry, except that a `model_usage` bookkeeping entry
  (omp 18.12.4+) written for a turn that was discarded sits on no branch and
  names the branch it interrupted in `activeLeafId`: the head is that branch's
  tip, not the bookkeeping entry. `tree` leaves such an entry out too. A session
  with nothing in it has `leafId: null`.
- `modelUsage` (optional) is the spend omp billed that is not a transcript
  message, summed over the file's `model_usage` entries (late responses,
  discarded turns, cache refreshes, helper calls): `{input, output, cacheRead,
  cacheWrite, cost, unpricedModels}`, the same shape the statistics rollups use.
  Absent when there is none, so an ordinary chat's payload is unchanged. A
  client adds it to what it sums from `context.messages`.

`404` when the session does not exist *or* is owned by another account.

### `GET /api/sessions/<id>/btw` — Incidental

The side-question topics of one chat (omp 18.7's `/btw`), newest first:

```json
{"records":[{"id":"159c283649af351e","leafId":"eb8a5d6c","question":"what is two plus two",
             "answer":"Four.","status":"complete","createdAt":1791326989304,"updatedAt":1791326990001,
             "followUps":[{"question":"and times three","answer":"Twelve.","status":"complete",
                           "createdAt":1791326995000,"updatedAt":1791326995800}]}],
 "source":"live","supported":true}
```

`status` is `running`, `complete`, `cancelled`, `error` or `interrupted`; a topic's
latest turn is the last of `followUps`, else the record itself. `source:"live"`
came from the running engine (`supported:false` with no records when that engine
predates `/btw`); `source:"disk"` was read from omp's sidecar beside the session
file with no engine involved — a `running` turn is reported as `interrupted`
there (its writer is gone) and `supported` is `null`. The route never starts an
engine. `400 unsupported` under any engine but omp; `404 session_not_found` for
another account's session, exactly like a missing one.

## Scheduled messages — Stable envelope

A message the server holds and sends into one chat later: the composer's Send ▾
menu makes them, and so does the agent's own `schedule_message` tool (both land in
the same list). When one is due it is delivered exactly like a message typed in
the box — a user turn, queued behind the current one if the chat is mid-turn, in
the chat owner's time zone, with a start of the chat's process if none is alive.
Nothing repeats. A message that came due while the server was down is sent on
the next boot. Sent ones disappear from the list; a failed one stays for seven
days for Retry, Edit (PATCH) or Cancel. The owner gets a `scheduled` push when
one is sent or gives up (`/api/notifications`).

Every route needs the usual credential and acts for the chat's owner: a chat of
another account, a sidebar chat and a chat that does not exist all answer `404
{error, code: "session_not_found"}`. Responses are `Cache-Control: no-store`; a
refusal is `{error, code}` with one of the codes below.

| Route | Method | Notes |
| --- | --- | --- |
| `/api/sessions/<id>/scheduled` | GET | `{items, limits}`, soonest first |
| `/api/sessions/<id>/scheduled` | POST | schedule one → `201 {item}` |
| `/api/sessions/<id>/scheduled/<itemId>` | PATCH | change `message` and/or the time → `{item}`; a failed one becomes pending again |
| `/api/sessions/<id>/scheduled/<itemId>` | DELETE | cancel → `{ok:true}` |
| `/api/sessions/<id>/scheduled/<itemId>/send-now` | POST | send it now (Retry, for a failed one) → `{ok:true, delivered, item?}`; `202` when it is still going after 20 s |

```json
{"items":[{"id":"sch_k3J9x2Qa","sessionId":"01a00e5c-…","message":"Continue the refactor",
           "mode":"quota","at":"2026-10-06T03:40:00.000Z","source":"agent","status":"pending",
           "createdAt":"2026-10-05T21:12:04.221Z",
           "quota":{"label":"Claude · Secondary","giveUpAt":"2026-10-07T03:40:00.000Z"},
           "model":{"provider":"anthropic","modelId":"claude-opus-4-8","thinkingLevel":"high"}}],
 "limits":{"perChat":20,"perAccount":100,"maxDays":30,"maxMessageBytes":65536}}
```

- **When it goes.** POST and PATCH take exactly one of `at` — an ISO 8601
  instant WITH an offset or `Z` (`2026-10-05T23:40:00-04:00`; a time with no
  offset is refused, never guessed at) — or `whenQuotaResets: true`. `at` is the
  item's due time: the one chosen, or for a quota message the reset it is
  waiting for (when waiting began, if the provider names no reset).
- **Which model.** An optional `model: {provider, modelId, thinkingLevel?}` pins
  the message to a model the way the composer's picker spells it, with an
  optional reasoning level from that model's own ladder. When it goes, the chat
  is first switched to that model and level (the same switch the composer makes,
  scope `chat`), then the message is sent; a switch the engine refuses (the
  model is gone, no credentials) fails the item with the reason, and nothing is
  ever sent on another model. Absent, the message goes out on whatever the chat
  uses at that moment. PATCH takes `model` too (`null` clears it). `chatModel:
  {provider, modelId}` is only what "When quota resets" waits on when no `model`
  was chosen (the chat's own model as the composer shows it; absent, the server
  asks the chat).
- **"When quota resets"** waits on the chosen `model`'s account (the chat's own
  model when none was chosen): for its binding window to reset, then for a fresh
  usage read that says the model is usable (re-checked every 3 minutes; a later
  reset the provider reports is waited for), and gives up as `failed` 24 hours
  after the reset. A provider that reports no reset time for the model is not
  refused: the item waits with `quota.unknownReset: true`, re-checked every 3
  minutes for up to 7 days, and goes the moment the model reads usable (usable
  already: at the next check). Only a model whose quota Cody cannot read at all
  is refused (`no_quota_reset`). Creating one makes no model call and works for a
  chat whose engine is not running. `quota.label` is the provider and the
  account's position ("Claude · Secondary"), never an email.
- **`status`**: `pending` (a quota message past its reset is still pending while
  it re-checks), `sending` (being handed over right now; it cannot be edited or
  cancelled), `failed` (with `error`: why, in a sentence). A pending item that
  already failed an attempt carries the reason in `error` too.
- **`source`**: `user` (the composer, or this API) or `agent` (the chat's own
  `schedule_message` tool; the composer marks the row "by the agent").
- **Limits**: 20 waiting per chat, 100 per account (the chat owner's), a time
  within 30 days and not in the past, a message ≤ 64 KB, and a quota reset no
  more than 30 days away.
- **Codes**: `400` `invalid_json`, `invalid_body`, `message_required`,
  `message_too_long` (also `413`), `invalid_time`, `time_in_past`,
  `time_too_far`, `choose_one_time`, `no_model`, `invalid_model` (the `model`
  could not be read), `no_quota_reset` (Cody cannot read that model's quota, so
  it cannot wait for it to refill); `404` `session_not_found`,
  `item_not_found` (another chat's item answers the same); `409`
  `too_many_for_chat`, `too_many_for_account`, `already_sending`.
- **Send now** makes one attempt and no background retries (whoever pressed it
  is looking): `delivered:true` means the message is already in the chat and the
  item is gone; otherwise `item` is the row as it now stands (`sending`, or
  `failed` with `error`).

Agent engines that reach Cody over MCP (Claude, Codex) get the same three tools
through `POST /api/internal/scheduled`, which is not part of this contract: it is
authenticated by a per-session capability token and exists only for the bundled
MCP server.

The two chat-messaging tools (`send_to_chat`, `message_status`) are reached the
same way, through `POST /api/internal/messaging`: authenticated by the same
per-session capability token, not part of this contract, and used only by the
bundled MCP server. An omp main chat gets them as host tools instead.

The same applies to `switch_model`: Agent engines that reach Cody over MCP get
it through `POST /api/internal/model-switch`, which is not part of this
contract; it is authenticated by a per-session capability token and exists only
for the bundled MCP server.

Agent engines that reach Cody over MCP get `run_on_worker` (run a heavy command
on a machine switched on as a worker) through `POST /api/internal/workers`, which
is not part of this contract: it is authenticated by a per-session capability
token, answers as NDJSON (progress lines, then the result) and exists only for
the bundled MCP server. An omp chat, helper agents included, gets the same tool
from the `cody-run-on-worker` extension, which calls the same route with a
capability for the chat's scratch folder; the route finds the chat itself and
takes its directory from there. Worker facts carry `mapPaths` (absolute anchors
where the worker shows a project at the same path as on the server).

## Agent and the event stream

| Route | Method | Notes |
| --- | --- | --- |
| `/api/agent/new` | POST | create a session, optionally send the first prompt |
| `/api/agent/<id>` | POST | send a command to a session |
| `/api/agent/<id>` | GET | `{running}` (+ `state` when live, `ended: true` once this engine process has seen a run finish) |
| `/api/agent/<id>/events` | GET | **SSE stream** |
| `/api/agent/<id>/recover-model` | POST | continue a chat whose saved model is gone on another model |
| `/api/agent/<id>/switch-helper` | POST | move a running helper agent to another model (omp only) |
| `/api/agent/<id>/approval` | POST | the person's tap on a one-tap approval card (`{approvalId, approved}`) |
| `/api/agent/<id>/display/events` | GET | SSE of preview/display requests for this chat (same ownership gate as the display socket) |
| `/api/agent/<id>/bash-output` | GET | tail a long-running command's output |
| `/api/agent/<id>/display` | GET, POST | the preview/display request for a session |
| `/api/agent/running/events` | GET | SSE: which sessions are running |

### `POST /api/agent/new`

Body `{cwd, type, message?, …}`. `type: "prompt"` creates the session and sends
the first message; `type: "ensure_session"` only creates the runtime, which is
what you want before querying available commands.

Before the engine starts, the project folder `cwd` belongs to is fast-forwarded
to its branch on the remote if it is a clean main checkout that no chat works in
(up to 8 s; it never fails the call; `CODY_FRESH_CHECKOUT=0` turns it off).

```json
{"success":true,"sessionId":"01a01320-5f8a-7000-b61a-6c288d285aa7","data":null}
```

`sessionId` is the engine's real id and is the id every other route takes. Note
that some engines only reveal their true id once the first turn starts; Cody
re-keys the session and carries ownership across the rename, so **re-read the id
from the event stream rather than assuming the one you were handed is final.**

Errors are `400` with a `code`: `invalid_json`, `command_type_required`, or an
engine-supplied code (`rpc_command_failed`, `session_busy`, `unsupported`, …).
The engine-supplied set is **Incidental**.

### `POST /api/agent/<id>` — Stable envelope, Incidental commands

Body must be a JSON object with a non-empty string `type`. The response is
`{"success":true,"data":<command result>}`.

The command vocabulary (`prompt`, `interrupt`, `get_state`, `set_model`,
`set_thinking_level`, `reload`, `set_session_name`, `get_session_stats`, …) and
every `data` payload are the **engine's** RPC vocabulary, forwarded verbatim.
Treat the whole of it as Incidental; discover what a session supports by
creating it with `ensure_session` and asking, rather than hardcoding a list.

Commands a newer omp adds are forwarded the same way, and an older omp answers
them with an ordinary command error whose message is `Unknown command: <type>`
— read that as "this engine predates it" and fall back. Today that covers
`cancel_subagent`, `steer_subagent`, `predict_word`, `predict_word_feedback`,
`remove_queued_message`, `promote_queued_message`, `set_slow_mode`,
`abort_and_restore_queue` (what `abort` sends) and `fork` (what `fork_session` sends).

`get_state` (and the web `state` payload) also carries, from omp 18.6.3, the
optional `slowModeSupported`, `slowModeEnabled`, `slowModeScope`
(`"session"` or `"global"`) and `usageLimit` (`{stage:"low_priority",
resetsAtSec, allowanceLeftPercent?}` or `{stage:"wrap_up", resetsAtSec?,
extraUsage}`) fields, passed through untouched; absent means the engine or the
model has no such surface. `set_slow_mode {enabled}` answers `{enabled}`; with
`slowModeScope:"global"` it persists `providers.anthropic.slowMode` in omp's
`config.yml`, shared by every session. pi and ACP engines refuse it.

`btw {question, recordId?}` (omp 18.7+, answers `{record}`) asks a **side
question**: it runs beside the current turn, one at a time, and never enters the
transcript; `recordId` continues that topic (a follow-up). `btw_cancel
{recordId?}` answers `{cancelled}` (`false` when nothing was running, and also
for a chat with no live engine, which it never starts) and `get_btw_history`
answers `{records}`. omp's refusals arrive as ordinary command errors in its
plain words (`A /btw question is still running; cancel it first`, `No active
model available for /btw.`, …); a `btw` that waits over 30 s on an engine busy
with another command fails with code `btw_ack_timeout` and nothing is
restarted. Read topics with `GET /api/sessions/<id>/btw`, which never starts an
engine. pi and ACP engines refuse all three as `unsupported`.

`goal {op, objective?, token_budget?}` (omp 18.4.11+) manages the session's
native goal: `op` is `get`, `create`, `resume`, `pause` or `drop`; only `create`
takes an `objective` (non-empty) and an optional `token_budget` (positive whole
number). It answers the engine's own `{goal, state}` — `goal` is `{id,
objective, status, tokenBudget?, tokensUsed, timeUsedSeconds, createdAt,
updatedAt}` with `status` one of `active`, `paused`, `budget-limited`,
`complete`, `dropped`, and `state` is `{enabled, mode:"active"|"exiting",
reason?:"completed", goal}`; after `drop` both are `null`. A malformed request
is `400` `invalid_goal` and never reaches the engine; the engine's own refusals
(`Goal mode is disabled (goal.enabled).`, `A goal is already active. Drop it
before creating another.`, `No paused goal to resume.`) are ordinary command
errors. An older omp answers `Unknown command: goal`; pi and the ACP engines
answer `400` `unsupported` at once. The goal is also in `get_state` (and the web
`state` payload) as `goal` — `null` when there is none — plus `goalAgeMs`, how
long the engine had been waiting to count the goal's time (it adds seconds only
when something happens, idle time included), so a client can show
`timeUsedSeconds + goalAgeMs` and tick from there. **The `goal` key itself is
the capability: it is absent on every engine without goal mode.** `GET
/api/sessions/<id>` carries `context.goal` too, derived from the session file
(an active goal reads as `paused`, which is what omp makes of it when a process
reopens the file) for a chat no process is running. A goal does not carry on by
itself unless omp's `goal.continuationModes` includes `"rpc"` (default
`["interactive"]`); a running engine applies an edit of that setting at its
next turn end, no restart needed. Abort pauses an active goal.

`abort` stops the main agent and, on an omp that has `abort_and_restore_queue`
(18.7+), first takes every message still queued in omp back out, instead of
letting the abort resume the run on them. Its answer is `null` either way. What
omp gave back, with the follow-ups the server itself was holding, arrives on the
event stream as one `cody_queue_returned` frame (below), and those messages'
delivery rows end `withdrawn`. An older omp, and pi, only abort.
`remove_queued_message`'s `images` (18.7+) go back to the person for Edit.

`fork_session {entryId?}` forks the chat with omp's own `fork` (18.4.11+): with
`entryId` (a message entry) the new chat keeps the conversation through that
message and the session's artifacts; without it the whole chat is copied. The
live session moves onto the new chat, answered as
`{"success":true,"data":{"cancelled":false,"newSessionId":"…"}}` (`cancelled:true`
when an omp hook vetoed it). The chat must be idle: while it is running the
answer is `400` `session_busy`. An omp without `fork` answers `Unknown command:
fork`; pi and ACP engines answer `unsupported`. (The web command `fork` is a
different thing: omp's `branch`, which drops the user message it is given.)

A command that would have to start the engine for a chat whose saved model is
gone answers `400` `{"error":"…","code":"model_unrestorable","provider":"…",
"modelId":"…"}` (omp 18.6.3+ refuses to resume such a chat; 18.4.x silently fell
back to another model). Nothing was sent. The Cody UI holds the message, shows
a model picker, and sends it after recovery under the same `clientMessageId`.

### `POST /api/agent/<id>/approval` — Stable

Body `{"approvalId":"…","approved":true|false}` (else `400 invalid_body`). The tap on a one-tap approval card of this chat (what a guard asked through `POST /api/internal/approvals`, see docs/agents/safety.md "Approvals (force-push)"). `{"success":true,"data":{"answered":true}}`; `answered:false` means the card was already gone (answered in another tab, timed out, its caller gave up) or belongs to another chat, which is not an error. The same chat sees the card as `cody_approval_request` `{approval:{id, kind, title, detail, createdAt, expiresAt}}` on its event stream (replayed to every page that attaches while it is open) and `cody_approval_resolved` `{id}` when it settles.

### `POST /api/agent/<id>/recover-model` — Stable

Body `{"provider":"…","modelId":"…"}` (both required, else `400
model_required`). Reopens the chat once on that model and writes it into the
session file, so every later start resumes normally. `{"success":true,
"data":{"provider":"…","modelId":"…"}}`; a chat that is already running answers
success with `"alreadyRunning":true` and is not touched. Sidebar chats answer
`400 unsupported`. A model that cannot start either answers the same
`model_unrestorable` error as above.

**Switching engine inside a chat.** A `type: "prompt"` body may carry `switchTo: {engine, modelId, provider?, modelName?, thinkingLevel?}` (`400 invalid_switch` without an engine and a model). Cody starts or resumes the target engine's session, attaches the conversation, sends the prompt there and answers `{success, sessionId, movedTo, engine, resumed, data, state?}` (`repeat: true` instead of `data` when the same `clientMessageId` was already handled). Related codes: `409 switch_in_progress` (a move from this chat is still open), `409 session_moved` with `movedTo` (a message was sent to an earlier id of a chat that has since moved; send it to `movedTo`), `409 interactive_only` (a server-originated prompt aimed at an Antigravity chat). A command that would start a new turn while a disk is nearly full answers `507 disk_full`; steers, stop and non-message commands are never gated. A message is sent with a `clientMessageId`; a repeat joins the first, and `GET /api/agent/<id>?clientMessageId=<id>` (repeatable) answers `{deliveries:[{clientMessageId,status}]}` with status `unknown` for an id the server has no record of. A send that the engine has not acknowledged within the server's bound answers `202 {pending:true}`.

A `type: "prompt"` command takes a workspace checkpoint before the agent runs,
so "restore to before that message" works. Checkpoint failure never blocks a
send.

### `GET /api/agent/<id>/events` — SSE

```
HTTP/1.1 200 OK
content-type: text/event-stream
cache-control: no-cache

data: {"type":"connected","sessionId":"01a01320-5f8a-7000-b61a-6c288d285aa7","running":false}

```

Wire format, all **Stable**:

- Every frame is a bare `data: <json>\n\n`. **There are no named SSE events**,
  so `EventSource.onmessage` (or the equivalent) sees everything; do not
  register per-type listeners.
- A comment line `:\n\n` arrives every 30 seconds as a heartbeat. Ignore it —
  but do use it as your liveness signal, and do not set a read timeout below
  ~60 seconds.
- The **first** frame is always
  `{"type":"connected","sessionId":"<id>","running":<bool>}`, sent before the
  engine is spawned. It means "the stream is open", not "the agent is ready":
  a cold start takes seconds, and commands sent immediately afterwards queue
  behind the same startup lock rather than failing. `running` is the engine's
  actual turn state at connect time — a freshly resumed session is always
  `false`, so a client that believed a turn was in flight must stop waiting
  (additive field: absent means unknown, infer nothing). `"ended":true` beside
  `running: false` means this engine process saw a run finish, so the turn was
  not lost; without it, read the transcript to tell an ended turn from a lost
  one.
- `?replay=1` (opt-in; Cody's page sends it): right after `connected`, a live
  session re-sends what attaching mid-run cost the client: the latest
  `subagent_lifecycle` / `subagent_progress` frame of every helper still
  running, then the current run's last 8 finished assistant replies and tool
  results as their `message_end` frames with `"replayed":true`. Skip a
  replayed message you already show (same `timestamp`, plus `toolCallId` for
  a tool result); the rest finished between your transcript read and this
  subscription. Without the parameter nothing is replayed.
- `{"type":"notice","level":"error"|"warning"|"info","message":"…"}` reports
  failures that are not tied to a message, including a failed engine spawn.
  The engine may add a `source` (omp: `session-persistence`, `agent-end`);
  `session-persistence` at `warning` means the live session moved to a new
  file — see `cody_session_moved` below.
- `{"type":"model_unrestorable","provider":"…","modelId":"…","message":"…"}`
  (omp 18.6.3+; **Stable**) — the session's saved model no longer exists or has
  no credentials, so omp would not reopen the chat. The server sends it once
  and then ends the stream; do not auto-reconnect, pick a model and call
  `POST /api/agent/<id>/recover-model`, then open a new stream.
- Opening this stream **starts the session** if it is not already running. It is
  not a passive observer.
- Backpressure: while a consumer is behind, consecutive `message_update` frames
  collapse to the latest one. This is safe because each carries the full
  accumulated message rather than a delta — so **always replace, never append**,
  on `message_update`. Control frames are never dropped.

The event `type` vocabulary beyond `connected` and `notice` is **Incidental** —
it is the engine's. For reference, what the web client currently handles:

`agent_start`, `agent_end`, `prompt_result`, `prompt_error`, `command_output`,
`message_start`, `message_update`, `message_end`, `tool_execution_start`,
`tool_execution_update`, `tool_execution_end`, `thinking_level_changed`, `model_changed`,
`config_update`, `available_commands_update`, `todo_reminder`,
`todo_auto_clear`, `auto_retry_start`, `auto_retry_end`,
`retry_fallback_applied`, `retry_fallback_succeeded`,
`auto_compaction_start`, `auto_compaction_end`, `subagent_lifecycle`,
`subagent_progress`, `subagent_event`, `host_tool_call`, `host_uri_request`,
`extension_ui_request`.

`goal_updated` (omp 18.4.11+) carries `{goal, state}` on every change to a goal:
created, paused, resumed, dropped (`goal.status:"dropped"`), each flush of its
tokens and time, the budget running out, and completion (`goal.status:
"complete"`, `state.mode:"exiting"`). The engine clears a completed goal's state
at that turn's terminal `agent_end` **without** another frame, after which
`get_state.goal` is `null`. Goal mode also sends hidden `custom` messages
(`goal-mode-context`, `goal-continuation`, `goal-budget-limit`, all `display:
false`) into the transcript; a client should not draw them.

omp 18.4.4+ also emits `queue_update` (`{steering:[…], followUp:[…]}`, the
queued message *text*, only when it changes) and 18.4.5+ emits
`cache_warming_start` / `cache_warming_end` while an idle session's prompt cache
is refreshed. The web client ignores both, and neither ever changes a
session's running state.

omp 18.7+ emits `btw_delta` (`{recordId, delta}`: text appended to the side-question
answer being written) and `btw_record` (`{record}`: the whole topic on every change;
the last one of a turn carries the full answer) for side questions. Neither is a
transcript or running-state frame. A topic's first `btw_record` arrives *before* the
answer to its `btw` command, so apply frames by `recordId` and treat that answer as a
snapshot. A `notice` with `source:"btw-history"` (level `error`) means a topic could
not be saved to omp's history sidecar.

Frames the **server** adds are prefixed `cody_`; ignore the ones you do not
know. One matters to any client that stays attached to a session:

```json
{"type":"cody_session_moved","sessionId":"01a0fa0e-1752-7167-aed4-8ff6846f584d",
 "previousSessionId":"01a0f9f9-0000-7000-8000-0000000000aa",
 "sessionFile":"/data/agent/sessions/--work--/2026-10-02T00-40-22-610Z_01a0fa0e-….jsonl"}
```

omp (18.4.9) moved this live session to a **new file under a new id** because
another omp process had the original open for writing; the original is left
untouched as a frozen copy. The server has already re-keyed the live session
and its owner, so **switch to `sessionId` now**: send commands to it, reopen
this stream on it and load its transcript — the old id would only ever show the
frozen file. It is sent once to every attached stream, after the new file
exists, and follows omp's own `notice` (`source:"session-persistence"`). A
fork's new id is not announced this way: the `fork` command's answer carries
`newSessionId`.

The same frame, with **`"reason":"continued"`**, answers a stream opened on an
**older id** whose conversation omp (18.13.2+) has since carried on in a newer
file: the server opened (or found already running) that newer copy, so the
stream is attached to `sessionId`, not to the id in its URL. It is sent once,
first thing after the stream attaches. Switch to `sessionId` exactly as above.
The server filed the old id's owner, preset, Local-only snapshot, plan
checklist, scheduled messages and crash notices under the new id (the old
file stays as it was), and a later start or command for the old id reaches the
same running chat instead of opening a second one.

```json
{"type":"cody_queue_returned","messages":[{"clientMessageId":"c1","text":"  fix the typo  ","images":[]}],
 "truncated":true,"imagesDropped":true}
```

A Stop gave queued messages back instead of running them (see `abort`).
`messages` are oldest send first and carry omp's own text (raw, whitespace kept;
`[Image]` for a message that was only pictures) and images; `clientMessageId` is
absent for one the server has no delivery row for. Put them back in the input
box: they will not be sent. `truncated` and `imagesDropped` appear only when omp
could not fit the whole queue, or its pictures, in its one answer.

```json
{"type":"cody_agent_model_switch","provider":"anthropic","modelId":"claude-opus-4-8","name":"Claude Opus 4.8","thinkingLevel":"high","modelChanges":true}
```

`cody_agent_model_switch` — `{ type, provider, modelId, name?, thinkingLevel?, modelChanges }`. Sent on a chat's event stream just before the engine applies a model or reasoning switch the chat's agent made at the user's request (the `switch_model` tool). It carries what was asked for; the `model_changed` / `config_update` / `thinking_level_changed` frame that follows is the agent's doing, not an engine fallback. `modelChanges` is false for a reasoning-only change. Not replayed to a page that attaches later.

Ignore unknown types silently — that is the only forward-compatible policy, and
a lesser engine simply never emits most of them. Two shapes worth knowing
because they are easy to mishandle: `agent_end` with `isTerminal: false` means
an async delivery will resume the run, so do not clear the running state; and
`message_end` may arrive for a message you already loaded from the transcript,
so key on entry id rather than appending blindly.

## Snapshots (earlier versions)

Copies of files and folders from the server's ZFS snapshots (see
`docs/agents/safety.md`). Signed-in people (or anyone, on an instance with no
accounts) may call it; an administrator may restore anywhere on a snapshotted
disk, everyone else only inside the folders the file explorer lets them open.
All answers are `Cache-Control: no-store`.

### `GET /api/snapshots` — Stable

Snapshot health: `{"visible","readable","count","newestAt","newestName","ageMs","stale","roots":[…],"admin"}`.
`visible` = at least one snapshot is listed; `readable` = at least one snapshot
can actually be read from inside Cody (false when the container's mount does not
carry the snapshot contents); `stale` = the newest is older than 2 hours (or none
is visible); `admin` = the caller is an administrator (the banner is for them).

### `GET /api/snapshots?path=<absolute path>` — Stable

`{"path","current":{"kind","size","mtimeMs"}|null,"versions":[{"snapshot","takenAt","kind","size","entries?","mtimeMs"}],"readable"}`,
newest first, at most 200, copies identical to the current one left out.
Errors: `400 invalid_path`, `404 not_snapshotted` (the path is on a disk with no
snapshots), `403 access_denied`.

### `POST /api/snapshots` — Stable

Body `{"path","snapshot","mode"?}`; `mode` is `alongside` (default: a new
`<name>.restored-YYYY-MM-DD_HHMM` next to it), `replace` (the current copy is
moved to Recently deleted first, `/api/trash`) or `in-place` (only when nothing
is there). Returns `{"path","mode","snapshot","trashId?","files","bytes"}`.
Errors: `400 invalid_body | invalid_mode | invalid_path`, `403 access_denied`,
`404 snapshot_not_found | not_in_snapshot | not_snapshotted`, `409 exists`,
`409 not_readable` (Cody's data folder is not mounted RW/Slave),
`500 copy_failed | trash_failed`, `507 too_many_copies`. Nothing is written into
a snapshot, and a failed restore leaves the current copy untouched.

## Files

Paths are **absolute filesystem paths encoded as URL segments**: the file
`/data/home/Cody/docs/api.md` is
`/api/files/data/home/Cody/docs/api.md`. Every path is checked against the
workspace allow-list; outside it is `403 access_denied`.

### `GET /api/files/<path>?type=…` — Stable

| `type` | Result |
| --- | --- |
| `list` (default) | `{"entries":[{"name","isDir","size","modified"}]}` |
| `read` | text: `{"content","language","size"}`; image/audio/document: the bytes, with `Range` support |
| `download` | the bytes with `Content-Disposition: attachment` |
| `meta` | `{"size","language","mime","previewKind"}` |
| `preview` | rendered preview (e.g. document → HTML) |
| `watch` | change notification for the path |

Limits: text preview `413 file_too_large_preview` above 256 KB, images
`413 image_too_large` above 10 MB. An unknown `type` is
`400 invalid_request_type`.

`?sessionId=<id>` widens access to files *referenced by that session* for
non-`list` types, so a transcript can link to a file outside the allow-list.
This is the only path that escapes the roots, and it needs a session you own.

### Mutations

`POST /api/files/<directory>?type=upload` — multipart upload, ≤25 MB per file
and ≤100 MB per request (`413 upload_total_too_large`);
`?conflict=` selects the collision strategy.
`POST /api/files/<directory>?type=upload-check` with `{fileNames:[…]}` reports
collisions before you send bytes.

`POST /api/files/ops` with `{action, path, name?, newName?, recursive?}` where
`action` is `mkdir`, `create-file`, `rename` or `delete`. Returns
`{"ok":true,"path":"<result>"}` (no `path` for `delete`). An authorized root can
never itself be deleted. Unknown action: `400 invalid_action`.

There is **no route that overwrites an existing file's contents.** Editing goes
through the agent. Do not expect a `PUT`.

## Git — Stable

All three take an absolute `cwd` inside the allow-list.

`GET /api/git/status?cwd=…`:

```json
{"isGitRepository":true,"repositoryRoot":"/data/home/Cody",
 "files":[{"filePath":"/data/home/Cody/bin/cody-server.js","status":"modified",
           "code":"M","indexStatus":" ","worktreeStatus":"M"}]}
```

`status` is a friendly word; `code`/`indexStatus`/`worktreeStatus` are git's own
porcelain letters. A non-repository answers `isGitRepository: false` rather than
an error.

`GET /api/git/diff?cwd=…&path=…` — unified diff for one file.

`POST /api/git/mutate` with `{cwd, action, path?, message?}` where `action` is
`stage`, `unstage`, `discard` or `commit`. `path` is required for everything but
`commit`; `message` is required for `commit` and capped at 4000 characters.

One sharp edge, by design: **`path` is not trimmed.** A filename may legitimately
end in whitespace, and trimming would retarget the operation at a different real
file — catastrophic for `discard`, which deletes. Send the path exactly as
`status` reported it.

## Terminals

| Route | Method | Notes |
| --- | --- | --- |
| `/api/terminals?cwd=…` | GET | `{"terminals":[…]}` for that cwd |
| `/api/terminals` | POST | `{cwd, name?, cols?, rows?}` → `201` |
| `/api/terminals/<id>` | PATCH | `{name}` — rename |
| `/api/terminals/<id>` | DELETE | `{"closed":true}` |
| `/api/terminals/<id>/socket` | WS | the PTY |

```json
{"terminals":[{"id":"322adaee-0e30-4b0f-a191-cd5b53eb248e","cwd":"/data/home/Cody",
               "name":"bearer-proof","createdAt":"2026-08-18T04:26:17.855Z",
               "exited":false}]}
```

Terminal names are restricted to `/^[\w .:+-]{1,80}$/`.

### The terminal WebSocket — Stable

`ws(s)://<host>/api/terminals/<uuid>/socket?cols=<n>&rows=<n>`

The id must be a UUID; the query dimensions are applied before the upgrade
completes, so the first output already has the right geometry. Authenticate as
described under [Cross-origin and WebSocket credentials](#cross-origin-and-websocket-credentials).

Both directions are **text JSON frames**. Binary frames are rejected
(close `1009`), and the server's `maxPayload` is 1,100,000 bytes with an
additional 1,000,000-byte per-frame check on input.

Client → server:

```json
{"type":"input","data":"ls -la\r"}
{"type":"resize","cols":120,"rows":40}
```

`cols`/`rows` must be integers. Any other `type`, or a malformed frame, comes
back as `{"type":"error","message":"…"}` — the socket is **not** closed, so a
bad frame is recoverable.

Server → client: PTY events, the important one being
`{"type":"output","data":"<bytes as a string, ANSI escapes included>"}`. Feed
`data` straight to a terminal emulator. A real first frame:

```json
{"type":"output","data":"Cody: starting omp — exit the engine to drop to a shell.\r\n\u001b[?2004h…"}
```

Opening a terminal drops into the active engine's CLI; `exit` falls back to a
plain shell. A `{"type":"error"}` frame followed by close `1011` means the
terminal is gone.

## Tasks — Stable

`GET /api/tasks?cwd=…` reads the workspace's task config:

```json
{"state":"loaded","tasks":[{"id":"typecheck","title":"Typecheck",
  "command":"npm run typecheck","description":"tsc --noEmit over the whole app",
  "group":"Checks","confirm":false}]}
```

A malformed config is reported as **data**, not as a request failure:
`state: "invalid"` with the validation message, so a client can show the problem
instead of an error toast. Handle `state` before reading `tasks`.

`POST /api/tasks/run` with `{cwd, taskId}` runs a task in a new terminal and
returns that terminal, which you then attach to over the terminal WebSocket.
`confirm: true` on a task means the UI is expected to ask first.

## Models — Stable envelope, Incidental contents

`GET /api/models`:

```json
{"models":{"<provider>/<model-id>":"<display name>"},
 "modelList":[{"id":"…","name":"…","provider":"…","thinkingLevels":["off","…"],
               "supportsFastMode":true,"contextWindow":200000}],
 "defaultModel":{"provider":"…","modelId":"…"},
 "thinkingLevels":{"<provider>/<model-id>":["off","…"]},
 "connectedProviders":[{"id":"…","name":"…","disabled":false}],
 "catalogSource":"global"}
```

**Read `catalogSource` before you trust `modelList`.** Engines differ in where
their models live, and an empty list is not an error:

- `"global"` — the engine has a registry Cody can enumerate up front (omp, pi).
  `modelList` is the catalogue.
- `"session"` — the models belong to the SESSION, not to a registry (any ACP
  engine: Claude Code, Codex). `modelList` is `[]` and there is
  deliberately no `modelError`, because nothing failed. Read the models from
  the session instead: `GET /api/sessions/{id}/state` carries
  `availableModels`, the current `model`, and `modelSelectable`; switch with
  `POST /api/agent/{id}` `{"type":"set_model", …}`.

A client that treats `modelList: []` as "this engine has no models" will hide
its picker forever on two of the four engines Cody ships.

The `"global"` registry is global rather than per-workspace; `?cwd=` is still
accepted and ignored. Every id, provider name and effort level in here comes from the
engine's own catalogue and changes without notice — enumerate it at runtime and
never hardcode an entry. `defaultModel` may be `null` (it is cosmetic; the list
is still usable). `thinkingLevels` always starts with `"off"`.

Related, all admin-gated and all **Incidental**: `/api/model-roles`,
`/api/models-config`, `/api/models-config/{catalog,discover,test}`,
`/api/providers/enable`, `/api/auth/all-providers` (omp's configured API-key
providers).

### `GET /api/models?catalog=full[&refresh=1]` — Incidental

omp only (`400 unsupported` elsewhere): the UNRESTRICTED catalog with the
user's `enabledModels` curation lifted, `{"modelList":[{"id","name",
"provider"}]}` — the list the curation editor and the new-models diff work
from. It costs an isolated omp child, so the answer is cached for an hour;
`refresh=1` bypasses the cache for a caller that knows the registry changed
behind it (an engine update). Any sign-in, model switch or models.yml write
clears it anyway.

### `GET /api/models/new[?cached=1]` — Incidental

Models in the active engine's catalog that the user has never been shown,
per the seen ledger below. Any signed-in user.

```json
{"newModels":[{"provider":"…","id":"…","name":"…"}],
 "total":233,"seenAt":"2026-09-01T10:00:00.000Z","firstRun":false,
 "catalogSource":"global"}
```

- Under omp the diff runs against the FULL catalog, so a model hidden by an
  exact-id `enabledModels` allowlist still counts as new — that is the point:
  curation is exactly what hides a model released after the user curated.
  Under pi it runs against the effective list. `total` is the size of the
  catalog compared.
- `firstRun: true` means the ledger has never been seeded (`seenAt: null`),
  and `newModels` is then `[]`: nothing is new retroactively. Seed the ledger
  with `POST /api/models/seen` the first time you display the catalog.
- `catalogSource: "session"` (any ACP engine) means there is no sessionless
  catalog to diff; `newModels` is `[]`, `total` 0, `seenAt` null, and there
  is no `modelError`, because nothing failed.
- A loader failure (engine not installed, RPC error) is `200` with
  `newModels: []`, `total: 0` and `modelError` — never a 500, exactly like
  `GET /api/models`.
- `?cached=1` answers from the catalog cache ONLY and never starts an engine
  child: a cold cache is `200` with `newModels: []`, `total: 0` and
  `pending: true`; a warm one is the same diff the plain read gives. This is
  what a status line, the composer footer and a post-install toast should
  read — the plain read can cost an isolated omp process (tens of seconds
  on a large registry) and belongs to the Models hub's open and Refresh.

### `GET|POST /api/models/seen` — Incidental

The seen ledger for the active engine: which `provider/id` keys the user has
been shown, and when. Cody-level state in the instance data dir
(`cody-model-catalog-seen.json`, keyed by engine id), so it survives engine
switches. `GET` is readable by any signed-in user; `POST` is **admin-only**
(one member marking the catalog seen would silence the notice for everyone).

```json
{"engine":{"id":"omp"},
 "seenKeys":["<provider>/<model-id>","…"],
 "seenAt":"2026-09-01T10:00:00.000Z"}
```

`POST {"keys": ["<provider>/<id>", …]}` records a display and answers the
same shape. The list REPLACES the engine's previous one — it is what was
shown, not a union — and is stored deduplicated and sorted. A body without
a string array under `keys` is `400 keys_required`; unparseable JSON is
`400 invalid_body`. `seenAt` is `null` until the first POST.

### `GET|PUT /api/models/visibility` — Incidental

Who hides and pins which models under the active engine. Any signed-in
user reads their own view; `401 auth_required` signed out, `409
no_accounts` on an open instance (clients keep the lists in the browser
then). Cody-level state in the instance data dir
(`cody-model-visibility.json`), per engine, so it survives engine switches.

```json
{"engine":{"id":"pi"},
 "instanceHidden":["<provider>/<model-id>"],
 "hidden":["<provider>/<model-id>"],
 "pinned":["<provider>/<model-id>"],
 "instanceSource":"cody"}
```

- `instanceHidden` is an administrator's hide for everyone; `hidden` and
  `pinned` are the calling user's own. Visible = catalog − `instanceHidden`
  − `hidden`; an instance hide beats a pin.
- `instanceSource` says where the instance-wide hide LIVES: `"cody"` (this
  file — every engine but omp), `"enabledModels"` (omp: its own allow-list
  in config.yml, written through `/api/omp-settings`; `instanceHidden` is
  then always `[]`, and the hidden set is `GET /api/models?catalog=full`
  minus `GET /api/models`), or `"readonly"` (omp whose config.yml holds
  path-scoped registry entries Cody must not rewrite).
- Keys are `provider/id` — on an ACP engine the session's model ids in the
  same shape.

`PUT {"instanceHidden"?: [...], "hidden"?: [...], "pinned"?: [...]}`
replaces each list it names and answers the same shape as `GET`.
`instanceHidden` is admin-only (`403 admin_required`) and refused `400
unsupported` when `instanceSource` is not `"cody"` (omp). A list that is
not a string array is `400 keys_required`, as is a body naming none of the
three; unparseable JSON is `400 invalid_body`. Lists are stored
deduplicated and sorted.

## Distill — Incidental

Model-written summaries: a one-line status for a collapsed thinking block, and
a shorter version of a finished reply. Both need a one-off model call, which
only an rpc-dialect engine (omp, pi) can serve — under an ACP engine every
surface here refuses with code `unsupported` and the client hides the feature.

### `GET|PUT /api/distill/config`

The model chain. Cody-level state in the instance data dir
(`cody-distill.json`), so it survives engine switches and engine upgrades.

```json
{"supported":true,"chain":["<provider>/<id>[:effort]","…"],"canManage":true}
```

- `chain[0]` is the primary and the rest are fallbacks in order; an empty
  chain means "the engine's own default", which is also where the chain falls
  through to once every entry has failed.
- Selectors are validated SYNTACTICALLY only (non-empty, `provider/id`). A
  selector the engine no longer knows is not an error: that attempt fails and
  the next one is tried.
- `supported` is false with a `reason` when the engine could serve Distill but
  its binary is not installed; an engine that could never serve it answers
  `400 unsupported` instead.
- `canManage` is admin, or any viewer on an open instance (no accounts).
- `PUT {"chain": [...]}` answers the same shape. A malformed selector or more
  than eight entries is `400 invalid_chain`; unparseable JSON is
  `400 invalid_body`.

### `POST /api/distill` — SSE

Body: `{sessionId, entryId?, blockIndex?, kind:"thinking"|"reply", text,
verbosity?:"low"|"medium"|"high", final}`. `verbosity` is required for
`kind:"reply"`. The session must be one the caller may see; a session with no
file yet is allowed, because a thinking summary is asked for mid-turn.

The answer is `text/event-stream`, one JSON object per `data:` line, and it
always ends with exactly ONE terminal event:

```
data: {"type":"delta","text":"…"}
data: {"type":"done","text":"<full text>","model":"<provider>/<id>","cached":false}
```

- `done.text` is the whole summary: **replace, never append.** `delta` events
  are an optimization (a reply distill streams them, a thinking distill does
  not), so a run whose streaming frames were not recognized still ends with
  one `done`.
- `model` is the selector that produced the text, or `""` when the engine's
  own default did.
- Failures are `{"type":"error","message","code"}` with code `unsupported`
  (engine cannot run a one-off call), `no_model` (it could, but its binary is
  missing), `too_large` (request body over 2 MB — the TEXT itself is never
  rejected, it is truncated head+tail at 200 KB) or `failed`. A failed distill
  leaves the original thinking or reply untouched.
- Only the request itself fails with a status: `401 auth_required`,
  `404 session_not_found`, `400 invalid_body`.
- A finished summary of an identified entry is cached per session in the
  instance data dir (`cody-distill/<sessionId>.json`, 400 entries) and is
  replayed as a single `done` with `"cached":true`.

## `/api/auth/providers`, `/api/auth/login/{provider}`, `/api/auth/logout/{provider}`, `/api/auth/primary/{provider}` — Incidental

Provider SIGN-IN with the active engine's own login (a Claude Pro/Max or
ChatGPT subscription, Nous Portal, …) — unrelated to Cody accounts, do not
confuse the two. Served for every engine whose `capabilities.providerLogin`
is true; refused `400 unsupported` otherwise. The roster is readable by any
signed-in user; starting a login and logging out are **admin-only**, since
the credential is shared by every user's sessions.

- `GET /api/auth/providers` → `{"engine":{"id","shortName"},
  "providers":[{"id","name","authenticated","kind":"oauth"|"device",
  "canLogout","hint"?,"accounts"?,"multiAccount"?}],"reason"?}`. `reason`
  explains an empty roster (the engine is not installed). `accounts` (an
  engine that can enumerate its own stored credentials, e.g. omp) is
  `[{"id","label","position","state":"serving"|"standby"|"limited"|"disabled","planType","resetsAt","canRemove"}]`;
  an account the user already removed is never listed (only one the engine
  itself disabled, which is removable like any other); absent, not empty,
  means the engine cannot enumerate per-account state.
- `GET /api/auth/login/{provider}` is an SSE stream of the flow: `auth
  {url, instructions, token}` (open the URL), `device_code {userCode,
  verificationUri, expiresInSeconds}` (type the code there), `prompt_request
  {message, placeholder, token}` (paste the code or redirect URL),
  `progress {message}`, then `success`, `error {message}` or `cancelled`.
  `POST /api/auth/login/{provider}` with `{"token","code"}` hands the pasted
  value back; a value posted before the engine asks is held for it.
- `PUT /api/auth/primary/{provider}` (admin-only) with `{"accountId"}` puts
  that account first in the provider's order, which is what every surface
  calls "Primary" → `{"ok":true,"provider","accountId"}`. It never changes
  which account the engine uses and restarts nothing. `404 not_found` for an
  id that is no longer stored; `400 unsupported` for an engine with one
  account per provider.
- `POST /api/auth/logout/{provider}` → `{"ok":true,"provider","removed"?,
  "count"?,"restarted","active"}`; `400 unsupported` for an engine whose only
  logout is interactive. `removed:false` means nothing was stored for that
  sign-in (a credential only the server's environment holds cannot be signed
  out of from here) — never a silent success; `count` is how many stored
  accounts an engine that can tell signed out. With a JSON body
  `{"accountId"}` it removes just that one stored credential instead of
  every credential for the provider → `{"ok":true,"provider","accountId",
  "providerRemoved","restarted","active"}`; `404 not_found` when that id no
  longer exists (a stale list — the caller refreshes), `400
  unsupported` for an engine with no per-account removal (only omp has one).
  On omp a removal DELETES the credential row (omp itself only soft-deletes,
  leaving the key or token in the store), and every answer above — including
  the stale-list 404 — has already dropped what Cody cached about the
  provider and restarted idle engine children (`restarted`; `active` engines
  are mid-reply and keep the old state until that reply ends).

## `GET|PUT /api/provider-keys` — Incidental

Provider API keys Cody hands to every engine child process — the ACP agents,
the omp/pi RPC processes and the terminal — as environment variables, so one
key works the same under every engine. `GET` (any signed-in user) reports the
catalogue for the active engine with `stored` / `fromEnvironment` flags and
never a value; `PUT {"name","value"}` (admin) stores one variable from the
catalogue, and an empty value clears it. A clear also restarts idle engine
children (their environment carried the key). `409 set_in_environment` —
`Set in the server's environment — remove it there.` — answers a clear of a
variable only the server's own environment sets (Cody cannot remove that).
Keys live in the instance data dir
(`cody-provider-keys.json`, mode 0600) and therefore survive engine switches
without touching any engine's own config.

```json
{"engine":{"id":"codex","shortName":"Codex"},
 "providers":[{"id":"openai","name":"OpenAI",
   "variables":[{"name":"OPENAI_API_KEY","label":"API key","secret":true,
                 "stored":true,"fromEnvironment":false}]}]}
```

## `GET /api/providers` — Incidental

The Providers hub's one list for the active engine: every provider it can
reach, joined from its own sign-in roster (`/api/auth/providers`), Cody's
key store (`/api/provider-keys`, flags only), its effective model catalog
(counts per provider) and its own registry file (omp's models.yml custom
endpoints, `disabledProviders`, `modelProviderOrder`). Any signed-in user;
`canEdit` says whether this caller may change anything.

```json
{"engine":{"id":"omp","shortName":"OMP"},
 "canEdit":true,"canVerify":true,
 "instanceSource":"writable",
 "providers":[{"id":"anthropic","name":"Anthropic","brand":"anthropic",
   "group":"subscription",
   "methods":[{"kind":"oauth","state":"connected","loginId":"anthropic",
               "name":"Anthropic (Claude Pro/Max)","canLogout":false,"winning":true},
              {"kind":"env","state":"connected","winning":false,
               "variables":[{"name":"ANTHROPIC_API_KEY","label":"API key",
                             "secret":true,"stored":false,"fromEnvironment":true}]}],
   "connected":true,"modelCount":24,"catalogIds":["anthropic","claude","anthropic-console"],
   "popular":true}]}
```

- `group` is one of `subscription`, `key`, `gateway`, `local`, `search`,
  `custom`, `other`; `methods` list every way the engine reaches the vendor
  in precedence order (`oauth`/`device` sign-ins, a `key` saved in Cody, an
  `env` key from the container, a `custom` models.yml endpoint); the one
  with `winning: true` is what the row's status describes. Key values never
  appear — only `stored` / `fromEnvironment` flags.
- `modelCount` is `null` when unknown: an ACP engine keeps its models in the
  session (`reason` says so); an rpc-dialect engine whose binary is missing
  puts the spawn failure in `reason`. Neither is a 500.
- `?cached=1` (the settings rail) never starts an engine child: it serves the
  last roster this process saw and peeks the models cache, marking what it
  could not answer `pending: true` (top level and per row).
- `instanceSource: "readonly"` plus `readonlyReason` means omp's config.yml
  holds path-scoped registry entries Cody must not rewrite; curation,
  removal and reordering are disabled in the hub.
- Optional per-row fields: `disabled` (switched off in the engine's config),
  `order` (position in its provider order), `variantOf` (a regional/plan
  variant of another row), `endpoint` (`{api, baseUrl}` of a custom row).

## `POST /api/providers/verify` — Incidental

`{"providerId"}` → `{"ok","modelCount","error"?,"checkedAt"}`, admin-only.
Drops the shared utility child (spawned before the key was saved) and the
models cache, re-reads the effective catalog once, and counts the models the
provider now serves. A registry read never contacts the vendor, so a wrong
key still yields a catalog — the UI calls this "Check models" and reserves
"Verify key" for custom endpoints. An engine with no sessionless catalog
(any ACP engine) answers `400 unsupported`; a spawn failure is `200` with
`ok: false` and the engine's own `error`.

## The display socket

The streamed preview: a headless browser rendered server-side and delivered as
video, with input forwarded back. Reach it in two steps.

1. `POST /api/agent/<sessionId>/display` with `{url, title?, mode?}` publishes a
   display request (`202`, `{"accepted":true,"requestId":"…","request":{…}}`).
   `GET` returns `{"request": <latest or null>}`.
   The request carries ranked `candidates`, best fidelity first, and **always
   ends with `{"kind":"stream"}`** — the fallback that always works. A client
   should prefer a `direct` or `native` candidate's `url` when it can reach it,
   and only then open the socket.
2. `ws(s)://<host>/api/display/socket?sessionId=<id>` for the `stream`
   candidate.

The gate answers `401` without a valid credential and `404` when the session is
unknown *or* not yours — a `404` here therefore does **not** mean the socket is
unsupported. Authenticate as described under
[Cross-origin and WebSocket credentials](#cross-origin-and-websocket-credentials);
`maxPayload` is 64 KiB for client control frames.

### Frames

Mixed: **JSON text frames carry control and state; binary frames carry media.**
Never JSON-parse a binary frame.

The first frame is always `hello` — **Stable**:

```json
{"type":"hello","version":1,"renderer":"raster","media":"jpeg",
 "input":["pointer","keyboard","resize","reload","clipboard"],"requestId":"…"}
```

- `renderer`/`media` are `"raster"`/`"jpeg"` or `"h264"`/`"video/H264"`.
- **Gate your UI on the `input` array, not on `renderer`.** A future provider
  advertises a different subset, and an older one simply omits a channel.
- `version: 1` is the protocol version. Refuse anything you do not know.

Then, server → client:

- `{"type":"state","state":"connecting"|"ready"|"error","message"?}`.
- `{"type":"video","codec":"avc1.4D4028","codedWidth":N,"codedHeight":N}` —
  sent immediately before the first access unit and again after **every**
  encoder restart (resize, forced recovery). `codec` is parsed out of the real
  SPS, so it always describes the bitstream actually on the wire.
  There is deliberately **no `description` field**: the bitstream is Annex-B,
  which the WebCodecs AVC registration signals by the *absence* of an
  `AVCDecoderConfigurationRecord`. A client that sets `description` from this
  message configures the wrong format and will fail to decode.
  `codedWidth`/`codedHeight` are the macroblock-aligned coded size; page
  content occupies the top-left `viewport × deviceScaleFactor` pixels and the
  client crops to it.
- `{"type":"clipboard","text":"…"}` — the answer to a clipboard read, always
  sent even when empty.
- **Binary** frames are the media: a whole JPEG image in raster mode, or H.264
  Annex-B access units in `h264` mode. On connect, the most recent raster frame
  is replayed immediately so a new client is not staring at nothing.

Client → server (send only what `hello.input` advertised):

```json
{"type":"resize","width":1280,"height":800,"deviceScaleFactor":2}
{"type":"pointer","action":"move"|"down"|"up"|"wheel","x":0,"y":0,
 "button":"left"|"middle"|"right","deltaX":0,"deltaY":0}
{"type":"keyboard","action":"down"|"up"|"text","key":"…","code":"…","text":"…","modifiers":0}
{"type":"clipboard","action":"read"}
{"type":"clipboard","action":"write","text":"…"}
{"type":"capabilities","decoders":["avc1.4D4028"]}
{"type":"keyframe"}
{"type":"reload"}
```

- `capabilities` must be sent **once, on receipt of `hello`**, listing the RFC
  6381 codec strings you verified with a real decoder probe. An empty list means
  "I cannot decode video" and the server stays on the raster path. Getting this
  wrong is the one way to end up with a black window.
- `{"type":"keyframe"}` is the recovery request after a decoder error: it asks
  the server to stop sending deltas until the next IDR. Send it instead of
  reconnecting.
- Invalid control frames are **silently ignored** — input racing a navigation is
  normal and non-fatal. You will not get an error back, so do not wait for one.

A resize never downgrades the stream: the provider clamps and re-encodes rather
than falling back to raster, so a viewport change does not silently cost you
hardware video.

## `GET|PUT /api/omp-settings/schema` — Incidental

The ACTIVE engine's own settings, derived from the engine itself (omp's
TypeScript schema, the settings tables in pi's
shipped settings doc inside the pi package, not a file of this repo) — never a hand-kept list. Gated on
`capabilities.nativeSettings`; any other engine gets `400 {code:"unsupported"}`.

`GET` → `{path, harness:{id,shortName}, host:{platform}, schema, values, secretsSet}`.
`schema` is `{tabs, groups, settings, source:{packagePath,version}}` with one
`settings` row per declared key
(`{key, type, tab, group?, label, description?, values?, options?, default?,
readOnly?, readOnlyReason?, ordered?, condition?, terminalOnly?, secret?}`), or
`null` beside a `reason` when the installed engine cannot be read (not
installed yet, a layout this Cody does not know) — an answer, not an error.
`values` holds only the overrides persisted in `path`; an absent key means
the engine's default applies.

**Secret leaves.** A row with `secret: true` is a credential-shaped string
key the engine keeps beside its other settings (such as
`dashboard.basic_auth.password`). Its value is **never** in `values`;
`secretsSet` lists the secret keys that currently hold a non-empty value, so a
client can say "Set" without knowing what. The web client renders these
write-only.

`PUT {patch: {"<key>": value | null}}` → `{success, written, rejected?, values,
secretsSet, error?}`. `null` resets a key to the engine's default (and prunes
the parent it empties). A key the engine refuses is named in `rejected` with
its reason and `success` is false; nothing is reported saved that was not.
The echoed `values` are redacted exactly as `GET`'s.

## `GET|POST /api/settings-seen` — Incidental

Which of the active engine's settings are **new since its last update**, for
the calling person: the "New" chip Settings draws on a setting an engine
update brought. Gated on a signed-in user, or an open instance (no accounts;
the one fixed instance record is used then). **Not admin-only**: the counters
are per account, so one person's views never fade another's chip.

The keys are the engine's own settings schema, the one
`/api/omp-settings/schema` serves. Cody keeps, per engine, the key set it saw
the last time it looked (`cody-settings-seen.json` in the instance data dir)
and diffs the current keys against it. The **first** look at an engine only
records its keys: nothing is new retroactively. A later engine version (or key
set) badges exactly the keys that were not there before; keys accumulate
across upgrades while unfaded and drop out when the engine stops declaring
them.

```json
{"engine":{"id":"omp","version":"18.19.0"},
 "previousVersion":"18.8.3","firstRun":false,
 "newKeys":["<setting.key>","…"],
 "since":{"<setting.key>":"18.19.0"},
 "fadeAfter":3}
```

- `newKeys` is sorted and holds only what is still badged for THIS caller.
  Terminal-only settings (they do nothing in a browser) are never in it, though
  their keys are recorded. `since` names the engine version that brought each
  one; `version`, `previousVersion` and `since` values are `null` when the
  engine's version cannot be read. `firstRun: true` means this request was the
  first look at the engine.
- A badge fades for a person after they have **seen** it in `fadeAfter` (3)
  separate Settings opens, or **changed** the setting once.
- An engine with no settings schema (or an empty one) answers `newKeys: []`,
  `firstRun: false` and writes nothing.

`POST {"openId": "<random id>", "seen"?: ["<key>", …], "changed"?: ["<key>", …]}`
reports a display or a change and answers the same shape. `openId` is one
random id per Settings open (at most 128 characters); the server keeps the
last open that counted beside each counter, so a retried or duplicated POST,
or the same chip shown in several panels, counts **once per open**. `seen` /
`changed` are arrays of at most 1000 setting keys of at most 200 characters
each; a key that is not a currently badged setting of the engine is ignored,
never an error (the client may race an update). A body that is not JSON, or
is over 256 KiB, is `400 invalid_body`; a body without a usable `openId`, or
with a malformed list, is `400 invalid_report`. Every answer carries
`Cache-Control: no-store`.

## Other routes

Every route under `app/api/` is listed in this document (a test, `lib/docs-drift.test.mjs`, fails otherwise). The ones below are **Incidental**: they serve Cody's own web client and may change shape between releases. Unless a row says otherwise the usual rules apply: signed-in account (or an open instance), cross-site guard, per-chat routes owner-checked. "Admin" means `role: "admin"` or an instance with no accounts.

| Route | Method | Notes |
| --- | --- | --- |
| `/api/backup/status` | GET | backup status for the Natekup handover (`no-store`): `{v, generatedAt, paths, lastWrite[{name,path,exists,mtimeMs}], manifest, manifestOnDisk, snapshots, trash, quietMoment}`. `manifest` is the exclude manifest also written to `<agent>/backup-manifest.json` at boot and hourly (roots to keep, exclude globs, `excludeMarkers:["CACHEDIR.TAG"]`); `snapshots` is `{available:true, visible, readable, count, newestAt, newestName, ageMs, stale, roots}` (`visible` true with `readable` false = `/data` not mounted RW/Slave) or `{available:false, reason}`; `quietMoment.supported` is always false (none needed). Admin session, admin personal access token (`Authorization: Bearer cody_pat_…`) or Basic auth; a member gets 403, no credential 401; open instance allowed; 500 `backup_status_failed`. See `docs/backups.md` |
| `/api/claude-credits` | GET, PUT, DELETE | the Claude API-key backup behind the Claude plans (keys stay server-side; only ids and last four characters come back); omp only |
| `/api/cwd/browse` | GET | `?path=` readable sub-directories, for the folder picker; limited to allowed roots |
| `/api/cwd/mkdir` | POST | `{path, name}` create a directory inside an existing allowed parent |
| `/api/cwd/validate` | POST | `{cwd}` check a candidate workspace before selecting it |
| `/api/devices/artifacts/import` | GET | hand an already-authorized hardware artifact file to a browser once |
| `/api/devices/artifacts/saves` | GET | `?sessionId=` finished artifact-vault saves (one zip each) this account may open |
| `/api/devices/artifacts/saves/<saveId>` | GET | one saved archive |
| `/api/devices/trust` | GET, PUT, DELETE | devices the agent may control without asking again; a bearer credential cannot grant trust |
| `/api/devices/wireless` | GET, POST | wireless (ADB) pairing service. GET `?sessionId=` is that chat's page snapshot. POST `{action}`: `pair` (host, ports and the pairing code travel only in this body), `connect`, `disconnect`, `forget`, or `root` with `decision: approve\|deny` for a pending request. Pairing needs a direct loopback or pinned HTTPS origin |
| `/api/devices/wireless/shell` | POST | `{sessionId, selectionId, command, rootCapableConfirmed}`: run one exact shell command a person approved in Devices on the selected paired device |
| `/api/disk` | GET, POST, PUT | GET: disk state and janitor settings for any signed-in person (the removed-paths list is admin-only). POST runs the janitor and PUT sets its settings: admin, or anyone on an instance with no accounts |
| `/api/disk/storage` | GET, POST | Settings › Storage (admin or open instance). GET: parts of the bar, what can be freed, quiet folders, projects, from the last scan (`lib/disk/storage-types.ts`). POST `{action}`: `scan` (503 when this server cannot), `free` (`paths`, `groups`; 202, 409 while one is going), `removePreview` / `remove` (`path`; one of your own folders to the trash) |
| `/api/disk/chats` | GET | biggest / longest-untouched chat transcripts (admin) |
| `/api/engine-db` | GET, POST | health of omp's own database, last check and repair (admin) |
| `/api/engines/per-chat` | GET, POST | engines that run a single chat beside the active engine (Antigravity, Claude Code, Codex): list installed or not, install/remove |
| `/api/engines/antigravity/approvals` | GET, PUT | how much Antigravity asks before it acts (`agentMode`, `toolPermission` in agy's settings only) |
| `/api/files/<path>` | GET, POST | file read (`?type=`) and mutations; see Files |
| `/api/forge` | GET, PUT, DELETE | configured code hosts (GitHub/Gitea) and which one publishes Cody's updates (admin writes) |
| `/api/forge/<id>/test` | POST | "Test connection": ask the host who the saved token belongs to |
| `/api/local-model-profile` | GET, PUT | manual prompt-profile override for local models |
| `/api/local-routing` | GET, PUT | Local-only routing state |
| `/api/machines/memory` | GET | memory events and job placement shown under each machine |
| `/api/model-plan` | GET, POST, PUT, DELETE | the model-roles planner (omp only) |
| `/api/model-presets` | GET, POST | per-conversation role presets (omp only) |
| `/api/model-presets/<id>` | PUT, DELETE | edit / delete one preset |
| `/api/model-presets/research` | GET, POST | list / start a web-researched preset run |
| `/api/model-presets/research/<runId>` | GET, DELETE | one run's state / cancel |
| `/api/models-config/catalog` | GET | `?q=` search the models.dev catalog |
| `/api/models-config/discover` | POST | `{baseUrl}` probe an OpenAI-compatible endpoint's model list |
| `/api/models-config/test` | POST | check that a configured model resolves in the registry |
| `/api/omp-agents` | GET, PUT | helper agents and their model overrides (omp only) |
| `/api/openrouter/account` | GET | OpenRouter balance and spend (`?refresh=1`) |
| `/api/openrouter/keys` | GET, PATCH | OpenRouter keys and spend caps |
| `/api/openrouter/providers` | GET | provider slugs for routing autocomplete |
| `/api/plan-keeper/config` | GET, PUT | whether the live plan keeper runs |
| `/api/plugins/marketplace` | GET, POST | browse marketplaces (pure Node) / mutate through omp |
| `/api/refusal/config` | GET, PUT | refusal-guard policy (omp extension reads it) |
| `/api/routing` | GET, PUT | usage-aware routing memory: auto-bind on/off, blackouts, bound roles |
| `/api/services` | GET, POST | background processes agents left running (admin) |
| `/api/sessions/<id>/local-routing` | GET, PUT | Local-only routing for one chat |
| `/api/sessions/<id>/preset` | GET, PUT | the model preset applied to one chat |
| `/api/sessions/<id>/subagents/<subagentId>/media` | GET | one image from a helper transcript (`?offset=&entryId=&index=`) |
| `/api/sidebar-chats` | GET | the small sidebar chats of the workspace |
| `/api/sidebar-chats/<id>` | DELETE | delete one sidebar chat |
| `/api/skills/check` | POST | is an installed skill still the newest |
| `/api/skills/install` | POST | install a skill |
| `/api/skills/store` | GET, POST | search / browse the skill store, install from it |
| `/api/skills/update` | POST | update a skill |
| `/api/terminals/<id>/continue` | POST | `{cols?, rows?}` resume an exited terminal |
| `/api/todo` | GET, POST | the project To-do document (`?cwd=` absolute path, 16 KiB body limit) |
| `/api/trash` | GET, POST | the delete guard's trash (docs/agents/safety.md), admin: GET lists entries; POST `{id, mode:"in-place"\|"alongside"}` restores one, never overwriting (409 when the old path exists) |
| `/api/usage` | GET | plan-quota windows per signed-in provider account |
| `/api/usage/reset-credits` | GET, POST | saved reset credits / spend one |
| `/api/usage/unblock` | POST | `{provider, accountId}` "Retry now" for an account omp blocked |
| `/api/skills` | GET, PATCH | list the skills the active engine sees; PATCH `{filePath, disableModelInvocation, cwd?}` enables or disables one (a `SKILL.md` under an allowed root) |

### Internal routes (`/api/internal/*`)

`display`, `sessions`, `devices`, `scheduled`, `messaging`, `model-switch`, `workers`, `extras` and `server-tools` exist only for Cody's own bundled MCP bridges (`bin/cody-display-mcp.js`, `bin/cody-extras-mcp.js`), which give Antigravity, Claude Code and Codex the same tools an omp chat has. **Never call them yourself and do not build on them.**

Auth model: `proxy.ts` lists them as public (no cookie, no login), so the credential is a **per-session capability token**: `Authorization: Bearer <token>`, an HMAC-signed `{sessionId, expiry, nonce}` valid for 6 hours, signed with `CODY_INTERNAL_DISPLAY_SECRET`, a secret the server generates at boot (`lib/display/capability.ts`). The token names exactly one chat; a body that names another session is `403`. No token or a bad one is `401`. The caller is the chat's owner (an ACP engine's tool call has no browser request behind it): a chat with no recorded owner on an instance that has accounts sees only other unowned chats. `workers` answers NDJSON (progress lines, then the result). `server-tools` carries `preview_screenshot`, `read_app_logs`, `forge`, `open_url`, `notify`, `open_file`; `extras` carries `load_tools` and `skill`; `devices` carries hardware tool calls (still gated by the per-device trust card).

| Route | Method | Tool it serves |
| --- | --- | --- |
| `/api/internal/display` | POST | publish a preview / display request; `shared: true` also starts the shared browser and returns `{requestId, url, endpoint, text}` (the DevTools endpoint and the words the agent reads). A scratch-folder capability (an omp engine's `shared_browser` extension, helpers included) names the live chat through `findRpcSessionByScratch` (404 `Session not found` when there is none); a session capability (the ACP bridge) names it directly |
| `/api/internal/sessions` | POST | cross-chat awareness tools (find, read and list chats) |
| `/api/internal/devices` | POST | hardware tools (payloads travel as base64, size-capped) |
| `/api/internal/scheduled` | POST | scheduled-message tools |
| `/api/internal/messaging` | POST | `send_to_chat`, `message_status` |
| `/api/internal/model-switch` | POST | `switch_model` |
| `/api/internal/workers` | POST | `run_on_worker` (NDJSON answer) |
| `/api/internal/approvals` | POST | the one-tap question of a chat (force-push): `Authorization: Bearer $CODY_APPROVAL_TOKEN` (a scratch-folder capability that only this route accepts; the chat comes from it, never the body), body `{kind:"force_push", title, detail}`. Optional `words` (what the person typed in this chat to allow it), `project` (`host/owner/name`) and `own` (it is the chat's own project): when that message counts (docs/agents/safety.md "Words already typed") the answer is `200 {approved:true, by:"own_words"}` at once, without a card; when it does not, the card says so and a refusal carries `why`. Otherwise a long-poll of up to 10 minutes that answers once: `200 {approved:true}` after the person taps Allow once, else `200 {approved:false, reason}` with `denied`, `timeout`, `client_gone` (the caller hung up), `too_many` (5 cards already open in that chat) or `no_chat` (its engine is not running). `401` a missing, forged or expired token, `403` a valid token of another kind, `400` a bad body. The card shows in the chat whether or not a page is open |
| `/api/internal/extras` | POST | `load_tools`, `skill` |
| `/api/internal/server-tools` | POST | `preview_screenshot`, `read_app_logs`, `forge`, `open_url`, `notify`, `open_file` |

## Not covered here

These exist and are reachable, but are **not** part of the contract this document offers: `/api/plugins`, `/api/mcp`, `/api/omp-settings` (omp's hand-built config.yml editor), `/api/omp-update`, `/api/omp-version`, `/api/checkpoints`, `/api/worktrees`, `/api/projects`, `/api/default-cwd`, `/api/home`, `/api/file-index`, `/api/local-ai`, `/api/app-update`, `/api/preview/screenshot`.

Most are thin passthroughs to engine configuration whose shapes are the engine's, or workspace-picker helpers that only make sense to the web client. If you need one of them, read the route and expect it to move.
