# Backing up Cody (handover for Natekup)

Everything a backup tool needs to know about Cody's data, in one place. Cody
itself never pauses for a backup and never runs one: the storage layer takes
snapshots, and Cody only says **what is worth keeping** and **how fresh the
newest snapshot is**.

## What to keep

Cody's container has two volumes. On the owner's server `/data` is one ZFS
dataset (`nvme/appdata/cody`):

| Keep | Where | What it is |
| --- | --- | --- |
| **State** | `/data/agent` | Chats (`sessions/`), the engine database (`agent.db`, with its `-wal` / `-shm`), accounts (`cody-accounts/`), settings and device lists (`cody-*.json`), checkpoints, run logs, installed engines (`tools/`). |
| **Projects and home** | `/data/home` | Cloned repositories, dotfiles, the shell home. |
| **Small extras** | `/data/ssh`, `/data/.tailscale_state` | The SSH host key (so clients do not see a changed identity) and Unraid's Tailscale login (so a restore does not need a new login). A few KB. |
| `/workspace` | the Unraid *Projects* share | Backed up like any other share; Cody does not own it. |

The machine-readable version of this table is the **manifest**.

### The manifest

Cody writes `/data/agent/backup-manifest.json` at boot and then every hour
(override the file with `CODY_BACKUP_MANIFEST`). It is plain JSON, safe to read
at any time (written atomically):

```json
{
  "v": 1,
  "generatedAt": "2026-12-20T10:00:00.000Z",
  "roots": {
    "state": "/data/agent",
    "projects": "/data/home",
    "trash": "/data/.cody-trash",
    "other": ["/data/ssh", "/data/.tailscale_state"],
    "archive": "/archive"
  },
  "moved": [
    { "from": "/data/home/Photos/raw", "to": "/archive/Photos/raw", "files": 812, "bytes": 8804682956, "date": "2026-12-22T22:10:00.000Z" }
  ],
  "exclude": [
    { "path": "/data/agent/cody-data-scratch", "reason": "…" },
    { "path": "/data/home/**/node_modules", "reason": "…" },
    { "path": "/data/home/**/target", "reason": "…", "requiresSibling": "Cargo.toml" }
  ],
  "excludeMarkers": ["CACHEDIR.TAG"],
  "notes": ["…"]
}
```

How to apply it:

- `roots` are what to back up. `trash` is throwaway (see below) and is listed
  only so it is not mistaken for data.
- `roots.archive` is the archive disk as Cody sees it, there once folders were
  moved to it (`docs/agents/disk.md`, "Moving a folder to the archive"). It is
  another disk than `/data`, so it needs a backup of its own: what is on it is
  usually the only copy.
- `moved` lists those folders. At `from` there is a link to `to`, so the files
  did not vanish (no mass-deletion alarm), and a search for the old path finds
  the new one.
- Each `exclude.path` is skipped. `**` matches any depth of folders;
  `/data/home/**/node_modules` means a `node_modules` folder anywhere under
  `/data/home`.
- `requiresSibling` makes an exclude conditional: skip `…/target` **only** when
  a `Cargo.toml` sits beside it (a Rust build folder). A folder that merely has
  the name `target` in some other project stays in.
- `excludeMarkers`: also skip any folder that contains a file named
  `CACHEDIR.TAG` with the standard first line
  (`Signature: 8a477f597d28d172789f06886806bc55`). Cody writes that tag into
  the folders it owns and that are rebuildable: the per-chat scratch roots, the
  cache folder, the engine trace folder. `tar --exclude-caches-all`, `restic`
  (`--exclude-caches`), `borg` (`--exclude-caches`) and `kopia` all honour it.
- `notes` is for humans and explains each choice.

**Rule used to build the list: when unsure, keep it.** Excluded: caches
(`~/.cache`, npm/cargo/bun/gradle caches, `uv-cache`), `node_modules`, `.next`,
`__pycache__`, Rust `target/`, per-chat scratch, the trash. **Not** excluded on
purpose, even though large: the engine installs in `/data/agent/tools`
(about 1 GB, they can be re-downloaded but a restore without them leaves chats
unable to start until someone reinstalls), `~/.rustup`, virtualenvs, the SQLite
`-wal` / `-shm` files (they belong to the database), `cody-statistics/` (it
also holds primary run logs), checkpoints and sessions.

If Natekup wants a smaller backup, `tools/` is the first thing to leave out of
the *frequent* schedule (keep it in a weekly one), not a fix to make here.

### The trash

Cody's safety guard does not really delete what an agent removes outside its
own workspace; it moves it to `/data/.cody-trash/<time>-<id>/` (3 days, size
capped, pruned by Cody) so it can be moved back. That folder is
**not part of any backup** (it is already a safety copy, on the same dataset).
Rebuildable caches are deleted for real and never go there.

## Is it safe to snapshot while Cody runs?

Yes, at any moment; no "quiet moment" or pause is needed or offered.

- A ZFS snapshot is atomic: it captures one instant of the whole dataset.
- The engine database is SQLite in WAL mode. A snapshot of it is the same as
  the machine losing power at that instant, which SQLite recovers from by
  design (the `-wal` file in the snapshot is replayed on first open).
- Cody's JSON files are written to a temporary name and renamed into place, so
  a file is always either the old or the new version, never half of one.
- A chat running at that instant is resumed from its last saved state after a
  restore; at worst the last few seconds of it are missing.

Copying files **live** (rsync, a file-level tool on the running folder) does
not have the atomic property. Back up **from a snapshot**, not from the live
folder, wherever possible.

## Reading the snapshots from inside the container

Hourly (sanoid) snapshots show up at
`/data/.zfs/snapshot/autosnap_<YYYY-MM-DD_HH:MM:SS>_hourly`, read-only. Their
**contents are only readable in the container if `/data` is mounted
RW/Slave** (Docker `rslave`): ZFS mounts a snapshot lazily in the host's mount
namespace and a private mount never sees it, so the names list but reading
fails. Any container that opens a snapshot through a private mount (a backup app
too) also leaves it attached on the host, where it can no longer be deleted. The
shipped Unraid template sets RW/Slave; on an existing install edit the
container, set App Data to **Access Mode: RW/Slave**, Apply (recreates the
container, nothing is lost). Details and the check: `docs/unraid.md`.

## Asking Cody how backups are doing

`GET /api/backup/status` (row in `docs/api.md`). Needs an **administrator**:
a signed-in admin, an admin's personal access token, or Basic auth on an
instance that has the built-in account. A member gets 403; no credential 401.

```bash
curl -s -H "Authorization: Bearer $CODY_PAT" https://cody.example/api/backup/status
```

(Mint the token in Settings → Account → Access tokens, as an admin. Treat it
like a password; give Natekup its own.)

The answer, abbreviated:

```json
{
  "v": 1,
  "generatedAt": "2026-12-20T10:00:00.000Z",
  "paths": { "state": "/data/agent", "projects": "/data/home",
             "trash": "/data/.cody-trash",
             "manifest": "/data/agent/backup-manifest.json" },
  "lastWrite": [ { "name": "Chats", "path": "…", "exists": true, "mtimeMs": 1766224800000 },
                 { "name": "Engine database", "path": "…", "exists": true, "mtimeMs": 1766224800000 },
                 { "name": "Accounts", "…": "…" },
                 { "name": "Projects list", "…": "…" },
                 { "name": "Home folder", "…": "…" } ],
  "manifest": { "…": "the manifest above" },
  "manifestOnDisk": true,
  "snapshots": { "available": true, "visible": true, "readable": true,
                 "count": 48, "newestAt": 1766223000000,
                 "newestName": "autosnap_2026-12-20_10:00:00_hourly",
                 "ageMs": 1800000, "stale": false, "roots": ["/data"] },
  "trash": { "exists": true, "entries": 3, "capped": false, "newestAt": 1766200000000 },
  "quietMoment": { "supported": false, "reason": "…" }
}
```

How to read it:

- Times are milliseconds since 1970 (`mtimeMs`, `newestAt`), `null` when there
  is none.
- `lastWrite`: when each kind of data last changed. If the newest snapshot is
  older than the last write, that write is not protected yet.
- `snapshots.visible`: the snapshot folder exists. `snapshots.readable`:
  a file inside the newest snapshot can actually be read. **`visible` true with
  `readable` false is the missing RW/Slave mount** (above); a restore from a
  snapshot cannot work until that is fixed. `stale` is true when the newest
  snapshot is older than two hours, or there is none (a stopped snapshot job).
  `available: false` means the snapshot check itself could not run (the reason
  is given); the rest of the answer is still good.
- `manifestOnDisk`: `false` means Cody has not written the manifest file yet
  (first moments after a first boot); `manifest` then shows what it would
  write.
- `quietMoment.supported` is always `false`: there is none, by design.

## USB stopgap (to remove once Natekup is live)

Until Natekup backs up the server, the owner keeps a manual copy on a USB
drive (see the homelab repo's notes). When Natekup's first full backup has been
restored once as a test, delete that stopgap and its notes. Do not run both.

## Proposal: dataset layout (not done; move nothing without a decision)

Today `/data` is one dataset, so one snapshot schedule and one retention cover
caches (huge, worthless) and chats (small, priceless) alike, and a rollback of
the whole dataset also rolls back unrelated things. A cleaner shape, as
separate datasets mounted at the same paths:

| Dataset | Mounted at | Snapshots | Backed up |
| --- | --- | --- | --- |
| `cody/state` | `/data/agent` (minus `tools/`, `cody-data-scratch/`, `cache/`) | hourly 48, daily 30, weekly 8 | yes, off-box |
| `cody/projects` | `/data/home` | hourly 48, daily 14 | yes, off-box |
| `cody/throwaway` | caches, scratch, `tools/` downloads, trash | none, or short | **never** |

Caches never get a snapshot or a backup, which also stops them from filling the
snapshot space: every snapshot keeps whatever cache files existed at that
moment, so churny folders such as `node_modules` and build caches are the
likeliest reason a busy dataset (86% full today) holds far more than its data.

Safe migration of one folder (do it per dataset, state last):

1. Stop the container (Docker tab → Stop). Take a manual snapshot of the whole
   dataset first: `zfs snapshot nvme/appdata/cody@pre-split`.
2. `zfs create nvme/appdata/cody-state` (a sibling, not yet mounted over the
   old folder).
3. `rsync -aHAX --info=progress2 /mnt/nvme/appdata/cody/agent/ /mnt/nvme/appdata/cody-state/`,
   then run the same command again with `--checksum --dry-run` and expect an
   empty list: that is the verify.
4. Rename the old folder to `agent.old`, set the new dataset's mountpoint to
   `/mnt/nvme/appdata/cody/agent`, start the container, check chats and
   `GET /api/backup/status`.
5. Rollback at any step before deleting `agent.old`: stop, unmount the new
   dataset, rename `agent.old` back, start. Delete `agent.old` and the
   `@pre-split` snapshot only after a week of normal use.

Child datasets under a dataset the container mounts also need RW/Slave to be
visible with their own snapshots inside the container.
