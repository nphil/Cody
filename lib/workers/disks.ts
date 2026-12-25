import { listMachineConfigs } from "../machines/store";
import { onCallAway } from "./page-board";
import { WIPE_FUNCTION } from "./remote";
import { describeRemoteFailure, runRemote, shQuote, sshShell, type RemoteShell } from "./shell";
import type { WorkerDisk, WorkerDisksPayload } from "./storage-types";
import { DEFAULT_WORK_ROOT } from "./types";

/**
 * The workers' disks for Settings › Storage › Machines: how full they are, how
 * much of what they hold finished jobs left behind, and a clear for exactly
 * that. The check that runs every minute (facts.ts) already removes dead jobs
 * after two hours and caches after two weeks, or sooner when the disk fills up;
 * this is the same clean-up on request, for everything nothing used in the last
 * hour.
 */

const SAFE_PATH = /^\/[A-Za-z0-9_./-]*$/;
const READ_TIMEOUT_MS = 90_000;
const CLEAR_TIMEOUT_MS = 10 * 60_000;
const CACHE_MS = 60_000;
/** A system disk of its own is only worth a word when it is nearly full. */
const SYSTEM_LOW_KB = 2 * 1024 * 1024;

/**
 * One script for both: it prints `@DISK total free` (KiB, the work disk),
 * `@SYSTEM free` (only for a nearly full system disk of its own), `@JOBS n`,
 * `@LEFTOVERS KiB` and `@END`; with `clear` it removes the leftovers in between
 * and prints `@LEFT KiB`. Leftovers are job directories nothing runs in (a
 * `<job>-ext` is in use as long as its job runs), build
 * folders and chat scratch untouched for an hour (12 hours while any job runs:
 * a long one does not touch its folder again), and entries of the temp folder
 * a day old.
 */
export function buildWorkerDiskCommand(options: { clear?: boolean; workRoot?: string; tmpDir?: string } = {}): string {
  const workRoot = options.workRoot ?? DEFAULT_WORK_ROOT;
  const tmpDir = options.tmpDir ?? "/tmp";
  if (!SAFE_PATH.test(workRoot) || !SAFE_PATH.test(tmpDir)) throw new Error("Refusing to look at an unsafe path");
  const lines = [
    `R=${workRoot} T=${tmpDir}`,
    'cd "$R" 2>/dev/null || { echo "@NOROOT"; exit 0; }',
    'n=0; for d in "$R"/j-*; do [ "$d" = "${d%-ext}" ] || continue; p=$(cat "$d/.pid" 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && n=$((n+1)); done',
    'M=60; [ "$n" -gt 0 ] && M=720',
    'leftovers() {',
    '  for d in "$R"/j-*; do [ -d "$d" ] || continue; p=$(cat "${d%-ext}/.pid" 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && continue; find "$d" -maxdepth 0 -mmin +60 2>/dev/null; done',
    '  for d in "$R"/keep/* "$R"/scratch/*; do [ -d "$d" ] && find "$d" -maxdepth 0 -mmin "+$M" 2>/dev/null; done',
    '  find "$T" -mindepth 1 -maxdepth 1 -mmin +1440 ! -name ".*" 2>/dev/null',
    "}",
    'size() { leftovers | while IFS= read -r d; do du -skx "$d" 2>/dev/null; done | awk \'{s+=$1} END{print s+0}\'; }',
    'df -Pk "$R" | tail -n 1 | { read -r d t u a x; echo "@DISK $t $a"; }',
    `if [ "$(df -Pk / | tail -n 1 | cut -d" " -f1)" != "$(df -Pk "$R" | tail -n 1 | cut -d" " -f1)" ]; then df -Pk / | tail -n 1 | { read -r d t u a x; [ "$a" -lt ${SYSTEM_LOW_KB} ] && echo "@SYSTEM $a"; }; fi`,
    'echo "@JOBS $n"',
    'echo "@LEFTOVERS $(size)"',
    ...(options.clear
      ? [
        WIPE_FUNCTION,
        'leftovers | while IFS= read -r d; do wipe "$d" </dev/null; done',
        "if command -v docker >/dev/null 2>&1; then docker container prune -f --filter until=24h </dev/null >/dev/null 2>&1; docker builder prune -f --filter until=24h </dev/null >/dev/null 2>&1; docker image prune -f </dev/null >/dev/null 2>&1; fi",
        'echo "@LEFT $(size)"',
      ]
      : []),
    'echo "@END"',
  ];
  return `sh -c ${shQuote(lines.join("\n"))}`;
}

export type WorkerDiskReading =
  | { ok: true; totalKB: number; availableKB: number; systemAvailableKB: number | null; jobs: number; leftoversKB: number; leftKB: number | null }
  | { ok: false; detail: string };

export function parseWorkerDisk(text: string): WorkerDiskReading {
  if (/^@NOROOT$/m.test(text)) return { ok: false, detail: "Its work folder is missing" };
  const numbers = (name: string): number[] | null => {
    const match = new RegExp(`^@${name} ([0-9 ]+)$`, "m").exec(text);
    return match ? match[1].trim().split(/ +/).map(Number) : null;
  };
  const disk = numbers("DISK");
  const leftovers = numbers("LEFTOVERS");
  if (!disk || disk.length !== 2 || !leftovers || !/^@END$/m.test(text)) return { ok: false, detail: "It stopped answering" };
  return {
    ok: true,
    totalKB: disk[0],
    availableKB: disk[1],
    systemAvailableKB: numbers("SYSTEM")?.[0] ?? null,
    jobs: numbers("JOBS")?.[0] ?? 0,
    leftoversKB: leftovers[0],
    leftKB: numbers("LEFT")?.[0] ?? null,
  };
}

interface DiskState {
  /** The newest reading of each machine, or the one on its way. */
  readings: Map<string, { at: number; reading: Promise<WorkerDiskReading> }>;
  clearing: Set<string>;
}

declare global {
  var __codyWorkerDisks: DiskState | undefined;
}

const state = (): DiskState => (globalThis.__codyWorkerDisks ??= { readings: new Map(), clearing: new Set() });

async function ask(destination: string, clear: boolean, shell: RemoteShell): Promise<WorkerDiskReading> {
  const result = await runRemote(shell, destination, buildWorkerDiskCommand({ clear }), { timeoutMs: clear ? CLEAR_TIMEOUT_MS : READ_TIMEOUT_MS });
  if (result.timedOut) return { ok: false, detail: "It took too long to answer" };
  if (result.code !== 0) return { ok: false, detail: describeRemoteFailure(result).detail };
  return parseWorkerDisk(result.stdout);
}

interface Worker {
  id: string;
  name: string;
  destination: string;
}

function workers(): Worker[] {
  // A machine on call that is not ready is left alone, so it has no disk to show.
  return listMachineConfigs().flatMap((machine) => (machine.kind === "ssh" && machine.worker && machine.destination && !onCallAway(machine) ? [{ id: machine.id, name: machine.name, destination: machine.destination }] : []));
}

/** Every worker's disk; a reading is reused for a minute. Never rejects: a machine that does not answer says so. */
export async function readWorkerDisks(shell: RemoteShell = sshShell, now: number = Date.now()): Promise<WorkerDisksPayload> {
  const { readings, clearing } = state();
  const machines = await Promise.all(workers().map(async ({ id, name, destination }): Promise<WorkerDisk> => {
    let entry = readings.get(id);
    if (!entry || now - entry.at > CACHE_MS) {
      entry = { at: now, reading: ask(destination, false, shell) };
      readings.set(id, entry);
    }
    const reading = await entry.reading;
    const common = { id, name, clearing: clearing.has(id) };
    if (!reading.ok) return { ...common, totalBytes: null, availableBytes: null, systemAvailableBytes: null, clearableBytes: 0, jobs: 0, error: reading.detail };
    return {
      ...common,
      totalBytes: reading.totalKB * 1024,
      availableBytes: reading.availableKB * 1024,
      systemAvailableBytes: reading.systemAvailableKB === null ? null : reading.systemAvailableKB * 1024,
      clearableBytes: (reading.leftKB ?? reading.leftoversKB) * 1024,
      jobs: reading.jobs,
    };
  }));
  return { machines, measuredAt: now };
}

export class WorkerDiskError extends Error {
  constructor(readonly code: "machine_unknown" | "busy" | "failed", message: string) {
    super(message);
  }
}

/** Remove what finished jobs left on one worker. */
export async function clearWorkerDisk(id: string, shell: RemoteShell = sshShell): Promise<{ freedBytes: number }> {
  const { readings, clearing } = state();
  const worker = workers().find((candidate) => candidate.id === id);
  if (!worker) throw new WorkerDiskError("machine_unknown", "That machine is not a worker.");
  if (clearing.has(id)) throw new WorkerDiskError("busy", "It is being cleared already.");
  clearing.add(id);
  try {
    const reading = await ask(worker.destination, true, shell);
    if (!reading.ok) throw new WorkerDiskError("failed", `${worker.name}: ${reading.detail || "it did not answer"}`);
    return { freedBytes: Math.max(0, reading.leftoversKB - (reading.leftKB ?? reading.leftoversKB)) * 1024 };
  } finally {
    clearing.delete(id);
    readings.delete(id);
  }
}
