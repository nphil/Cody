/**
 * The just-in-time nudge: when this server is busy and an agent starts heavy
 * work in its own shell, one line after the result points it at
 * `run_on_worker`. The rule that heavy work goes to a worker is in every
 * agent's prompt and was ignored for hours (helpers ran `npm test` for 1-2.5 h
 * at load 45-74 on 16 cores); a line next to the command it concerns is read.
 *
 * Pure: no imports, so the omp extension that wires it
 * (lib/omp/extensions/cody-run-on-worker.ts, loaded by omp under Bun) and the
 * tests share it. Nothing here touches a command or its output.
 */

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

export function isHeavyCommand(text: string): boolean {
  return HEAVY.some((pattern) => pattern.test(text));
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
}

export interface Busy {
  load: number;
  cores: number;
}

export function createNudge(deps: NudgeDeps) {
  let reading: { at: number; busy: Busy | null } | null = null;
  const lastByAgent = new Map<string, number>();

  /** The load when it is above the core count, else null. Read at most every 15 s. */
  function busy(): Busy | null {
    const now = deps.now();
    if (!reading || now < reading.at || now - reading.at >= LOAD_READ_EVERY_MS) {
      let found: Busy | null = null;
      try {
        const load = parseLoad1(deps.readLoadavg());
        const cores = deps.cpus();
        if (load !== null && cores > 0 && load > cores) found = { load, cores };
      } catch {
        // No load reading here: never busy.
      }
      reading = { at: now, busy: found };
    }
    return reading.busy;
  }

  return {
    busy,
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

export function nudgeLine(busy: Busy): string {
  return `Server busy (load ${Math.round(busy.load)} on ${busy.cores} cores): run heavy work like this with run_on_worker.`;
}
