/**
 * The just-in-time nudge: when an agent starts heavy work in its own shell,
 * one line after the result points it at `run_on_worker`. The rule that heavy
 * work goes to a worker is in every agent's prompt and was ignored for hours
 * (helpers ran `npm test` for 1-2.5 h at load 45-74 on 16 cores); a line next
 * to the command it concerns is read.
 *
 * It fires for two reasons. The server is struggling (load above the core
 * count, or the kernel reports memory / disk waits: lib/machines/psi.ts), and
 * any heavy command then gets the line; or the command is a whole build or
 * test suite (`isWholeBuild`: cargo, gradle, swift, `npm test`, `next build`…) and a
 * worker is switched on, so such builds go to the worker by default, load or no load.
 *
 * Pure: its one import is pure too (./commands), so the omp extension that
 * wires it (lib/omp/extensions/cody-run-on-worker.ts, loaded by omp under Bun)
 * and the tests share it. Nothing here touches a command or its output.
 */

import { RUN_HERE_MARK, wholeJob, type WholeJob } from "./commands";

/** At most one nudge per agent in this long. */
export const NUDGE_EVERY_MS = 10 * 60_000;
/** The load average is read at most this often. */
export const LOAD_READ_EVERY_MS = 15_000;

/** Work that takes minutes and many cores. A command that merely mentions these words in a quoted string still matches: a missed nudge costs more than a spare one. */
const HEAVY = [
  /\bnpm\s+(?:test|t|run\s+(?:check|test|build|lint)[\w:.-]*)(?![\w:.-])/,
  /\b(?:pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|build|lint)\b/,
  /\b(?:vitest|jest|pytest|playwright)\b/,
  /\bcargo\s+(?:\+\S+\s+)?(?:build|test|check|nextest|clippy|bench)\b/,
  /\bnext\s+build\b/,
  /\btsc\b/,
  /\b(?:chromium|chrome)\S*\s[^\n;|&]*--headless/,
];

/**
 * Whole builds and whole test suites: the commands that go to a worker by
 * default whenever one is on, and that the gate refuses on a loaded server.
 * Narrower than HEAVY on purpose: `npm test -- one.test.mjs` and `tsc` are
 * quick enough to be left alone on a quiet server.
 */
export function isWholeBuild(text: string): boolean {
  return wholeJob(text) !== null || /\bdocker\s+build\b/.test(text);
}

export function isHeavyCommand(text: string): boolean {
  return HEAVY.some((pattern) => pattern.test(text)) || isWholeBuild(text);
}

/** The shell text of a `bash` or `eval` tool call, or null for any other tool. */
export function shellTextOf(toolName: string, input: unknown): string | null {
  if (toolName !== "bash" && toolName !== "eval") return null;
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  const text = toolName === "bash" ? record.command : record.code;
  return typeof text === "string" ? text : null;
}

/** First field of `/proc/loadavg`: the one-minute load average. */
export function parseLoad1(loadavg: string): number | null {
  const value = Number.parseFloat(loadavg.trim().split(/\s+/)[0] ?? "");
  return Number.isFinite(value) ? value : null;
}

export interface NudgeDeps {
  /** Contents of /proc/loadavg; may throw where there is none. */
  readLoadavg(): string;
  /** CPUs this process may use (cgroup-aware), as lib/machines counts them. */
  cpus(): number;
  now(): number;
  /** Why the kernel says the server is struggling (memory or disk waits, lib/machines/psi.ts), or null. */
  pressureReason?(): string | null;
}

/** Why the server counts as struggling right now. */
export type Strain = { kind: "load"; load: number; cores: number } | { kind: "pressure"; reason: string };

export function createNudge(deps: NudgeDeps) {
  let reading: { at: number; strain: Strain | null } | null = null;
  const lastByAgent = new Map<string, number>();

  /** The load when it is above the core count, else what the kernel reports waiting on memory or the disk, else null. Read at most every 15 s. */
  function strain(): Strain | null {
    const now = deps.now();
    if (!reading || now < reading.at || now - reading.at >= LOAD_READ_EVERY_MS) {
      let found: Strain | null = null;
      try {
        const load = parseLoad1(deps.readLoadavg());
        const cores = deps.cpus();
        if (load !== null && cores > 0 && load > cores) found = { kind: "load", load, cores };
      } catch {
        // No load reading here: never busy.
      }
      if (!found) {
        try {
          const reason = deps.pressureReason?.() ?? null;
          if (reason) found = { kind: "pressure", reason };
        } catch {
          // No pressure reading here: not under pressure.
        }
      }
      reading = { at: now, strain: found };
    }
    return reading.strain;
  }

  return {
    strain,
    /** Whether `agent` may be nudged now (none in the last 10 minutes). */
    due(agent: string): boolean {
      const last = lastByAgent.get(agent);
      const now = deps.now();
      return last === undefined || now < last || now - last >= NUDGE_EVERY_MS;
    },
    /** Remember that `agent` was nudged. */
    mark(agent: string): void {
      lastByAgent.set(agent, deps.now());
    },
  };
}

/** The one line. `strain` null = no strain, a whole build on a server with a worker. */
export function nudgeLine(strain: Strain | null): string {
  if (strain?.kind === "load") return `Server busy (load ${Math.round(strain.load)} on ${strain.cores} cores): run heavy work like this with run_on_worker.`;
  if (strain?.kind === "pressure") return `Server under pressure (${strain.reason}): run heavy work like this with run_on_worker.`;
  return "A worker is switched on: run builds and whole test suites like this with run_on_worker, not on this server.";
}

/**
 * What an agent is told when a whole build or suite was refused because this
 * server is loaded: the exact call to make instead, and the way out for a job
 * that has to run here. `cwd` is the shell call's own directory, used when the
 * command did not `cd`.
 */
export function refusalText(job: WholeJob, strain: Strain, cwd: string | undefined): string {
  const why = strain.kind === "load" ? `load ${Math.round(strain.load)} on ${strain.cores} cores` : strain.reason;
  const directory = job.cwd ?? cwd;
  // The worker copies the project without node_modules.
  const command = job.kind === "package" || job.kind === "next" || job.kind === "js-tests" ? `npm ci && ${job.command}` : job.command;
  const call = JSON.stringify({ command, ...(directory ? { cwd: directory } : {}), ...(job.tool ? { tools: [job.tool] } : {}) });
  return `Not run${job.others ? " (none of it)" : ""}: this server is overloaded (${why}), so whole builds and test suites run on a worker. Call run_on_worker ${call}${job.others ? " and do the rest in bash" : ""}. If it must run on this server (needs its services, ports or secrets), prefix ${RUN_HERE_MARK}.`;
}
