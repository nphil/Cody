import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "../omp/paths";
import { asNumber, asString, isRecord } from "../type-guards";
import type { RunCause } from "./text";

/**
 * Which chats had a run in flight, written down so a restart can find them,
 * and which chats were cut off and have not been told yet.
 *
 * One 0600 JSON file in the instance data dir (`cody-run-journal.json`, beside
 * the schedule and the engine index), replaced atomically: a crash mid-write
 * can never truncate it. An entry exists exactly while a chat's run is in
 * flight (agent_start to its terminal agent_end) — a run that ends, or that
 * the person stops, takes its entry with it. What is left behind when a server
 * is gone, then, is the list of runs that were cut off. The next one turns each
 * into an INTERRUPTION: a chat whose agent still has to hear what happened.
 * A chat leaves that list when its agent has the message, and not before, so a
 * start that fails, a full disk or another crash in between loses nobody.
 *
 * There is no in-memory copy. Every read goes to the file and every change is
 * one synchronous read-modify-write (`transact`), so the custom server's
 * module instance and the routes' can never disagree.
 *
 * Nothing here grows without bound: an entry nobody touched for a day is
 * dropped on every write, at most 200 are kept, and an entry remembers only
 * its latest few recoveries.
 *
 * The recoveries also outlive the run they belong to (`history`): the cap is a
 * chat's restarts in twelve hours, not one run's. Without that, a chat whose
 * recovered runs keep ending and then wedging again would start counting from
 * zero every time, and the cap would never stop it.
 */

const FILE_NAME = "cody-run-journal.json";
/** An entry nobody has touched for this long is not a run worth resuming. */
export const JOURNAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const JOURNAL_MAX_ENTRIES = 200;
/** A chat still not told after this long is not told any more. */
const INTERRUPTION_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** The caps on recoveries are 3 per 12 hours, so a handful is all the history they can ever read. */
const MAX_RECOVERIES_KEPT = 10;
const MAX_ID_CHARS = 512;
const MAX_REASON_CHARS = 600;

/** Whose failure it was: the chat's own engine, or Cody's server while the chat was working. Each has its own cap. */
export type RecoveryKind = "engine" | "server";

export interface RunRecovery {
  /** When Cody started the chat again. */
  at: number;
  /** One line, in words a person would use: what was wrong. */
  reason: string;
  kind: RecoveryKind;
}

export interface RunEntry {
  sessionId: string;
  /** When the first run of this entry began; a recovered run keeps it. */
  startedAt: number;
  /** The last time a frame proved the run was alive (refreshed at most once a minute). */
  updatedAt: number;
  recoveries: RunRecovery[];
}

/** A chat whose run was cut off and whose agent has not been told. */
export interface Interruption {
  sessionId: string;
  cause: RunCause;
  /** When the run was last known to be going. */
  at: number;
  /** When Cody put it on this list. */
  since: number;
  /** Not to be told before this instant. */
  notBefore: number;
  /** How many tries to tell it have failed. */
  failures: number;
}

/** The recent recoveries of a chat whose run has ended: read back when its next run begins. */
interface RecoveryHistory {
  sessionId: string;
  recoveries: RunRecovery[];
}

interface JournalState {
  runs: RunEntry[];
  history: RecoveryHistory[];
  interrupted: Interruption[];
}

/** Where run recovery keeps `name`: the instance data dir. */
export function recoveryFile(name: string): string {
  return path.join(getAgentDir(), name);
}

export function runJournalPath(): string {
  return recoveryFile(FILE_NAME);
}

function readRecovery(value: unknown): RunRecovery | null {
  if (!isRecord(value)) return null;
  const at = asNumber(value.at);
  const reason = asString(value.reason);
  const kind = value.kind === "engine" || value.kind === "server" ? value.kind : undefined;
  if (at === undefined || reason === undefined || kind === undefined) return null;
  return { at, reason: reason.slice(0, MAX_REASON_CHARS), kind };
}

/** One stored entry, or null when it cannot be trusted: a hand-edited or half-written entry must never send a prompt to the wrong chat. */
function readEntry(value: unknown): RunEntry | null {
  if (!isRecord(value)) return null;
  const sessionId = asString(value.sessionId);
  const startedAt = asNumber(value.startedAt);
  const updatedAt = asNumber(value.updatedAt);
  if (!sessionId || sessionId.length > MAX_ID_CHARS || startedAt === undefined || updatedAt === undefined) return null;
  const recoveries = Array.isArray(value.recoveries)
    ? value.recoveries.flatMap((item) => readRecovery(item) ?? []).slice(-MAX_RECOVERIES_KEPT)
    : [];
  return { sessionId, startedAt, updatedAt, recoveries };
}

function readHistory(value: unknown): RecoveryHistory | null {
  if (!isRecord(value)) return null;
  const sessionId = asString(value.sessionId);
  if (!sessionId || sessionId.length > MAX_ID_CHARS || !Array.isArray(value.recoveries)) return null;
  const recoveries = value.recoveries.flatMap((item) => readRecovery(item) ?? []).slice(-MAX_RECOVERIES_KEPT);
  return recoveries.length > 0 ? { sessionId, recoveries } : null;
}

const CAUSE_FIELDS: Record<RunCause["kind"], readonly string[]> = {
  tool: ["startedAt", "quietSince", "sinceMs"],
  engine_silent: ["quietSince", "sinceMs"],
  quiet: ["quietSince", "sinceMs"],
  crash: ["exitedAt"],
  engine_restart: ["restartedAt"],
  restart: ["restartedAt", "lastActivityAt"],
};

/** The cause as it was written, or null when a field its words need is missing. */
function readCause(value: unknown): RunCause | null {
  if (!isRecord(value) || typeof value.kind !== "string" || !Object.hasOwn(CAUSE_FIELDS, value.kind)) return null;
  const kind = value.kind as RunCause["kind"];
  if (CAUSE_FIELDS[kind].some((field) => asNumber(value[field]) === undefined)) return null;
  if (kind === "tool" && typeof value.tool !== "string") return null;
  if (kind === "restart" && !(isRecord(value.stop) && typeof value.stop.why === "string" && asNumber(value.stop.at) !== undefined)) return null;
  return value as unknown as RunCause;
}

function readInterruption(value: unknown): Interruption | null {
  if (!isRecord(value)) return null;
  const sessionId = asString(value.sessionId);
  const cause = readCause(value.cause);
  const at = asNumber(value.at);
  const since = asNumber(value.since);
  const notBefore = asNumber(value.notBefore);
  if (!sessionId || sessionId.length > MAX_ID_CHARS || !cause || at === undefined || since === undefined || notBefore === undefined) return null;
  return { sessionId, cause, at, since, notBefore, failures: asNumber(value.failures) ?? 0 };
}

function load(): JournalState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(runJournalPath(), "utf8"));
  } catch {
    parsed = null;
  }
  if (!isRecord(parsed)) return { runs: [], history: [], interrupted: [] };
  const seen = new Set<string>();
  const runs: RunEntry[] = [];
  for (const value of Array.isArray(parsed.runs) ? parsed.runs : []) {
    const entry = readEntry(value);
    if (entry && !seen.has(entry.sessionId)) {
      seen.add(entry.sessionId);
      runs.push(entry);
    }
  }
  const history = (Array.isArray(parsed.history) ? parsed.history : []).flatMap((value) => readHistory(value) ?? []);
  const interrupted = (Array.isArray(parsed.interrupted) ? parsed.interrupted : []).flatMap((value) => readInterruption(value) ?? []);
  return { runs, history, interrupted };
}

/** Write a private JSON file whole or not at all: a crash in the middle leaves the old one. */
export function saveJson(target: string, value: unknown): void {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** Nothing older than a day, and the most recently alive 200 of the rest; the same for the history of ended runs. A chat that has to be told is kept for three days. */
function pruned(state: JournalState, now: number): JournalState {
  const fresh = state.runs.filter((entry) => entry.updatedAt > now - JOURNAL_MAX_AGE_MS);
  const runs = fresh.length <= JOURNAL_MAX_ENTRIES ? fresh : [...fresh].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, JOURNAL_MAX_ENTRIES);
  const history = state.history
    .map((record) => ({ ...record, recoveries: record.recoveries.filter((recovery) => recovery.at > now - JOURNAL_MAX_AGE_MS) }))
    .filter((record) => record.recoveries.length > 0)
    .slice(-JOURNAL_MAX_ENTRIES);
  const interrupted = state.interrupted.filter((item) => item.since > now - INTERRUPTION_MAX_AGE_MS).slice(-JOURNAL_MAX_ENTRIES);
  return { runs, history, interrupted };
}

/**
 * Read, change and write back, with nothing awaited in between. `change`
 * returns the new state to store (or none to leave the file alone) and what
 * the caller wants back. Stale entries are dropped on the way through, and the
 * cap holds for what is written, so the entry just added counts toward it.
 */
function transact<T>(now: number, change: (state: JournalState) => { state?: JournalState; result: T }): T {
  const stored = load();
  const live = pruned(stored, now);
  const outcome = change(live);
  if (outcome.state) save(pruned(outcome.state, now));
  else if (live.runs.length !== stored.runs.length || live.history.length !== stored.history.length || live.interrupted.length !== stored.interrupted.length) save(live);
  return outcome.result;
}

function save(state: JournalState): void {
  saveJson(runJournalPath(), { version: 1, ...state });
}

/** Every entry, most recently alive first. A read never prunes. */
export function listRuns(): RunEntry[] {
  return load().runs.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function findRun(sessionId: string): RunEntry | null {
  return load().runs.find((entry) => entry.sessionId === sessionId) ?? null;
}

/**
 * Make the entry for `sessionId` say it was alive at `now`, creating it when
 * there is none. A recovered run's entry keeps its start and its recoveries;
 * a new run takes back the recoveries its chat's earlier runs left in the
 * history.
 */
function upsert(state: JournalState, sessionId: string, now: number): { state: JournalState; entry: RunEntry } {
  const existing = state.runs.find((entry) => entry.sessionId === sessionId);
  if (existing) {
    const entry: RunEntry = { ...existing, updatedAt: now };
    return { state: { ...state, runs: state.runs.map((item) => (item === existing ? entry : item)) }, entry };
  }
  const earlier = state.history.find((record) => record.sessionId === sessionId);
  const entry: RunEntry = { sessionId, startedAt: now, updatedAt: now, recoveries: earlier?.recoveries ?? [] };
  return {
    state: { ...state, runs: [...state.runs, entry], history: earlier ? state.history.filter((record) => record !== earlier) : state.history },
    entry,
  };
}

/** A run began in this chat (agent_start). */
export function beginRun(sessionId: string, now: number): RunEntry {
  return transact(now, (state) => {
    const next = upsert(state, sessionId, now);
    return { state: next.state, result: next.entry };
  });
}

/** A frame proved the run alive: the entry's "last activity". The caller keeps this to once a minute. */
export function touchRun(sessionId: string, now: number): void {
  beginRun(sessionId, now);
}

/**
 * The run ended, or the person stopped it, or its chat is gone: forget it. Its
 * recoveries stay behind in the history, for the cap. True when there was an
 * entry.
 */
export function endRun(sessionId: string, now: number): boolean {
  return transact(now, (state) => {
    const ending = state.runs.find((entry) => entry.sessionId === sessionId);
    if (!ending) return { result: false };
    return { state: withoutRun(state, ending), result: true };
  });
}

/** `run` taken off the list, its recoveries moved to the history. */
function withoutRun(state: JournalState, run: RunEntry): JournalState {
  const history = run.recoveries.length > 0
    ? [...state.history.filter((record) => record.sessionId !== run.sessionId), { sessionId: run.sessionId, recoveries: run.recoveries }]
    : state.history;
  return { ...state, runs: state.runs.filter((entry) => entry !== run), history };
}

/**
 * The chat's session id changed under a run in flight (omp moved the session
 * to a new file, or the engine revealed its real id): the entry follows it, and
 * so does what the chat still has to be told, so both address the chat the
 * person can still open.
 */
export function rekeyRun(fromId: string, toId: string, now: number): void {
  if (fromId === toId) return;
  transact(now, (state) => {
    const entries = state.runs;
    const interrupted = state.interrupted.map((item) => (item.sessionId === fromId ? { ...item, sessionId: toId } : item));
    const moving = entries.find((entry) => entry.sessionId === fromId);
    if (!moving) return interrupted.some((item, index) => item !== state.interrupted[index]) ? { state: { ...state, interrupted }, result: undefined } : { result: undefined };
    const clash = entries.find((entry) => entry.sessionId === toId);
    const recoveries = [...(clash?.recoveries ?? []), ...moving.recoveries].sort((a, b) => a.at - b.at).slice(-MAX_RECOVERIES_KEPT);
    const moved: RunEntry = {
      sessionId: toId,
      startedAt: Math.min(moving.startedAt, clash?.startedAt ?? moving.startedAt),
      updatedAt: Math.max(moving.updatedAt, clash?.updatedAt ?? 0),
      recoveries,
    };
    return { state: { ...state, interrupted, runs: [...entries.filter((entry) => entry !== moving && entry !== clash), moved] }, result: undefined };
  });
}

/** Cody started this chat again: remembered with its run, or in the history while it has none, because the caps read it. */
export function addRecovery(sessionId: string, recovery: RunRecovery, now: number): void {
  const added: RunRecovery = { ...recovery, reason: recovery.reason.slice(0, MAX_REASON_CHARS) };
  transact(now, (state) => {
    const run = state.runs.find((entry) => entry.sessionId === sessionId);
    if (run) {
      const entry: RunEntry = { ...run, recoveries: [...run.recoveries, added].slice(-MAX_RECOVERIES_KEPT) };
      return { state: { ...state, runs: state.runs.map((item) => (item === run ? entry : item)) }, result: undefined };
    }
    const earlier = state.history.find((record) => record.sessionId === sessionId);
    const record: RecoveryHistory = { sessionId, recoveries: [...(earlier?.recoveries ?? []), added].slice(-MAX_RECOVERIES_KEPT) };
    return { state: { ...state, history: [...state.history.filter((item) => item !== earlier), record] }, result: undefined };
  });
}

/** How many of a chat's recoveries of this kind happened since `after`: what a cap counts. */
export function countRecoveries(sessionId: string, kind: RecoveryKind, after: number): number {
  const { runs, history } = load();
  const recoveries = runs.find((entry) => entry.sessionId === sessionId)?.recoveries ?? history.find((record) => record.sessionId === sessionId)?.recoveries ?? [];
  return recoveries.filter((recovery) => recovery.kind === kind && recovery.at > after).length;
}

// ---------------------------------------------------------------------------
// Chats that were cut off and have not been told
// ---------------------------------------------------------------------------

function withInterruption(state: JournalState, item: Interruption): JournalState {
  return { ...state, interrupted: [...state.interrupted.filter((other) => other.sessionId !== item.sessionId), item] };
}

/** This chat's run was cut off and its agent has to hear why. A chat that was waiting for an older message gets this one instead. */
export function interrupt(item: Interruption, now: number): void {
  transact(now, (state) => ({ state: withInterruption(state, item), result: undefined }));
}

/**
 * A new server begins: every run the old one left was cut off with it and
 * becomes an interruption (`causeOf` returns null for a run that is not one of
 * those). Chats the old server had not got round to telling stay on the list,
 * due at once. Returns every chat that has to be told.
 */
export function interruptAll(causeOf: (run: RunEntry) => RunCause | null, now: number): Interruption[] {
  const stored = load();
  if (stored.runs.length === 0 && stored.interrupted.length === 0) return [];
  let state: JournalState = { ...stored, interrupted: stored.interrupted.map((item) => ({ ...item, notBefore: now })) };
  for (const run of stored.runs) {
    const cause = causeOf(run);
    if (cause) state = withInterruption(withoutRun(state, run), { sessionId: run.sessionId, cause, at: run.updatedAt, since: now, notBefore: now, failures: 0 });
  }
  save(pruned(state, now));
  return state.interrupted;
}

/** The chats that have to be told, most recently alive first. */
export function listInterruptions(): Interruption[] {
  return load().interrupted.sort((a, b) => b.at - a.at);
}

/** The agent has the message, or nobody has to tell it any more. */
export function settleInterruption(sessionId: string, now: number): void {
  transact(now, (state) => (state.interrupted.some((item) => item.sessionId === sessionId)
    ? { state: { ...state, interrupted: state.interrupted.filter((item) => item.sessionId !== sessionId) }, result: undefined }
    : { result: undefined }));
}

/** Tell the chat later: `failed` when a try went wrong, not when there was just no room for one. */
export function postponeInterruption(sessionId: string, notBefore: number, failed: boolean, now: number): void {
  transact(now, (state) => ({
    state: {
      ...state,
      interrupted: state.interrupted.map((item) => (item.sessionId === sessionId ? { ...item, notBefore, failures: item.failures + (failed ? 1 : 0) } : item)),
    },
    result: undefined,
  }));
}
