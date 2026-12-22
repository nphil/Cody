import * as path from "node:path";
import { listTrash, pruneTrash } from "../guard/trash";
import { applyEngineSweep, forgetEngineSweep, readEngineSweeps, type SweepKind, type SweepSize } from "./engine-sweeps";
import { readDiskAreas } from "./status";
import type { FreeRefusal, FreeRequest, FreeRun } from "./storage-types";
import { clearUsageItem, defaultClearDeps, freshMentions, readScan, type ClearDeps } from "./usage";
import { isWithin } from "./usage-rules";

/**
 * "Free N GB": one clean-up run at a time, one thing after another. Every path
 * goes through the checked delete (lib/disk/usage.ts), so what the screen
 * offered is never trusted; a refusal is recorded and the run goes on. The run
 * lives in memory: the screen polls it, and the last finished one is kept until
 * the next starts.
 */

export interface FreeDeps {
  clear: ClearDeps;
  sweep: (kind: SweepKind) => Promise<SweepSize & { errors: string[] }>;
  /** Bytes in Recently deleted. */
  trashBytes: () => Promise<number>;
  emptyTrash: () => Promise<{ bytes: number }>;
  /** Free bytes on the data disk now. */
  availableBytes: () => number;
}

export function defaultFreeDeps(): FreeDeps {
  return {
    clear: defaultClearDeps(),
    sweep: applyEngineSweep,
    trashBytes: async () => (await listTrash()).reduce((sum, entry) => sum + entry.items.reduce((total, item) => total + item.bytes, 0), 0),
    emptyTrash: () => pruneTrash({ maxAgeMs: -1 }),
    availableBytes: () => readDiskAreas().find((area) => area.id === "data")?.availableBytes ?? 0,
  };
}

declare global {
  var __codyDiskFreeRun: FreeRun | undefined;
}

export function readFreeRun(): FreeRun | null {
  return globalThis.__codyDiskFreeRun ?? null;
}

/** The names the screen shows for a path: below home where it is. */
function displayName(target: string, home: string): string {
  return target !== home && isWithin(target, home) ? path.relative(home, target) : target;
}

/** The size the last scan saw, so the bar has a total before anything is measured. */
function plannedBytes(request: FreeRequest): number {
  const scan = readScan();
  const sweeps = readEngineSweeps();
  let total = 0;
  for (const target of request.paths) {
    total += scan?.candidates.find((candidate) => candidate.path === target)?.bytes ?? scan?.watched[target]?.bytes ?? 0;
  }
  for (const group of request.groups) if (group !== "trash") total += sweeps?.[group]?.bytes ?? 0;
  return total;
}

async function clearPaths(run: FreeRun, paths: string[], deps: FreeDeps): Promise<void> {
  const mentions = freshMentions(deps.clear);
  const home = deps.clear.context.home;
  for (const target of paths) {
    const name = displayName(target, home);
    run.current = name;
    const outcome = await clearUsageItem(target, deps.clear, { mentions });
    run.freedBytes += outcome.freedBytes;
    // Already gone is as good as cleared.
    if (!outcome.cleared && outcome.refused?.code !== "missing") {
      run.refused.push({ target, name, ...(outcome.refused ?? { code: "failed" }) });
    }
    run.done += 1;
  }
}

async function clearGroup(run: FreeRun, group: FreeRequest["groups"][number], deps: FreeDeps): Promise<void> {
  const refused = (detail: string): FreeRefusal => ({ target: group, name: group, code: "failed", detail: detail.slice(0, 200) });
  run.current = group;
  try {
    if (group === "trash") run.freedBytes += (await deps.emptyTrash()).bytes;
    else {
      const result = await deps.sweep(group);
      run.freedBytes += result.bytes;
      if (result.errors.length > 0) run.refused.push(refused(result.errors[0]));
      else forgetEngineSweep(group);
    }
  } catch (error) {
    run.refused.push(refused(error instanceof Error ? error.message : String(error)));
  }
  run.done += 1;
}

/** Start a run unless one is going. `done` settles when it has finished. */
export async function startFreeRun(request: FreeRequest, deps: FreeDeps = defaultFreeDeps()): Promise<{ busy: true } | { run: FreeRun; done: Promise<void> }> {
  const current = readFreeRun();
  if (current && current.finishedAt === null) return { busy: true };
  const run: FreeRun = {
    startedAt: deps.clear.now(),
    finishedAt: null,
    total: request.paths.length + request.groups.length,
    done: 0,
    plannedBytes: plannedBytes(request),
    freedBytes: 0,
    current: null,
    refused: [],
    availableBefore: deps.availableBytes(),
  };
  // Claimed before the first await, so two requests cannot both start.
  globalThis.__codyDiskFreeRun = run;
  if (request.groups.includes("trash")) run.plannedBytes += await deps.trashBytes().catch(() => 0);

  const done = (async () => {
    try {
      await clearPaths(run, request.paths, deps);
      for (const group of request.groups) await clearGroup(run, group, deps);
    } finally {
      run.current = null;
      run.finishedAt = deps.clear.now();
    }
  })();
  done.catch((error: unknown) => console.warn(`[Cody] disk clean-up run failed: ${error instanceof Error ? error.message : String(error)}`));
  return { run, done };
}
