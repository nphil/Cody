import * as fs from "node:fs";
import { availableParallelism } from "node:os";
import { chatTitle } from "../workers/page-report";
import { AUTOMATIC, sessionOfScratch, tellChat } from "./memory-chats";
import { findCommands, programName, type HeavyCommand } from "./memory-relief";
import { notifyMachineEvent } from "./memory-watch";
import { cpuPercent, parseCpuTimes, type CpuTimes } from "./proc";

/**
 * Notices when this server has too little processor for everything on it, and
 * who uses it. `run_on_worker` and the gate before it only know builds and test
 * suites; an emulator, a training or a renderer an agent starts in its shell can
 * take half the cores for an hour and every chat gets slow (2026-12-28).
 *
 * What counts is what the chats feel: the share of time something in Cody's
 * control group waited for a core (`cpu.pressure`), not how busy the cores are.
 * While that is over {@link WAITING_PERCENT}, a chat whose own commands took
 * {@link hogCores} or more for {@link LOOKS} looks in a row, on average, reads
 * once that it should move such work. After {@link FULL_FOR_MS} over
 * {@link FULL_PERCENT} the person gets one notification that says who uses what.
 *
 * It only reads, and it ends nothing. Others are named by their program alone,
 * never by a command line, which can hold a password. What runs outside Cody is
 * one figure: naming it would need access to Docker.
 */

const ROOT = "/sys/fs/cgroup";
const LOOK_MS = 30_000;
/** Something of Cody's waited for a core this share of the last minute: from here on chats get slow. */
export const WAITING_PERCENT = 20;
/** The same over the last five minutes: too busy, when it lasts ... */
export const FULL_PERCENT = 30;
/** ... this long. */
export const FULL_FOR_MS = 10 * 60_000;
/** Under this share it is over. */
export const CALM_PERCENT = 10;
/** A chat's use is judged over this many looks. */
export const LOOKS = 6;
/** The same chat is not told again before this, ... */
export const TELL_AGAIN_MS = 30 * 60_000;
/** ... and nobody is notified again before this. */
export const NOTIFY_AGAIN_MS = 2 * 60 * 60_000;
/** `/proc` counts processor time in hundredths of a second. */
const TICKS_PER_SECOND = 100;
/** Programs that only start others: named when nothing else is there to name. */
const STARTS_OTHERS = /^(?:(?:ba|z|da)?sh|timeout|env|nice|setsid|xargs|uv|sudo)$/;

/** From this many cores on a chat's commands are worth moving: a fifth of the machine, two at least. */
export function hogCores(cores: number): number {
  return Math.max(2, cores / 5);
}

/** One look at this server. */
export interface CpuReading {
  /** Percent of the last 60 and 300 seconds in which something of Cody's waited for a core. */
  waiting60: number;
  waiting300: number;
  /** The whole machine's processor time so far. */
  machine: CpuTimes | null;
  /** Processor time everything in Cody's control group has used so far, seconds. */
  ownSeconds: number | null;
  cores: number;
}

/** What one chat's commands used since the last look. */
export interface ChatUse {
  scratch: string;
  cores: number;
  /** Without what `run_on_worker` put here by Cody's own decision. */
  movable: number;
  /** The programs that used the most, at most two. */
  programs: string[];
}

/** Every process of the last look: what it and its ended children had used, and the command it belonged to. */
type Used = Map<string, { ticks: number; command: string }>;

const idOf = (entry: { pid: number; start: string }): string => `${entry.pid} ${entry.start}`;

/**
 * What each chat used since `before`, biggest first, and the state for the next
 * look. When a process ends, its whole time moves to its parent's account, so
 * what it had used by the last look is taken off again.
 */
export function usageSince(before: Used | null, commands: readonly HeavyCommand[], seconds: number, cores: number): { chats: ChatUse[]; used: Used } {
  const used: Used = new Map();
  const ended = new Map<string, number>();
  const spent = new Map<HeavyCommand, { ticks: number; programs: Map<string, number> }>();
  for (const command of commands) {
    const root = idOf(command.processes[0]);
    const programs = new Map<string, number>();
    let ticks = 0;
    for (const entry of command.processes) {
      // A Python kernel's ended children were commands of their own.
      const total = entry.ticks + (command.kind === "kernel" ? 0 : entry.endedTicks);
      used.set(idOf(entry), { ticks: total, command: root });
      const since = Math.max(0, total - (before?.get(idOf(entry))?.ticks ?? 0));
      ticks += since;
      const name = command.kind === "command" ? programName(entry.argv) : command.name;
      programs.set(name, (programs.get(name) ?? 0) + since);
    }
    spent.set(command, { ticks, programs });
  }
  for (const [id, { ticks, command }] of before ?? []) if (!used.has(id)) ended.set(command, (ended.get(command) ?? 0) + ticks);

  const chats = new Map<string, { cores: number; movable: number; programs: Map<string, number> }>();
  for (const [command, { ticks, programs }] of spent) {
    const own = Math.max(0, ticks - (ended.get(idOf(command.processes[0])) ?? 0)) / TICKS_PER_SECOND / seconds;
    const chat = chats.get(command.scratch) ?? { cores: 0, movable: 0, programs: new Map<string, number>() };
    chat.cores += own;
    if (!command.placed) chat.movable += own;
    for (const [name, value] of programs) chat.programs.set(name, (chat.programs.get(name) ?? 0) + value);
    chats.set(command.scratch, chat);
  }
  return {
    used,
    chats: [...chats]
      .map(([scratch, chat]) => {
        const names = [...chat.programs].filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1]).map(([name]) => name);
        const telling = names.filter((name) => !STARTS_OTHERS.test(name));
        return { scratch, cores: Math.min(cores, chat.cores), movable: Math.min(cores, chat.movable), programs: (telling.length > 0 ? telling : names).slice(0, 2) };
      })
      .sort((a, b) => b.cores - a.cores),
  };
}

export interface CpuWatchState {
  timer: NodeJS.Timeout | null;
  before: { at: number; reading: CpuReading; used: Used } | null;
  /** The movable cores of each chat at the last looks, newest last. */
  looks: Map<string, number[]>;
  /** When each chat was last told. */
  told: Map<string, number>;
  /** Since when it is too busy; null while it is not. */
  fullSince: number | null;
  notifiedAt: number | null;
}

export function newCpuWatch(): CpuWatchState {
  return { timer: null, before: null, looks: new Map(), told: new Map(), fullSince: null, notifiedAt: null };
}

/** How the watch acts on what it reads. Tests hand in their own. */
export interface CpuWatchActions {
  /** The commands chats run here. */
  commands(): HeavyCommand[];
  tell(scratch: string, text: string, now: number): Promise<void>;
  notify(title: string, message: string): Promise<void>;
  /** What the person calls the chat. */
  title(scratch: string): Promise<string>;
}

const share = (cores: number): string => cores.toFixed(1);

/** What a chat reads about its own commands. */
export function moveNote(chat: ChatUse, average: number, waiting: number, cores: number): string {
  return [
    AUTOMATIC,
    `Cody's server is too busy: its programs wait for the processor ${Math.round(waiting)}% of the time, which slows every chat. Commands of this chat used about ${share(average)} of its ${cores} cores for the last ${Math.round((LOOKS * LOOK_MS) / 60_000)} minutes${chat.programs.length > 0 ? ` (${chat.programs.map((name) => `\`${name}\``).join(", ")})` : ""}.`,
    "Run work like this with `run_on_worker` from now on, on a build machine, or run fewer at once (count all your helpers together).",
    "If one of them needs this server (its services, ports or secrets) or is almost done, let it finish. Nothing was stopped.",
    "If one of your helpers started it, tell that helper.",
  ].join(" ");
}

/** What the person reads: who uses how much. */
async function fullMessage(chats: readonly ChatUse[], before: CpuReading | null, now: CpuReading, seconds: number, minutes: number, told: boolean, act: CpuWatchActions): Promise<string> {
  const lines = [`For ${minutes} minutes Cody's programs had to wait for the processor ${Math.round(now.waiting300)}% of the time, so chats are slow.`];
  const big = chats.filter((chat) => chat.cores >= 0.5).slice(0, 3);
  const named = await Promise.all(big.map(async (chat) => `${await act.title(chat.scratch)} ${share(chat.cores)}${chat.programs.length > 0 ? ` (${chat.programs.join(", ")})` : ""}`));
  const all = chats.reduce((sum, chat) => sum + chat.cores, 0);
  lines.push(`Of ${now.cores} cores, programs the chats started here use ${share(all)}${named.length > 0 ? `: ${named.join("; ")}` : ""}.`);
  const busy = before?.machine && now.machine ? cpuPercent(before.machine, now.machine) : null;
  if (busy !== null && before && before.ownSeconds !== null && now.ownSeconds !== null) {
    const own = (now.ownSeconds - before.ownSeconds) / seconds;
    lines.push(`Everything outside Cody on this server uses ${share(Math.max(0, (busy / 100) * now.cores - own))}.`);
  }
  if (told) lines.push("The chats with the biggest programs were asked to move them to a build machine.");
  return lines.join(" ");
}

/** Work nobody waits for: a failure is a line in the log. */
function later(what: string, work: Promise<void>): void {
  void work.catch((error: unknown) => {
    console.warn(`[cpu] ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/** Look at the processor once, and act on what is new. */
export function checkCpu(state: CpuWatchState, reading: CpuReading | null, now: number, act: CpuWatchActions): void {
  if (!reading) return;
  if (reading.waiting300 < CALM_PERCENT) state.fullSince = null;
  else if (reading.waiting300 >= FULL_PERCENT) state.fullSince ??= now;
  // Processes are only read while it matters; the first such look has nothing to compare with yet.
  if (reading.waiting60 < WAITING_PERCENT && state.fullSince === null) {
    state.before = null;
    state.looks.clear();
    return;
  }
  const { before } = state;
  const seconds = before ? Math.max(1, (now - before.at) / 1000) : 0;
  const { chats, used } = usageSince(before?.used ?? null, act.commands(), seconds || 1, reading.cores);
  state.before = { at: now, reading, used };
  if (!before) return;

  for (const scratch of state.looks.keys()) if (!chats.some((chat) => chat.scratch === scratch)) state.looks.delete(scratch);
  for (const [scratch, at] of state.told) if (now - at >= TELL_AGAIN_MS) state.told.delete(scratch);
  for (const chat of chats) {
    const looks = [...(state.looks.get(chat.scratch) ?? []), chat.movable].slice(-LOOKS);
    state.looks.set(chat.scratch, looks);
    const average = looks.reduce((sum, cores) => sum + cores, 0) / looks.length;
    if (looks.length < LOOKS || average < hogCores(reading.cores) || reading.waiting60 < WAITING_PERCENT || state.told.has(chat.scratch)) continue;
    state.told.set(chat.scratch, now);
    console.warn(`[cpu] a chat's commands used ${share(average)} of ${reading.cores} cores (${chat.programs.join(", ")}) while Cody waited for the processor ${Math.round(reading.waiting60)}% of the time`);
    later("telling a chat", act.tell(chat.scratch, moveNote(chat, average, reading.waiting60, reading.cores), now));
  }

  if (state.fullSince === null || now - state.fullSince < FULL_FOR_MS || reading.waiting300 < FULL_PERCENT) return;
  if (state.notifiedAt !== null && now - state.notifiedAt < NOTIFY_AGAIN_MS) return;
  state.notifiedAt = now;
  const minutes = Math.round((now - state.fullSince) / 60_000);
  later("the notification", fullMessage(chats, before.reading, reading, seconds, minutes, state.told.size > 0, act).then((message) => act.notify("Cody's server is too busy", message)));
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Read this server's processor now (three small kernel files). Null where the kernel does not say who waits. */
export function readCpu(root = ROOT, procRoot = "/proc"): CpuReading | null {
  const waiting = /^some avg10=[\d.]+ avg60=([\d.]+) avg300=([\d.]+)/m.exec(readText(`${root}/cpu.pressure`) ?? "");
  if (!waiting) return null;
  const used = /^usage_usec (\d+)$/m.exec(readText(`${root}/cpu.stat`) ?? "");
  return {
    waiting60: Number(waiting[1]),
    waiting300: Number(waiting[2]),
    machine: parseCpuTimes((readText(`${procRoot}/stat`) ?? "").split("\n", 1)[0]),
    ownSeconds: used ? Number(used[1]) / 1e6 : null,
    cores: availableParallelism(),
  };
}

const ACTIONS: CpuWatchActions = {
  commands: () => findCommands(),
  tell: tellChat,
  notify: (title, message) => notifyMachineEvent("serverBusy", title, message),
  async title(scratch) {
    const session = sessionOfScratch(scratch);
    return session ? chatTitle(session.sessionId) : "a chat";
  },
};

declare global {
  var __codyCpuWatch: CpuWatchState | undefined;
}

function look(): void {
  const state = globalThis.__codyCpuWatch;
  if (!state) return;
  try {
    checkCpu(state, readCpu(), Date.now(), ACTIONS);
  } catch (error) {
    console.warn(`[cpu] reading this server's processor failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Start watching (the server calls this once at startup; a second call does nothing). */
export function startCpuWatch(): void {
  if (globalThis.__codyCpuWatch) return;
  const state = newCpuWatch();
  globalThis.__codyCpuWatch = state;
  state.timer = setInterval(look, LOOK_MS);
  state.timer.unref();
}

export function stopCpuWatch(): void {
  clearInterval(globalThis.__codyCpuWatch?.timer ?? undefined);
  globalThis.__codyCpuWatch = undefined;
}
