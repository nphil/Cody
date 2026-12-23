import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ompTestPackageBin, ompTestPackageSkip } from "./omp-test-package.mjs";
import { startLab } from "./fixtures/model-controls/rpc-lab.mjs";

/**
 * omp's bash tool runs its own built-in `rm` before it looks at PATH, so a delete an agent types never reached
 * Cody's delete guard (docker/guard, the `rm` on PATH): nothing was blocked, trashed or logged. The image turns that
 * one built-in off; this runs a real engine with exactly the variable the image sets and a harmless recorder as `rm`.
 */

const dockerfile = readFileSync(new URL("../../docker/Dockerfile", import.meta.url), "utf8");
const [, name, value] = /^ENV (PI_DISABLE_RM_BUILTIN)=(\S+)$/m.exec(dockerfile) ?? [];

test("a delete typed into omp's shell reaches the rm on PATH, where the guard is", { skip: ompTestPackageSkip(), timeout: 120_000 }, async () => {
  assert.equal(name, "PI_DISABLE_RM_BUILTIN", "the image sets the variable");
  const bin = mkdtempSync(path.join(os.tmpdir(), "cody-guard-shell-"));
  writeFileSync(path.join(bin, "rm"), '#!/bin/sh\necho "GUARD $*"\n');
  chmodSync(path.join(bin, "rm"), 0o755);
  const command = "rm -rf plain; echo piped | xargs rm -rf; bash -c 'rm -rf nested'; find . -maxdepth 0 -exec rm -rf found {} +";
  const lab = await startLab(ompTestPackageBin(), { env: { PATH: `${bin}:${process.env.PATH}`, [name]: value } });
  try {
    lab.mock.setReply((request) => (request.messages.at(-1)?.role === "user" && JSON.stringify(request.messages.at(-1)).includes("tool_result")
      ? [{ type: "text", text: "done" }]
      : [{ type: "tool_use", id: "toolu_guard", name: "bash", input: { command, i: "Removing" } }]));
    await lab.send({ type: "prompt", message: "remove it" });
    await lab.settled({ timeoutMs: 60_000 });
    const results = lab.mock.requests.flatMap((request) => request.body.messages ?? [])
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block) => block.type === "tool_result");
    const output = JSON.stringify(results.at(-1)?.content ?? "");
    for (const target of ["plain", "piped", "nested", "found"]) assert.ok(output.includes(`GUARD -rf ${target}`), `${target}: ${output}`);
  } finally {
    await lab.stop();
    rmSync(bin, { recursive: true, force: true });
  }
});
