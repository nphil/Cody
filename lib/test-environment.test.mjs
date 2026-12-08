import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { splitTestArguments, testEnvironment } from "../scripts/test-env.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { getAgentDir } = await jiti.import("./omp/paths.ts");

const NAMES = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"];

/** The agent dir Cody resolves when a process starts with exactly this environment. */
function agentDirFor(env) {
  const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  for (const name of NAMES) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
  try {
    return getAgentDir();
  } finally {
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

test("npm test never points the suite at the agent dir of the chat it runs in", () => {
  const scratch = join("/tmp", "cody-test-run-x");
  // A Cody chat: its own agent dir, plus (on some machines) a named omp profile,
  // which outranks PI_CODING_AGENT_DIR in how the agent dir is resolved.
  for (const caller of [{ PI_CODING_AGENT_DIR: "/data/agent" }, { PI_CODING_AGENT_DIR: "/data/agent", OMP_PROFILE: "work", PI_PROFILE: "work" }, {}]) {
    const env = testEnvironment({ ...caller, PATH: "/usr/bin", CODY_SCRATCH: "/tmp/cs/1", CODY_DATA_SCRATCH: "/data/agent/cody-data-scratch/1" }, scratch);
    assert.equal(agentDirFor(env), join(scratch, "agent"));
    assert.equal(env.TMPDIR, scratch);
    assert.equal(env.PATH, "/usr/bin", "the rest of the environment is untouched");
    assert.equal(env.CODY_SCRATCH, undefined);
    assert.equal(env.CODY_DATA_SCRATCH, undefined);
  }
});

test("npm test narrows to the files it is given and hands every other flag to node", () => {
  assert.deepEqual(splitTestArguments([]), { files: [], flags: [] });
  assert.deepEqual(
    splitTestArguments(["--test-name-pattern=running", "lib/harness/acp-session.test.mjs", "lib/notifications/*.test.mjs", "--test-concurrency=2"]),
    { files: ["lib/harness/acp-session.test.mjs", "lib/notifications/*.test.mjs"], flags: ["--test-name-pattern=running", "--test-concurrency=2"] },
  );
});
