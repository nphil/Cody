import * as fs from "node:fs";
import * as path from "node:path";
import { runBlobSweep } from "../omp/gc-blobs";
import { runReplayStrip } from "../omp/gc-strip";
import { getAgentDir } from "../omp/paths";
import { isRecord } from "../type-guards";

/**
 * The two sweeps the engine itself knows how to do (omp only): unreferenced
 * pictures and large tool output, and old chat replay data. A preview takes
 * about half a minute, so it runs after a scan and is kept beside its result;
 * the screen never waits for it. A sweep the engine cannot answer is null,
 * and its group is not offered.
 */

export type SweepKind = "pictures" | "replay";

export interface SweepSize {
  count: number;
  bytes: number;
}

export interface EngineSweeps {
  /** `finishedAt` of the scan these belong to. */
  scanFinishedAt: number;
  pictures: SweepSize | null;
  replay: SweepSize | null;
}

declare global {
  var __codyDiskSweepPreview: Promise<void> | undefined;
}

function sweepsFile(): string {
  return path.join(getAgentDir(), "cody-disk-usage-data.sweeps.json");
}

function sweepSize(value: unknown): SweepSize | null {
  return isRecord(value) && typeof value.count === "number" && typeof value.bytes === "number" ? { count: value.count, bytes: value.bytes } : null;
}

export function readEngineSweeps(): EngineSweeps | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(sweepsFile(), "utf8"));
    if (!isRecord(raw) || typeof raw.scanFinishedAt !== "number") return null;
    return { scanFinishedAt: raw.scanFinishedAt, pictures: sweepSize(raw.pictures), replay: sweepSize(raw.replay) };
  } catch {
    return null;
  }
}

function writeEngineSweeps(sweeps: EngineSweeps): void {
  const file = sweepsFile();
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(sweeps), { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** The engine's sweeps are omp's; with another engine active they are not offered. */
async function ompActive(): Promise<boolean> {
  // On demand: the custom server loads this module at boot (through housekeeping),
  // and the engine adapters are the largest import graph there is.
  const { getHarness } = await import("../harness");
  return getHarness().id === "omp";
}

/** Run one sweep (`apply`) and report what it freed; throws when the engine cannot. */
export async function applyEngineSweep(kind: SweepKind): Promise<SweepSize & { errors: string[] }> {
  if (!(await ompActive())) throw new Error("Only the omp engine can do this.");
  if (kind === "pictures") {
    const result = await runBlobSweep(true);
    return { count: result.blobs, bytes: result.bytes, errors: result.errors };
  }
  const result = await runReplayStrip(true);
  if (!result.supported) throw new Error("This engine version cannot strip replay data.");
  return { count: result.stripped, bytes: result.bytes, errors: result.errors };
}

async function preview(scanFinishedAt: number): Promise<void> {
  if (!(await ompActive())) return writeEngineSweeps({ scanFinishedAt, pictures: null, replay: null });
  let pictures: SweepSize | null = null;
  let replay: SweepSize | null = null;
  try {
    const result = await runBlobSweep(false);
    pictures = { count: result.blobs, bytes: result.bytes };
  } catch {
    // Left out of the screen.
  }
  try {
    const result = await runReplayStrip(false);
    if (result.supported) replay = { count: result.candidates, bytes: result.bytes };
  } catch {
    // Left out of the screen.
  }
  writeEngineSweeps({ scanFinishedAt, pictures, replay });
}

/** Preview both sweeps for the scan that finished at `scanFinishedAt`, unless that is running. Never throws. */
export function refreshEngineSweeps(scanFinishedAt: number): Promise<void> {
  return (globalThis.__codyDiskSweepPreview ??= preview(scanFinishedAt)
    .catch((error: unknown) => console.warn(`[Cody] disk sweep preview failed: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => {
      globalThis.__codyDiskSweepPreview = undefined;
    }));
}

/** After a sweep ran there is nothing left of its kind until the next scan. */
export function forgetEngineSweep(kind: SweepKind): void {
  const sweeps = readEngineSweeps();
  if (sweeps) writeEngineSweeps({ ...sweeps, [kind]: { count: 0, bytes: 0 } });
}
