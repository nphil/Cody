import { readFileSync } from "node:fs";

/**
 * How much the server is struggling right now, from the kernel's own pressure
 * numbers (PSI): the share of the last 10 seconds in which something had to
 * wait for memory, the disk or a core. Cody's OWN control group first (that is
 * what its builds and agents compete in), `/proc/pressure/*` (the whole host)
 * for any resource the cgroup does not report. `null` when the kernel offers
 * neither (macOS, Windows, a kernel without PSI): unknown is never "busy".
 *
 * Callers: run recovery waits for it before the next resume, the worker
 * scheduler before it starts a heavy job here, the nudge and the helper-spawn
 * hook in the omp extensions. Synchronous and cheap (a few small files) so a
 * decision can read it fresh. No `@/` imports, relative only (lib/machines).
 */

/** The share of the last 10 seconds (0-100) some task (`some`) or every task (`full`) was waiting. */
export interface Stall {
  some10: number;
  full10: number;
}

export interface Pressure {
  memory: Stall;
  io: Stall;
  cpu: Stall;
  /**
   * What the memory limit has used, 0-1, the way `docker stats` counts it (cache that can be dropped is not
   * use). The limit is `memory.high` when set, else `memory.max`. 0 when nothing limits Cody's memory.
   */
  memoryUsedRatio: number;
}

/** Where the numbers come from. Overridable so a test reads fixture files. */
export interface PressureSource {
  /** The control-group mount. Default `/sys/fs/cgroup`. */
  cgroupRoot?: string;
  /** Default `/proc/pressure`. */
  procPressureDir?: string;
  /** This process's `/proc/self/cgroup` text, to find Cody's own group inside the mount. Default: read it. */
  selfCgroup?: string;
}

/** The lines at which the server counts as struggling. */
export interface PressureLimits {
  /** Some task waited on memory for more than this share (%) of 10 s. */
  memorySome10: number;
  /** Every task waited on memory for more than this share (%) of 10 s. */
  memoryFull10: number;
  /** Every task waited on the disk for more than this share (%) of 10 s. */
  ioFull10: number;
  /** More than this share (0-1) of the memory limit is in use. */
  memoryUsedRatio: number;
}

export const PRESSURE_LIMITS: Readonly<PressureLimits> = {
  memorySome10: 10,
  memoryFull10: 2,
  ioFull10: 10,
  memoryUsedRatio: 0.85,
};

const NONE: Stall = { some10: 0, full10: 0 };

/** `some avg10=1.06 …` / `full avg10=0.65 …` lines of a pressure file. A file without a `full` line (cpu on older kernels) has full 0. */
export function parsePressure(text: string): Stall {
  const some = /^some avg10=(\d+(?:\.\d+)?)/m.exec(text)?.[1];
  const full = /^full avg10=(\d+(?:\.\d+)?)/m.exec(text)?.[1];
  return { some10: some ? Number(some) : 0, full10: full ? Number(full) : 0 };
}

function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The directory of the group this process runs in (cgroup v2 `0::/path`), or the mount itself. */
function ownGroupDir(root: string, selfCgroup: string | null): string {
  const path = /^0::(\/.*)$/m.exec(selfCgroup ?? "")?.[1];
  if (!path || path === "/" || path.includes("..")) return root;
  return `${root}${path}`;
}

function limitOf(text: string | null): number | null {
  const value = Number(text?.trim());
  return text && /^\d+$/.test(text.trim()) && value > 0 ? value : null;
}

function statValue(stat: string | null, name: string): number {
  const found = new RegExp(`^${name} (\\d+)$`, "m").exec(stat ?? "")?.[1];
  return found ? Number(found) : 0;
}

/** Use of the memory limit, 0-1 (0 when unlimited or unreadable). */
function usedRatio(dir: string): number {
  const current = limitOf(read(`${dir}/memory.current`));
  if (current === null) return 0;
  const limits = [limitOf(read(`${dir}/memory.max`)), limitOf(read(`${dir}/memory.high`))].filter((limit): limit is number => limit !== null);
  if (limits.length === 0) return 0;
  const used = Math.max(0, current - statValue(read(`${dir}/memory.stat`), "inactive_file"));
  return used / Math.min(...limits);
}

/** The pressure readings, or null when the machine has no pressure files at all. */
export function readPressure(source: PressureSource = {}): Pressure | null {
  const root = source.cgroupRoot ?? "/sys/fs/cgroup";
  const procDir = source.procPressureDir ?? "/proc/pressure";
  const dir = ownGroupDir(root, source.selfCgroup ?? read("/proc/self/cgroup"));
  let found = false;
  const stall = (name: string): Stall => {
    const text = read(`${dir}/${name}.pressure`) ?? (dir === root ? null : read(`${root}/${name}.pressure`)) ?? read(`${procDir}/${name}`);
    if (text === null) return NONE;
    found = true;
    return parsePressure(text);
  };
  const memory = stall("memory");
  const io = stall("io");
  const cpu = stall("cpu");
  if (!found) return null;
  return { memory, io, cpu, memoryUsedRatio: usedRatio(dir) };
}

/**
 * Why the server counts as struggling, in plain words, or null when it does
 * not (or when nothing could be read). One sentence fragment, no full stop:
 * it is shown to a person and to an agent.
 */
export function pressureReason(pressure: Pressure | null, limits: Readonly<PressureLimits> = PRESSURE_LIMITS): string | null {
  if (!pressure) return null;
  if (pressure.memoryUsedRatio > limits.memoryUsedRatio) return `memory is ${Math.round(pressure.memoryUsedRatio * 100)}% full`;
  if (pressure.memory.some10 > limits.memorySome10 || pressure.memory.full10 > limits.memoryFull10) return "work is waiting for memory";
  if (pressure.io.full10 > limits.ioFull10) return "work is waiting for the disk";
  return null;
}

export function isUnderPressure(pressure: Pressure | null, limits: Readonly<PressureLimits> = PRESSURE_LIMITS): boolean {
  return pressureReason(pressure, limits) !== null;
}

/** The server's pressure right now: why it is struggling, or null. */
export function currentPressureReason(): string | null {
  return pressureReason(readPressure());
}
