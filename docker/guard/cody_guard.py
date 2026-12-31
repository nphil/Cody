"""Cody's delete guard: the ONE place the rules live (stdlib only, Python 3.11).

Used by the `rm`, `find`, `rsync` and `git` wrappers (installed over the real
binaries in the image, which are kept as `/usr/lib/cody-guard/<name>.real`) and by
the Python hook (`sitecustomize_cody.py`). Rules and gaps: docs/agents/safety.md.

Environment (all optional; tests override them so nothing real is ever touched):
  CODY_WORKSPACE        the chat's project root (exempt from trash, but not the root itself)
  CODY_SCRATCH, TMPDIR, CODY_DATA_SCRATCH   the chat's scratch folders (exempt)
  CODY_SESSION_ID       written into the audit log
  CODY_TRASH_DIR        trash root (default <data>/.cody-trash)
  CODY_GUARD_LOG        audit log (default <agent>/cody-guard/audit.jsonl)
  CODY_GUARD_DATA       the data volume (default /data); CODY_GUARD_AGENT_DIR (default <data>/agent)
  CODY_GUARD_TMP        the shared temp folder (default /tmp; tests move it)
  CODY_GUARD_MODE       "block-only": never trash, real delete (build workers)
  CODY_JOB_MAPPED=1, CODY_MAPPED_ROOT   set by a worker job: the project there is the job's own throwaway copy
  CODY_GUARD_<TOOL>_REAL   path of the real binary (rm, find, rsync, git)
  CODY_APPROVAL_ENDPOINT / CODY_APPROVAL_TOKEN   one-tap approval for force-push
  CODY_OWNER_OK          words from the message in which the person already allowed this push (Cody checks them)
"""
import os
import re
import sys

KEPT = "/usr/lib/cody-guard"
COUNT_CAP = 100_000
HEX12 = re.compile(r"^[0-9a-f]{12}$")

# Folder names whose whole content is rebuilt by a tool (mirrors lib/disk/usage-rules.ts).
CACHE_NAMES = frozenset({"node_modules", "__pycache__", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache",
                         ".pytest_cache", ".mypy_cache", ".ruff_cache", ".zig-cache"})
HOME_CACHES = (".cache", ".npm/_cacache", ".npm/_logs", ".cargo/registry", ".cargo/git", ".bun/install/cache",
               ".gradle/caches", ".m2/repository", ".pnpm-store", ".nuget/packages")
# Folders under ~/.cache that hold installed programs, not downloads.
INSTALLED_UNDER_CACHE = frozenset({"toolchains", "toolchain", "sdk", "sdks", "venv", "venvs", "bin", "nvm", "rustup",
                                   "pyenv", "fnm", "volta", "android-sdk"})
SYSTEM_EXACT = ("/usr/bin", "/usr/lib", "/usr/local", "/usr/share", "/usr/sbin", "/usr/include", "/var/lib",
                "/var/log", "/usr/local/bin", "/usr/local/lib", KEPT)
HINT = "If a variable was empty, check it: CODY_SCRATCH is the chat's scratch folder."


# ---------------------------------------------------------------- configuration
class Cfg:
    def __init__(self):
        e = os.environ
        self.data = os.path.normpath(e.get("CODY_GUARD_DATA") or "/data")
        self.agent = os.path.normpath(e.get("CODY_GUARD_AGENT_DIR") or os.path.join(self.data, "agent"))
        self.home = os.path.normpath(e.get("HOME") or os.path.join(self.data, "home"))
        self.data_home = os.path.join(self.data, "home")
        self.trash = os.path.normpath(e.get("CODY_TRASH_DIR") or os.path.join(self.data, ".cody-trash"))
        self.log = e.get("CODY_GUARD_LOG") or os.path.join(self.agent, "cody-guard", "audit.jsonl")
        self.zfs = os.path.join(self.data, ".zfs")
        self.tmp = os.path.normpath(e.get("CODY_GUARD_TMP") or "/tmp")
        self.session = e.get("CODY_SESSION_ID", "")
        self.mode = e.get("CODY_GUARD_MODE", "")
        self.fixed = {self.data, self.data_home, self.home, self.agent, self.trash}
        self.workspace = self._root(e.get("CODY_WORKSPACE"))
        self.data_scratch = self._root(e.get("CODY_DATA_SCRATCH"))
        # A project in a chat's scratch lies under the agent folder, also where a job sees its copy of it.
        self.job_copy = self._root(e.get("CODY_MAPPED_ROOT")) if e.get("CODY_JOB_MAPPED") == "1" and e.get("CODY_JOB_DIR") else None
        free = []
        for name in ("CODY_SCRATCH", "TMPDIR", "CODY_DATA_SCRATCH"):
            r = self._root(e.get(name))
            if r and r not in free:
                free.append(r)
        self.scratch = free
        # omp's per-session `local://` folder and artifacts dir: agents delete inside them on purpose.
        extra = []
        # omp passes a JSON object {"local": "<dir>"}. PI_ARTIFACTS_DIR is NOT exempt: it is the session
        # folder itself, which holds the helpers' transcripts.
        try:
            import json
            roots = json.loads(e.get("PI_EVAL_LOCAL_ROOTS") or "{}")
        except ValueError:
            roots = {}
        for part in roots.values() if isinstance(roots, dict) else ():
            r = self._root(part.strip()) if isinstance(part, str) else None
            if r:
                extra.append(r)
        self.local_roots = extra

    def _root(self, value):
        """A configured root, only if it cannot make something important look exempt."""
        if not value or not os.path.isabs(value):
            return None
        r = os.path.realpath(value)
        if r.count("/") < 2 or r in self.fixed or r == "/tmp":
            return None
        return r


def in_session_local(t, c):
    """Strictly inside omp's `<agent>/sessions/<cwd-slug>/<session>/local` folder or a PI_EVAL_LOCAL_ROOTS value.
    The session folders and their .jsonl files are not."""
    for r in c.local_roots:
        if strictly_within(t, r):
            return True
    prefix = c.agent + "/sessions/"
    if t.startswith(prefix):
        parts = t[len(prefix):].split("/")
        return len(parts) > 3 and parts[2] == "local"
    return False


def within(path, root):
    return path == root or path.startswith(root + "/")


def strictly_within(path, root):
    return path.startswith(root + "/")


# ---------------------------------------------------------------- path resolution
def resolve(p, cwd=None):
    """The real target an operand names. `rm` removes a link, not what it points to, so the last
    component is kept as is, unless the operand says directory (trailing slash, `.`, `..`)."""
    if not os.path.isabs(p):
        p = os.path.join(cwd or os.getcwd(), p)
    stripped = p.rstrip("/")
    if not stripped:
        return "/"
    last = os.path.basename(stripped)
    if stripped != p or last in (".", ".."):
        return os.path.realpath(p)
    return os.path.join(os.path.realpath(os.path.dirname(stripped)), last)


# ---------------------------------------------------------------- rules
def is_cache(t, c):
    """Rebuildable cache: real delete (logged), never trashed."""
    parts = t.split("/")
    for i in range(len(parts) - 1, 0, -1):
        name = parts[i]
        if name in CACHE_NAMES:
            return True
        if name == "target" and os.path.exists("/".join(parts[:i]) + "/Cargo.toml"):
            return True
    for rel in HOME_CACHES:
        base = os.path.join(c.home, rel)
        if within(t, base):
            if rel == ".cache":
                below = t[len(base) + 1:].split("/")[0] if t != base else ""
                if below in INSTALLED_UNDER_CACHE:
                    continue
            return True
    d = t
    for _ in range(8):  # CACHEDIR.TAG in the item or one of the folders above it
        if d.count("/") < 2:
            break
        if os.path.exists(d + "/CACHEDIR.TAG"):
            return True
        d = os.path.dirname(d)
    return False


def protected_reason(t, c, single=False):
    """Why this target may never be deleted, or None. `single` = one file or an empty folder (Python's
    os.remove/os.rmdir): only the names themselves and the engine database are protected."""
    if t == "/":
        return "the root folder"
    if t == c.data:
        return "Cody's data"
    if os.path.dirname(t) == c.data:
        return "Cody's or the host's state (a top-level folder of the data disk)"
    for secret in ("ssh", ".tailscale_state"):
        if within(t, os.path.join(c.data, secret)):
            return "the host's SSH keys or Tailscale login" if secret == "ssh" else "the Tailscale login"
    if os.path.dirname(t) == "/":
        return "a top-level folder of the system"
    if t in SYSTEM_EXACT:
        return "a system folder"
    if t == c.trash:
        return "the trash"
    if within(t, c.zfs):
        return "Cody's backup snapshots"
    if t == c.data_home:
        return "Cody's data (the projects folder)"
    if t == c.home:
        return "the home folder"
    if t == c.agent:
        return "Cody's data and settings"
    if strictly_within(t, c.agent):
        if in_session_local(t, c):
            return None
        if single:
            return "the engine database" if os.path.basename(t).startswith("agent.db") else None
        if c.job_copy and strictly_within(t, c.job_copy):
            return None
        ds = c.data_scratch
        if ds and c.agent != ds and within(t, ds):
            return None
        if is_cache(t, c):
            return None
        return "Cody's data and settings"
    return None


def classify(t, c):
    """-> ("block", why) | ("free", "") | ("cache", "") | ("trash", "")"""
    why = protected_reason(t, c)
    if why:
        return "block", why
    for r in c.scratch:
        if within(t, r):
            return "free", ""
    if strictly_within(t, c.tmp) or (c.tmp == "/tmp" and strictly_within(t, "/var/tmp")):
        return "free", ""
    if c.workspace and strictly_within(t, c.workspace):
        return "free", ""
    if c.job_copy and strictly_within(t, c.job_copy):
        return "free", ""
    if in_session_local(t, c):
        return "free", ""
    if is_cache(t, c) or within(t, c.trash):
        return "cache", ""
    return "trash", ""


def block_message(tool, target, why):
    return "%s: blocked: '%s' is protected (%s). %s" % (tool, target, why, HINT)


def refuse(tool, blocked, tail=""):
    """Say once what was refused and why; nothing was deleted."""
    for target, why in blocked:
        sys.stderr.write("%s: blocked: '%s' is protected (%s).\n" % (tool, target, why))
    sys.stderr.write("%s: nothing was deleted.%s %s\n" % (tool, tail, HINT))


# ---------------------------------------------------------------- audit log, trash
def audit(c, tool, argv, targets, action, reason, files=None, extra=None):
    try:
        import json
        import time
        entry = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "session": c.session,
                 "workspace": os.environ.get("CODY_WORKSPACE", ""), "tool": tool, "argv": list(argv),
                 "targets": list(targets)[:50], "files": files, "action": action, "reason": reason}
        if extra:
            entry.update(extra)
        os.makedirs(os.path.dirname(c.log), exist_ok=True)
        fd = os.open(c.log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(fd, (json.dumps(entry) + "\n").encode())
        finally:
            os.close(fd)
    except Exception:
        pass


def count_tree(path, cap=COUNT_CAP):
    """-> (entries, bytes, capped). Never follows links."""
    files = size = 0
    try:
        st = os.lstat(path)
    except OSError:
        return 0, 0, False
    import stat as _stat
    if not _stat.S_ISDIR(st.st_mode):
        return 1, st.st_size, False
    stack = [path]
    while stack:
        d = stack.pop()
        try:
            with os.scandir(d) as it:
                for entry in it:
                    files += 1
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
                        else:
                            size += entry.stat(follow_symlinks=False).st_size
                    except OSError:
                        pass
                    if files >= cap:
                        return files, size, True
        except OSError:
            pass
    return files, size, False


def same_device(path, trash_root):
    try:
        os.makedirs(trash_root, 0o700, exist_ok=True)
        return os.lstat(path).st_dev == os.stat(trash_root).st_dev
    except OSError:
        return False


def trash_paths(paths, c, tool, argv):
    """Move each existing path into ONE new trash entry. -> (id, moved:[item], failed:[path])."""
    import json
    import secrets
    import time
    tid = time.strftime("%Y%m%dT%H%M%S", time.gmtime()) + "-" + secrets.token_hex(3)
    entry = os.path.join(c.trash, tid)
    items, failed = [], []
    for n, p in enumerate(paths):
        if not same_device(p, c.trash):
            failed.append(p)
            continue
        try:
            os.makedirs(entry, 0o700, exist_ok=True)
            files, size, capped = count_tree(p)
            stored = os.path.join(entry, "%d-%s" % (n, os.path.basename(p) or "item"))
            os.rename(p, stored)
            items.append({"original": p, "stored": stored, "files": files, "bytes": size, "capped": capped})
        except OSError:
            failed.append(p)
    if items:
        meta = {"id": tid, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "session": c.session,
                "workspace": os.environ.get("CODY_WORKSPACE", ""), "argv": [tool] + list(argv), "items": items}
        try:
            with open(os.path.join(entry, "meta.json"), "w") as f:
                json.dump(meta, f)
        except OSError:
            pass
    return tid, items, failed


def fmt_files(item):
    return ("%d+" % COUNT_CAP) if item.get("capped") else str(item["files"])


def real_bin(name):
    return os.environ.get("CODY_GUARD_%s_REAL" % name.upper()) or os.path.join(KEPT, name + ".real")


def run_real(name, args):
    """Replace this process with the real binary."""
    real = real_bin(name)
    try:
        os.execv(real, [name] + list(args))
    except OSError as error:
        sys.stderr.write("%s: cannot start (%s)\n" % (name, error.strerror))
        sys.exit(127)


def call_real(name, args):
    import subprocess
    return subprocess.call([real_bin(name)] + list(args))


# ---------------------------------------------------------------- rm
RM_LONG_FLAGS = {"--force": "f", "--recursive": "r", "--dir": "d", "--verbose": "v", "--one-file-system": "",
                 "--no-preserve-root": "", "--preserve-root": "", "--interactive": "i"}


def parse_rm(args):
    flags = set()
    operands = []
    opts = []
    unknown = False
    end = False
    for a in args:
        if end or a == "-" or not a.startswith("-"):
            operands.append(a)
        elif a == "--":
            end = True
        elif a.startswith("--"):
            opts.append(a)
            name = a.split("=", 1)[0]
            if name in ("--help", "--version"):
                flags.add("passthrough")
            elif name in RM_LONG_FLAGS or name.startswith("--preserve-root"):
                if RM_LONG_FLAGS.get(name):
                    flags.add(RM_LONG_FLAGS[name])
            elif name == "--interactive":
                flags.add("i")
            else:
                unknown = True
        else:
            opts.append(a)
            for ch in a[1:]:
                if ch in "fdvx":
                    flags.add(ch)
                elif ch in "rR":
                    flags.add("r")
                elif ch in "iI":
                    flags.add("i")
                else:
                    unknown = True
    return flags, operands, opts, unknown


def rm_main(args):
    c = Cfg()
    flags, operands, opts, unknown = parse_rm(args)
    if "passthrough" in flags or not operands:
        run_real("rm", args)
    plan = []  # (operand, resolved, kind)
    blocked = []
    for op in operands:
        if op == "":
            plan.append((op, "", "real"))
            continue
        t = resolve(op)
        kind, why = classify(t, c)
        if kind == "block":
            blocked.append((t, why))
        plan.append((op, t, kind))
    if blocked:
        refuse("rm", blocked)
        audit(c, "rm", args, [t for t, _ in blocked], "blocked", blocked[0][1])
        sys.exit(1)

    simple = unknown or "i" in flags or c.mode == "block-only"
    real_ops, trash_ops = [], []
    refused = 0
    for op, t, kind in plan:
        last = os.path.basename(op.rstrip("/"))
        if last in (".", "..") and kind != "free":
            sys.stderr.write("rm: refusing to remove '.' or '..' directory: skipping '%s'\n" % op)
            refused = 1
            continue
        dir_slash = op.endswith("/") and os.path.islink(t)
        if kind == "trash" and not simple and not dir_slash:
            trash_ops.append((op, t))
        else:
            real_ops.append((op, t, kind))

    caches = [t for _, t, kind in real_ops if kind == "cache" and t]
    forced = [t for _, t, kind in real_ops if kind == "trash" and t]
    if caches:
        audit(c, "rm", args, caches, "deleted", "rebuildable cache")
    if forced:
        audit(c, "rm", args, forced, "deleted", "block-only mode" if c.mode == "block-only" else "interactive or unrecognised options, or a folder reference")

    rc = refused
    if trash_ops:
        rc = max(rc, trash_rm(c, args, flags, opts, trash_ops))
    if real_ops:
        real_args = opts + ["--"] + [op for op, _, _ in real_ops]
        if not trash_ops:
            run_real("rm", real_args)
        rc = max(rc, call_real("rm", real_args))
    sys.exit(rc)


def trash_rm(c, args, flags, opts, ops):
    force, recursive, dirs, verbose = "f" in flags, "r" in flags, "d" in flags, "v" in flags
    rc = 0
    movable = []
    for op, t in ops:
        try:
            st = os.lstat(t)
        except OSError:
            if not force:
                sys.stderr.write("rm: cannot remove '%s': No such file or directory\n" % op)
                rc = 1
            continue
        import stat as _stat
        if _stat.S_ISDIR(st.st_mode) and not recursive:
            if not dirs:
                sys.stderr.write("rm: cannot remove '%s': Is a directory\n" % op)
                rc = 1
                continue
            if os.listdir(t):
                sys.stderr.write("rm: cannot remove '%s': Directory not empty\n" % op)
                rc = 1
                continue
        movable.append((op, t))
    if not movable:
        return rc
    tid, items, failed = trash_paths([t for _, t in movable], c, "rm", args)
    if items:
        shown = ", ".join("'%s' (%s files)" % (i["original"], fmt_files(i)) for i in items[:5])
        more = "" if len(items) <= 5 else " and %d more" % (len(items) - 5)
        sys.stderr.write("rm: moved to the trash instead of deleting: %s%s. Undo: cody-trash restore %s\n" % (shown, more, tid))
        audit(c, "rm", args, [i["original"] for i in items], "trashed", "outside the chat's workspace",
              files=sum(i["files"] for i in items), extra={"trashId": tid})
        if verbose:
            for i in items:
                sys.stdout.write("removed '%s'\n" % i["original"])
    if failed:
        # Another filesystem (or the trash is unusable): delete for real, and say so in the log.
        audit(c, "rm", args, failed, "deleted", "trash not possible (other filesystem)")
        rc = max(rc, call_real("rm", opts + ["--"] + failed))
    return rc


# ---------------------------------------------------------------- find
def find_starts(args):
    i = 0
    while i < len(args):
        a = args[i]
        if a in ("-H", "-L", "-P") or (a.startswith("-O") and len(a) > 2):
            i += 1
        elif a == "-D":
            i += 2
        else:
            break
    starts = []
    while i < len(args) and not (args[i].startswith("-") or args[i] in ("(", ")", "!", ",")):
        starts.append(args[i])
        i += 1
    return starts or ["."]


def find_main(args):
    if "-delete" not in args:
        run_real("find", args)
    c = Cfg()
    seen, blocked, outside = [], [], []
    for s in find_starts(args):
        t = os.path.realpath(s if os.path.isabs(s) else os.path.join(os.getcwd(), s))
        seen.append(t)
        why = protected_reason(t, c)
        if why:
            blocked.append((t, why))
        elif classify(t, c)[0] != "free":
            outside.append(t)
    if blocked:
        refuse("find -delete", blocked, " Start from a narrower folder.")
        audit(c, "find", args, [t for t, _ in blocked], "blocked", blocked[0][1])
        sys.exit(1)
    if outside:
        audit(c, "find", args, outside, "deleted", "find -delete outside the chat's workspace")
    run_real("find", args)


# ---------------------------------------------------------------- rsync
RSYNC_VALUE_OPTS = frozenset({"-e", "--rsh", "--rsync-path", "--exclude", "--include", "--exclude-from", "--include-from",
                              "--files-from", "-f", "--filter", "--log-file", "--partial-dir", "-T", "--temp-dir",
                              "--compare-dest", "--copy-dest", "--link-dest", "--backup-dir", "--block-size", "-B",
                              "--port", "--address", "--sockopts", "--bwlimit", "--max-size", "--min-size", "--timeout",
                              "--contimeout", "--chmod", "--chown", "--usermap", "--groupmap", "-M", "--remote-option",
                              "--out-format", "--log-file-format", "--password-file", "--read-batch", "--write-batch",
                              "--only-write-batch", "--modify-window", "--max-delete", "--info", "--debug", "--stop-after",
                              "--stop-at", "--protect-args-from", "--iconv", "-@"})


def is_delete_flag(a):
    return a == "--del" or a.startswith("--delete")


def rsync_main(args):
    if not any(is_delete_flag(a) for a in args):
        run_real("rsync", args)
    c = Cfg()
    operands = []
    skip = False
    end = False
    for a in args:
        if skip:
            skip = False
        elif end or not a.startswith("-") or a == "-":
            operands.append(a)
        elif a == "--":
            end = True
        elif a in RSYNC_VALUE_OPTS:
            skip = True
    if len(operands) < 2:
        run_real("rsync", args)
    dest = operands[-1]
    if dest.startswith("rsync://") or re.match(r"^[^/]*:", dest):
        audit(c, "rsync", args, [dest], "deleted", "rsync --delete to a remote destination")
        run_real("rsync", args)
    t = os.path.realpath(dest if os.path.isabs(dest) else os.path.join(os.getcwd(), dest))
    why = protected_reason(t, c)
    if why:
        refuse("rsync --delete", [(t, why)])
        audit(c, "rsync", args, [t], "blocked", why)
        sys.exit(1)
    if classify(t, c)[0] != "free":
        audit(c, "rsync", args, [t], "deleted", "rsync --delete outside the chat's workspace")
    run_real("rsync", args)


# ---------------------------------------------------------------- git push
GIT_GLOBAL_VALUE = frozenset({"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--exec-path",
                              "--config-env", "--attr-source"})
PUSH_VALUE = frozenset({"--push-option", "--repo", "--receive-pack", "--exec", "--recurse-submodules"})
PUSH_FORCE = frozenset({"--force", "--force-with-lease", "--force-if-includes", "--delete"})
PUSH_BULK = frozenset({"--mirror", "--prune", "--all", "--branches"})
PUSH_TAGS = frozenset({"--tags", "--follow-tags"})
PUSH_OTHER = frozenset({"--dry-run", "--quiet", "--verbose", "--porcelain", "--progress", "--verify", "--thin", "--atomic",
                        "--set-upstream", "--signed", "--ipv4", "--ipv6"})
PUSH_KNOWN = PUSH_VALUE | PUSH_FORCE | PUSH_BULK | PUSH_TAGS | PUSH_OTHER
# Branches that hold a main version or a release, whatever the server calls its default.
MAIN_BRANCH = re.compile(r"(main|master|trunk|production|stable)$", re.I)
RELEASE_BRANCH = re.compile(r"(releases?([/_-].*)?|v?\d+(\.(\d+|x))*)$", re.I)


def git_parse(args):
    """-> (subcommand, index of its first arg, dir given by -C)"""
    i = 0
    workdir = None
    while i < len(args):
        a = args[i]
        if a in GIT_GLOBAL_VALUE:
            if a == "-C" and i + 1 < len(args):
                d = args[i + 1]
                workdir = d if workdir is None or os.path.isabs(d) else os.path.join(workdir, d)
            i += 2
        elif a.startswith("-"):
            i += 1
        else:
            return a, i + 1, workdir
    return None, len(args), workdir


class Push:
    """What the arguments of `git push` ask for."""

    def __init__(self, rest):
        self.force = False    # it may overwrite or delete something
        self.bulk = False     # every branch, not named ones
        self.tags = False
        self.dry = False
        self.doubt = False    # something this does not understand
        self.probe = []       # the same arguments without --quiet, for the dry run
        self.repo = None
        words = []
        i = 0
        end = False
        while i < len(rest):
            a = rest[i]
            i += 1
            if end or a == "-" or not a.startswith("-"):
                words.append(a)
                self.probe.append(a)
            elif a == "--":
                end = True
                self.probe.append(a)
            elif a.startswith("--"):
                i = self.long(a, rest, i)
            else:
                i = self.short(a, rest, i)
        self.remote = words[0] if words else self.repo
        self.refs = words[1:]
        for ref in self.refs:
            if ref[:1] in ("+", ":"):
                self.force = True
            if "*" in ref or ref in (":", "+:"):
                self.bulk = True

    def long(self, a, rest, i):
        name, eq, value = a.partition("=")
        if name.startswith("--no-"):
            self.probe.append(a)
            if name.startswith("--no-d"):  # --no-dry-run would make the dry run a real push
                self.doubt = True
            return i
        if name not in PUSH_KNOWN:  # git takes any unique beginning of an option
            fits = [k for k in PUSH_KNOWN if k.startswith(name)]
            if len(fits) != 1:
                self.probe.append(a)
                self.doubt = True
                return i
            name = fits[0]
        if name == "--quiet":
            return i
        self.probe.append(a)
        if name in PUSH_VALUE and not eq:
            value = rest[i] if i < len(rest) else ""
            self.probe += rest[i:i + 1]
            i += 1
        if name == "--repo":
            self.repo = value
        elif name == "--recurse-submodules" and value not in ("no", "check"):
            self.doubt = True
        elif name == "--dry-run":
            self.dry = True
        elif name in PUSH_FORCE:
            self.force = True
        elif name in PUSH_TAGS:
            self.tags = True
        elif name in PUSH_BULK:
            self.bulk = True
            if name in ("--mirror", "--prune"):
                self.force = True
                self.tags = self.tags or name == "--mirror"
        return i

    def short(self, a, rest, i):
        kept = "-"
        for at, letter in enumerate(a[1:], 1):
            if letter == "o":  # the rest of the word, or the next word, is its value
                kept += a[at:]
                self.probe.append(kept)
                if at == len(a) - 1:
                    self.probe += rest[i:i + 1]
                    i += 1
                return i
            if letter == "q":
                continue
            kept += letter
            if letter in "fd":
                self.force = True
            elif letter == "n":
                self.dry = True
            elif letter not in "uv46":
                self.doubt = True
        if kept != "-":
            self.probe.append(kept)
        return i


def hide_login(text):
    """A web address may carry a password or token before the @."""
    return re.sub(r"(\w://)[^/@\s]+@", r"\1", text)


def git_ask(base, args, timeout=60):
    """Run the real git quietly, never asking for a password. -> (exit code, stdout, stderr)"""
    import subprocess
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", LC_ALL="C")
    r = subprocess.run([real_bin("git")] + base + args, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                       errors="replace", timeout=timeout, env=env)
    return r.returncode, r.stdout, r.stderr


def push_urls(base, remote):
    """The addresses a push goes to; [] when there is no telling."""
    def config(key):
        return git_ask(base, ["config", "--get", key], 10)[1].strip()
    if not remote:
        branch = git_ask(base, ["symbolic-ref", "--short", "-q", "HEAD"], 10)[1].strip()
        remote = (branch and config("branch.%s.pushRemote" % branch)) or config("remote.pushDefault") \
            or (branch and config("branch.%s.remote" % branch)) or "origin"
    code, out, _ = git_ask(base, ["remote", "get-url", "--push", "--all", remote], 10)
    return out.split("\n")[:-1] if code == 0 else [remote]


def project_name(url):
    """'LumaBrowser on git.nateshome.net' for a remote's address."""
    m = re.match(r"\w+://(?:[^/@]*@)?([^/:]+)(?::\d+)?/(.*)$", url) or re.match(r"(?:[^/@:]+@)?([^/:]+):(?!/)(.*)$", url)
    host, path = m.groups() if m else ("", url)
    name = os.path.basename(path.rstrip("/"))
    name = name[:-4] if name.endswith(".git") else name
    return (name or "this project") + (" on " + host if host else "")


def project_id(url):
    """'github.com/nphil/openthings' for a remote's address: what a permission is given for. The path itself for a folder."""
    m = re.match(r"\w+://(?:[^/@]*@)?([^/:]+)(?::\d+)?/(.*)$", url) or re.match(r"(?:[^/@:]+@)?([^/:]+):(?!/)(.*)$", url)
    whole = "/".join(m.groups()) if m else url
    whole = whole.rstrip("/")
    return (whole[:-4] if whole.endswith(".git") else whole).lower()


def push_project(base, push):
    """-> (the one project a push goes to, it is the chat's own); '' when there is no telling or it is more than one."""
    try:
        found = {project_id(url) for url in push_urls(base, push.remote)}
        if len(found) != 1:
            return "", False
        chat = ["-C", os.environ.get("CODY_WORKSPACE") or "."]
        return min(found), any(found == {project_id(url)} for name in git_ask(chat, ["remote"], 10)[1].split()
                               for url in push_urls(chat, name))
    except Exception:
        return "", False


def held_refs(base, push):
    """What every branch and tag there points to now, so that an overwritten one can be named later. {} when it does not say."""
    try:
        lines = git_ask(base, ["ls-remote", push_urls(base, push.remote)[0]])[1].split("\n")
        return dict(reversed(line.split("\t", 1)) for line in lines[:400] if "\t" in line and not line.endswith("^{}"))
    except Exception:
        return {}


def judge_push(base, push):
    """What a push that may overwrite something would really do, from git's own dry run and the server.
    -> ("run", None): nothing is lost. ("side", {ref: commit}): named side branches only, with what they hold now.
       ("fail", (code, text)): git refuses it anyway. ("ask", title): a main version, a release, a whole project, or no telling."""
    unsure = ("ask", "Allow this force-push?")
    try:
        if push.dry and not push.doubt:
            return "run", None
        urls = push_urls(base, push.remote)
        of = " of " + project_name(urls[0])
        if push.bulk:
            both = push.tags or any("refs/tags/" in r or r.lstrip("+").startswith("refs/*") for r in push.refs)
            return "ask", "Overwrite every branch%s%s?" % (" and version tag" if both else "", of)
        if push.tags:
            return "ask", "Overwrite version tags%s?" % of
        if push.doubt:
            return unsure
        code, out, err = git_ask(base, ["push", "--dry-run", "--porcelain", "--no-verify"] + push.probe)
        changes = []
        for line in out.split("\n"):
            part = line.split("\t")
            if len(part) >= 3 and len(part[0]) == 1 and ":" in part[1]:
                changes.append((part[0], part[1].rsplit(":", 1)[1]))
        if code != 0 and not any(flag in " +-" for flag, _ in changes):
            return "fail", (code, out + err)
        if code == 0 and "Done" not in out.split("\n"):
            return unsure
        losing = [(flag, ref) for flag, ref in changes if flag not in "=*"]  # = is up to date, * is new
        if not losing:
            return "run", None
        before = {}
        for url in urls:
            code, out, _ = git_ask(base, ["ls-remote", "--symref", url, "HEAD"] + [ref for _, ref in losing])
            held = dict(reversed(line.split("\t", 1)) for line in out.split("\n") if "\t" in line and not line.startswith("ref: "))
            head = re.search(r"^ref: refs/heads/(.+)\tHEAD$", out, re.M)
            if code != 0 or not head:
                return unsure
            for flag, ref in losing:
                verb = "Delete" if flag == "-" else "Overwrite"
                of = " of " + project_name(url)
                name = ref[len("refs/heads/"):] if ref.startswith("refs/heads/") else ""
                if ref.startswith("refs/tags/"):
                    return "ask", "%s the version tag %s%s?" % (verb, ref[len("refs/tags/"):], of)
                if not name:
                    return "ask", "%s %s%s?" % (verb, ref, of)
                if name == head.group(1) or MAIN_BRANCH.match(name):
                    return "ask", "%s the main version%s%s?" % (verb, "" if name in ("main", "master") else " (%s)" % name, of)
                if RELEASE_BRANCH.match(name):
                    return "ask", "%s the release branch %s%s?" % (verb, name, of)
                if ref not in held:
                    return unsure
                before[ref if len(urls) == 1 else "%s %s" % (hide_login(url), ref)] = held[ref]
        return "side", before
    except Exception:  # a guard bug or a server that does not answer: the person decides
        return unsure


def git_main(args):
    sub, first, workdir = git_parse(args)
    if sub != "push":
        run_real("git", args)
    push = Push(args[first:])
    if not push.force:
        run_real("git", args)
    verdict, found = judge_push(args[:first - 1], push)
    if verdict == "run":
        run_real("git", args)
    if verdict == "fail":
        sys.stderr.write(found[1])
        sys.exit(found[0])
    c = Cfg()
    shown = [hide_login(a) for a in args]
    where = os.path.realpath(workdir or os.getcwd())
    if verdict == "side":
        audit(c, "git", shown, [where], "allowed", "side branch", extra={"before": found})
        for ref, commit in found.items():
            sys.stderr.write("git: %s was at %s before this push (kept in Cody's guard log).\n" % (ref, commit))
        run_real("git", args)
    token = os.environ.get("CODY_APPROVAL_TOKEN", "")
    endpoint = os.environ.get("CODY_APPROVAL_ENDPOINT", "")
    if not token or not endpoint:
        sys.stderr.write("git: blocked: this force-push needs the owner's OK (%s) Run it from a Cody chat so Cody can ask.\n" % found)
        audit(c, "git", shown, [where], "denied", "no approval channel")
        sys.exit(1)
    detail = "Folder: %s\nCommand: git %s" % (where, " ".join(shown))
    if found == "Allow this force-push?":
        detail = "Cody could not tell what it would overwrite.\n" + detail
    base = args[:first - 1]
    asked = {"kind": "force_push", "title": found[:160], "detail": detail}
    words = os.environ.pop("CODY_OWNER_OK", "").strip()[:500]
    if words:
        asked["words"] = words
        asked["project"], asked["own"] = push_project(base, push)
    else:
        sys.stderr.write("git: waiting for the owner's tap in the chat (10 minutes at most). If they typed in this chat, in the last "
                         "12 hours, that this may be overwritten, stop and quote them: CODY_OWNER_OK='<their exact words>' git push ...\n")
        sys.stderr.flush()
    approved, reason = ask_approval(endpoint, token, asked)
    if approved:
        audit(c, "git", shown, [where], "approved", "owner's words: " + words if reason == "own_words" else "owner tapped Yes",
              extra={"before": held_refs(base, push)})
        run_real("git", args)
    audit(c, "git", shown, [where], "denied", reason)
    sys.stderr.write("git: blocked: the force-push was not approved (%s). Nothing was pushed.\n" % reason)
    sys.exit(1)


def ask_approval(endpoint, token, asked):
    """-> (approved, how or why not): "own_words" when the owner's message was enough and nobody had to tap."""
    import json
    import urllib.request
    body = json.dumps(asked).encode()
    request = urllib.request.Request(endpoint, data=body, method="POST",
                                     headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=11 * 60) as response:
            answer = json.loads(response.read().decode() or "{}")
    except Exception as error:
        return False, "could not reach Cody (%s)" % type(error).__name__
    if answer.get("approved") is True:
        return True, str(answer.get("by") or "")
    return False, str(answer.get("reason") or "denied") + ("; " + answer["why"] if answer.get("why") else "")


# ---------------------------------------------------------------- Python hook
class Hook:
    SHELLS = frozenset({"sh", "bash", "dash", "zsh", "ash", "ksh"})
    DESTRUCTIVE = re.compile(r"(?<![\w-])(rm|rmdir|shred|mv|dd)(?![\w-])|-delete\b|--delete\b|\bunlink\b")
    VAR = re.compile(r"\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(:?[-=?+][^}]*)?\})")
    SHELL_OWN = frozenset({"RANDOM", "LINENO", "PPID", "UID", "EUID", "SECONDS", "IFS", "OPTIND", "OPTARG", "BASHPID",
                           "HOSTNAME", "PWD", "OLDPWD", "SHLVL", "REPLY", "BASH_SOURCE", "FUNCNAME", "PIPESTATUS", "HOME",
                           "PATH", "USER", "SHELL", "TERM", "LANG"})

    def __init__(self):
        self.c = Cfg()
        self.deleted = []
        self.count = 0
        self.registered = False
        self.busy = False

    # --- environment from the chat's file
    @staticmethod
    def fill_env():
        tmp = os.environ.get("TMPDIR", "")
        if not tmp or "CODY_SCRATCH" in os.environ and "CODY_WORKSPACE" in os.environ:
            return
        parts = tmp.rstrip("/").split("/")
        if len(parts) < 3 or parts[-2] != "cs" or not HEX12.match(parts[-1]):
            return
        try:
            import json
            with open(os.path.join(tmp, ".cody-env.json")) as f:
                data = json.load(f)
            values = data.get("env") if isinstance(data, dict) and data.get("v") == 1 else None
            if isinstance(values, dict):
                for key, value in values.items():
                    if key.startswith("CODY_") and isinstance(value, str) and key not in os.environ:
                        os.environ[key] = value
        except Exception:
            pass

    # --- shell command strings
    def check_shell(self, command, env):
        if not self.DESTRUCTIVE.search(command):
            return
        assigned = set(re.findall(r"(?<![\w$])([A-Za-z_][A-Za-z0-9_]*)\+?=", command))
        assigned.update(re.findall(r"\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\b", command))
        assigned.update(re.findall(r"\bread\s+(?:-\w+\s+)*([A-Za-z_][A-Za-z0-9_]*)", command))
        source = os.environ
        if env is not None:
            try:
                source = {os.fsdecode(k): os.fsdecode(v) for k, v in (env.items() if hasattr(env, "items") else [e.split(b"=", 1) if isinstance(e, bytes) else e.split("=", 1) for e in env])}
            except Exception:
                return
        for m in self.VAR.finditer(command):
            name = m.group(1) or m.group(2)
            modifier = m.group(3) or ""
            if name in assigned or name in self.SHELL_OWN or modifier:
                continue
            if name in source and source[name] != "":
                continue
            raise PermissionError(
                "blocked: this command deletes using $%s, but %s is %s here, so the path would be empty "
                "(an empty variable turned `rm -rf $VAR/*` into `rm -rf /*`). Set it first, or write ${%s:?} so the "
                "shell stops. CODY_SCRATCH is the chat's scratch folder." % (name, name, "empty" if name in source else "not set", name))

    @staticmethod
    def shell_command(args):
        try:
            if isinstance(args, (str, bytes)):
                return None
            argv = [os.fsdecode(a) for a in args]
        except Exception:
            return None
        if len(argv) >= 3 and os.path.basename(argv[0]) in Hook.SHELLS:
            for i in range(1, len(argv) - 1):
                a = argv[i]
                if a.startswith("-") and not a.startswith("--") and "c" in a[1:]:
                    return argv[i + 1]
                if not a.startswith("-"):
                    break
        return None

    # --- deletes
    def single(self, path):
        """os.remove / os.rmdir: block only the protected names; aggregate the rest outside the workspace."""
        c = self.c
        s = os.fsdecode(path)
        if os.path.isabs(s) and ".." not in s:
            for prefix in self.fast_prefixes():
                if s.startswith(prefix):
                    return
        t = resolve(s)
        why = protected_reason(t, c, single=True)
        if why:
            raise PermissionError(block_message("python", t, why).replace("python: blocked", "blocked"))
        if classify(t, c)[0] != "free":
            self.count += 1
            if len(self.deleted) < 20:
                self.deleted.append(t)
            if not self.registered:
                self.registered = True
                import atexit
                atexit.register(self.flush)

    def fast_prefixes(self):
        c = self.c
        cached = getattr(self, "_fast", None)
        if cached is None:
            cached = (c.tmp + "/",) + tuple(r + "/" for r in c.scratch) + ((c.workspace + "/",) if c.workspace else ())
            self._fast = cached
        return cached

    def flush(self):
        if self.count:
            audit(self.c, "python", [os.path.basename(sys.argv[0]) if sys.argv else "python"], self.deleted, "deleted",
                  "%d single-file delete(s) outside the chat's workspace" % self.count, files=self.count)
            self.count = 0

    def tree(self, path):
        t = resolve(os.fsdecode(path))
        kind, why = classify(t, self.c)
        if kind == "block":
            raise PermissionError(block_message("python", t, why).replace("python: blocked", "blocked"))
        return t, kind

    def audit_hook(self, event, args):
        try:
            if event == "os.remove" or event == "os.rmdir":
                self.single(args[0])
            elif event == "shutil.rmtree":
                self.tree(args[0])
            elif event == "subprocess.Popen":
                command = self.shell_command(args[1])
                if command is not None:
                    self.check_shell(command, args[3] if len(args) > 3 else None)
            elif event == "os.system":
                self.check_shell(os.fsdecode(args[0]), None)
            elif event == "os.posix_spawn":
                command = self.shell_command(args[1])
                if command is not None:
                    self.check_shell(command, args[2] if len(args) > 2 else None)
        except PermissionError:
            raise
        except Exception:
            pass  # a bug in the hook never stops the program

    def wrap_rmtree(self, shutil_module):
        original = shutil_module.rmtree
        hook = self

        def rmtree(path, ignore_errors=False, onerror=None, *, dir_fd=None, **kw):
            try:
                if dir_fd is None and not isinstance(path, int):
                    t, kind = hook.tree(path)
                    if kind == "trash" and hook.c.mode != "block-only" and os.path.lexists(t) and not os.path.islink(t):
                        tid, items, failed = trash_paths([t], hook.c, "python", ["shutil.rmtree", t])
                        if items:
                            sys.stderr.write("shutil.rmtree: moved to the trash instead of deleting: '%s' (%s files). "
                                             "Undo: cody-trash restore %s\n" % (t, fmt_files(items[0]), tid))
                            audit(hook.c, "python", ["shutil.rmtree", t], [t], "trashed", "outside the chat's workspace",
                                  files=items[0]["files"], extra={"trashId": tid})
                            return
                        audit(hook.c, "python", ["shutil.rmtree", t], [t], "deleted", "trash not possible (other filesystem)")
                    elif kind in ("cache", "trash"):
                        audit(hook.c, "python", ["shutil.rmtree", t], [t], "deleted",
                              "rebuildable cache" if kind == "cache" else "block-only mode")
            except PermissionError:
                raise
            except Exception:
                pass
            return original(path, ignore_errors, onerror, dir_fd=dir_fd, **kw)

        for attr in ("avoids_symlink_attacks",):
            if hasattr(original, attr):
                setattr(rmtree, attr, getattr(original, attr))
        shutil_module.rmtree = rmtree


def install():
    """Called once by sitecustomize. Never raises."""
    try:
        Hook.fill_env()
        hook = Hook()
        sys.addaudithook(hook.audit_hook)
        import shutil
        hook.wrap_rmtree(shutil)
    except Exception:
        pass


# ---------------------------------------------------------------- entry points
def main(argv):
    # argv = [<ignored>, tool, args...]
    tool = os.path.basename(argv[1]) if len(argv) > 1 else ""
    args = argv[2:]
    handlers = {"rm": rm_main, "find": find_main, "rsync": rsync_main, "git": git_main}
    if tool not in handlers:
        sys.stderr.write("cody_guard: unknown tool\n")
        return 2
    try:
        handlers[tool](args)
    except (SystemExit, KeyboardInterrupt):
        raise
    except Exception as error:  # a guard bug must never turn a safe command into a deleted one
        if tool == "rm":
            sys.stderr.write("rm: blocked: the delete guard hit an error (%s: %s); nothing was deleted.\n" % (type(error).__name__, error))
            return 1
        run_real(tool, args)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
