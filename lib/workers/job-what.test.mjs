// The short name a job has on the workers page (lib/workers/job-what.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const { jobKind, jobWhat } = await createJiti(import.meta.url).import("./job-what.ts");

test("a job is named by what it does, never by a word of the shell, a path or the command line", () => {
  for (const [command, name] of [
    ["cargo test --workspace", "Rust tests"],
    ["export NODE_ENV=development; npm ci && npm test", "All tests"],
    ["for i in 1 2; do echo $i; done", "Commands"],
    ["set -e\ncd web && ffmpeg -i a.mkv b.mp4", "ffmpeg"],
    ["mkdir -p out; /data/home/someone/tools/bin/zig build", "zig"],
  ]) assert.equal(jobWhat(command), name, command);
  assert.equal(jobWhat("cargo build", "Building the page's program"), "Building the page's program");
  assert.equal(jobWhat("cargo build", "Reading /etc/passwd"), "Rust build");
});

test("the kind of a job is what its command does and the tools it asked for, never the agent's words for it", () => {
  assert.equal(jobKind("cargo test -p page", []), "Rust tests");
  assert.equal(jobKind("bash -c 'x'", ["ios-sdk", "bun"]), "bash bun ios-sdk");
  // "bash" would put a script of two seconds and one of half an hour into one kind.
  for (const [command, kind] of [
    ["bash .big/start/job.sh; ls -la out", "job.sh"],
    ["set -e; cd web && python3 -u bench/speed.py --all", "speed.py"],
    ["nproc; node check/smooth.mjs all | tail", "smooth.mjs"],
    ["./tools/away.sh monkey", "away.sh"],
    ["bash prepare.sh; cargo test", "Rust tests"],
  ]) assert.equal(jobKind(command, []), kind, command);
});
