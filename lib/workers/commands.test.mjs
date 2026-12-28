// What a shell command starts and what it needs (lib/workers/commands.ts): the
// gate refuses on this answer, so a false "whole build" blocks real work and a
// missed one runs on the loaded server.
import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
delete process.env.CODY_TOOLS_EXTRA; // this server's own named tools
const { wholeJob, toolPaths } = await jiti.import("./commands.ts");

test("whole builds and suites are recognised in command position, however they are wrapped", () => {
  for (const [command, kind] of [
    ["./gradlew :app:compileDebugKotlin --offline", "gradle"],
    ["export JAVA_HOME=/x; cd /data/home/app && timeout 1200 ./gradlew testDebugUnitTest 2>&1 | tail -5", "gradle"],
    ["bash gradlew assembleRelease", "gradle"],
    ["cargo +nightly build --release", "cargo"],
    ["nice -n 10 cargo nextest run", "cargo"],
    ["swift build --build-system native --package-path Packages/Core", "swift"],
    ["cd app && nice swift test -j 8 --filter Parser 2>&1 | tail -5", "swift"],
    ["npx next build", "next"],
    ["npm run build", "package"],
    ["env -u CODY_SCRATCH npm test", "package"],
    ["npm --prefix web test", "package"],
    ["python -m pytest -q", "pytest"],
    ["/data/home/.cache/venv/bin/python -m pytest tests -x", "pytest"],
    ["uv run --with pytest python -m pytest -p asyncio -q tests", "pytest"],
    ["pytest -q --ignore tests/slow.py", "pytest"],
    ["python3 gen.py && pytest", "pytest"],
    ["npx vitest run", "js-tests"],
  ]) {
    assert.equal(wholeJob(command)?.kind, kind, command);
  }
});

test("targeted tests, quick commands and mentions are left alone", () => {
  for (const command of [
    "npm test -- lib/a.test.mjs",
    "npm run test:unit",
    "npm run dev",
    "npm ci",
    "pytest tests/test_a.py -q",
    "python -m pytest tests/test_a.py::test_x",
    "pytest -k parser",
    "pytest --collect-only",
    "python script.py -m pytest",
    "pip install pytest",
    "./gradlew --version",
    "./gradlew installDebug",
    "./gradlew dependencies",
    "cargo fmt",
    "cargo metadata",
    "swift build --show-bin-path",
    "swift package resolve",
    "ios-check .",
    "vitest run src/a.test.ts",
    "git commit -m 'cargo build fixed; npm test'",
    "rg \"pytest|cargo test\" docs",
    "ssh cody-worker-proxmox 'cargo build'",
    "docker exec app pytest",
    "cat > run.sh <<'EOF'\nnpm test\nEOF",
    "# npm test\nls",
    "CODY_RUN_HERE=1 npm test",
  ]) {
    assert.equal(wholeJob(command), null, command);
  }
});

test("the command to hand to a worker keeps the exports and the directory, and says when other work was in the call", () => {
  assert.deepEqual(wholeJob("cd /data/home/app && export A=1 && ./gradlew test | tail -3"), { kind: "gradle", command: "export A=1; ./gradlew test", cwd: "/data/home/app", others: false });
  assert.deepEqual(wholeJob("sed -i s/a/b/ x.ts; cd web; npm test"), { kind: "package", command: "npm test", cwd: "web", others: true });
  assert.equal(wholeJob("cd /data/home/app; cd web && npm test").cwd, "/data/home/app/web");
});

test("a build tool the owner named for this server is a whole build, and a worker is asked for it by its name", (t) => {
  process.env.CODY_TOOLS_EXTRA = "ios-sdk=/data/home/toolchains/ios/ios-check broken=relative";
  t.after(() => delete process.env.CODY_TOOLS_EXTRA);
  const job = { kind: "named", command: "ios-check /data/home/app 2>&1", cwd: null, others: false, tool: "ios-sdk" };
  assert.deepEqual(wholeJob("ios-check /data/home/app 2>&1 | tail -3"), job);
  assert.equal(wholeJob("cd app; ~/.local/bin/ios-check --simulator .").tool, "ios-sdk");
  assert.equal(wholeJob("swift test").tool, "swift");
  assert.equal(wholeJob("ios-check --help"), null);
});

test("toolchain paths are what home variables, PATH, a program from a bin directory and a sourced file name", () => {
  const command = [
    "T=/data/home/.cache/toolchains; export JAVA_HOME=$T/jdk ANDROID_HOME=~/.cache/android-sdk PATH=\"$HOME/.cache/node/bin:$PATH\"",
    "source /data/home/venv/bin/activate && /data/home/other/.venv/bin/python -m pytest",
    "OUT=/data/home/out.log ./gradlew test > /data/home/tmp/x.log; ls /data/home/elsewhere; /usr/bin/env true",
  ].join("\n");
  assert.deepEqual(toolPaths(command, "/data/home"), [
    "/data/home/.cache/toolchains/jdk",
    "/data/home/.cache/android-sdk",
    "/data/home/.cache/node/bin",
    "/data/home/venv/bin/activate",
    "/data/home/other/.venv/bin/python",
  ]);
});
