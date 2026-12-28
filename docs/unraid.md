# Cody on Unraid

The `docker/` directory packages Cody together with the omp harness in one
container, built for exactly this deployment.

## Already running an omp-web container?

If you already have a container repository that bundles omp with omp-web,
there are two ways forward. Pick one deliberately — running both would give
you two images racing for the same appdata.

**A. Adapt your existing container repo** (least disruption). Keep its
Dockerfile, image name, Unraid template and update workflow; change only what
it installs for the UI: drop `@kahme247/ompweb` and install Cody instead
(from git — `npm ci && npm run build` — since Cody is not on npm yet), and
change the launch command from `ompweb` to `cody`. Your existing CA entry and
auto-update flow keep working untouched. Cody's own `docker/` and
`.github/workflows/docker.yml` then become redundant — ignore or delete them.

**B. Adopt Cody's packaging** (one repo owns the app and its image). Use the
image and template below and retire the old container. Cleaner long-term,
because packaging lives beside the code it ships, but you re-create the
container entry and its update wiring once.

Either way the engine must run **inside** Cody's container: Cody spawns it
as a child process over stdio and shares its filesystem (agent dir +
workspace), so they cannot live in separate containers. The engine itself
is not baked into the image — it installs from the onboarding picker into
`/data/agent/tools`, which persists across image updates.

## Install the published image (recommended)

CI publishes `ghcr.io/nphil/cody:latest` (and a version tag) on every push to
`main`. Using the registry image — rather than a local build — is what makes
Unraid's **check for updates** work at all: Unraid compares your running
image's digest against the registry, and a locally-built image has no registry
side to compare with. Make the GHCR package public once (GitHub → Packages →
Cody → Package settings → Change visibility) or add registry credentials in
Unraid, then the normal update-and-apply flow works.

### How an update reaches your server

Push to `main` → CI builds the image, smoke-tests it (the harness must run, the
server must answer, and it must also boot on a half-empty `/data`) and
republishes `:latest`, ~4–8 minutes → Unraid's
Docker page shows "update ready" the next time it checks, which is once a day
by default (Settings → Docker → *Check for updates*, or hit **Check for
Updates** on the Docker tab to poll immediately) → **Apply Update** pulls and
recreates the container, a few seconds of downtime.

Running the ShipLog plugin? It resolves this image to the Cody repo and shows
the repo's GitHub Releases as the changelog in the Docker tab. Cutting one is
a manual, deliberate act: dispatch `.github/workflows/docker.yml` with
`version: X.Y.Z` (no leading v) and `notes:` a human-readable changelog — CI
publishes the version-tagged image, creates the `vX.Y.Z` tag and the Release.
Plain pushes to main still republish `:latest` without a release entry.

So: a few minutes to a registry, then however long you let Unraid wait. Nothing
downstream needs a rebuild or a git pull; `/data` and `/workspace` are volumes,
so state and repositories survive the recreate. For hands-off updating, point
something like Watchtower at the container — but on a machine you rely on,
manual **Apply Update** is the safer default.

## Build the image yourself (optional)

On any machine with Docker (or on the Unraid box itself):

```bash
git clone https://github.com/nphil/Cody && cd Cody
docker build -f docker/Dockerfile -t cody:latest .
```

The image ships no engine, so there is nothing engine-related to pin at
build time — engine versions are managed at runtime from Settings → System
→ Engines (Install/Update per engine).

## Install on Unraid

Copy `docker/unraid-template.xml` to
`/boot/config/plugins/dockerMan/templates-user/` on the flash share, then add
the container from the Docker tab ("Add Container" → template "Cody").

The template asks for:

| Setting | Meaning |
| --- | --- |
| WebUI Port | Host port for the interface (default 30177) |
| SSH Port | Host port for SSH into the container (container port 2222; inactive until SSH credentials are configured — see below) |
| App Data (`/data`) | Agent state, checkpoints, terminal shell home — keep on appdata. Access mode **RW/Slave** (the template sets it; on ZFS it is what lets Cody read the hourly snapshots — see [Resilience](#resilience-tailscale-limits-and-snapshots)) |
| Projects (`/workspace`) | The share holding your repositories |
| SSH Password | Optional root password for SSH; leave empty for no SSH (or key-only via authorized_keys) |
| Password (optional, advanced) | Leave empty — first-run setup happens in the browser. Setting it additionally enables the built-in `cody` account over HTTP Basic Auth for scripts and probes. |
| Allow Account Signup | Leave empty to let the login screen offer "Create an account". Set `0` to restrict account creation to administrators. |
| Anthropic API Key | Optional provider credential for the agent; add other provider env vars the same way |
| GPU Device (advanced) | Optional `/dev/dri` for Intel GPU acceleration — see [Hardware GPU acceleration](#hardware-gpu-acceleration-optional) |
| NVIDIA Visible Devices (advanced) | Optional, for an NVIDIA card; needs the Nvidia Driver plugin and `--runtime=nvidia` |
| NVIDIA Driver Capabilities (advanced) | Optional; must include `video` or hardware encode stays unavailable |

Then open the WebUI: a fresh instance shows the first-run setup screen where
you create your admin account, followed by the engine picker (keep omp, or
install Claude Code/Codex) and a one-time setup wizard — provider sign-ins,
local model endpoints, and a starter primer for the chosen engine. Add `/workspace/<your-project>` as a workspace
and everything — chat, Git panel, checkpoints, terminals, tasks, preview —
runs against the engine you chose.

### User accounts

The container is locked from its very first request: before any account
exists, the only reachable page is the first-run setup, and the person who
completes it becomes the administrator — so open the WebUI and claim the
instance right after starting the container. Further accounts come from the
login screen (unless signup is disabled) or from Settings → Account.
Each account has its own profile — name, picture, password — and sees only
its own chat sessions; sessions from before accounts existed stay visible to
everyone. Account data lives in `/data/agent/cody-accounts` (passwords are
scrypt-hashed), so accounts survive image updates like the rest of appdata.
`CODY_ALLOW_NO_AUTH=1` disables the lock entirely — only for containers
behind an authenticating reverse proxy.

## Notes

- Neither the login cookie nor Basic Auth is encryption. Off your LAN, front
  it with a reverse proxy doing HTTPS (SWAG/NPM/Traefik) or reach it over a
  VPN/Tailscale.
- Terminals run as the container's user with full access to `/data` and
  `/workspace` — scope those mounts to what the agent should touch.
- Updating splits cleanly in two: **Cody itself** updates the Unraid way
  (new image → Apply Update), while **engines** update in-app — Settings ›
  System checks every installed engine and offers an Update action
  when a newer version is known (updating the active engine restarts its
  live sessions). Engine updates go to `/data/agent/tools`, so they stick
  across container recreates and never require a new image.
- The agent **engine** is chosen in the UI: a one-time picker after the
  first admin signs in, and later under Settings → System → Engines
  (install, switch and update, all in one place). No engine
  ships in the image — omp, Claude Code and Codex all install on demand
  into `/data/agent/tools`, which survives image updates. Claude/Codex
  sign-in state lives under `/data/home` — run `claude` or `codex login`
  once in a Cody terminal, or pass `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`
  as extra container variables. See `docs/harnesses.md`.
- omp is a **Bun** program (`engines: bun >= 1.4.4` since omp 18.13.3; older
  omp releases accepted 1.3.14), so the image carries the
  Bun binary alongside Node. Installing omp with npm onto a Node-only image
  looks like it works and then fails at every invocation with
  `env: 'bun': No such file or directory`.
- PID 1 in the container is **tini**, not Node. Node reaps only the children it
  spawned itself, so anything the kernel reparents onto it — a browser helper
  whose parent died, the far side of a kill — would stay a zombie for the life of
  the container, holding a PID slot that no `pkill` can free. `entrypoint.sh`
  hands PID 1 to tini and re-execs itself as tini's child; `docker stop` still
  reaches Node's graceful shutdown, because tini forwards SIGTERM to it. This is
  done in the script rather than in the image's `ENTRYPOINT` deliberately: if you
  enable Unraid's built-in **Tailscale** integration for this container, Unraid
  adds `--entrypoint='/opt/unraid/tailscale'` when it creates it, which discards
  the image's own `ENTRYPOINT` entirely. The hook then execs `entrypoint.sh`, so
  the arrangement survives — but an `ENTRYPOINT`-based init would not, and would
  fail silently.
- **Raise the process limit.** Docker caps how many processes *and threads* a
  container may run, and Unraid applies 2048 unless the template's **Extra
  Parameters** say otherwise. A long agent run with subagents, builds and tests
  goes past that, and then every new process is refused: the engine stays
  alive while its tool calls never return, with nothing in the chat to say why.
  The bundled template sets `--pids-limit 16384`; an install made from an older
  template keeps the default until you add it to Extra Parameters yourself (the
  container log prints a warning at boot while the limit is under 8192). To
  check a running container: `cat /sys/fs/cgroup/pids.max` inside it, and
  `/sys/fs/cgroup/pids.events` (`max` counts refused forks).
- **Cut-off chats carry on by themselves.** If a chat's engine stops making
  progress (a tool call that never answers) or dies, or the container goes down
  in the middle of its work (an update, a crash, a full memory, a power cut),
  Cody starts that chat again, tells the agent what happened and what it lost,
  and hands over messages that were still waiting. Chats that were idle stay
  closed. After a restart you get one push notification that names the chats
  that go on, if you set them up. A chat whose engine fails three times in 12
  hours, or that was working through three crashes of Cody in two hours, is
  left to you. This needs a container that comes back by itself (`--restart
  unless-stopped`, as in the bundled template). Set `CODY_RUN_RECOVERY=0` to
  turn it off.

## Resilience: Tailscale, limits and snapshots

Three real incidents shaped this section: a host freeze under heavy load
(2026-11-23), a wiped `/data` after an agent ran a destructive command
(2026-12-19), and a container that never started because Tailscale was waiting
for a login nobody could give.

### Tailscale: `--timeout=120s`

Only if you turned on Unraid's built-in **Tailscale** toggle for this container
(the owner's box does; Cody still gets its normal `cody.<domain>` route, the
toggle is not required). The bundled template carries
`<TailscaleParams>--timeout=120s</TailscaleParams>` (the field Unraid stores
as Tailscale parameters; it does nothing while the toggle is off).

Why: Unraid's Tailscale hook runs **before** Cody's entrypoint, and keeps its
login state under the container's own App Data (`/data/.tailscale_state` on the
owner's box). When that state is lost — a restore of an older `/data`, a wiped
folder — Tailscale asks for an interactive login and, with no timeout, waits
for it forever. The hook never reaches the next line, so the app never starts,
and Cody's log is empty because Cody never ran. With `--timeout=120s` Tailscale
gives up after two minutes, so Cody starts and is reachable on the LAN; sign
Tailscale in again afterwards. (Cody's own entrypoint never reads Tailscale
state, so it cannot add to this wait.)

An install made from an older template does not have the field: Docker tab →
Cody → **Edit** → advanced Tailscale settings → add `--timeout=120s` to the
Tailscale parameters → **Apply**.

CI cannot test this: the hook lives on the Unraid host, not in the image, so
the smoke test boots the image without it (and with a half-empty `/data`,
which is the part Cody controls).

### Recreating the container

A Tailscale-enabled container must be recreated with Unraid's own
`update_container` (what **Edit → Apply** and **Apply Update** call), not
`rebuild_container`. `rebuild_container` renders a `docker run` without
`ORG_ENTRYPOINT`, so the Tailscale hook has no program to start after it:
the container exits with code 0 and restarts in a loop, with nothing logged.
Recovery is another Apply (or `update_container Cody`).

### Recommended limits

Cody runs builds, test suites and many helper agents at once. Without limits
one bad hour takes the host with it. On the owner's box, the freeze came from
four chats plus about twelve helpers running `cargo test -j8` inside the
container: Cody sat at its 24 GB limit, 25 GB had been swapped, and Docker's
xfs **vDisk image on ZFS** deadlocked.

1. **Docker in directory mode on ZFS pools, not a vDisk image.** Settings →
   Docker → *Docker vDisk location / type*: use a **directory** on a ZFS pool
   (Unraid 6.12+). A loop-mounted image file on top of ZFS stacks two
   write-back layers and can deadlock under memory pressure.
2. **`memory.high` below `memory.max`.** The Memory limit field sets the hard
   ceiling (`memory.max`, e.g. 24 GB); above it the kernel kills processes.
   Also set `memory.high` a few GB lower (e.g. 21 of 24 GB): past it the kernel
   throttles and reclaims instead of killing. Cody counts from that lower
   figure: at 80% it warns you and the chats, at 92% it ends the biggest
   program a chat runs there (never a chat), because past the line every chat
   stands still.
3. **A small swap limit.** Unlimited swap let one container push 25 GB onto the
   disk; a few GB is enough to absorb a spike and keeps the host responsive.
4. Set 2 and 3 with the **Headroom plugin** (Settings → Headroom: *Soft limit*
   needs Headroom 2026.12.20.1 or later, *Swap allowance* 2026.11.24.1; or its
   `control.php set-soft-limit` / `set-swap-limit`). HomeLabber's
   `container_limits_set` sets the swap limit but not the soft limit, and it
   refuses to change Cody's own container. Never use hand-written cgroup files,
   `--cgroup-parent` or boot scripts, which an Unraid update can break. Keep
   the template's own Memory limit and `--pids-limit 16384`.
5. **Heavy builds go to the build worker (CodyWorker)**, not the Cody
   container: the `run_on_worker` tool sends cargo/zig/npm builds and whole test
   suites there. Note it runs on the **same host**: it protects Cody's cgroup
   (and the chats in it), it does not reduce the host's CPU, memory or disk
   load. Give the worker its own memory and CPU limits too.

### Snapshots: App Data as RW/Slave

Hourly ZFS snapshots of the App Data dataset are how a lost file or a wiped
folder comes back (see `docs/backups.md`). Inside a
container the snapshot **names** list but their **contents are unreadable**
(reading a file fails) unless the `/data` mount is set to
**RW/Slave** (Docker `rslave`): ZFS mounts a snapshot on first access in the
host's mount namespace, and a mount with private propagation never sees it.
The bundled template sets `Mode="rw,slave"` on App Data. Without it Cody does
not look inside snapshots at all, because each one opened from such a container
stays attached on the server and can no longer be deleted ("dataset is busy").
If that already happened (Cody up to 0.102.1): on the server, `umount
<App Data>/.zfs/snapshot/<name>`, then `zfs destroy <dataset>@<name>`.

On an existing install: Docker tab → Cody → **Edit** → App Data row → **Access
Mode: RW/Slave** → **Apply** (this recreates the container; `/data` is a volume,
nothing is lost). Check afterwards: `GET /api/backup/status` reports
`snapshots.readable: true`.

### Caches and an archive on their own disks (optional)

App Data is worth snapshots and backups; downloads that any build fetches again
are not. Both of these are plain container paths, added in the template with
**Add another Path**:

- **Caches.** Create a dataset (or share) without snapshots, for example
  `cody-cache` with a quota, and map one folder of it over each cache:

  | Container path | Host path | Access |
  |---|---|---|
  | `/data/home/.cache/uv` | `/mnt/<pool>/cody-cache/uv` | Read/Write |
  | `/data/home/.gradle/caches` | `/mnt/<pool>/cody-cache/gradle` | Read/Write |
  | `/data/home/.cargo/registry` | `/mnt/<pool>/cody-cache/cargo-registry` | Read/Write |
  | `/data/home/.npm/_cacache` | `/mnt/<pool>/cody-cache/npm` | Read/Write |

  Map only folders that hold downloads. `~/.cargo/credentials.toml`,
  `~/.gradle/gradle.properties` and `~/.npmrc` are settings and stay in App
  Data. What was in the old folder is hidden while the path is mapped: delete
  it first, or from the host afterwards. Use the pool path, not `/mnt/user`:
  on ZFS, uv then clones files into a project's environment instead of copying
  them.
- **Archive.** Map a share on the array to `/archive`, **Read Only**. Folders
  nobody works in can move there with a link in their old place; the steps are
  in [agents/disk.md](agents/disk.md), "Moving a folder to the archive".

Settings › Storage shows both once they are mapped.

## The container won't start after an Unraid update

Check the Docker tab's start error (or `docker start Cody` in the Unraid
terminal) before anything else, because the usual cause stops the container
before Cody's own code runs and so leaves nothing in the container log.

**`error gathering device information while adding custom device "/dev/dri/renderD129": no such file or directory`**
— the GPU Device field names one render node instead of the whole `/dev/dri`,
and that node's number moved. Numbers are handed out in probe order, so any
change in which DRM drivers load renumbers them. This is exactly what the
Unraid 7.4.1 update did on the owner's box: `nvidia_drm` no longer loaded at
boot, the NVIDIA P40 lost its `renderD128`, the Intel iGPU slid from
`renderD129` to `renderD128`, and Docker refused to create the container
pinned to `renderD129`. Fix: Docker tab → Cody → **Edit** → GPU Device =
`/dev/dri` → **Apply**. Cody picks the Intel/AMD node itself every boot. A
container that is still pinned but happens to start prints this warning at
boot, so check for it after any template edit:

```
[Cody] WARNING: GPU Device is pinned to specific node(s) — the host also has renderD128, ...
```

**Other things an update can break, in the order worth checking:**

- `unknown or invalid runtime name: nvidia` — Extra Parameters carry
  `--runtime=nvidia` and the Nvidia Driver plugin has not yet installed a driver
  for the new kernel. Open the plugin's page, let it finish downloading, and
  reboot.
- The container restart-loops while exiting with code 0 and logs nothing, and
  the template has Unraid's **Tailscale** toggle on. That integration replaces
  the entrypoint with `/opt/unraid/tailscale`, and the hook then runs whatever
  `ORG_ENTRYPOINT` names. dockerMan sets that variable itself when it creates
  the container, but a container recreated by hand from the rendered
  `docker run` line does not get it. So always recreate through **Edit →
  Apply**, or add `-e ORG_ENTRYPOINT=cody-entrypoint` yourself. From a script,
  recreate with Unraid's `update_container`, never `rebuild_container`: the
  latter drops `ORG_ENTRYPOINT`, and the container then exits straight away in
  a restart loop (see Resilience below).
- App Data or Projects paths on a pool or share that is not mounted yet (the
  array has not started, or a pool was renamed).

`/data` and `/workspace` are volumes, so removing and recreating the container
never touches your state or repositories.

## Full-fidelity previews behind HTTPS (optional)

When the agent starts a dev server, the Preview panel embeds it. It picks the
best option that actually works, in this order:

1. **Direct** — a real iframe against the dev server's own origin. Free and
   automatic when Cody runs on the machine you are browsing from (the desktop
   shell, an on-device build, plain `npm run dev`). From another device it
   additionally needs the dev server bound to `0.0.0.0` rather than
   `127.0.0.1`, and Cody itself reached over plain HTTP — a browser blocks an
   `http://` iframe inside an `https://` page as mixed content.
2. **Gateway** — only when **Preview Domain** (`CODY_PREVIEW_BASE_URL`) is set.
3. **Streamed** — a server-side Chromium ships frames over Cody's own
   authenticated WebSocket. Always available, needs nothing of your network.

So if you reach Cody through a reverse proxy on HTTPS, previews land on the
streamed renderer: correct and interactive, but a video of the page rather than
the page. Setting **Preview Domain** restores a real iframe there. It needs a
wildcard you terminate TLS on — one DNS record and one proxy route:

- DNS: `*.preview.example.com` → your reverse proxy.
- A certificate covering `*.preview.example.com` (a `*.example.com` wildcard
  does **not** cover it — a wildcard matches exactly one label).
- A proxy route sending that wildcard to this container's WebUI port. Caddy,
  for instance: `*.preview.example.com { reverse_proxy cody-host:30177 }` with
  whatever DNS-01 issuer you already use.
- Template variable: `https://preview.example.com`.

Cody then mints a random single-use hostname under that domain per request and
reverse-proxies it to the dev server *from inside the container*, stripping
cookies and auth headers so the iframe never carries your Cody credentials. It
works even when the dev server listens only on loopback, since the proxy hop
happens container-side. Leave the variable empty and none of this machinery is
constructed — no listener, no route table, no change to the CSP.

The panel names the rung it chose: a badge in the preview subtitle bar, plus a
pill on first open. If it says **Streamed** when you expected **Direct**, the
dev server is almost always bound to `127.0.0.1` only.

## Hardware GPU acceleration (optional)

The streamed preview rung runs a Chromium inside the container and ships frames
over Cody's WebSocket. By default that is software all the way through: the CPU
rasterizes the page *and* encodes every frame as JPEG. Passing a GPU in moves
rasterization onto the GPU and, on Intel, unlocks the hardware H.264 encoder,
which is the larger win of the two — it is what turns a 33 Mbit/s JPEG stream
into a few hundred kbit/s of video.

Nothing needs installing in the container — the image already carries the Intel
VAAPI userspace (iHD driver, libva, `vainfo`, about 15MB), the native EGL entry
point Chromium's ANGLE backend needs, and the encode/capture toolchain the video
path uses: `ffmpeg` with `h264_vaapi`, a headless `weston` plus `Xwayland` for
Chromium to render into with hardware rasterization intact, and `Xvfb` as the
software fallback display — 190MB in total.

All of this is opt-in. With no GPU passed through the container behaves exactly
as it always has, and says so once at startup:

```
[Cody] GPU: no passthrough devices — previews use software rendering
[Cody] GPU: X display backends: xvfb (strongest first)
[Cody] GPU: no hardware H.264 (no DRM render node) — previews stream JPEG
```

### Intel QuickSync / VAAPI — the primary path

One template field, under **Show more settings**:

| Field | Value |
| --- | --- |
| GPU Device | `/dev/dri` |

That field is a **Device** entry in the container template — value `/dev/dri`,
which Unraid turns into `--device=/dev/dri` on the `docker run` line. Pass the
whole directory, not a single `renderD…` node: Chromium enumerates the
directory, and the node numbering is host-specific (see below), so a template
that names one node keeps working right up until a driver update or a new card
renumbers it. Apply, and the container recreates with the device attached.
Nothing else changes.

**Which node is the Intel one?** `renderD128` is *not* a reliable answer. The
numbers are assigned in device-probe order, so on a box with a discrete card the
iGPU can land on `renderD129` or higher — on the owner's host `renderD128` is an
NVIDIA Tesla P40 and `renderD129` is the Intel UHD 630 — whenever `nvidia_drm`
loads. When it does not, as after the Unraid 7.4.1 update, the P40 has no render
node and the Intel one becomes `renderD128`. The numbers can change from one boot
to the next, which is why the field must stay `/dev/dri` (see
[the container won't start after an Unraid update](#the-container-wont-start-after-an-unraid-update)).
Ask sysfs, from any shell on the host or in the container:

```bash
for d in /sys/class/drm/render*/device; do echo "$d $(cat $d/vendor)"; done
```

Run inside the container and the answer covers the whole host, because `/sys` is
the host's — on the owner's box that prints `renderD128 0x10de` and
`renderD129 0x8086` even though only `renderD129` is passed in. (`card*/device`
works too and reports the same vendor ids, but the glob also matches connector
directories like `card1-HDMI-A-1` that have no `vendor` file.)

`0x8086` is Intel, `0x1002` AMD, `0x10de` NVIDIA. Cody does the same lookup at
startup, prefers an Intel/AMD node over an NVIDIA/unknown one no matter what
order the kernel listed them in, and logs every node it found with its vendor —
so you can pass all of `/dev/dri` and let it choose:

```
[Cody] GPU: DRM render nodes: renderD128 NVIDIA, renderD129 Intel
[Cody] GPU: Intel render node /dev/dri/renderD129 — previews render with GPU rasterization
```

### NVIDIA NVENC — optional

Requires the Unraid **Nvidia Driver** plugin (which you already run):

| Field | Value |
| --- | --- |
| NVIDIA Visible Devices | `all`, or a GPU UUID from `nvidia-smi -L` |
| NVIDIA Driver Capabilities | `compute,utility,video` — or `all` |
| Extra Parameters | `--runtime=nvidia` |

**The one that bites:** `NVIDIA_DRIVER_CAPABILITIES` must contain `video`. The
value copied around most often is `compute,utility`, which silently omits NVENC
— the card shows up in `nvidia-smi`, everything looks configured, and hardware
encode is simply never offered, with no error naming the cause. Cody checks this
at startup and warns when it finds NVIDIA devices without `video`.

Without `--runtime=nvidia` in Extra Parameters, both variables do nothing at all.

### Verifying it worked

1. **The container log**, on the Docker tab. Four lines name what was found,
   which node was chosen, which display backend will host the page, and whether
   the video path is available (substitute your own node number — see above, it
   is host-specific):

   ```
   [Cody] GPU: DRM render nodes: renderD128 NVIDIA, renderD129 Intel
   [Cody] GPU: Intel render node /dev/dri/renderD129 — previews render with GPU rasterization
   [Cody] GPU: X display backends: xwayland,xvfb (strongest first)
   [Cody] GPU: h264_vaapi encode on /dev/dri/renderD129 — previews stream H.264
   ```

   The backend list is ordered strongest first and is what the streamed preview
   walks down: `xwayland` is Xwayland on a headless weston, which keeps hardware
   rasterization; `xvfb` is the software-rasterized fallback; an empty list means
   the preview renders headless and streams JPEG. A rung that fails to start at
   session time falls through to the next one, so the worst case is a slower
   preview, never a broken one.

   When the last line instead reads `no hardware H.264 (…) — previews stream
   JPEG`, the parenthesis is the reason: `no DRM render node`, `NVIDIA render
   node, and VAAPI encode needs Intel or AMD`, `no X display backend to
   capture`, `this ffmpeg has no h264_vaapi encoder`, or `Intel VAAPI driver
   exposes no H.264 encode entrypoint`. It is a statement of configuration, not
   a failure — previews keep working on the JPEG path.

2. **VAAPI**, from a Cody terminal. This is the check that proves QuickSync is
   reachable, and it must name the `iHD` driver:

   ```bash
   vainfo --display drm --device /dev/dri/renderD129
   ```

   Expect `Driver version: Intel iHD driver ...` followed by a profile list, and
   look for an H.264 entry point beginning `VAEntrypointEnc` — `EncSliceLP` is
   the low-power VDENC encoder Gen9.5 uses. That line is the hardware encoder.
   `Failed to open the given device!` means the device did not actually reach the
   container; `vaInitialize failed` usually means it did, but the render node is
   not readable by the container's user.

   The image installs `intel-media-va-driver` from Debian main, not the
   `-non-free` variant, and that is deliberate rather than a compromise: the
   `+dfsg` repack strips only Xe-HPM/Xe-XPM (Arc, DG1) kernels and a profiling
   tool, so H.264 encode on Gen9.5 is entirely present.

3. **Hardware H.264**, from a Cody terminal. `vainfo` says the entry point
   exists; this proves ffmpeg can actually drive it. It writes three seconds of
   synthetic video and should take well under a second:

   ```bash
   ffmpeg -f lavfi -i testsrc2=size=1280x800:rate=30 -t 3 \
     -vaapi_device /dev/dri/renderD129 -vf 'format=nv12,hwupload' \
     -c:v h264_vaapi -f h264 /tmp/x.h264
   ```

   The proof of hardware use is in ffmpeg's own log, not in the file appearing:

   ```
   [h264_vaapi] Using VAAPI profile VAProfileH264High (7).
   [h264_vaapi] Using VAAPI entrypoint VAEntrypointEncSliceLP (8).
   [h264_vaapi] RC mode: CQP.
   frame=   90 fps=0.0 q=-0.0 Lsize=    2766kB time=00:00:03.00 bitrate=7552.4kbits/s speed=13.2x
   ```

   `speed=13.2x` at 1280x800 is the iGPU; a software fallback cannot reach it.
   Measured on the owner's UHD 630 the same test runs 2.97x realtime at
   2560x1600 and 1.27x at 3840x2400, and the driver refuses anything larger than
   4096x4096 outright (`Hardware does not support encoding at size 5120x3200
   (constraints: width 32-4096 height 32-4096)`).

4. **NVIDIA**, if you configured it:

   ```bash
   nvidia-smi
   ```

   `nvidia-smi` is provided by the host driver through the NVIDIA runtime, not by
   this image, so its presence is itself the proof the runtime is wired up.

5. **Open a preview** and look at the log again. When Chromium reaches real
   hardware it prints the GL renderer it got:

   ```
   [Cody] display: GPU rasterization on /dev/dri/renderD129 — ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 ...)
   ```

   If the GPU stack is broken, that line is replaced by a downgrade line and the
   preview keeps working on the software path — a broken driver costs you a log
   line, never your preview:

   ```
   [Cody] display: GPU launch failed on /dev/dri/renderD129 (...) — falling back to software rendering
   ```

   Trust that renderer string rather than Chromium's own `chrome://gpu` table.
   Measured on this image with the GPU flags but no usable device, `chrome://gpu`
   reported *"Rasterization: Hardware accelerated"* while the renderer was
   actually `llvmpipe` — a CPU rasterizer wearing a hardware label. The renderer
   string has to mention `Intel`/`Mesa Intel` (or `NVIDIA`); `llvmpipe`,
   `swrast` or `SwiftShader` all mean software.

### What it buys, measured on this host

The passthrough is live on the owner's box (`/dev/dri/renderD129`, UHD 630), so
these are measurements rather than expectations.

**Rasterization.** Chromium reports
`ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL ES 3.2)` and
`rasterization: enabled_force`. A rAF-capped paint loop reached **59.4 fps at
2560x1600 and 59.4 fps at 2880x1800**, against **41.2 fps and 32.7 fps** for the
same page with `--disable-gpu` (SwiftShader). So the GPU removes the resolution
penalty entirely up to retina sizes: the software path degrades as the frame
grows, the hardware path does not.

**Encode.** With rasterization solved, bandwidth became the binding constraint —
JPEG at q90 costs 68.9 KB per frame at 2560x1600 (33.5 Mbit/s) and 82.2 KB at
2880x1800 (40 Mbit/s), every frame, forever, because JPEG has no notion of what
did not change. `h264_vaapi` on the same chip encodes a live animated page at
2560x1600/30 for **235–352 kbit/s** (2 s and 1 s keyframe intervals
respectively), and even a pathological full-frame-motion synthetic source stays
at 14.3 Mbit/s — under half the JPEG floor. That is roughly **100x less
bandwidth** for real UI content, at 2.97x realtime encode headroom.

The encoder on this generation has exactly one rate-control mode, CQP
(`vainfo` shows `VAEntrypointEncSliceLP` only, and the driver rejects CBR/VBR/
QVBR outright), so quality is set by a fixed QP rather than a target bitrate.
HEVC is decode-only here and there is no VP9 or AV1 encode at all, which is why
H.264 is the codec Cody streams.

**Why the video path needs weston.** Chromium has to render into an X display
for the encoder to capture raw frames, and the choice of X server decides
whether rasterization stays on the GPU. Measured here with the same page and the
same rAF paint loop, three ways:

| Display backend | Chromium's `glRenderer` | Paint fps | With capture+encode running |
| --- | --- | --- | --- |
| headless (the JPEG path) | `ANGLE (Intel, … UHD Graphics 630 (CFL GT2))` | 44.4 @2559x1456 | — |
| `Xvfb` | `ANGLE (Mesa/X.org, llvmpipe …)` | 34.7 @2559x1599 | 22.3 |
| `Xwayland` on headless `weston` | `ANGLE (Intel, … UHD Graphics 630 (CFL GT2))` | 60.2 @2559x1599 | 60.0 |

Xvfb has no DRI3, so Mesa falls back to the llvmpipe CPU rasterizer and the page
then competes with the capture for CPU. A headless weston renders through the
DRM render node itself — no DRM master and no `card` node required, which is
exactly the access `--device=/dev/dri` grants — and Xwayland on top of it hands
Chromium back DRI3. That rung holds the 60 Hz cap even while the encoder runs,
which is why it is preferred and Xvfb is only the fallback.

See `docs/streaming.md` for how the provider uses this.

### NVENC concurrent sessions

One caveat specific to this deployment shape, worth knowing before you plan
around NVENC: consumer GeForce cards cap the number of **simultaneous NVENC
encode sessions** in the driver. That cap has been raised repeatedly — 2, then 3
(2020), 5 (2023), and 8 with Linux driver 550.54.14 or newer — and NVIDIA's
own SDK notes describe it as 8 **per system** on non-qualified GPUs. Data-center
and professional cards are unrestricted.

Two consequences. Cody is one container serving many sessions, so once a codec
provider exists each live streamed preview wants its own encode session and they
contend for that pool. And because the limit is per *system*, anything else on
the box using NVENC — Plex, Jellyfin, Frigate — draws from the same budget; a
GeForce card is a shared resource, not this container's to spend. Intel
QuickSync has no comparable session cap, which is the other reason it is the
documented default here.

## Extra packages and tools

An update recreates the container, and with it goes every Debian package installed by hand. Name them once in
**Extra packages** (`CODY_PACKAGES`, for example `build-essential pkg-config`): each start installs what is missing, in
the background, so Cody itself never waits. Without network it tries three times, says so in the container log and goes on.

**Extra tools** (`CODY_TOOLS_EXTRA`) names tools that are not on PATH as `name=/absolute/path`, so a job that asks for
one with `run_on_worker` may run on this server when no worker takes it. A command that runs one of these files counts as
a whole build, so on a loaded server Cody sends it to a worker.

## SSH into the container

Set the **SSH Password** template variable (or drop public keys into
`appdata/cody/home/.ssh/authorized_keys` for key-only auth) and map the SSH
port (container `2222`). Without either credential the daemon never starts.

Connecting with Termius or plain `ssh root@server -p 2222` lands you
**directly in the active coding engine's CLI** (omp, claude, or codex —
whatever the instance's engine is). Exiting the engine drops to a normal
shell rather than closing the connection; `exit` again disconnects. To skip
the engine and go straight to a shell:
`ssh -o SetEnv=CODY_NO_AUTO_ENGINE=1 root@server -p 2222` (or run
`CODY_NO_AUTO_ENGINE=1 bash -l` in the session).

The **New Terminal** action in Cody follows the same engine-then-shell flow,
but only for that newly created browser PTY. Cody's task runner, server
subprocesses, agent tool calls, and non-interactive SSH commands never pass
through the auto-engine wrapper and remain ordinary command processes.

SSH sessions run as root with home at the persistent `/data/home`, the same
identity the web terminals use — so engine sign-in state, shell history and
dotfiles are shared, and the container's dev tools (git, `gh`, python3,
ripgrep, jq) are on PATH. Host keys persist in `appdata/cody/ssh`, so the
server identity survives image updates. The usual caveat applies: SSH here
is root on the container with full access to `/data` and `/workspace` —
keep the port on your LAN or behind a VPN.

## Build worker (optional)

A second container from the same image, started in worker mode, takes the
builds and tests Cody's `run_on_worker` tool sends it. A runaway build is then
killed inside the worker at its own memory limit (16 GiB in the template) at
the lowest CPU priority, instead of taking memory from Cody or your other apps.
The worker has no web UI and no network port: its sshd answers on a Unix socket
in a folder only the Cody container shares with it. Cody's home is mounted
read-only, so a job finds every toolchain, venv and neighbouring repository at
the path it has in Cody; what builds write to caches goes to the worker's own
disk. Protocol and scheduling: [agents/workers.md](agents/workers.md).

1. **Limits use Docker's own settings only.** The template sets a memory
   limit, the lowest CPU priority (`--cpu-shares=2`) and
   `--oom-score-adj=1000`, which makes the worker the first thing the kernel
   stops if the whole server runs short. Do not put the worker under a
   cgroup parent of its own (`--cgroup-parent`): CPU shares only compare
   containers in the same group, so a private parent silently gives the
   worker normal priority again (measured: 5.5 cores against 2.2 under full
   load). Known limit: Docker on Unraid runs in the root cgroup and ignores
   `--memory-swap` (moby #51480), so a worker at its memory limit can spill
   into swap/zram before it is stopped.
2. **Container.** Copy [`docker/unraid-worker-template.xml`](../docker/unraid-worker-template.xml)
   to `/boot/config/plugins/dockerMan/templates-user/my-CodyWorker.xml`, then
   Docker › Add Container › CodyWorker. Adjust the paths if your App Data is
   not `/mnt/user/appdata/cody`, and the memory limit (`--memory` in Extra
   Parameters; on Unraid 7.4 or newer use the Memory limit field instead and
   delete the option). `seccomp=unconfined` is what lets a job see Cody's
   paths (user namespaces).
3. **Key and alias, inside Cody** (its terminal):

   ```sh
   ssh-keygen -t ed25519 -N '' -C cody-worker -f ~/.ssh/cody_unraid_worker_ed25519
   cp ~/.ssh/cody_unraid_worker_ed25519.pub /data/workers/unraid/authorized_keys
   echo "cody-worker-unraid $(cut -d' ' -f1,2 /data/workers/unraid/ssh_host_ed25519_key.pub)" > ~/.ssh/cody_unraid_worker_known_hosts
   ```

   Save a small ProxyCommand as `~/.ssh/cody-unix-proxy` (it connects to the
   socket and hands the connection to ssh):

   ```python
   #!/usr/bin/env python3
   import socket, sys
   conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
   try:
       conn.connect(sys.argv[1])
   except OSError as error:
       sys.exit(f"cody-worker: {sys.argv[1]} does not answer ({error.strerror}): is the worker container running?")
   socket.send_fds(socket.fromfd(1, socket.AF_UNIX, socket.SOCK_STREAM), [b"\0"], [conn.fileno()])
   ```

   and add to `~/.ssh/config`:

   ```
   Host cody-worker-unraid
       HostName cody-worker-unraid
       User root
       IdentityFile ~/.ssh/cody_unraid_worker_ed25519
       IdentitiesOnly yes
       PreferredAuthentications publickey
       UserKnownHostsFile ~/.ssh/cody_unraid_worker_known_hosts
       StrictHostKeyChecking yes
       ProxyCommand /usr/bin/python3 ~/.ssh/cody-unix-proxy /data/workers/unraid/ssh.sock
       ProxyUseFdpass yes
   ```

   `ssh cody-worker-unraid cat /etc/cody-worker.json` should print the
   worker's name, CPUs, memory, slots and tools.
4. **Register it.** Settings › Machines › Add machine, destination
   `cody-worker-unraid`, switch on **Use as worker**, then **Check worker**.
   The top bar shows it as part of this server (the same kernel); the Machines
   panel splits this server's card into Cody, the worker and the whole machine.

Tools that live at a fixed path rather than on `PATH` (an Android NDK, a Swift
toolchain) go in **Extra tools**; extra build caches under Cody's home in
**Extra caches**. To remove the worker: delete it in Settings › Machines, remove
the container, its `appdata/cody-worker` folder, the `Host` block and keys in
Cody's `~/.ssh`.
