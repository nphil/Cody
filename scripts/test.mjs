#!/usr/bin/env node
// `npm test`: the whole suite under a private TMPDIR and a private agent dir,
// both deleted afterwards (scripts/test-env.mjs says why each is private).
// Dozens of tests mkdtemp under os.tmpdir() and never remove what they made —
// one run left ~50 directories in /tmp, and on a long-lived container they only
// accumulate. Scoping TMPDIR catches every such test at once, including ones
// written later, without editing each of them.
// `npm test -- lib/harness/acp-session.test.mjs` runs just that file (or glob)
// in the same isolation; other arguments go to `node --test` unchanged.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitTestArguments, testEnvironment } from "./test-env.mjs";

const SUITES = [
  "lib/*.test.mjs",
  "lib/approvals/*.test.mjs",
  "lib/auth/*.test.mjs",
  "lib/backup/*.test.mjs",
  "lib/devices/*.test.mjs",
  "lib/forge/*.test.mjs",
  "lib/guard/*.test.mjs",
  "lib/disk/*.test.mjs",
  "lib/handoff/*.test.mjs",
  "lib/harness/*.test.mjs",
  "lib/i18n/*.test.mjs",
  "lib/machines/*.test.mjs",
  "lib/model-plan/*.test.mjs",
  "lib/notifications/*.test.mjs",
  "lib/omp/*.test.mjs",
  "lib/openrouter/*.test.mjs",
  "lib/routing/*.test.mjs",
  "lib/run-recovery/*.test.mjs",
  "lib/scheduled/*.test.mjs",
  "lib/snapshots/*.test.mjs",
  "lib/statistics/*.test.mjs",
  "lib/threads/*.test.mjs",
  "lib/usage/*.test.mjs",
  "lib/workers/*.test.mjs",
  "components/*.test.mjs",
  "components/settings/*.test.mjs",
  "components/settings/providers/*.test.mjs",
  "components/settings/storage/*.test.mjs",
  "components/ui/*.test.mjs",
  "hooks/*.test.mjs",
  "bin/*.test.mjs",
];

const scratch = mkdtempSync(join(tmpdir(), "cody-test-run-"));
const env = testEnvironment(process.env, scratch);
const { files, flags } = splitTestArguments(process.argv.slice(2));
let status = 1;
try {
  // node --test expands the glob patterns itself; no shell is involved.
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--test", ...flags, ...(files.length > 0 ? files : SUITES)],
    { stdio: "inherit", env },
  );
  status = result.status ?? 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(status);
