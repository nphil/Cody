// Loaded by omp itself (Bun), not by Cody's bundler. Its Cody import is the
// pure `lib/workers/definition` (no imports), so it works unchanged in omp's
// runtime and in Cody's tests.
//
// Offers `run_on_worker` to every agent in a chat: the main one AND its helper
// agents (subagents). omp passes Cody's host tools to the main chat only, so
// a helper never had the tool and ran every heavy build on the busy server
// itself (measured: 89% of heavy commands came from helpers). An extension
// reaches every helper, so the tool lives here and calls Cody's own
// /api/internal/workers route; lib/workers/access.ts hands the engine the
// endpoint, the chat's identity and a token through CODY_WORKERS_*.
//
// Helpers without a shell (read-only scouts and reviewers) are refused: the
// tool runs commands, so it must not be a way around their missing `bash`.
//
// Gate: once a turn starts on a struggling server, ONE `tool_call` handler
// refuses a whole build or whole test suite (lib/workers/commands.ts) before it
// runs, when a worker is on, and hands back the run_on_worker call to make.
// The nudge below was advice after the fact and was ignored; on a calm server
// nothing is refused, and CODY_RUN_HERE=1 runs a command here anyway.
//
// Just-in-time nudge (lib/workers/nudge.ts): ONE `tool_result` handler adds a
// single line to the result of a heavy local `bash`/`eval` command, at most
// once per agent per 10 minutes, and only when a worker is switched on. It
// speaks when the server is struggling (load above its core count, or memory /
// disk pressure from lib/machines/psi.ts), and for a whole build or test suite
// (cargo, gradle, `npm test`, `next build`) whenever a worker is on. A
// `tool_call`/`tool_result` handler turns off `task.speculativeLaunch` for the
// rest of the process, and omp has no way to remove a handler, so it is
// registered lazily like the disk-budget one (see the note in AGENTS.md), at
// one of two moments: a struggling server seen at the start of a turn, or the
// first whole build starting while a worker is on (a `tool_execution_start`
// observer, which does not switch speculative launch off; a handler added
// there still sees that very command's result). A quiet chat that never runs
// a whole build keeps the feature.
//
// Spawn wait: a `before_subagent_spawn` handler holds a new helper back while
// the server is under pressure. omp awaits it but gives an extension handler
// 30 s (then reports an extension error and starts the helper anyway), so the
// wait is capped at 20 s. That event does not switch speculative launch off.
//
// Messages: a job here runs for minutes, so the call gives way when a person
// writes (lib/omp/step-aside.ts): the job goes on in omp's background jobs.
// It gives way as well when the job is overdue and may hang: Cody then asks the
// agent that started it (lib/workers/overdue.ts), helper or not.
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { currentPressureReason } from "../../machines/psi";
import { type StepAsideContext, stepsAside, type WorkVoice } from "../step-aside";
import { RUN_ON_WORKER_TOOL } from "../../workers/definition";
import { wholeJob } from "../../workers/commands";
import { createNudge, isHeavyCommand, isWholeBuild, nudgeLine, refusalText, shellTextOf, type NudgeDeps } from "../../workers/nudge";

// -- what the extension needs from omp (a structural subset, so tests can fake it) --

type Content = { type: "text"; text: string };
export interface ToolResult {
  content: Content[];
  isError?: boolean;
}
type Update = (partial: ToolResult) => void;
interface Context extends StepAsideContext {
  cwd?: string;
  agent?: { id?: string; kind?: string };
}
interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: object;
  loadMode: "essential" | "discoverable";
  approval: "read" | "write" | "exec";
  execute(toolCallId: string, params: unknown, signal: AbortSignal | undefined, onUpdate: Update | undefined, ctx: Context): Promise<ToolResult>;
}
type NudgeContext = { agent?: { id?: string }; cwd?: string };
export interface OmpApi {
  registerTool(tool: ToolDefinition): void;
  getActiveTools(): string[];
  /** `aside`: read at the agent's next step, ends a running `wait`, starts a turn when it is idle. */
  sendMessage?(message: { customType: string; content: string; display: boolean }, options: { deliverAs: "aside" }): void;
  on(event: "before_agent_start" | "turn_start", handler: () => void): void;
  on(event: "tool_execution_start", handler: (event: { toolName?: string; args?: unknown }) => Promise<void>): void;
  on(event: "before_subagent_spawn", handler: () => Promise<undefined>): void;
  on(event: "tool_call", handler: (event: { toolName?: string; input?: unknown }, ctx: NudgeContext) => Promise<{ block: true; reason: string } | undefined>): void;
  on(event: "tool_result", handler: (event: { toolName?: string; input?: unknown }, ctx: NudgeContext) => Promise<{ additionalContext: string } | undefined>): void;
}

export interface Deps {
  /** CODY_WORKERS_ENDPOINT, CODY_WORKERS_SESSION, CODY_WORKERS_TOKEN: all three, or no tool. */
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  /** The load and pressure reading of the nudge and the spawn wait; the real /proc files and CPU count by default. */
  load?: Pick<NudgeDeps, "readLoadavg" | "cpus" | "now" | "pressureReason">;
  /** Waits between pressure checks of the spawn wait, and between looks for a waiting message; a real timer by default. */
  sleep?: (ms: number) => Promise<void>;
}

/** The spawn wait: omp cuts an extension handler off at 30 s, so stay well under it. */
export const SPAWN_WAIT_MS = 20_000;
export const SPAWN_POLL_MS = 2_000;

/** The message that brings an agent word of an overdue job in the background. */
export const WORKER_JOB_CUSTOM_TYPE = "cody-worker-job";

/** How long the "is a worker switched on" question may take before the nudge is skipped. */
const WORKER_LIST_TIMEOUT_MS = 3000;

function result(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The server answers application/x-ndjson, one JSON object a line:
 * {"type":"progress","text"} (shown as the running status), {"type":"heartbeat"}
 * (ignored), {"type":"log","path"} (the file the output goes to), {"type":"question",
 * "text"} (the job is overdue: the agent should read this now) and a last
 * {"type":"result","text","isError"}. Anything refused before the job starts is a
 * plain JSON {error}.
 */
async function call(deps: Deps, params: unknown, signal: AbortSignal | undefined, onUpdate: Update | undefined, ctx?: Context, voice?: WorkVoice): Promise<ToolResult> {
  const cwd = ctx?.cwd;
  const helper = ctx?.agent?.kind === "sub" ? ctx.agent.id : undefined;
  const { CODY_WORKERS_ENDPOINT: endpoint, CODY_WORKERS_SESSION: session, CODY_WORKERS_TOKEN: token } = deps.env;
  if (!endpoint || !session || !token) return result("Cody's worker capability is unavailable in this session.", true);
  // A helper agent that works in its own directory runs the command from there unless it says otherwise.
  const given = typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
  const args = given.cwd === undefined && cwd ? { ...given, cwd } : given;
  const response = await deps.fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/x-ndjson, application/json" },
    body: JSON.stringify({ sessionId: session, tool: RUN_ON_WORKER_TOOL.name, arguments: args, ...(helper ? { agent: helper } : {}) }),
    signal,
  });
  if (!(response.headers.get("content-type") ?? "").includes("application/x-ndjson") || !response.ok || !response.body) {
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; text?: unknown };
    if (!response.ok) return result(typeof body.error === "string" ? body.error : `HTTP ${response.status}`, true);
    if (typeof body.error === "string") return result(body.error, true);
    return result(typeof body.text === "string" ? body.text : "");
  }
  let outcome: ToolResult | null = null;
  const handleLine = (line: string): void => {
    if (!line.trim()) return;
    let event: { type?: unknown; text?: unknown; path?: unknown; isError?: unknown };
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === "progress" && typeof event.text === "string") onUpdate?.(result(event.text));
    else if (event.type === "log" && typeof event.path === "string") voice?.output(event.path);
    else if (event.type === "question" && typeof event.text === "string") voice?.say(event.text);
    else if (event.type === "result") outcome = result(typeof event.text === "string" ? event.text : "", event.isError === true);
  };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      handleLine(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  }
  handleLine(buffered + decoder.decode());
  return outcome ?? result("The worker request ended without a result.", true);
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const REAL_LOAD: NonNullable<Deps["load"]> = {
  readLoadavg: () => readFileSync("/proc/loadavg", "utf8"),
  cpus: availableParallelism,
  now: Date.now,
  pressureReason: currentPressureReason,
};

/** Whether Cody has a worker switched on: the list call answers NO_WORKERS_TEXT (lib/workers/list.ts) when none is. */
async function workerExists(deps: Deps): Promise<boolean> {
  try {
    const answer = await call(deps, {}, AbortSignal.timeout(WORKER_LIST_TIMEOUT_MS), undefined);
    return !answer.isError && !answer.content[0]?.text.startsWith("No worker is switched on");
  } catch {
    return false;
  }
}

/** See the header: the lazily added handler that nudges toward run_on_worker. */
function offerNudge(pi: OmpApi, deps: Deps): void {
  const reading = deps.load ?? REAL_LOAD;
  const nudge = createNudge(reading);
  let hooked = false;
  let gated = false;
  /** The gate: on a struggling server a whole build or suite does not start here. */
  const gate = (): void => {
    if (gated) return;
    gated = true;
    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName !== "bash") return undefined;
      const input = (event.input ?? {}) as { command?: unknown; cwd?: unknown };
      const job = typeof input.command === "string" ? wholeJob(input.command) : null;
      const strain = job ? nudge.strain() : null;
      if (!job || !strain) return undefined;
      if (!pi.getActiveTools().includes(RUN_ON_WORKER_TOOL.name) || !(await workerExists(deps))) return undefined;
      return { block: true, reason: refusalText(job, strain, typeof input.cwd === "string" ? input.cwd : ctx.cwd) };
    });
  };
  const hook = (): void => {
    if (hooked) return;
    hooked = true;
    pi.on("tool_result", async (event, ctx) => {
      const text = shellTextOf(event.toolName ?? "", event.input);
      if (text === null || !isHeavyCommand(text)) return undefined;
      const strain = nudge.strain();
      if (!strain && !isWholeBuild(text)) return undefined;
      const agent = ctx.agent?.id ?? "main";
      if (!nudge.due(agent)) return undefined;
      if (!pi.getActiveTools().includes(RUN_ON_WORKER_TOOL.name) || !(await workerExists(deps))) return undefined;
      nudge.mark(agent);
      return { additionalContext: nudgeLine(strain) };
    });
  };
  const hookIfStrained = (): void => {
    if ((hooked && gated) || !nudge.strain()) return;
    hook();
    gate();
  };
  pi.on("before_agent_start", hookIfStrained);
  // A turn that runs for hours sees no new prompt: this is where a server that gets busy during it is noticed.
  pi.on("turn_start", hookIfStrained);
  // The first whole build while a worker is on adds the handler; no worker, or no run_on_worker for this agent: asked again after a minute.
  let askAgainAt = 0;
  pi.on("tool_execution_start", async (event) => {
    if (hooked || reading.now() < askAgainAt) return;
    const text = shellTextOf(event.toolName ?? "", event.args);
    if (text === null || !isWholeBuild(text)) return;
    if (pi.getActiveTools().includes(RUN_ON_WORKER_TOOL.name) && (await workerExists(deps))) hook();
    else askAgainAt = reading.now() + 60_000;
  });
}

/** See the header: a new helper waits (at most SPAWN_WAIT_MS) while the server is under pressure. */
function offerSpawnWait(pi: OmpApi, deps: Deps): void {
  const reading = deps.load ?? REAL_LOAD;
  const sleep = deps.sleep ?? realSleep;
  pi.on("before_subagent_spawn", async () => {
    for (let waited = 0; waited < SPAWN_WAIT_MS; waited += SPAWN_POLL_MS) {
      let reason: string | null = null;
      try {
        reason = reading.pressureReason?.() ?? null;
      } catch {
        // No pressure reading here: nothing to wait for.
      }
      if (!reason) return undefined;
      await sleep(SPAWN_POLL_MS);
    }
    return undefined;
  });
}

export function createRunOnWorker(deps: Deps): (pi: OmpApi) => void {
  return (pi) => {
    // Outside a Cody chat there is nothing to call: offer no tool rather than one that always fails.
    if (!deps.env.CODY_WORKERS_ENDPOINT || !deps.env.CODY_WORKERS_SESSION || !deps.env.CODY_WORKERS_TOKEN) return;
    offerNudge(pi, deps);
    offerSpawnWait(pi, deps);
    pi.registerTool({
      name: RUN_ON_WORKER_TOOL.name,
      label: "Run on worker",
      description: RUN_ON_WORKER_TOOL.description,
      // omp asks every call for a short intent in `i` and hands it to a tool only when the tool declares it:
      // it names the job on the workers page.
      parameters: {
        ...RUN_ON_WORKER_TOOL.parameters,
        properties: { i: { type: "string", description: "concise intent" }, ...RUN_ON_WORKER_TOOL.parameters.properties },
      },
      loadMode: "essential",
      approval: "exec",
      execute: stepsAside<ToolResult, Context>({
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
        job(params) {
          const { command, i } = (params ?? {}) as { command?: unknown; i?: unknown };
          const intent = typeof i === "string" ? i.trim() : "";
          return { label: `run_on_worker: ${intent || (typeof command === "string" ? command : "job")}`, ...(intent ? { intent } : {}) };
        },
        tell: (text) => pi.sendMessage?.({ customType: WORKER_JOB_CUSTOM_TYPE, content: text, display: true }, { deliverAs: "aside" }),
        async run(params, signal, onUpdate, ctx, voice) {
          const active = pi.getActiveTools();
          if (!active.includes("bash") && !active.includes("eval")) {
            return result("run_on_worker runs shell commands, and this agent has no shell tool, so it cannot use it.", true);
          }
          try {
            return await call(deps, params, signal, onUpdate, ctx, voice);
          } catch (error) {
            return result(signal.aborted ? "run_on_worker was cancelled." : `Worker request failed: ${errorText(error)}`, true);
          }
        },
      }),
    });
  };
}

export default createRunOnWorker({ env: process.env, fetch });
