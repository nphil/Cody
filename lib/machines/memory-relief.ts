import * as fs from "node:fs";
import * as path from "node:path";

/**
 * What to end when this server is about to run out of memory: the biggest
 * COMMAND a chat runs here, never a chat.
 *
 * Every chat, engine and command shares one control group. When it reaches
 * `memory.high` the kernel puts every one of them to sleep whenever it asks for
 * memory, the server included: Cody froze for three minutes that way
 * (2026-12-27, twenty emulators of one test). Ending one command early costs
 * one helper a rerun; the freeze stopped every chat.
 *
 * What counts as a command: read from the server downwards, everything is
 * protected (engines, their workers, browsers, a person's terminals) until a
 * process that a chat's engine started and that carries that chat's
 * `CODY_SCRATCH`. That process and all it started are one command. What a
 * command left behind when it ended (its parent is then init) counts too.
 *
 * Two things the engine runs for a chat come without `CODY_SCRATCH`, because
 * omp hands them a short list of variables only; `TMPDIR` is on it and is the
 * same folder. Eval's Python kernel is a command by itself, apart from what
 * its cells start. An open analysis database (eval's `dsm`: Ghidra, IDA) hangs
 * under omp's shared daemon and holds 1 to 2 GB until the chat closes it: four
 * forgotten ones filled the server on 2026-12-28.
 */

/** The folder name of a chat's scratch (lib/disk/scratch.ts). */
const SCRATCH_NAME = /^[0-9a-f]{12}$/;
/** Set on a job `run_on_worker` runs on this server: the server starts it itself, so nothing else tells it from an engine. */
export const LOCAL_JOB_ENV = "CODY_LOCAL_JOB";
/** A smaller command is never worth ending: it would not help. */
export const MIN_COMMAND_BYTES = 256 * 1024 * 1024;
/** Engines by the name of their program, for one that is not installed in Cody's tools folder. */
const ENGINE_NAMES = new Set(["omp", "pi", "claude", "codex", "agy"]);
/** The scripts omp runs eval's Python kernel and its analysis databases with, by the folder it puts them in. */
const KERNEL_SCRIPT = /\/omp-python-runner(-|\/)/;
const DATABASE_SCRIPT = /\/omp-(ghidra|ida|binja)-worker(-|\/)/;
const DATABASE_NAMES: Record<string, string> = { ghidra: "Ghidra", ida: "IDA", binja: "Binary Ninja" };
/** How long an ended command gets to stop by itself. */
const KILL_GRACE_MS = 3_000;

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** The kernel's start time of the process: with the pid it names one process for good. */
  start: string;
  /** Memory only this process keeps alive, swapped-out parts included, bytes. */
  bytes: number;
  /** Processor time it has used, and what its ended children had used, in ticks of a hundredth of a second. */
  ticks: number;
  endedTicks: number;
  argv: string[];
}

export interface HeavyCommand {
  /** The chat's scratch folder name. */
  scratch: string;
  /** The command and everything it started, the command first. */
  processes: ProcessInfo[];
  bytes: number;
  /** The command line, shortened, or what it is: only for the chat that wrote it, because a command line can hold a password. */
  label: string;
  /** The program's name, or what it is: for everybody else. */
  name: string;
  /** A command line, eval's Python kernel, or an open analysis database. */
  kind: "command" | "kernel" | "database";
  /** `run_on_worker` runs it here because Cody decided so. */
  placed: boolean;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** One process, or null when it is gone, a kernel thread or a zombie. */
function readProcess(procRoot: string, pid: number): ProcessInfo | null {
  const stat = readText(`${procRoot}/${pid}/stat`);
  const status = readText(`${procRoot}/${pid}/status`);
  if (!stat || !status) return null;
  // `pid (name) state ppid …`; the name may hold spaces and brackets. Field 22 is the start time.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const kb = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(status)?.[1] ?? 0);
  const argv = (readText(`${procRoot}/${pid}/cmdline`) ?? "").split("\0").filter(Boolean);
  if (argv.length === 0 || !fields[19]) return null;
  return {
    pid,
    ppid: Number(fields[1]),
    start: fields[19],
    bytes: (kb("RssAnon") + kb("RssShmem") + kb("VmSwap")) * 1024,
    ticks: Number(fields[11]) + Number(fields[12]),
    endedTicks: Number(fields[13]) + Number(fields[14]),
    argv,
  };
}

export function readProcesses(procRoot = "/proc"): ProcessInfo[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }
  return entries.flatMap((entry) => (/^\d+$/.test(entry) ? readProcess(procRoot, Number(entry)) ?? [] : []));
}

function environmentOf(procRoot: string, pid: number): Map<string, string> {
  const pairs = (readText(`${procRoot}/${pid}/environ`) ?? "").split("\0").map((pair): [string, string] => {
    const at = pair.indexOf("=");
    return at < 0 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)];
  });
  return new Map(pairs);
}

/** An engine or one of its own workers: a program from Cody's tools folder, or one with an engine's name. */
function isEngine(argv: readonly string[], toolsDir: string | null): boolean {
  // An engine is started directly or through its interpreter (`bun …/omp`, `node --flag …/cli.js`).
  return argv.slice(0, 4).some((word) => ENGINE_NAMES.has(path.basename(word)) || (toolsDir !== null && word.startsWith(`${toolsDir}/`)));
}

const INTERPRETER = /^(?:python[\d.]*|node|bun|deno|perl|ruby|(?:ba|z|da)?sh)$/;

/** What a person calls the program: `cargo`, or the script an interpreter runs. Never an argument, which can be a password. */
export function programName(argv: readonly string[]): string {
  const program = path.basename(argv[0] ?? "");
  const script = INTERPRETER.test(program) ? argv.slice(1, 6).find((word) => /^[\w./~+-]+\.(?:py|[cm]?[jt]s|sh|pl|rb)$/.test(word)) : undefined;
  return (script ? path.basename(script) : program).replace(/[^\w.+-]/g, "").slice(0, 40) || "a program";
}

function labelOf(argv: readonly string[]): string {
  const words = argv.map((word) => (word.startsWith("/") ? path.basename(word) : word)).join(" ").replace(/\s+/g, " ").trim();
  return words.length > 100 ? `${words.slice(0, 99)}…` : words;
}

/** What this process is to the chat that owns it. A database is named after its folder: `<agent dir>/ghidra-projects/<16 hex>-<program>`. */
function describe(entry: ProcessInfo, procRoot: string): Pick<HeavyCommand, "kind" | "label" | "name"> {
  for (const word of entry.argv.slice(1, 4)) {
    if (KERNEL_SCRIPT.test(word)) return { kind: "kernel", label: "the Python kernel of eval", name: "the Python kernel of eval" };
    const backend = DATABASE_SCRIPT.exec(word)?.[1];
    if (backend) {
      const label = `${DATABASE_NAMES[backend]} database ${folderOf(procRoot, entry.pid) ?? ""}`.trim();
      return { kind: "database", label, name: label };
    }
  }
  return { kind: "command", label: labelOf(entry.argv), name: programName(entry.argv) };
}

function folderOf(procRoot: string, pid: number): string | null {
  try {
    return path.basename(fs.readlinkSync(`${procRoot}/${pid}/cwd`)).replace(/^[0-9a-f]{16}-/, "");
  } catch {
    return null;
  }
}

export interface CommandSearch {
  procRoot?: string;
  /** Cody's server. */
  serverPid?: number;
  /** Where Cody keeps the engines it installed. */
  toolsDir?: string | null;
  /** The server's own scratch, when it runs inside a chat (developing Cody in Cody): everything it starts inherits that one. */
  ownScratch?: string | null;
}

/** The commands chats run on this server now, biggest first. */
export function findCommands(search: CommandSearch = {}): HeavyCommand[] {
  const procRoot = search.procRoot ?? "/proc";
  const serverPid = search.serverPid ?? process.pid;
  const toolsDir = search.toolsDir === undefined ? (process.env.CODY_TOOLS_DIR?.replace(/\/+$/, "") || null) : search.toolsDir;
  const ownScratch = search.ownScratch === undefined ? path.basename(process.env.CODY_SCRATCH ?? "") : search.ownScratch;
  const processes = readProcesses(procRoot);
  const children = new Map<number, ProcessInfo[]>();
  for (const entry of processes) {
    const siblings = children.get(entry.ppid);
    if (siblings) siblings.push(entry);
    else children.set(entry.ppid, [entry]);
  }
  const chatOf = (entry: ProcessInfo, localJobOnly: boolean): string | null => {
    const environment = environmentOf(procRoot, entry.pid);
    if (localJobOnly && !environment.has(LOCAL_JOB_ENV)) return null;
    const scratch = path.basename(environment.get("CODY_SCRATCH") ?? environment.get("TMPDIR") ?? "");
    return SCRATCH_NAME.test(scratch) && scratch !== ownScratch ? scratch : null;
  };
  const treeOf = (root: ProcessInfo): ProcessInfo[] => {
    const tree = [root];
    for (const entry of tree) tree.push(...(children.get(entry.pid) ?? []));
    return tree;
  };

  const commands: HeavyCommand[] = [];
  const visit = (parent: number, fromServer: boolean): void => {
    for (const entry of children.get(parent) ?? []) {
      if (entry.pid === serverPid) {
        visit(entry.pid, true);
        continue;
      }
      const scratch = isEngine(entry.argv, toolsDir) ? null : chatOf(entry, fromServer);
      if (scratch === null) {
        visit(entry.pid, false);
        continue;
      }
      const tree = treeOf(entry);
      if (tree.some((member) => member.pid === serverPid)) {
        visit(entry.pid, false);
        continue;
      }
      const what = describe(entry, procRoot);
      const processes = what.kind === "kernel" ? [entry] : tree;
      commands.push({ scratch, processes, bytes: processes.reduce((sum, member) => sum + member.bytes, 0), placed: fromServer, ...what });
      // What a cell started ends by itself; the kernel with the chat's variables stays.
      if (what.kind === "kernel") visit(entry.pid, false);
    }
  };
  const known = new Set(processes.map((entry) => entry.pid));
  // Init, and whatever has a parent this container cannot see.
  for (const root of new Set(processes.map((entry) => entry.ppid).filter((ppid) => !known.has(ppid)))) visit(root, false);
  return commands.sort((a, b) => b.bytes - a.bytes);
}

/** Stop a command: every process of it, first politely, after a moment for good. */
export function endCommand(command: HeavyCommand, options: { procRoot?: string; graceMs?: number; kill?: (pid: number, signal: NodeJS.Signals) => void } = {}): void {
  const procRoot = options.procRoot ?? "/proc";
  const kill = options.kill ?? ((pid, signal) => void process.kill(pid, signal));
  const signal = (name: NodeJS.Signals): void => {
    for (const entry of command.processes) {
      // The number may belong to another process by now.
      if (readProcess(procRoot, entry.pid)?.start !== entry.start) continue;
      try {
        kill(entry.pid, name);
      } catch {
        // it ended in between
      }
    }
  };
  signal("SIGTERM");
  setTimeout(() => signal("SIGKILL"), options.graceMs ?? KILL_GRACE_MS).unref();
}
