import { workerCheckOf, workerStateOf } from "../machines/jobs";
import type { MachineWorkerState, OnCallState, WorkerCheckSummary, WorkerFacts } from "../machines/types";
import { describeReason, formatBytes } from "./format";
import { listWorkerMachines } from "./live";
import { pageBoard } from "./page-board";
import type { WorkerMachine } from "./types";

/**
 * `run_on_worker` called with no `command`: which workers exist and what each
 * has, so the agent picks `tools`/`arch` before it submits. Reads only what
 * Cody already holds (the facts of the last good check, the newest check, the
 * jobs it runs there): no ssh per call.
 */

/** Said when no machine is switched on as a worker. The omp nudge extension tests for it, so keep the start. */
export const NO_WORKERS_TEXT = "No worker is switched on (Settings › Machines › Use as worker), so run_on_worker would run the command on this server.";

export interface WorkerListEntry {
  machine: WorkerMachine;
  check: WorkerCheckSummary | null;
  state: MachineWorkerState;
  /** A machine on call: what the workers page says of it. */
  onCall?: OnCallState;
}

const ON_CALL_WORDS: Record<OnCallState, string> = { asleep: "asleep", waking: "waking", ready: "ready", paused: "in a game", no: "not available" };

/** `online`, `busy, 4 jobs running`, `offline: the machine did not answer`, or `not checked yet`; for a machine on call, `on call: asleep` and the like. */
function stateWords(entry: WorkerListEntry, facts: WorkerFacts | null): string {
  if (entry.onCall && entry.onCall !== "ready") return `on call: ${ON_CALL_WORDS[entry.onCall]}`;
  const words = checkedWords(entry, facts);
  return entry.onCall ? `on call: ready, ${words}` : words;
}

function checkedWords(entry: WorkerListEntry, facts: WorkerFacts | null): string {
  const { check, state } = entry;
  if (check === null) return "not checked yet";
  if (!check.ok) return `offline: ${describeReason(check.reason)}`;
  if (facts && state.jobs >= facts.slots) return `busy, ${state.jobs} job${state.jobs === 1 ? "" : "s"} running`;
  return state.jobs > 0 ? `online, ${state.jobs} job${state.jobs === 1 ? "" : "s"} running` : "online";
}

export function formatWorkerList(entries: readonly WorkerListEntry[]): string {
  if (entries.length === 0) return NO_WORKERS_TEXT;
  const rows = entries.map((entry) => {
    const facts = entry.machine.facts;
    const name = facts && facts.name !== entry.machine.label ? `${entry.machine.label} (${facts.name})` : entry.machine.label;
    if (!facts) return `${name} | ? | ? | ${stateWords(entry, null)} | unknown until its first check`;
    return `${name} | ${facts.cpus} cores ${facts.arch} | ${formatBytes(facts.memMB * 1024 * 1024)} | ${stateWords(entry, facts)} | tools: ${facts.tools.join(", ") || "none listed"}`;
  });
  return ["Workers (name | cpu | memory | state | toolchains). Pass `tools` / `arch` to pick one; give a `command` to run something.", ...rows].join("\n");
}

/** The workers as this server knows them now. */
export function describeWorkers(): string {
  return formatWorkerList(listWorkerMachines().map((machine) => ({ machine, check: workerCheckOf(machine.id), state: workerStateOf(machine.id), ...(machine.onCall ? { onCall: pageBoard().onCall(machine.id) } : {}) })));
}
