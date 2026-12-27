// The env.sh that docker/worker/cody-worker writes for jobs: rendered here by running its heredoc, then sourced.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(process.env.CODY_SCRATCH || tmpdir(), "entrypoint-env-"));
after(() => rmSync(base, { recursive: true, force: true }));

const script = readFileSync(new URL("../../docker/worker/cody-worker", import.meta.url), "utf8");
const heredoc = script.slice(script.indexOf('cat >"$W/env.sh.new" <<EOF'), script.indexOf("\nEOF\n") + 5);
const guard = /^GUARD="(.*)"$/m.exec(script)[1];
assert.ok(heredoc.includes("npm_config_nodedir"), "found the env.sh heredoc");

function envSh() {
  const work = join(base, "work");
  mkdirSync(work, { recursive: true });
  const r = spawnSync("sh", ["-c", `W=${work} VIEW=${work}/root/data OWN=.npm TZ=UTC NODE_ENV=production; GUARD="${guard}"; ${heredoc}`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return join(work, "env.sh.new");
}

/** Source env.sh (unmapped: its PATH starts with the server's `~/.local/bin` as shown in the view) and print npm_config_nodedir. */
function nodedir(file, preset = "") {
  const r = spawnSync("sh", ["-c", `${preset ? `npm_config_nodedir=${preset}; export npm_config_nodedir; ` : ""}. ${file}; echo "[$npm_config_nodedir]"`], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: base },
  });
  return r.stdout.trim().split("\n").pop();
}

/** A node (and maybe its headers) at the prefix `~/.local` of the view, where env.sh's PATH looks first. */
function fakeNode(withHeaders) {
  const prefix = join(base, "work", "root", "data", "home", ".local");
  rmSync(prefix, { recursive: true, force: true });
  mkdirSync(join(prefix, "bin"), { recursive: true });
  writeFileSync(join(prefix, "bin", "node"), "#!/bin/sh\n", { mode: 0o755 });
  chmodSync(join(prefix, "bin", "node"), 0o755);
  if (withHeaders) {
    mkdirSync(join(prefix, "include", "node"), { recursive: true });
    writeFileSync(join(prefix, "include", "node", "node.h"), "");
  }
  return prefix;
}

test("the generated env.sh has no syntax error and hands node-gyp the headers beside the node on PATH", () => {
  const file = envSh();
  assert.equal(spawnSync("sh", ["-n", file]).status, 0);
  const prefix = fakeNode(true);
  assert.equal(nodedir(file), `[${prefix}]`);
});

test("without headers beside the node, or with nodedir already set, it leaves npm_config_nodedir alone", () => {
  const file = envSh();
  fakeNode(false);
  assert.equal(nodedir(file), "[]");
  fakeNode(true);
  assert.equal(nodedir(file, "/mine"), "[/mine]");
});

test("the delete guard leaves nothing in /data, for jobs and for every ssh command", () => {
  assert.match(readFileSync(envSh(), "utf8"), new RegExp(`^export ${guard}$`, "m"));
  assert.match(script, /^SetEnv \$GUARD$/m);
  const guardDir = new URL("../../docker/guard", import.meta.url).pathname;
  // What an `rm` outside any workspace leaves in the data folder, with the wrapper every shell on the worker runs.
  const leaves = (name, extra) => {
    const data = join(base, name, "data");
    const victim = join(base, name, "elsewhere", "x");
    mkdirSync(data, { recursive: true });
    mkdirSync(victim, { recursive: true });
    const r = spawnSync("sh", [join(guardDir, "rm"), "-rf", victim], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: base, CODY_GUARD_DIR: guardDir, CODY_GUARD_DATA: data, CODY_GUARD_AGENT_DIR: join(data, "agent"), CODY_GUARD_TMP: join(base, "none"), CODY_GUARD_RM_REAL: existsSync("/usr/lib/cody-guard/rm.real") ? "/usr/lib/cody-guard/rm.real" : "/bin/rm", ...extra },
    });
    assert.equal(existsSync(victim), false, r.stderr);
    return readdirSync(data);
  };
  assert.deepEqual(leaves("worker", Object.fromEntries(guard.split(" ").map((pair) => pair.split("=")))), []);
  assert.notDeepEqual(leaves("server", {}), [], "without the settings it does leave something");
});

test("CODY_PACKAGES: the server's own start script installs what is missing, in the shell it really runs in", () => {
  const entrypoint = readFileSync(new URL("../../docker/entrypoint.sh", import.meta.url), "utf8");
  const body = /^_install_packages\(\) \{\n[\s\S]*?^\}/m.exec(entrypoint)[0].replaceAll("/tmp/cody-packages.log", "/dev/null");
  // dpkg knows only `present`; apt fails without network. Programs, because sh takes no function named `apt-get`.
  const bin = join(base, "package-tools");
  mkdirSync(bin);
  const program = (name, text) => writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  program("dpkg-query", '[ "$3" = present ] && echo "install ok installed"');
  program("apt-get", 'case "$*" in *update*) [ -z "$OFFLINE" ];; esac');
  for (const name of ["sleep", "rm"]) program(name, ":");
  const run = (packages, offline = "") => {
    const r = spawnSync("sh", ["-euc", `${body}\n_install_packages; echo went on`], {
      encoding: "utf8",
      env: { PATH: `${bin}:/usr/bin:/bin`, CODY_PACKAGES: packages, OFFLINE: offline },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  assert.equal(run("present"), "went on\n");
  assert.match(run("g++ present Bad;Name libpython3.11"), /'Bad;Name' is not a package name[^\n]*\n\[Cody\] packages: installed g\+\+ libpython3\.11\nwent on/);
  assert.match(run("g++", "1"), /could not install g\+\+[^\n]*\nwent on/);
});
