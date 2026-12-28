import * as fs from "node:fs";
import packageJson from "../../package.json";
import type { ServerStopWhy } from "../engine-crash";
import { memoryOverview } from "../machines/memory-store";
import { readPressure } from "../machines/psi";
import { asNumber, asString, isRecord } from "../type-guards";
import { recoveryFile, saveJson } from "./journal";

/**
 * What took Cody's server down the last time.
 *
 * A server that is gone cannot say why, so it leaves notes while it lives:
 * one small file (`cody-server-life.json`) with when it was last alive, how
 * full its memory was, its version and the machine's boot id, rewritten every
 * minute, plus the moment it was told to stop. The next server reads them and
 * can tell an update from a crash, a full memory, a freeze or a machine that
 * went down. The chats that were cut off are told that reason.
 */

const FILE_NAME = "cody-server-life.json";
/** It writes once a minute: told to stop after this long without a word, it had been frozen. */
const FROZEN_AFTER_MS = 3 * 60_000;
/** From this share of the memory limit on, an unexplained end is put down to memory. */
const MEMORY_SHORT = 0.85;
/** A memory event (lib/machines/memory-watch.ts) counts when it is this close to the end. */
const MEMORY_EVENT_NEAR_MS = 3 * 60_000;

/** What took the server down, as far as its own notes can tell. */
export interface ServerStop {
  why: ServerStopWhy;
  /** The last sign of life: when it was told to stop, else its last note. */
  at: number;
  /** For an update: the version before and after. */
  from?: string;
  to?: string;
}

/** The notes one server leaves. */
export interface ServerLife {
  startedAt: number;
  aliveAt: number;
  version: string;
  /** The kernel's boot id: it changes only when the whole machine restarts. */
  machine: string | null;
  /** Share of the memory limit in use at `aliveAt`, 0-1. */
  memory: number;
  /** When it was told to stop. Absent when nobody told it. */
  stoppedAt?: number;
}

/** The server that reads the notes. */
export interface ServerNow {
  version: string;
  machine: string | null;
  /** The last time this server's memory was reported short, or null. */
  memoryShortAt: number | null;
}

/** Did the server go down on its own? Such a stop can repeat, so a chat is not started again after every one of them. */
export function isServerFailure(stop: ServerStop): boolean {
  return stop.why === "crash" || stop.why === "memory" || stop.why === "frozen";
}

export function classifyStop(life: ServerLife, now: ServerNow): ServerStop {
  const at = life.stoppedAt ?? life.aliveAt;
  if (life.version !== now.version) return { why: "update", at, from: life.version, to: now.version };
  if (life.machine !== null && now.machine !== null && life.machine !== now.machine) return { why: "machine", at };
  const frozen = life.stoppedAt !== undefined && life.stoppedAt - life.aliveAt > FROZEN_AFTER_MS;
  if (life.stoppedAt !== undefined && !frozen) return { why: "restart", at };
  const short = life.memory >= MEMORY_SHORT || (now.memoryShortAt !== null && now.memoryShortAt >= life.aliveAt - MEMORY_EVENT_NEAR_MS);
  if (short) return { why: "memory", at };
  return { why: frozen ? "frozen" : "crash", at };
}

export function serverLifePath(): string {
  return recoveryFile(FILE_NAME);
}

function readLife(): ServerLife | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(serverLifePath(), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const startedAt = asNumber(raw.startedAt);
  const aliveAt = asNumber(raw.aliveAt);
  const version = asString(raw.version);
  if (startedAt === undefined || aliveAt === undefined || version === undefined) return null;
  const stoppedAt = asNumber(raw.stoppedAt);
  return {
    startedAt,
    aliveAt,
    version,
    machine: asString(raw.machine) ?? null,
    memory: asNumber(raw.memory) ?? 0,
    ...(stoppedAt === undefined ? {} : { stoppedAt }),
  };
}

function machineBootId(): string | null {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
}

declare global {
  var __codyServerLife: ServerLife | undefined;
}

function write(life: ServerLife): void {
  globalThis.__codyServerLife = life;
  try {
    saveJson(serverLifePath(), life);
  } catch (error) {
    // A disk too full for this small file costs the next start its reason, nothing more.
    console.warn(`[run-recovery] could not note that the server is alive: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** This server begins: what ended the one before it (null when it left no notes), and the first note of its own. */
export function beginServerLife(now: number): ServerStop | null {
  const before = readLife();
  const machine = machineBootId();
  const version = packageJson.version;
  write({ startedAt: now, aliveAt: now, version, machine, memory: readPressure()?.memoryUsedRatio ?? 0 });
  if (!before) return null;
  const memoryShortAt = memoryOverview(now).events.reduce<number | null>(
    (latest, event) => (event.machine === "local" && event.at <= before.aliveAt + FROZEN_AFTER_MS && event.at > (latest ?? 0) ? event.at : latest),
    null,
  );
  return classifyStop(before, { version, machine, memoryShortAt });
}

/** Once a minute, for as long as the server runs. */
export function noteServerAlive(now: number): void {
  const life = globalThis.__codyServerLife;
  if (life && life.stoppedAt === undefined) write({ ...life, aliveAt: now, memory: readPressure()?.memoryUsedRatio ?? 0 });
}

/** The server was told to stop. */
export function noteServerStopping(now: number): void {
  const life = globalThis.__codyServerLife;
  if (life && life.stoppedAt === undefined) write({ ...life, stoppedAt: now });
}
