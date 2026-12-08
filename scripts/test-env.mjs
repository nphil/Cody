import { join } from "node:path";

/**
 * The environment `npm test` runs the suite in, built from the caller's.
 *
 * - TMPDIR/TMP/TEMP point at the run's scratch folder, so the many tests that
 *   mkdtemp and never clean up are all caught at once.
 * - PI_CODING_AGENT_DIR is private too. Run inside a Cody chat, the caller's
 *   own points at the REAL agent dir (chat list, settings, transcripts), and a
 *   test that forgot to choose its own wrote there: one leaked 5,000 stub chats
 *   into the live sidebar. CI has no such variable, so a test must already pass
 *   against an empty agent dir.
 * - A named profile outranks PI_CODING_AGENT_DIR (lib/omp/paths.ts), so it is
 *   dropped, or it would send the agent dir back to a real one.
 * - The chat's own scratch folders are dropped: tests that spawn engines must
 *   see a clean environment, as CI does.
 */
export function testEnvironment(base, scratch) {
  const env = { ...base, TMPDIR: scratch, TMP: scratch, TEMP: scratch, PI_CODING_AGENT_DIR: join(scratch, "agent") };
  for (const name of ["CODY_SCRATCH", "CODY_DATA_SCRATCH", "OMP_PROFILE", "PI_PROFILE"]) delete env[name];
  return env;
}

/**
 * Split `npm test`'s arguments: test files (or globs) narrow the run to those
 * files, everything else (`--test-name-pattern=…`) goes to `node --test` as is.
 */
export function splitTestArguments(args) {
  const files = args.filter((arg) => !arg.startsWith("-") && (arg.endsWith(".mjs") || arg.includes("*")));
  return { files, flags: args.filter((arg) => !files.includes(arg)) };
}
