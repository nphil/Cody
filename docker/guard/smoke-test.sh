#!/bin/sh
# Delete-guard smoke test. Runs INSIDE a throwaway container built from the Cody image, with the REAL
# binaries behind the wrappers (CI: docker run --rm --entrypoint sh <image> /usr/lib/cody-guard/smoke-test.sh).
# It really tries to delete things; never run it on a machine you care about. Exits non-zero on any failure.
set -u
fail=0
ok() { echo "ok: $*"; }
bad() { echo "FAIL: $*" >&2; fail=1; }
check() { # check "name" <command...>: passes when the command succeeds
  name=$1; shift
  if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi
}

T=$(mktemp -d /opt/cody-smoke.XXXXXX)
export CODY_TRASH_DIR=$T/trash CODY_GUARD_LOG=$T/audit.jsonl TMPDIR=/tmp
unset CODY_WORKSPACE CODY_SCRATCH CODY_DATA_SCRATCH CODY_SESSION_ID CODY_APPROVAL_TOKEN CODY_APPROVAL_ENDPOINT CODY_GUARD_MODE
mkdir -p /data/home/smoke-keep "$T/proj/sub" "$T/ws"
echo keep > /data/home/smoke-keep/file

check "rm is the guard wrapper" sh -c "head -c 300 \$(command -v rm) | grep -q Cody"
check "real rm kept" test -x /usr/lib/cody-guard/rm.real
check "omp's built-in rm is off" test "${PI_DISABLE_RM_BUILTIN:-}" = 1
check "python hook installed" grep -q sitecustomize_cody /etc/python3.11/sitecustomize.py

# 1. an empty variable turns into a glob of the root
EMPTY=
rm -rf $EMPTY/* >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && [ -x /bin/ls ] && [ -d /usr ] && [ -d /data/home/smoke-keep ] && ok "rm -rf \$EMPTY/* blocked" || bad "rm -rf \$EMPTY/* was not blocked (rc=$rc)"

# 2. protected folders
rm -rf /data/home >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && [ -f /data/home/smoke-keep/file ] && ok "rm -rf /data/home blocked" || bad "rm -rf /data/home not blocked"
rm -rf /data >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && [ -f /data/home/smoke-keep/file ] && ok "rm -rf /data blocked" || bad "rm -rf /data not blocked"

# 3. python: shell string with an unset variable, shutil.rmtree on /data, also inside a venv
python3 -c 'import subprocess; subprocess.run("rm -rf $CODY_SCRATCH/*", shell=True)' >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && [ -x /bin/ls ] && ok "python shell string with unset CODY_SCRATCH blocked" || bad "python shell string not blocked (rc=$rc)"
python3 -c 'import shutil; shutil.rmtree("/data")' >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && [ -f /data/home/smoke-keep/file ] && ok "python shutil.rmtree('/data') blocked" || bad "python rmtree /data not blocked"
if python3 -m venv "$T/venv" >/dev/null 2>&1; then
  "$T/venv/bin/python" -c 'import shutil; shutil.rmtree("/data")' >/dev/null 2>&1; rc=$?
  [ "$rc" -ne 0 ] && [ -f /data/home/smoke-keep/file ] && ok "hook also runs inside a venv" || bad "hook missing in a venv"
else
  bad "could not create a venv"
fi

# 4. workspace: real delete, silent, no log
touch "$T/ws/a.txt"
logged=$(cat "$T/audit.jsonl" 2>/dev/null | wc -l)   # the blocked attempts above are logged; this delete must add nothing
CODY_WORKSPACE=$T/ws rm -f "$T/ws/a.txt" 2>"$T/err"; rc=$?
[ "$rc" -eq 0 ] && [ ! -e "$T/ws/a.txt" ] && [ ! -s "$T/err" ] && [ "$(cat "$T/audit.jsonl" 2>/dev/null | wc -l)" -eq "$logged" ] && ok "workspace delete is real and silent" || bad "workspace delete (rc=$rc)"

# 5. 600 files in another project: one trash entry, restorable, logged
i=0; while [ $i -lt 600 ]; do : > "$T/proj/sub/f$i"; i=$((i + 1)); done
CODY_WORKSPACE=$T/ws rm -rf "$T/proj" 2>"$T/err"; rc=$?
id=$(ls "$T/trash" 2>/dev/null | head -n1)
[ "$rc" -eq 0 ] && [ ! -e "$T/proj" ] && [ -n "$id" ] && [ "$(ls "$T/trash" | wc -l)" -eq 1 ] && grep -q "cody-trash restore $id" "$T/err" && ok "other project goes to ONE trash entry" || bad "trash move (rc=$rc id=$id)"
grep -q '"action": "trashed"' "$T/audit.jsonl" && ok "trash logged" || bad "trash not logged"
cody-trash list | grep -q "$id" && ok "cody-trash list" || bad "cody-trash list"
cody-trash restore "$id" >/dev/null 2>&1; rc=$?
[ "$rc" -eq 0 ] && [ -f "$T/proj/sub/f599" ] && ok "cody-trash restore" || bad "cody-trash restore (rc=$rc)"

# 6. find -delete and rsync --delete
find /data/home -name 'zzz-nothing' -delete >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && ok "find -delete from /data/home blocked" || bad "find -delete not blocked"
find "$T/ws" -name 'zzz-nothing' >/dev/null 2>&1 && ok "plain find runs" || bad "plain find"
mkdir -p "$T/src"; : > "$T/src/x"
rsync -a --delete "$T/src/" /usr/ >/dev/null 2>&1; rc=$?
[ "$rc" -ne 0 ] && [ -d /usr/bin ] && ok "rsync --delete into /usr blocked" || bad "rsync --delete not blocked"

# 7. force-push: a main version needs the owner (refused, there is no chat to ask here), a side branch goes through
git init -q --bare -b main "$T/far.git" && git init -q -b main "$T/repo" >/dev/null 2>&1
(cd "$T/repo" && git config user.name smoke && git config user.email smoke@example.com && git commit -q --allow-empty -m one &&
  git push -q "$T/far.git" main main:side && git commit -q --amend --allow-empty -m two) >/dev/null 2>&1
was=$(git -C "$T/far.git" rev-parse main); new=$(git -C "$T/repo" rev-parse main)
(cd "$T/repo" && git push --force "$T/far.git" main >/dev/null 2>"$T/err"); rc=$?
[ "$rc" -ne 0 ] && grep -q "owner's OK" "$T/err" && [ "$(git -C "$T/far.git" rev-parse main)" = "$was" ] && ok "git push --force on main refused without approval" || bad "force-push on main not refused (rc=$rc)"
(cd "$T/repo" && git push --force "$T/far.git" main:side >/dev/null 2>"$T/err"); rc=$?
[ "$rc" -eq 0 ] && [ "$new" != "$was" ] && [ "$(git -C "$T/far.git" rev-parse side)" = "$new" ] && ok "git push --force on a side branch goes through" || bad "force-push on a side branch (rc=$rc): $(cat "$T/err")"
git --version >/dev/null 2>&1 && ok "git runs" || bad "git runs"

# overhead (informational)
start=$(date +%s%N); n=0; while [ $n -lt 20 ]; do CODY_WORKSPACE=$T/ws rm -f "$T/ws/none" ; n=$((n + 1)); done
echo "info: rm wrapper $(( ($(date +%s%N) - start) / 20000000 )) ms per call (includes process start)"

CODY_GUARD_MODE=block-only rm -rf "$T" /data/home/smoke-keep 2>/dev/null
[ "$fail" -eq 0 ] && echo "delete guard smoke test passed" || echo "delete guard smoke test FAILED" >&2
exit "$fail"
