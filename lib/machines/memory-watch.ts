import * as fs from "node:fs";
import { EVENT_TAGS } from "../notifications/compose";
import { reportNtfyFailure } from "../notifications/dispatch";
import { publishNtfy } from "../notifications/ntfy";
import { recipientsForAccountEvent } from "../notifications/recipients";
import { isConfigured } from "../notifications/store";
import { readEnv } from "../env";
import { gigabytes as gb, parseOomKills, parsePressure, type LocalMemory } from "./memory";
import { stoppedNote, tellChat, warnNote } from "./memory-chats";
import { endCommand, findCommands, MIN_COMMAND_BYTES, type HeavyCommand } from "./memory-relief";
import { noteMemoryEvent } from "./memory-store";
import { parseMeminfo } from "./proc";

/**
 * This server's own memory: read on demand when a job is placed, and watched
 * so that Cody never freezes on it. The limit that counts is the lower of
 * `memory.max` and `memory.high`: at `memory.high` the kernel already stops
 * everything in the control group, this server included.
 *
 * - From {@link HIGH_FRACTION} of the limit: one line in the recent memory
 *   events, a `memoryHigh` notification naming the biggest processes, and a
 *   word to each working chat whose commands hold {@link TELL_BYTES} or more
 *   here together. Once until it is back under {@link CLEAR_FRACTION}.
 * - From {@link STOP_FRACTION}: the biggest command a chat runs here is ended
 *   (memory-relief.ts), one at a time, until there is room again.
 *   `CODY_MEMORY_GUARD=0` turns this part off.
 * - The kernel stopped a process here for lack of memory: one line in the
 *   recent memory events.
 */

const ROOT = "/sys/fs/cgroup";
/** Cody is high on memory from this share of its limit, ... */
export const HIGH_FRACTION = 0.8;
/** ... and back to normal under this one. */
export const CLEAR_FRACTION = 0.7;
/** From here the biggest command is ended, when two looks in a row say so, ... */
export const STOP_FRACTION = 0.92;
/** ... or at once from here. */
export const STOP_NOW_FRACTION = 0.96;
/** A chat hears about its commands here from this much memory, all of them together. */
const TELL_BYTES = 512 * 1024 * 1024;
/** An ended command gets this long to give its memory back before the next one is considered. */
const SETTLE_MS = 5_000;
const POLL_MS = 5_000;
/** How often it looks once {@link CLEAR_FRACTION} is passed: a big test can add a gigabyte in seconds. */
const FAST_POLL_MS = 1_000;
/** Changes of `memory.events` come in bursts while the limit is hit: at most one reading per this long. */
const MIN_GAP_MS = 1_000;

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Read this server's memory now (a handful of small kernel files). Null when it cannot tell at all. */
export function readLocalMemory(root = ROOT, procRoot = "/proc"): LocalMemory | null {
  const meminfo = parseMeminfo((readText(`${procRoot}/meminfo`) ?? "").split("\n"));
  const machineBytes = meminfo ? meminfo.totalKb * 1024 : null;
  const current = Number.parseInt(readText(`${root}/memory.current`) ?? "", 10);
  const max = Number.parseInt(readText(`${root}/memory.max`) ?? "", 10);
  const high = Number.parseInt(readText(`${root}/memory.high`) ?? "", 10);
  let usedBytes: number;
  let limitBytes: number;
  if (Number.isSafeInteger(current)) {
    const inactive = /^inactive_file (\d+)$/m.exec(readText(`${root}/memory.stat`) ?? "");
    usedBytes = Math.max(0, current - Number(inactive?.[1] ?? 0));
    const limits = [max, high, machineBytes].filter((value): value is number => value !== null && Number.isSafeInteger(value) && value > 0);
    if (limits.length === 0) return null;
    limitBytes = Math.min(...limits);
  } else if (meminfo && machineBytes !== null) {
    usedBytes = machineBytes - meminfo.availableKb * 1024;
    limitBytes = machineBytes;
  } else {
    return null;
  }
  const events = readText(`${root}/memory.events`);
  const pressure = readText(`${root}/memory.pressure`);
  return {
    usedBytes,
    limitBytes,
    pressure: pressure === null ? null : parsePressure(pressure),
    oomKills: events === null ? null : parseOomKills(events),
    bootId: readText(`${procRoot}/sys/kernel/random/boot_id`)?.trim() || null,
  };
}

/** The processes holding the most memory here, biggest first: `name size` each. */
export function biggestProcesses(procRoot = "/proc", count = 3): string[] {
  const found: Array<{ name: string; kb: number }> = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot).filter((entry) => /^\d+$/.test(entry));
  } catch {
    return [];
  }
  for (const pid of entries) {
    const status = readText(`${procRoot}/${pid}/status`);
    if (!status) continue;
    const name = /^Name:\s+(.+)$/m.exec(status)?.[1];
    const kb = Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1] ?? 0);
    if (name && kb > 0) found.push({ name, kb });
  }
  return found
    .sort((a, b) => b.kb - a.kb)
    .slice(0, count)
    .map(({ name, kb }) => `${name} ${gb(kb * 1024)} GB`);
}

interface WatchState {
  watcher: fs.FSWatcher | null;
  timer: NodeJS.Timeout | null;
  pending: NodeJS.Timeout | null;
  lastAt: number;
  high: boolean;
  oomKills: number | null;
  /** Looks in a row at or over {@link STOP_FRACTION}. */
  over: number;
  /** No command is ended before this. */
  settleUntil: number;
}

declare global {
  var __codyMemoryWatch: WatchState | undefined;
}

/** Push a note about one of Cody's machines to everyone who keeps that kind on. */
export async function notifyMachineEvent(event: "memoryHigh" | "serverBusy" | "workerDiskLow", title: string, message: string): Promise<void> {
  for (const recipient of recipientsForAccountEvent()) {
    const { prefs } = recipient;
    if (!isConfigured(prefs) || !prefs.events[event].enabled) continue;
    const target = { server: prefs.server, topic: prefs.topic, token: prefs.token };
    const result = await publishNtfy(target, {
      title,
      message,
      priority: prefs.events[event].priority,
      tags: [EVENT_TAGS[event]],
      ...(prefs.codyUrl ? { click: `${prefs.codyUrl}/?machines=1` } : {}),
    });
    if (!result.ok) reportNtfyFailure(recipient.key, target.server, "publish", result);
  }
}

/** How the watch acts on what it reads. Tests hand in their own. */
export interface MemoryWatchActions {
  event: typeof noteMemoryEvent;
  notify: (title: string, message: string) => Promise<void>;
  biggest: () => string[];
  /** The commands chats run here, biggest first. */
  commands: () => HeavyCommand[];
  end: (command: HeavyCommand) => void;
  /** Tell a chat that memory is short and what it holds, biggest first. */
  warn: (commands: HeavyCommand[], memory: LocalMemory, now: number) => Promise<void>;
  /** Tell the chat of a command that the command was ended. */
  stopped: (command: HeavyCommand, memory: LocalMemory, now: number) => Promise<void>;
}

/** Work nobody waits for: a failure is a line in the log. */
function later(what: string, work: Promise<void>): void {
  void work.catch((error: unknown) => {
    console.warn(`[memory] ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/** End the biggest command when memory is nearly gone. True when it did. */
function relieve(state: WatchState, memory: LocalMemory, share: number, now: number, act: MemoryWatchActions): boolean {
  if (share < STOP_FRACTION) {
    state.over = 0;
    return false;
  }
  state.over += 1;
  if (now < state.settleUntil || (state.over < 2 && share < STOP_NOW_FRACTION)) return false;
  const [command] = act.commands();
  if (!command || command.bytes < MIN_COMMAND_BYTES) return false;
  state.over = 0;
  state.settleUntil = now + SETTLE_MS;
  act.end(command);
  const text = `Cody ended ${command.name} (${gb(command.bytes)} GB): ${gb(memory.usedBytes)} of ${gb(memory.limitBytes)} GB of memory were in use, and a full server freezes every chat.`;
  console.warn(`[memory] ${text}`);
  act.event({ at: now, machine: "local", kind: "high", text, detail: { what: "stopped", command: command.name, bytes: command.bytes, usedBytes: memory.usedBytes, limitBytes: memory.limitBytes } });
  later("telling the chat", act.stopped(command, memory, now));
  later("the notification", act.notify("Cody ended a program to stay alive", `${text} The chat that ran it has been told.`));
  return true;
}

/** Look at this server's memory once, and act on what is new. */
export function checkLocalMemory(state: WatchState, memory: LocalMemory | null, now: number, act: MemoryWatchActions): void {
  if (!memory) return;
  if (memory.oomKills !== null) {
    if (state.oomKills !== null && memory.oomKills > state.oomKills) {
      const killed = memory.oomKills - state.oomKills;
      act.event({
        at: now,
        machine: "local",
        kind: "oom",
        text: `Cody's server: the kernel stopped ${killed === 1 ? "a process" : `${killed} processes`} for lack of memory (${gb(memory.usedBytes)} of ${gb(memory.limitBytes)} GB in use).`,
        detail: { what: "killed", count: killed, usedBytes: memory.usedBytes, limitBytes: memory.limitBytes },
      });
    }
    state.oomKills = memory.oomKills;
  }
  const share = memory.usedBytes / memory.limitBytes;
  // Ending something says all the warning would.
  if (relieve(state, memory, share, now, act)) state.high = true;
  if (share < CLEAR_FRACTION) state.high = false;
  if (share < HIGH_FRACTION || state.high) return;
  state.high = true;
  const biggest = act.biggest();
  const text = `Cody's server is using ${gb(memory.usedBytes)} of its ${gb(memory.limitBytes)} GB of memory (${Math.round(share * 100)}%).${biggest.length > 0 ? ` Biggest: ${biggest.join(", ")}.` : ""}`;
  act.event({ at: now, machine: "local", kind: "high", text, detail: { what: "high", usedBytes: memory.usedBytes, limitBytes: memory.limitBytes, biggest } });
  later("the notification", act.notify("Cody is low on memory", `${text} New jobs go to workers while it lasts.`));
  const byChat = new Map<string, HeavyCommand[]>();
  for (const command of act.commands()) {
    const own = byChat.get(command.scratch);
    if (own) own.push(command);
    else byChat.set(command.scratch, [command]);
  }
  for (const commands of byChat.values()) {
    if (commands.reduce((sum, command) => sum + command.bytes, 0) >= TELL_BYTES) later("telling a chat", act.warn(commands, memory, now));
  }
}

const ACTIONS: MemoryWatchActions = {
  event: noteMemoryEvent,
  notify: (title, message) => notifyMachineEvent("memoryHigh", title, message),
  biggest: () => biggestProcesses(),
  commands: () => (readEnv("MEMORY_GUARD")?.trim() === "0" ? [] : findCommands()),
  end: (command) => endCommand(command),
  warn: (commands, memory, now) => tellChat(commands[0].scratch, warnNote(commands, memory.usedBytes, memory.limitBytes), now),
  stopped: (command, memory, now) => tellChat(command.scratch, stoppedNote(command, memory.usedBytes, memory.limitBytes), now),
};

function check(): void {
  const state = globalThis.__codyMemoryWatch;
  if (!state) return;
  const now = Date.now();
  if (now - state.lastAt < MIN_GAP_MS) {
    state.pending ??= setTimeout(() => {
      state.pending = null;
      check();
    }, MIN_GAP_MS);
    state.pending.unref();
    return;
  }
  state.lastAt = now;
  let share = 0;
  try {
    const memory = readLocalMemory();
    if (memory) share = memory.usedBytes / memory.limitBytes;
    checkLocalMemory(state, memory, now, ACTIONS);
  } catch (error) {
    console.warn(`[memory] reading this server's memory failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(check, share >= CLEAR_FRACTION ? FAST_POLL_MS : POLL_MS);
  state.timer.unref();
}

/** Start watching (the server calls this once at startup; a second call does nothing). */
export function startMemoryWatch(): void {
  if (globalThis.__codyMemoryWatch) return;
  const state: WatchState = { watcher: null, timer: null, pending: null, lastAt: 0, high: false, oomKills: null, over: 0, settleUntil: 0 };
  globalThis.__codyMemoryWatch = state;
  try {
    state.watcher = fs.watch(`${ROOT}/memory.events`, { persistent: false }, check);
    state.watcher.on("error", () => {
      state.watcher?.close();
      state.watcher = null;
    });
  } catch {
    // no cgroup v2 here: the timer alone does it
  }
  check();
}

export function stopMemoryWatch(): void {
  const state = globalThis.__codyMemoryWatch;
  if (!state) return;
  state.watcher?.close();
  clearTimeout(state.timer ?? undefined);
  clearTimeout(state.pending ?? undefined);
  globalThis.__codyMemoryWatch = undefined;
}
