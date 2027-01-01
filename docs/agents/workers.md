# Workers: heavy jobs on other machines (`lib/workers/`)

← Back to [AGENTS.md](../../AGENTS.md) · Full text of the section AGENTS.md summarizes.

Sections in this file:
- Workers: heavy jobs on other machines (`lib/workers/`, `lib/machines/`)
- The workers page and machines on call (`lib/workers/page-*.ts`)

### Workers: heavy jobs on other machines (`lib/workers/`, `lib/machines/`)

An ssh machine in Settings › System › Machines can be switched on as a WORKER. The agent tool `run_on_worker`
`{command, cwd?, include?, results?, arch?, tools?, timeoutSeconds?, fallbackLocal?}` then sends one heavy command
there: copy the project in, run it niced, stream the output, copy `results` back, delete the copy. Everything else
(quick commands, edits, git, anything that needs this server's services, ports or secrets) stays local; the tool
description says so, and the operator's user `RULES.md` carries one line for every session and subagent.

- **The worker contract.** An ssh destination whose login runs POSIX `sh`, with `tar`, a work
  root `/srv/cody-work` on its own disk that the ssh user can write, and `/etc/cody-worker.json`:
  `{"name","arch":"x86_64|aarch64","cpus","memMB","slots","tools":[...],"mapPaths":["/data"],"limits":{"onlyWhenIdle":bool}}`
  (`amd64`/`arm64` are read as `x86_64`/`aarch64`; `slots` defaults to 1, `tools` to none). `checkWorkerFacts`
  (`lib/machines/types.ts`) is the ONE gate for the file and for what is saved: names are lower case words, `cpus`
  1–4096, `memMB`, `slots` 1–64, at most 64 tools. Nothing else a worker says is used.
  `mapPaths` (at most 8 absolute anchors such as `/data`, each passing `isMapAnchor`: never `/usr`, `/etc`, `/tmp`, `/var`…) names where the
  worker can show a project at the SAME absolute path as on the server (see "Same paths"); an old file without it reads as none.
- **Settings.** `cody-machines.json` gets `worker: true` and `workerFacts` per ssh machine (`store.ts`). The facts are
  kept only while the machine keeps the address they were read from (`saveWorkerFacts` refuses a stale write, and
  writes only when the facts changed, so the minute check does not rewrite the file). `PUT /api/machines` takes ONE
  named change (`add`, `change {id, …}` or `remove: id`) applied to the list on disk, never a whole list (a page
  loaded before an entry existed once dropped it by saving); a whole `machines` list is refused as out of date. `GET /api/machines` shows `worker`, `workerFacts` and
  `workerChecks` only to someone who may edit; the live stream carries `worker: {jobs, ready}` for workers and no address.
- **Checking a worker** (`health.ts`, `facts.ts`). ONE short ssh command (`buildWorkerCheckCommand`, `sh -c '…'`
  with no quote, backslash or `!`, like the meter loop) prints the facts file, whether `/srv/cody-work` is a writable
  directory, how many `j-*` job directories have a live process (it also deletes the ones untouched for 2 hours with no
  live process: what a crashed Cody left), the work disk's free space (`df`) and two meter frames in the exact shape `ssh.ts` prints, so placement has a
  CPU/memory reading even with nobody watching. Problems are CODES (`not_a_worker`, `bad_facts`, `no_work_root`, or
  an ssh reason), worded in the browser (`machines.worker.problem.*`). `POST /api/machines/worker-check {id}` (admin)
  backs the "Check worker" button (at most 2 checks at once, `429 worker_check_busy`); `startWorkerMonitor` checks every
  worker each 60 s while at least one `GET /api/machines/stream` is open (the last viewer leaving stops it).
- **Housekeeping on the worker** (the same check script): crashed `j-*` jobs. Jobs that ran docker with bind
  mounts leave root-owned files the ssh user cannot delete: where the worker has docker, `wipe` (`WIPE_FUNCTION` in
  `remote.ts`, also used by a job's own cleanup) empties them with a throwaway container from an image already there.
- **Tidying a worker's disk** (`tidy.ts`). After a good check of a worker (monitor, "Check" button, the scheduler's look
  before a job) `tidyWorkerWhenDue` runs one low-priority script there: every 6 h, every 30 min while space is short, every
  10 min while it is nearly gone or something of a chat at work had to stay (`@LATER`). "Short" = 70% used and under 80 GB free (two of the biggest builds); it goes on to 60%; "nearly
  gone" = 85%. In order: (1) a chat's scratch ENTRY BY ENTRY (a busy chat never leaves its folder alone; one had 51 GB of
  build folders less than a day old): unchanged for 24 h, 3 h in a chat over 10 GB, 1 h when short. While that chat has a
  process there (its scratch path in `/proc/*/environ`) an entry goes only when it is unchanged for 3 h (longer than any job
  lasts) and no such process has it open, runs from it or names it. Sparing the whole chat instead kept 11 GB on Proxmox on
  28 December: it sent a job every few minutes, and the downloads went in its place; (2) `~/.cache` folders jobs made in a
  mirrored home, and what they wrote at a chat's own data scratch path in the mirror: 14 days, 3 days when short; (3) `keep/*`: 14 days, 12 h when short, when nearly gone 3 h, or 1 h if nothing runs; (4) package downloads (`DOWNLOADS`,
  each removed whole): 14 days, or when nearly gone; (5) docker build data over 5 GB. 2 and 4 wait for a moment without a job;
  a busy worker has none (Proxmox crept to 2.8 GB free that way on 2026-12-29), so when space is nearly gone they take what is
  unchanged for 3 days and neither open in, run from nor named by any process there (`spare`).
  "Unchanged" is the change time (`find -cmin`) of everything inside. In 1 and 2 a folder in use as a whole is searched for build
  folders with a `CACHEDIR.TAG` (Cargo, uv and `ios-check` write one; three levels down), each judged by itself; a tagged
  virtualenv stays, as one in daily use never changes. Everything is renamed into `<work root>/.gone` before it is deleted, so
  a job starting just then finds a whole folder or none; the next run deletes what an interrupted one left there. **Never touched:** tools. `<work root>/.mirrored` lists the
  mirrored `~/.cache` folders (the mirror script writes it from `CACHES`); no list = rule 2 does nothing, so a tool put into a
  worker's `~/.cache` by hand must be added to `CACHES`. A home on another filesystem is the server's own (a worker beside Cody)
  and is never looked at.
- **System disk.** Where `/` is another disk than the work root's, the check reads that one too (`systemFreeMB`). Docker 29
  keeps images and containers in containerd's folder on `/`, whatever its own data folder is, so that disk can fill up while
  the work disk has room, and then nothing starts. Below `MIN_FREE_SYSTEM_MB` (1 GB; 2 GB for a job that lists `docker` in
  `tools`) the worker takes no new job; below `SYSTEM_PRUNE_KB` (4 GB) the check clears docker's leftovers in the background:
  containers made over 24 h ago that are stopped, build cache unused for an hour, untagged images. Tagged images stay.
- **Disk.** A worker with less than `MIN_FREE_DISK_MB` (3 GB) plus the job's copy free takes no new job: `busy` while a
  job runs there (its space comes back), else `soon`, because the check that found it has started the tidying. The scheduler re-reads the disk
  by probe at most once a minute (live meters do not carry it). Settings shows the free space on the machine's row
  (a warning when low), and `workerDiskLow` is pushed when the disk stays that full for 45 min (`DISK_LOW_PATIENCE_MS`: it clears itself once
  jobs end), once until the worker has twice the floor free again. `tidy.ts` pushes
  it earlier for a disk over 160 GB that is still short after three tidyings in a row (over an hour): then something Cody may
  not clear fills it (on the gaming PC a second iOS version in the simulator, 34 GB, 2026-12-28). A small disk is no news:
  Proxmox's 80 GB are full of what jobs keep warm most of the time. The forge's builders on the PC and Proxmox write to those machines too and guard themselves
  (`scripts/runner-room.sh` in the forge repository).
- **Placement** (`placement.ts`, pure). Eligible = known healthy worker of the requested `arch` with every requested
  tool, enough disk (above) and a free slot (`running < slots`, or room beyond them, below), at least 512 MB available, and, when `onlyWhenIdle`, CPU at or under 25%.
  Best = not short of memory, then room for the memory the job will need, then where it is expected to END first, then
  most free cores (idle cores minus a slot's share for each job Cody started in the last 15 s), then fewest
  running jobs, then most free memory, then name. `busy` (would fit once something ends: queue) and `none` (nobody ever
  could: wrong arch, missing tools, down) are different answers. A worker on Cody's own machine (its probe's boot id is
  Cody's: `sameHost`) counts `SAME_HOST_CORES` (2) fewer free cores, so a separate machine wins a near tie: its jobs
  would slow Cody's own chats.
- **Where a job ends first** (`expectedMs` in `placement.ts`, `forecastMs` in `lib/machines/memory.ts`). Expected time =
  how long such a job runs on that machine × how few cores are free there (a job wants 6, `WANT_CORES`; at most 6 times as
  long). The run time comes from the ledger: the same command in the project, else the same KIND of work in the project
  (`jobKind`: "Rust tests", "ios-check", a script by its own file name, plus the tools asked for), else that kind anywhere; agents rarely write a command
  twice. The middle of those runs counts, WHEREVER they were; each is converted to the machine in question by how fast the
  two are (`timesAsLong`) and by whether the project was built there within a week (a cold build counts `COLD_BUILD`, 1.8
  times as long). Nothing known: 90 s everywhere, so free cores decide. The result's Timing line says what was expected
  there and on the next best machine.
  - *All machines are judged by the same runs.* Until 0.113.0 each was judged by its own few. Runs of one kind differ by 2.2
    times typically (caches, broken commands that end in `| tail` and exit 0), so the choice was close to chance: a broken run of
    5.6 s made Cody expect 5 s on this server and 16 min on the PC for a training that then took 38 min here (2026-12-28).
    Replayed on 922 jobs of three days, the PC was called the slower machine in 28% of them before and in 7% after. A cleverer
    forecast (similar commands, other percentiles) did not get below that 2.2, so do not try that again; keep the noise out of the CHOICE.
  - *Speed is learned from real work*: everything in the ledger that ran on both machines (the middle of the ratios, those
    beyond 20 times left out, 6 times at most). The fixed small task of the worker check (once a week, `<work root>/.speed`) weighs
    as much as 6 of them (`SPEED_PRIOR`). Alone it called the PC 1.2 times as fast as the others; real work says 3.3.
- **More jobs than slots** (`hasRoomForMore`). `slots` is what a machine takes whatever it does. Up to twice as many
  (`ROOMY_SLOTS`) go there while 6 cores are idle now, its last minute was not a full one and the job's memory is free beside
  what the running ones will still take. "Full" is the kernel's word (`/proc/pressure`, read by the probe): work waited for a
  core, or everything for the disks, 15% of the minute or more (`FULL_CPU_WAIT`, `FULL_IO_WAIT`, set from a day of Proxmox's
  own readings). Not the load average, which only stands in for a kernel that does not say: it counts every process that waits a moment for
  a disk, and in 37 of 56 minutes with jobs waiting it kept Proxmox closed with 6 to 12 cores idle (2026-12-31). Emulator tests use half a core each: four of them kept a machine at 12% while others waited
  10 min for it (2026-12-30). Never on this server's own machine.
- **Who pays when a worker's memory is gone.** The job that holds more than was booked for it (`needMB`, 1 GB when unknown):
  its script raises its processes from `oom_score_adj` 500 to 1000 (`OOM_JOB`, `OOM_OVERRUN` in `remote.ts`), and the kernel takes
  those first. With one score for all it took the biggest process: a batch of emulators that filled 16 GB took another chat's
  `npm ci` with it (2026-12-31 03:15). A job stopped within its booking is run again on any other machine, not only on a bigger one.
- **Promised memory** (`spareMemoryMB`). Every job Cody has on a worker counts with what it will need at its peak (1 GB when
  unknown), not with what it holds now: two 6 GB builds asked for in one moment never share a 10 GB machine. A job that
  fits nowhere for now, but would once something ends, waits: 4 min for full room, then until that much is free at the
  moment, 25 min at most (`TIGHT_WAIT_MS`, `TIGHT_MAX_WAIT_MS`). One bigger than every machine starts at once where the most is left.
- **Memory** (`lib/machines/memory.ts` pure, `memory-store.ts` ledger `cody-worker-memory.json` in the agent dir,
  `memory-watch.ts`). Costs no model tokens and nothing while all is well. Each job's peak memory comes back in its exit
  marker: what its processes hold for themselves or share on purpose (`RssAnon` + `RssShmem`), in every session it started. Summing
  `VmRSS` counted the program files they share once per process: an iPhone app's tests came to 9.3 GB where the kernel counted 4, and
  Cody kept other jobs waiting for room that was there (a ledger of `version` 1 is read at 0.6 of its figures); a command's need (project + command shape) is the biggest of its last 3 runs in 14 days × 1.2; with fewer than 3 the most that kind of work took in the project counts too, and work new to the project is judged by nearly the most (90th percentile) it took anywhere (the same build is small or big by what is cached: two full ones judged by quick ones choked Proxmox for 18 min on 2026-12-27); a job the kernel stopped beside another one counts with what it held itself, not the whole machine, and placement
  puts the workers where it fits first, after the ones short of memory have been put behind the calm ones. A worker whose kernel killed a job for lack of memory goes behind the others for
  5 min, one short of it (PSI `some avg10` ≥ 10%) for 2 min. A job killed for memory gets its one rerun only on a machine
  with MORE memory (`minCapMB`); with none, it fails and says so. Memory never refuses a job by itself: it only reorders.
  This server's own control group is watched too, next item. `GET /api/machines/memory` (any
  signed-in person, like the meters) feeds the Machines panel: jobs per machine in the last 24 h and the week's events.
- **Cody's own memory: the guard** (`lib/machines/memory-watch.ts`, `memory-relief.ts`, `memory-chats.ts`). All chats,
  engines and commands share one control group. At `memory.high` the kernel puts every one of them to sleep, the server
  included, so THAT is the limit (`readLocalMemory`: the lower of `memory.max`, `memory.high` and the machine). Before,
  the alarm stood at 90% of `memory.max` (21.6 of 24 GB) behind a brake at 21 GB and could never sound: twenty
  emulators of one test froze Cody for three minutes (2026-12-27). It looks every 5 s, every second from 70%.
  From 80% (once until back under 70%): a line in the memory events, the `memoryHigh` push, and a steer to each WORKING
  chat whose commands hold 512 MB or more here together, naming the biggest four. From 92% on two looks in a row, or 96%
  at once: the biggest command of 256 MB or more is ended (SIGTERM, 3 s later SIGKILL), one per 5 s, and its chat and the
  person are told. `CODY_MEMORY_GUARD=0` turns off
  the chat notes and the ending. A command = the first process below an engine that carries the chat's `CODY_SCRATCH`
  and is no engine itself (Cody's tools folder, or an engine's name), with all it started; also what such a command left
  behind under init, and a job `run_on_worker` runs here (`CODY_LOCAL_JOB`). The server's direct children, engines,
  their workers, browsers and a person's terminals are never candidates; MCP and language servers an engine started are.
  Two things omp starts carry no `CODY_SCRATCH`, only `TMPDIR`, which is the same folder: eval's Python kernel (a command
  by itself, so what a cell started ends without the chat's variables) and an open analysis database (eval's `dsm`:
  Ghidra, IDA), which hangs under omp's shared daemon and holds 1 to 2 GB, 785 MB for a 35 KB program, until every handle
  to it is closed. Four forgotten ones took 6 GB and froze Cody (2026-12-28), and no guard could see them. Ending one is
  safe: omp saves ten seconds after an edit, and the chat reads "closed, reopen it" at the next use (tried on the real one).
  Nothing on this path may load a module late: loading the session manager while memory was gone added 20 s of silence
  in the proof. Measured with a real `memory.high` of 3 GB on the Proxmox worker (12 programs filling it): 97 to 114 s
  without an answer before, 0.2 s after; up to 14 s when they take 3 GB within 2 s.
- **Programs that hog this server** (`lib/machines/cpu-watch.ts`). The gate and the nudge know builds and test suites; an emulator, a
  training or a renderer in an agent's own shell they do not. Every 30 s three kernel files say how much of the time something of Cody's
  waited for a core (`cpu.pressure`: what the chats feel, unlike a busy processor). From 20% of the last minute the processes are read
  too (9 ms), and a chat whose commands took a fifth of the cores (two at least) on average over 6 looks reads once in 30 min that it
  should use `run_on_worker` or run fewer (`moveNote`). A job Cody itself put here (`placed`) does not count. 30% of five minutes for
  ten minutes: one `serverBusy` push, at most every two hours, that says which chat uses how many cores and how much everything outside
  Cody takes. It only reads and ends nothing. **Others are named by program (`programName`), never by command line**, which can hold a
  password; that holds for the memory guard's push as well. What runs outside Cody is one figure: naming it would need Docker access.
  A process that ends moves its whole time to its parent's account (`usageSince` takes off what was counted already).
- **Queue and fallback** (`scheduler.ts`). One dispatcher per server; a freed slot goes to the oldest job that can use it,
  except that chats take turns (`turns`: fewest jobs running or ahead, then served longest ago; after 5 min only age counts). 16 jobs wait at most, 30 min each. It re-looks every 5 s while anything waits. Knowledge
  of a worker, newest wins: live meter (6 s fresh), ssh probe (cached 15 s, a failure 30 s, dropped when a job ends
  there), Cody's own job count. `local: true` in the request (the agent allowed `fallbackLocal` and this server has the
  arch and tools — `localFits`) means "busy" answers "run here" at once, unless this server's own machine is at 50% CPU or more (then it waits up to 5 min for a worker, `HOST_BUSY_WAIT_MS`); `none` with nothing local fitting is refused
  with every machine's reason in plain words. `soon` (the only machines that could take it missed their last check, or their disk is being
  cleared) is waited for up to `AWAY_WAIT_MS` (10 min), looking every 30 s: 60 jobs of one week were refused for that at once, though `fallbackLocal: false` promises a wait. `fallbackLocal: false` waits in the queue instead. While this server is short
  of memory (85% of its limit), a job that may run here waits up to `LOCAL_WAIT_MS` (60 s) for a worker, then runs here anyway.
  **Local budget** (`LOCAL_JOBS_MAX`, `LOCAL_PRESSURE_WAIT_MS`; pressure from `lib/machines/psi.ts`, injected as `deps.pressure`):
  at most 2 jobs run on this server at once (a local grant is a lease: `release()` on the `local` `Acquired`, called by
  `runHereLeased` in `run.ts` when the job ends, however it ends). While the kernel reports pressure (memory waits, disk waits, memory
  above 85% of the limit, see "Pressure" below) a job waits up to 5 min for a worker or for calm, then runs here, and only ONE local
  job runs at a time until it eases. Why it waits is added to the job's progress text. A queue-full local job is refused while held.
- **This server's own extra tools.** A tool off PATH is named in `CODY_TOOLS_EXTRA` (`name=/absolute/path` pairs, the server's twin of a worker's
  `CODY_WORKER_TOOLS_EXTRA`); `localFits` counts it while the file exists, so a job that asks for it by name can fall back to here.
  A command that runs such a file counts as a whole build (`wholeKind` in `commands.ts`), like cargo or `swift build`: on a
  loaded server it is sent to a worker that has the tool. 695 iPhone builds ran here in a few days, 98 on workers, up to
  4 GB each, because Cody did not know them (2026-12-28).
- **Copy in** (`files.ts`, `tarball.ts`, `transfer.ts`). The project is the git repository around `cwd` (the whole
  repository, so `../shared` and the top lockfile are there), else `cwd`. Default file list is
  `git ls-files -co --exclude-standard` (submodules up to 3 deep): `node_modules` and ignored files are NOT copied, so the
  command installs its own dependencies. `include` globs (relative to `cwd`, at most 64) replace the default list; `.git`
  and `node_modules` are skipped by a glob unless a pattern names them. Over 100,000 files or 2 GiB is refused with a
  hint to narrow `include` (1 GiB until 0.115.3: a project of 850 MB was refused seven times in an hour as it grew). The system `tar -c --null --no-recursion -T -` writes the archive; the far side runs
  `umask 077 && mkdir -p <job>/<cwd> && tar -xof - -C <job>`. No data for 90 s = a stuck connection.
  `cwd` may sit outside the chat's workspace when it is inside another git repository (not one that contains the home directory), so a helper that works in
  a sibling checkout is not refused.
- **Sibling repositories** (`findOutsideDirs` in `files.ts`). Cargo path dependencies that leave the repository
  (`../../LumaShow/crate`, and what those use in turn: at most 256 crates, 512 manifests) are copied too, to the SAME path
  for the job. Each sibling git repository goes whole (its `git ls-files -co --exclude-standard`, without `target` and other
  build output; outside git the workspace or the lone crate), because a build script may read its assets (lumaglass's
  `lumashow-ui/build.rs` reads `palettes.json`). One that would take the copy past the limits, the project's own files
  counted, sends only what the build needs at the least: its crates' files and the workspace's top `Cargo.toml`. The result
  says "Also copied <dir>, N files (S), which the project builds from…". Nothing that holds the project or the home
  directory is ever copied this way.
- **Run** (`remote.ts`, `execute.ts`). `buildExecCommand` is a fixed script around values Cody made (job directory,
  token) or `shQuote`d (the agent's command, at most 24 KiB): it starts the command from the copy of `cwd`, niced
  (`nice -n 19`) and in its own process group (`setsid`) when those programs exist, between `@@cody-<token>-started` and `@@cody-<token>-exit:<code>`; the token is random, so nothing the job prints can pass for them.
  The exit marker is the ONLY proof the command ended and with which status. No start marker within 60 s = it
  never ran. The time limit (default 1800 s, at most 7200 s) counts from the start marker; at the limit or on cancel
  ssh's stdin is closed. When the agent set no limit and such a job is expected to take longer, the
  limit is 1.5 times that (`limitFor` in `run.ts`): the usual 30 minutes ended a build that Cody itself had expected to take an
  hour there. A limit the agent chose stays, as its guard against hanging (two jobs in three have one). A machine is NOT passed
  over because its estimate is above the limit: of 43 such jobs 41 ended in time. Cody never writes to it and never uses `-n`: that open pipe is the dead-man's switch, so when
  Cody dies, however it dies, the kernel closes the pipe and the far wrapper stops the job's process group
  (TERM, KILL 5 s later); whatever the command left running in its group is stopped when it ends. `.pid` and `.done` marker files sit in the job directory root.
- **A job that hangs is asked about** (`overdue.ts`, pure; `watch` in `run.ts`). The agent waits for the call and sees nothing:
  a helper sat for two hours in front of a test that is usually done in ten minutes and had not printed a line (2026-12-28).
  Usual = `usualRun` (`lib/machines/memory.ts`): the typical and the longest run like it. Overdue = 15 min at least, 3 times the
  typical run and 1.5 times the longest, AND no output for 10 min (one that still prints: at twice that time; one nothing is
  known about: 15 min of silence). Then ONE question: how long, what is usual, the last line, whether it uses processor time and which program it is (`activity.ts`,
  one ssh look at `/proc` by `CODY_JOB_DIR`), where the log is, how to end it. Again when it has run twice as long. Cody ends
  nothing: replayed on 2,700 real jobs, time alone would have been wrong three times out of four, and silence alone says
  nothing because most builds end in `| tail`. Paused machines are not asked about.
  - Who hears it: the agent that started the job, helper or main. The call gives way with the question as its answer and the job
    goes on in the background (`say` in `lib/omp/step-aside.ts`); if it is there already, a `cody-worker-job` message (`aside`)
    reaches the agent even in `wait`. From the second question on the chat's main agent hears of a helper's job as well
    (`tellMainAgent` in `chat-notes.ts`; never wakes a chat at rest). An engine with `wait_for_worker_job` gets it as the answer
    of its waiting call. Claude Code and Codex cannot be reached during a call; there only the status line says it.
  - What the person sees, from 1.5 times the typical run (5 min at least): the status line "(usually 10 min, no output for 40
    min)", and at a helper's row and window the same (`cody_late_jobs` frame, whole list per chat, sent on change and to a page
    that attaches; `components/LateJobLine.tsx`), because omp streams no tool output of a helper.
- **The live log.** The whole output grows in `<chat scratch>/workers/<job id>.log` from the first line. The path is told as soon
  as a job goes to the background and with every question, not only in the result.
- **Nothing outlives its job.** A program that starts its own session (a test's browser, a daemon) escapes the process
  group: 120 such browsers once kept 4 cores of a worker busy for five days. When a job ends, `reap` (`remote.ts`) ends
  every process that is its own by one of three marks (`MINE_FUNCTION`): its directory in the process's `mountinfo` (a mapped
  job's own mount namespace, which no process can drop), `CODY_JOB_DIR=<job directory>` in its environment, or the job's
  session. The environment alone is not enough: Chromium writes over it, and 126 processes of finished tests held 7 of
  Proxmox's 10 GB for two days (2026-12-29 to 31), which killed 22 jobs there. The minute check (`facts.ts`) ends what is
  left of a job whose directory is gone: the kernel marks that mount `//deleted`. A mapped job's `/tmp` is
  its chat's scratch on the work disk, so what it writes there is cleared with the scratch and never fills the system disk.
- **`TMPDIR` is the job's own** (`<job>-ext/.t`) and goes with the job. Its path stays short on purpose: Chromium puts a
  socket two folders below it, a socket's path ends at 107 characters, and five too many kept every nested browser test from
  starting (0.109.1). Tests rarely delete what they make there (1,900 folders
  of one chat in a day). `/tmp/<name>` and `CODY_SCRATCH` stay for the chat, because agents keep warm build folders under
  names of their own there. `TMPDIR` is the real path, not `/tmp`: docker resolves mounted paths outside the namespace.
- **Clearing a worker by hand** (`disks.ts`, `GET`/`POST /api/machines/storage`, Settings › Storage › Machines). The same
  clean-up as the minute check, on request, for everything nothing used in the last hour (12 hours while any job runs there:
  a long job does not touch its build folder again): dead job directories (a `<job>-ext` counts as its job), kept build folders, chat scratch, day-old
  entries of `/tmp`, and docker's day-old stopped containers and build cache where the worker has docker. Never the toolchain mirror, the worker's own
  caches or anything it does not know by name.
- **Same paths** (`mapPaths`, `remote.ts` `JOB_WRAPPER`). A worker whose facts list an anchor (say `/data`) and whose
  `<work root>/root<anchor>` holds a mirror of the server's toolchains and caches runs a project that lives under that anchor
  at the SAME absolute path: the wrapper starts the command in a private user+mount namespace (`unshare --user --map-root-user --mount`,
  no root needed), bind-mounts the overlay over the EMPTY real `<anchor>` and the job's copy over the project's path, so absolute
  paths in configs, `$HOME`-relative venvs and `.cargo/config.toml` resolve unchanged. It sources `<work root>/env.sh` (HOME and PATH of
  the mirror; the worker's own node/bun/python 3.11 come first) and gives the job `CODY_SCRATCH`/`CODY_DATA_SCRATCH` under
  `<work root>/scratch/<chat scratch name>`, which persists for the chat, and a `TMPDIR` of its own. The topmost Cargo workspace's `target` directory is a keep-mount
  (`<work root>/keep/<hash of the project path>/…`), so the next build is incremental. Anything that does not hold (no namespaces, the
  anchor or the project path not empty, no overlay, a project outside every anchor or with an odd path) prints a
  `[cody] not run at <path> (<why>)` line and the command runs in the plain job directory instead; the result then also says so in its
  notes (with the reason), because paths under the anchor will not resolve. A path that holds files is never shadowed; one that holds
  only empty directories counts as empty (a job that ran docker with bind mounts leaves such directories at the real `/data/...`,
  as the Docker daemon works outside the job's namespace), and nothing is deleted. `env.sh` also points `npm_config_nodedir` at the
  headers beside the node on PATH (`<prefix>/include/node`): the namespace maps only root, so node-gyp cannot unpack the headers it
  downloads (`fchown EINVAL`) and a plain `npm ci` (node-pty) would fail. A worker's own node 22 needs its copy of the headers at
  `<mirror>/home/.local/share/cody-worker/include/node`. Inside the namespace root's passwd home (`/root`, unwritable there)
  is bind-replaced by `$HOME`: Java and Gradle take `user.home` from passwd, not `$HOME`, and failed on `.gradle`/`.android`.
- **Toolchain paths** (`commands.ts` `toolPaths`). Paths a command names as a toolchain (`*_HOME`, `*_ROOT`, SDK, `PATH`,
  a program from a `bin` directory, a sourced file) that exist on this server and are not copied with the project are
  required: the wrapper ends before the command (`@@cody-<token>-missing:`, exit 97) when the worker lacks one, and the
  next worker (or this server) is asked, so a half-mirrored worker never fails a build for a missing SDK.
- **Results back** (`tarball.ts` `TarExtractor`). `results` (at most 64 paths, relative to `cwd`) are validated BEFORE the
  job (`checkResultPaths`: no absolute path, no `..`, not `.`, not `.git`, must stay inside the workspace). What comes back is
  produced by another machine and is NOT trusted: Cody's own reader restores regular files and directories only, under
  those paths, never through a link that leaves the project (200,000 files / 4 GiB at most); links and special files are
  skipped and counted. They are copied also when the command fails (so a log or a report comes back) but NOT after a
  timeout or a lost run. Existing files are overwritten, nothing is deleted. One retry when the copy back fails.
- **Drops and reruns** (`run.ts`). A worker that fails BEFORE the command started (unreachable, the copy failed, including one that
  vanishes while the project is being sent: tar here then fails writing to ssh, `onlyDestinationWriteErrors` in `transfer.ts`, while ssh exits non-zero)
  is excluded and the next one is asked for (or this server, per `fallbackLocal`); it never ran, so it costs none of the one re-run. A genuine
  packing error on this side (an unreadable file) fails the job with its reason: no other worker would do better. Files that went away between
  listing and packing (a test tidied up, a branch was merged; 50 jobs of one week failed over them) do not: the list is made
  and copied again, and from the third time on the job runs without them and says so. One that goes away AFTER the start (connection lost, container stopped, no exit
  marker) loses that run: Cody says so ("that run was lost and no result files were copied"), keeps the lost run's output file,
  and runs the command again from the start elsewhere (or here). A second loss is a failure, never a third run. When nobody else can take the job, the machine that dropped out is asked once
  more (`away` in `run.ts`, in a job directory of its own): the only one with docker is mostly back within a minute. The
  job directory is always deleted (a failed delete is reported with its path).
- **What the agent gets.** Progress while it runs (`progress.ts`: first non-empty line = status "Copying 1,650 files (20 MB) to <label>…",
  "Running on <label> · 12 s", "Waiting for a worker (2 of 3, 8.0 s): <why>"; then the newest 20 output lines; at most twice
  a second and again every 5 s so a quiet compile still shows time moving). The result starts with `Exit code N:` and where it ran,
  then timing, results, and the last 200 output lines (at most 48 KB); the WHOLE output (terminal colours and cursor codes
  removed, a rewriting progress bar shown as its last state) is in `<chat scratch>/workers/<job id>.log` (cut at 32 MB;
  a rerun writes `-2`), the path is in the result. `isError` is true for any non-zero exit, a timeout, a cancel, a refusal
  and a job that could not be completed (for example result paths that were not produced).
- **Where the tool is offered.** omp chats (not the sidebar, not the smallest local profile): the extension
  `lib/omp/extensions/cody-run-on-worker.ts`, NOT a host tool. omp hands host tools to the main chat only (0 of 2,558 helper sessions ever held
  it, and helpers ran 89% of the heavy commands), while an extension reaches every helper. `lib/workers/access.ts` gives the engine
  `CODY_WORKERS_ENDPOINT`/`_SESSION`/`_TOKEN` (a capability for `scratch:<scratch folder name>`: a session id does not exist when the engine starts);
  the extension posts to `POST /api/internal/workers`, which finds the chat with `findRpcSessionByScratch` and takes `cwd` and scratch from it. It refuses an
  agent with neither `bash` nor `eval` (a read-only scout gets no shell through it), defaults `cwd` to the caller's own directory, shows progress as tool
  updates and hangs up (the job stops) when cancelled. Its `tool_result` handler (the nudge, next bullet) is added lazily (see there); its `before_subagent_spawn` handler (see "Spawn wait") is permanent because that event does not switch off speculative launch.
  The words are `lib/workers/definition.ts`. Claude/Codex (ACP): `bin/cody-display-mcp.js`
  registers it and posts to `POST /api/internal/workers` (capability-token auth, on `proxy.ts`'s `PUBLIC_EXACT`, env
  `CODY_WORKERS_ENDPOINT` from `lib/display/engine-tools.ts`/`capability.ts`). The route answers `application/x-ndjson`:
  `{"type":"progress","text"}`, `{"type":"heartbeat"}` every 15 s, `{"type":"log","path"}` when a run starts, `{"type":"question","text"}`
  for an overdue job, last `{"type":"result","text","isError"}`; the bridge
  has NO fetch timeout for this one tool (a job may run two hours), forwards progress as MCP progress notifications when
  the client asked for them, and aborting the call aborts the fetch, which makes the server stop the job and clean up.
- **Messages while a job runs** (omp chats). The call is wrapped in `stepsAside` (`lib/omp/step-aside.ts`): when a person
  writes, the SAME running job goes on in omp's background jobs, the call returns, the message is read at once, and the
  result follows by itself. The rule for every tool is in `docs/agents/session-runtime.md`, "A tool never holds a message
  back". ACP engines keep their own handling (`wait_for_worker_job`).
- **Which workers exist.** `run_on_worker` with NO `command` answers a short table instead of refusing (`lib/workers/list.ts`, called first thing in `runOnWorker`): label (and the worker's own name), cores + arch, memory, state (online / `busy n/slots` / offline with the reason / not checked yet) and its `tools` from `/etc/cody-worker.json`. It reads only what Cody holds (facts of the last good check, newest check, running-job count): no ssh per call. `command` is therefore not `required` in the definition (nor in the bridge copy); a blank `command: ""` is still refused. No worker switched on answers `NO_WORKERS_TEXT`.
- **The gate** (`commands.ts` `wholeJob`, `cody-run-on-worker.ts`; omp only). The nudge below arrives after the command ran
  and was ignored. So once a turn starts on a struggling server (same test as the nudge) a lazy `tool_call` handler refuses a
  `bash` call that starts a whole build or suite (cargo build/test/check/clippy/nextest, swift build/test, a named tool, gradle build/compile/test/lint
  tasks but not `install*`/`connected*`, `next build`, `npm|pnpm|yarn|bun test|build` and pytest/vitest/jest without a
  file or filter) while a worker is on, and hands back the exact `run_on_worker {command, cwd}` (with `npm ci` first for
  node). Only programs in command position count (not words in quotes, heredocs or `ssh host "…"`). `CODY_RUN_HERE=1`
  in the command runs it here (it needs this machine's services, ports or secrets); below that load everything runs here.
  ACP engines (Claude, Codex, Antigravity) have their own shell that Cody does not gate: the tool description is their rule.
- **The nudge** (`lib/workers/nudge.ts` pure, wired in `cody-run-on-worker.ts`; omp only). Telling agents to use a worker in the prompt was ignored (helpers ran `npm test`, dev servers and headless Chromium for 1-2.5 h at load 45-74 on 16 cores). So when the server is struggling (`/proc/loadavg` 1 min above `availableParallelism()`, or the kernel reports pressure: `lib/machines/psi.ts`, line `Server under pressure (<reason>): run heavy work like this with run_on_worker.`) and a local `bash`/`eval` command matches heavy work (`npm test|run check|build|lint`, vitest, jest, pytest, playwright, `cargo build|test|check|nextest`, `next build`, `tsc`, headless chrome), ONE line goes out as the handler's `additionalContext` (the command and its output are never touched): `Server busy (load N on M cores): run heavy work like this with run_on_worker.` A WHOLE build or test suite (`isWholeBuild`: `cargo build|test|check|nextest|clippy|bench`, gradle, `next build`, `docker build`, `npm|pnpm|yarn|bun [run] test|build` with nothing after it) is nudged on a quiet server too, whenever a worker is on: `A worker is switched on: run builds and whole test suites like this with run_on_worker, not on this server.` At most one per agent per 10 min; none when `run_on_worker` is not active for that agent or the list above says no worker is switched on (that check is one cheap call, 3 s timeout, made only for a heavy command on a busy server; a skipped nudge does not use up the 10 minutes). omp has no way to remove a handler, so "unregister when load drops" is not possible: the handler is added (1) the first time `before_agent_start`/`turn_start` sees the server struggling (read at most every 15 s), or (2) by a `tool_execution_start` observer the first time a whole build starts while `run_on_worker` is active and a worker is on (no worker: not asked again for 1 min). The observer itself does not switch speculative launch off, and a `tool_result` handler added there already sees that very command's result (checked on a real omp). The handler stays for the process and does nothing on a quiet server for other heavy commands. Until then a chat that never struggles and never builds keeps `task.speculativeLaunch`. ACP engines get no nudge.
- **Pressure** (`lib/machines/psi.ts`; `readPressure()`/`currentPressureReason()`; Cody's own cgroup `memory.pressure`/`io.pressure` first, then the cgroup root, then `/proc/pressure/*`, per resource). `Pressure` = memory `some`/`full` avg10, io `full` avg10, and `memoryUsedRatio` (current minus inactive file cache, over the lower of `memory.max`/`memory.high`; 0 when unlimited). Under pressure means memory `some` avg10 ≥ 10, memory `full` ≥ 2, io `full` ≥ 10 or ratio ≥ 0.85 (`PRESSURE_LIMITS`); `pressureReason` says which in plain words. No pressure files (macOS, old kernels) = `null` = never under pressure. Used by: the scheduler's local budget, boot resume (`docs/agents/automation.md`), the nudge and the spawn wait.
- **Spawn wait** (`cody-run-on-worker.ts`, omp only). omp awaits an async `before_subagent_spawn` handler (verified on a real omp 19.8.2: the helper's first model request came 131 ms after the handler returned), but gives an extension handler 30 s: after that it reports an `extension_error` ("handler timed out after 30000ms") and starts the helper anyway. So a new helper waits at most `SPAWN_WAIT_MS` (20 s), polling every 2 s, while the server is under pressure, then starts. A calm server costs nothing. A longer wait is not possible in this hook.
- **State on `globalThis`**: `__codyWorkerScheduler` (`live.ts`: one queue for the server, whichever bundle loaded
  the tool) and `__codyWorkerRegistry` (`lib/machines/jobs.ts`: jobs per machine, the newest check per machine). The
  Machines dropdown reads the job count from the stream (`MachinesPanel.tsx`), the sampler's `notifyMachinesChanged`
  pushes a fresh frame when a count or a health state changes. No `@/` under `lib/workers/` or `lib/machines/`.
- **Seams for tests.** `shell.ts` (`RemoteShell`) is the single place that knows ssh exists. `lib/workers/local-shell.mjs`
  makes THIS machine act as a worker (the real generated scripts and real `tar` run for real; it can also drop the
  connection on cue); `run-ssh.test.mjs` puts a stand-in `ssh` first on PATH to test the real `sshShell`.
- **Do not.** Put `-n` on ssh or hand a job's ssh stdin to anything; build a remote command from anything but constants
  and `shQuote`d values; accept `results: ["."]`; unpack a result with `tar -x` instead of `TarExtractor`; report success
  without the exit marker; make workers the default for ordinary commands; add `@/` imports under `lib/workers/`.
- **Known limits.** `.pid`/`.done` sit in the job directory root and show in `ls -a`. "waited N s for a worker" includes
  the first machine check when the facts are stale. Edits made in the workspace while a job runs are not copied. A worker
  that stops its container (the Proxmox guard does when the Windows VM runs) loses its running jobs: Cody reruns them once.
  Unraid's Docker ignores `--memory-swap` (moby #51480): a container worker there gets swap 0 only through its parent
  control group (docs/unraid.md › Build worker), and Cody's own container can still swap. Docker bind mounts name host paths the
  namespace does not change. A job must write its temporary files to `$TMPDIR`/`${CODY_SCRATCH:?}`/`${CODY_DATA_SCRATCH:?}`, not to `$HOME/tmp` or
  anything else under `/data/home`: on a worker that shows the server's home read-only the write fails (`ENOENT`/`EROFS`), and a test that waits
  on it can hang until the job's timeout (`lib/notifications/end-to-end.test.mjs` does this). `node_modules` is never kept: install inside `command`. A short test run (about 10 s) loses to copy-in plus install.
- **Mirroring a worker.** The overlay is a plain directory on the worker's work disk (`<work root>/root<anchor>`), filled with
  `scripts/sync-worker-mirror.sh` (rsync of an explicit list: cargo/rustup, `~/.local/bin`, uv pythons, Go, `toolchains` and
  `~/.cache/toolchains` (the sysroot's system-library links copied as real files, swift's links kept), the generated swift
  config, named venvs and an ffmpeg bundle with wrapper scripts; never `~/.ssh`, tokens or `agent.db`; never deletes).
  It needs `rsync` on both ends (the Cody image has it). Cody does NOT sync it by itself: re-run the script after installing
  a toolchain or venv on the server. Worker-only: node 22, bun and python 3.11 under `home/.local/share/cody-worker/bin` and
  `<work root>/env.sh`. The facts file's `tools` is what resolves on the job PATH inside the namespace.
- **A worker beside Cody** (`docker/worker/cody-worker`, `listen.py`, `docker/unraid-worker-template.xml`). A second container
  from Cody's image, started with that entrypoint, is a worker with no mirror to keep: Cody's home is bind-mounted into it
  READ-ONLY at `<work root>/root/data/home`, a live view. What builds write to caches (the `OWN` list: npm, cargo registry,
  uv, pip, zig, sccache, the clang module cache, swiftpm, …; add more with `CODY_WORKER_OWN_EXTRA`) gets the worker's own
  writable copy on its disk. Its sshd answers on a Unix socket in a folder both containers share (no network port), it has
  its own memory limit with swap 0, and every job is niced. It shares Cody's boot id, so it is `sameHost`. Setup, limits
  and undo: docs/unraid.md › Build worker.

### The workers page and machines on call (`lib/workers/page-*.ts`)

The workers page is a separate program that shows what the workers (and a code host's runners) are doing and wakes a
machine that sleeps. It is optional. Cody reports to it and takes its orders from the answer; the page never connects to
Cody. With no page set up there is no timer, no request and nothing else changes.

- **Setting it up.** `cody-workers-page.json` in the instance data dir, `{url, token}`, mode 0600 (`page-config.ts`).
  The address follows the rule for any outside address (https; plain http only on a private network) and may hold no
  user, password, query or fragment. The token is write-only: never sent back, and kept on a save without one only for
  the same origin. Settings › System › Machines has one "Workers page" row (`GET/PUT /api/machines/page`), and the
  Machines panel links to it for someone who may edit (others are not sent the address).
- **Reporting** (`page-report.ts`, started by `bin/cody-server.js`). `POST <address>/api/report/cody`, Bearer token,
  4 s limit, one at a time, no redirects, answer at most 64 KiB and strictly read. Every 2 s while there are jobs, ends
  to tell or the page asks for readings, else as the page says up to 15 s, and at once when a job starts, waits or ends.
  The shape is the contract sample in `lib/workers/fixtures/report-cody.json` (orders: `orders-cody.json`). `ended`
  entries repeat until answered (100 kept). `output` goes only for jobs the page watches (8 at most, newest 64 KiB cut
  at a line). `meters: true` holds the machine sampler and worker monitor open as a viewer would. A job is named by
  `job-what.ts`: the agent's own short intent for the call (omp's `i`), else a plain name ("All tests", "Rust build",
  "Web build", "Python tests", else the program name), at most 40 characters, never the command line or a path. Its link
  is `CODY_PUBLIC_ORIGIN/?session=<id>`, none without that setting.
- **Orders** (`page-board.ts`, `globalThis.__codyWorkersPageBoard`). `stop` ends a job like cancelling the tool call and
  the agent is told a person stopped it on the workers page. `closed` machines take no new job (the refusal says so);
  what runs there goes on. A report unanswered for 4 s with no answer for 15 s makes the page gone: every machine on
  call reads `no`, nothing is closed or watched, and everything else is as without a page. A job already on a machine
  keeps running until its own connection says otherwise.
- **A machine on call** (`onCall: true` on a worker in `cody-machines.json`; "Only when needed" under "Use
  as worker") may sleep. Unless the page says `ready`, NOTHING connects to it: no probe, no check or Test (409
  `worker_on_call_not_ready`), no meter collector, no disk reading, no cleanup. Sleeping is never an error,
  notification or red dot: its meter state is `standby` (the top bar leaves it out, the panel says asleep, waking, in a
  game or not available), and a check or collector it stops answering once the page no longer calls it ready says
  nothing about it. Sign-in and host-key failures of a ready machine still show.
- **Placement and waking** (`placement.ts`, `scheduler.ts`). A ready machine on call gets a job when it ends at least 30 s
  sooner there (`ON_CALL_SAVES_MS`), or when no always-on worker has room, calm and the memory it needs. A sleeping one is
  woken when the job ends at least 60 s sooner there with 30 s for waking counted (`WAKE_SAVES_MS`, `WAKE_COST_MS`); one that
  did not come up is not asked again for 15 min for that reason alone. A worker on this server's own machine (`sameHost`) does not count
  while that machine's CPU is at 50% or more (`SAME_HOST_BUSY_PERCENT`): its jobs slow every chat, so it then comes last,
  after the machine on call, which is woken to spare it. When none has and the command usually takes 3 min or more
  (`WAKE_MIN_USUAL_MS`), was never timed, or could never run on any always-on worker (`needsOnCall`: a tool only the machine on call has), and the page says the machine is `asleep` or `waking`, the job reports
  `wake: true`, waits up to 90 s (`WAKE_WAIT_MS`; progress "Waking <name>…") and then goes on as it would without it.
  An always-on worker that frees up meanwhile takes the job. "Usually takes" is the median of the command's last five
  successful runs (`durations` in the memory ledger), time the machine stood still left out.
- That holds for the worker beside Cody as well: while the server is busy a job waits up to `HOST_BUSY_WAIT_MS` (5 min) for a place on another
  machine that is full but could take it, before it goes there. One known to run for a minute at most waits 30 s
  (`SHORT_WAIT_MS`): on a full day 64 jobs waited out the five minutes, many for seconds of work.
- **While it is busy, this server runs one job at a time**, in Cody and on the worker beside it together (up to 6 fitted before, 5 ran
  at once on 2026-12-28 and slowed each other). The next one waits up to `HOST_SHARE_WAIT_MS` (10 min; a short one 30 s) and then goes
  anyway, so that nobody is refused for it.
- Two jobs that need more memory than a worker has can crawl for a quarter of an hour before the kernel stops one. The job script therefore
  watches the control group's `memory.pressure` ("full", 10 s): 40% or more for about a minute with an older job alive beside it, and the newer
  job stops itself, reports a kill (`.choked`) and is run elsewhere (`CHOKED_PERCENT`, `CHOKED_ROUNDS`, `OLDER_FUNCTION` in `remote.ts`).
- **While it runs there.** `paused` (the owner plays a game on it): the job's time limit and every start, stall and
  silence limit stand still (`pause.ts`), no ssh keepalive is sent (its host drops a connection with unanswered packets within seconds, so an ssh alias or `ProxyCommand` on the way must send none to that machine either), and progress says it stands still. `no`: the
  run is lost at once, reported as `lost`, and gets the job's one re-run elsewhere (the job goes on under a new id).
  Before every new connection (copy in, run, copy back) the job waits for `ready`; cleanup is skipped instead of waited
  for, and the worker's next check removes the leftover copy.

### Long jobs through an engine's tool timeout (`lib/workers/jobs.ts`)
- Antigravity ends every MCP tool call after 3 minutes (`MCP tool call to server "cody_display" timed out after 3m0s`) and ACP cannot change it; Codex has a default tool timeout too (about 60 s, NOT verified, so not changed).
- An engine that has such a limit tells the bridge (`CODY_MCP_CALL_LIMIT_SECONDS`; `AGY_MCP_CALL_LIMIT_SECONDS = 180` in `antigravity.ts`). `bin/cody-display-mcp.js` then asks the server to hand back after limit − 30 s (`yieldSeconds` in the body of `/api/internal/workers`). The job keeps running on its worker; the answer says "still running" with a job id and the engine calls `wait_for_worker_job {jobId, cancel?}` to keep waiting or stop it. The tool is offered only to such engines (definition: `lib/workers/definition.ts`, same drift test).
- `WorkerJobs` keeps the job: an attached call that is cancelled stops it; a job nobody waits for is stopped after an hour; a result is kept 30 min after the chat read it, 6 h before that; at most 8 per chat RUN at once, and the refusal names them. (Finished ones counted too until 0.115.2: eight short jobs blocked a chat for half an hour.) With no `yieldSeconds` the route behaves exactly as before (omp, Claude Code).
- Verified against both real workers: Proxmox ran a 200 s job (handback at 150 s, result at 203 s, exit 0) and the Unraid worker a 25 s job with an 8 s handback (4 calls, exit 0).
- `include` copies only what is named: "copied 1 file (87 MB)" in nphil's failing chat was one APK he listed, not the whole repository.

Workers run the delete guard with `CODY_GUARD_MODE=block-only` and `CODY_GUARD_LOG=/dev/null` (`docker/worker/cody-worker`: for the entrypoint, the jobs' `env.sh` and every ssh session): protected paths stay blocked, but nothing goes to a trash or a log, because both would be written into `/data`. **A worker's `/data` stays empty**, the Unraid template mounts it read-only: with one file in it no job sees its project at its server path any more (all ran in a plain copy from 24 to 25 December 2026). See `docs/agents/safety.md`.
