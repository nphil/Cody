import type { JobActivity } from "./overdue";
import { buildActivityCommand } from "./remote";
import { runRemote, type RemoteShell } from "./shell";

/**
 * What a running job's processes do at this moment, for the question its agent
 * is asked (overdue.ts): how much processor time they use, and which they are.
 * One short ssh command, only when somebody is asked; a machine that does not
 * answer simply leaves it out.
 */

/** At most this many processes are named. */
const NAMED_MAX = 3;
const TIMEOUT_MS = 20_000;
/** Linux counts processor time in these per second on every machine a worker runs on. */
const TICKS_PER_SECOND = 100;
/** Shells and the far end of a pipe: they wait for the program that matters. */
const BYSTANDERS = new Set(["sh", "bash", "dash", "tail", "head", "tee", "grep", "sed", "awk", "cat", "cut", "nice", "timeout", "env", "sleep", "unshare"]);
/** Interpreters say nothing by themselves: the script they run does. */
const RUNNERS = /^(?:python[\d.]*|node|bun|perl|ruby|java|mono|dotnet)$/;

interface Process {
  name: string;
  command: string;
  ticks: number;
  /** When it started, in ticks since the machine did: a higher one is the later process. */
  started: number;
}

interface Reading {
  uptime: number;
  processes: Map<number, Process>;
}

function readings(text: string): Reading[] {
  const found: Reading[] = [];
  let last: Process | null = null;
  for (const line of text.split("\n")) {
    const reading = found.at(-1);
    if (line.startsWith("@ ")) {
      found.push({ uptime: Number(line.slice(2)), processes: new Map() });
    } else if (line.startsWith("> ")) {
      if (last) last.command = line.slice(2).trim();
    } else if (reading) {
      // `pid (name) state ppid …`; the name may hold spaces and brackets.
      const stat = /^(\d+) \((.*)\) (.+)$/.exec(line);
      const fields = stat?.[3].split(" ") ?? [];
      last = null;
      if (!stat || fields.length < 20) continue;
      last = { name: stat[2], command: "", ticks: Number(fields[11]) + Number(fields[12]), started: Number(fields[19]) };
      reading.processes.set(Number(stat[1]), last);
    }
  }
  return found;
}

/** `python3 -m pytest tests` reads better than `python3`, a bare path better as its last part. */
function shortName({ name, command }: Process): string {
  if (!RUNNERS.test(name)) return name;
  const words = command.split(" ").slice(1).filter((word) => word && !word.startsWith("-"));
  const first = words[0]?.split("/").at(-1)?.slice(0, 40);
  return first ? `${name} ${first}` : name;
}

/** The two readings of {@link buildActivityCommand}; null when they are not both there. */
export function parseActivity(text: string): JobActivity | null {
  const [before, after] = readings(text);
  if (!before || !after) return null;
  const seconds = after.uptime - before.uptime;
  if (!(seconds > 0)) return null;
  const all = [...after.processes].map(([pid, process]) => ({
    process,
    cores: Math.max(0, process.ticks - (before.processes.get(pid)?.ticks ?? process.ticks)) / TICKS_PER_SECOND / seconds,
  }));
  // The busiest first; among idle ones the youngest, which is what the others wait for.
  const telling = all.filter(({ process }) => !BYSTANDERS.has(process.name));
  const named = (telling.length > 0 ? telling : all).sort((a, b) => Math.round(b.cores * 20) - Math.round(a.cores * 20) || b.process.started - a.process.started);
  return {
    cores: all.reduce((sum, { cores }) => sum + cores, 0),
    processes: named.slice(0, NAMED_MAX).map(({ process, cores }) => ({ name: shortName(process), cores })),
  };
}

/** Never rejects. */
export async function readActivity(shell: RemoteShell, destination: string, directory: string, options: { signal: AbortSignal; patient?: boolean }): Promise<JobActivity | null> {
  try {
    const answer = await runRemote(shell, destination, buildActivityCommand(directory), { timeoutMs: TIMEOUT_MS, ...options });
    return answer.code === 0 ? parseActivity(answer.stdout) : null;
  } catch {
    return null;
  }
}
