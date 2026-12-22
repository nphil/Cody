/**
 * A minimal ACP agent, for tests.
 *
 * The unit tests around translateSessionUpdate exercise a pure function and
 * were all passing while the real transport delivered nothing at all: the SDK
 * hands notification handlers a context object, and reading the payload off
 * the wrong one silently dropped every frame. Only a real agent on the other
 * end of a real pipe catches that class of bug, so this is one.
 *
 * Speaks JSON-RPC 2.0 over newline-delimited JSON on stdio, by hand — using
 * the SDK here would test the SDK against itself and hide exactly the wiring
 * mistake this exists to catch.
 *
 * Env knobs: ACP_STUB_DELAY_MS (how long a turn takes), ACP_STUB_ECHO_TZ (the
 * turn answers with the `TZ` this process was started under), ACP_STUB_SILENT (end
 * the turn with no content), ACP_STUB_STOP_REASON, ACP_STUB_ASK_PERMISSION
 * ("1" for the normal option set, "empty" for an agent that offers none),
 * ACP_STUB_MODELS ("config" for the current spec's `configOptions` shape,
 * "session" for the older `models` field, absent for an agent that offers no
 * model selection at all — all three exist in the wild).
 */

// Extra switches for the Antigravity tests (all off by default):
// ACP_STUB_THOUGHT=1 (a `thought_level` select beside the model one, implies
// the configOptions shape), ACP_STUB_PLAN=1, ACP_STUB_USAGE=1, ACP_STUB_TITLE=1
// (plan / usage_update / session_info_update frames at the start of a turn),
// ACP_STUB_PROMPT_STEER=1 (a session/prompt during a running turn steers it and
// answers at once; "hold" answers it only when the turn ends, as one of the turn's
// inputs; "handover" is what agy does: the request that was running is answered
// as soon as the new one is taken, and the new one ends with the turn; in every
// mode one sent while a permission request is open is refused, as agy does; a
// session/cancel ends the running turn as "cancelled"),
// ACP_STUB_CONFIG_BUSY=1 (a thought level is refused while a turn runs),
// ACP_STUB_AUTH_REQUIRED=1 (session/new and session/prompt
// fail with -32000 "Authentication required"), ACP_STUB_RECORD=<file> (every
// request the stub receives is appended there as one JSON line).
// ACP_STUB_AGY_MODES=1 (the `mode` select carries agy's four modes, starts on
// ACP_STUB_AGY_MODE or "auto", and accepts session/set_config_option for it;
// implies the configOptions shape), ACP_STUB_FRAMES=<json array> (each element
// is sent as one session/update, in order, INSTEAD of the default thinking and
// "Hello world" — for kinds and shapes the other switches do not cover).
// ACP_STUB_REPLAY=<N> (the agent supports session/load and replays N finished
// turns of history as session/update frames before answering it: two
// user_message_chunks, a thought, a tool_call + its completed update and an
// agent_message_chunk per turn, after a usage_update, session_info_update and
// available_commands_update), ACP_STUB_REPLAY_TRAIL=1 (the last frame of the
// replay is sent AFTER the load answered).
// ACP_STUB_COMMANDS=<json array> (the agent lists these commands, as
// {name, description, input?}, in an available_commands_update right after session/new).
// ACP_STUB_PROMPT_USAGE=<json> (every finished turn's session/prompt answer carries this `usage`,
// {inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens}).
// CLI modes, like the real binary: `--version`; `usage --json` (signed in when
// ACP_STUB_SIGNED_IN=1, else an auth error and exit 1; ACP_STUB_USAGE_FILE prints that file,
// ACP_STUB_USAGE_FAIL=<text> fails with that text, ACP_STUB_USAGE_SLOW_MS delays); `acp --login` (prints a
// sign-in URL, asks for a code, accepts only ACP_STUB_LOGIN_CODE or "good-code").
import { appendFileSync } from "node:fs";

const ARGS = process.argv.slice(2);
const CLI_MODE = ARGS.includes("--version") || ARGS[0] === "usage" || ARGS.includes("--login");
if (ARGS.includes("--version")) {
  process.stdout.write("1.5.99\n");
  process.exit(0);
}
if (ARGS[0] === "usage") {
  if (process.env.ACP_STUB_USAGE_SLOW_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.ACP_STUB_USAGE_SLOW_MS)));
  if (process.env.ACP_STUB_USAGE_FAIL) {
    // A failed probe that says nothing about sign-in (network trouble inside agy).
    process.stderr.write(`${process.env.ACP_STUB_USAGE_FAIL}\n`);
    process.exit(1);
  }
  if (process.env.ACP_STUB_SIGNED_IN === "1") {
    // ACP_STUB_USAGE_FILE: print that file as agy's usage JSON (a real fixture); else just an account.
    if (process.env.ACP_STUB_USAGE_FILE) {
      const { readFileSync } = await import("node:fs");
      process.stdout.write(readFileSync(process.env.ACP_STUB_USAGE_FILE, "utf8"));
    } else process.stdout.write(`${JSON.stringify({ account: "stub@example.com" })}\n`);
    process.exit(0);
  }
  process.stderr.write("Authentication required. Run `agy acp --login` to sign in.\n");
  process.exit(1);
}
if (ARGS.includes("--login")) {
  process.stdout.write("Open this URL to sign in: https://accounts.example.test/o/oauth2/auth?client=stub\n");
  process.stdout.write("Enter authorization code: ");
  process.stdin.setEncoding("utf8");
  let typed = "";
  process.stdin.on("data", (chunk) => {
    typed += chunk;
    const end = typed.search(/[\r\n]/);
    if (end === -1) return;
    const code = typed.slice(0, end).trim();
    if (code === (process.env.ACP_STUB_LOGIN_CODE ?? "good-code")) {
      process.stdout.write("\nLogin successful\n");
      process.exit(0);
    }
    process.stdout.write("\nError: invalid authorization code\n");
    process.exit(1);
  });
}
const THOUGHT = process.env.ACP_STUB_THOUGHT === "1";
const PLAN = process.env.ACP_STUB_PLAN === "1";
const USAGE = process.env.ACP_STUB_USAGE === "1";
const TITLE = process.env.ACP_STUB_TITLE === "1";
const PROMPT_STEER = ["1", "hold", "handover"].includes(process.env.ACP_STUB_PROMPT_STEER);
const PROMPT_STEER_HOLD = process.env.ACP_STUB_PROMPT_STEER === "hold";
const PROMPT_STEER_HANDOVER = process.env.ACP_STUB_PROMPT_STEER === "handover";
const CONFIG_BUSY = process.env.ACP_STUB_CONFIG_BUSY === "1";
const AUTH_REQUIRED = process.env.ACP_STUB_AUTH_REQUIRED === "1";
const RECORD = process.env.ACP_STUB_RECORD ?? "";
let currentThought = "medium";

const DELAY_MS = Number(process.env.ACP_STUB_DELAY_MS ?? "0");
const SILENT = process.env.ACP_STUB_SILENT === "1";
const STOP_REASON = process.env.ACP_STUB_STOP_REASON ?? "end_turn";
const ASK_PERMISSION = process.env.ACP_STUB_ASK_PERMISSION ?? "";
// ACP_STUB_ELICIT=<json {message?, requestedSchema, mode?}>: during a turn the agent asks this question with
// `elicitation/create` (only when the client advertised `elicitation.form`, as agy does) and ends the turn with an
// agent message "elicitation:<the client's answer>". A client that did not advertise it hears "elicitation:unadvertised".
const ELICIT = process.env.ACP_STUB_ELICIT ? JSON.parse(process.env.ACP_STUB_ELICIT) : null;
let clientElicitsForms = false;
const AGY_MODES = process.env.ACP_STUB_AGY_MODES === "1";
const FRAMES = process.env.ACP_STUB_FRAMES ? JSON.parse(process.env.ACP_STUB_FRAMES) : null;
const MODELS = process.env.ACP_STUB_MODELS ?? (process.env.ACP_STUB_THOUGHT === "1" || AGY_MODES ? "config" : "");
const IMAGE_CAPABLE = process.env.ACP_STUB_IMAGE_CAPABLE === "1";
const MCP_HTTP = process.env.ACP_STUB_MCP_HTTP === "1";
const COMMANDS = process.env.ACP_STUB_COMMANDS ? JSON.parse(process.env.ACP_STUB_COMMANDS) : null;
const PROMPT_USAGE = process.env.ACP_STUB_PROMPT_USAGE ? JSON.parse(process.env.ACP_STUB_PROMPT_USAGE) : undefined;
const STEERING_CAPABLE = process.env.ACP_STUB_STEERING_CAPABLE === "1";
const ECHO_PROMPTS = process.env.ACP_STUB_ECHO_PROMPTS === "1";
const REPLAY = Number(process.env.ACP_STUB_REPLAY ?? "0");
const REPLAY_TRAIL = process.env.ACP_STUB_REPLAY_TRAIL === "1";
const STEERING_OUTCOME = process.env.ACP_STUB_STEERING_OUTCOME ?? "injected";

/** Current selection, so a switch is observable rather than merely accepted. */
let currentModel = MODELS === "session" ? "beta" : "alpha";
let currentMode = process.env.ACP_STUB_AGY_MODE ?? "auto";

/** The model selector in the current spec's shape, beside a MODE selector of
 * the same `type: "select"` — a client that picks by position rather than by
 * `category` changes the permission mode when the user picks a model. */
function configOptions() {
  return [
    AGY_MODES
      ? {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: currentMode,
        options: [
          { value: "default", name: "Default" },
          { value: "accept-edits", name: "Accept edits" },
          { value: "auto", name: "Auto" },
          { value: "plan", name: "Plan" },
        ],
      }
      : {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [{ value: "default", name: "Default" }, { value: "yolo", name: "Yolo" }],
      },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [{ value: "alpha", name: "Alpha" }, { value: "beta", name: "Beta" }],
    },
    // ACP_STUB_THOUGHTLESS=<model>: that model publishes no thought option
    // (Antigravity's Orchestrator), so switching to it drops the selector.
    ...(THOUGHT && currentModel !== process.env.ACP_STUB_THOUGHTLESS
      ? [{
        id: "thought_level",
        name: "Thought level",
        category: "thought_level",
        type: "select",
        currentValue: currentThought,
        options: ["low", "medium", "high", "xhigh"].map((value) => ({ value, name: value })),
      }]
      : []),
  ];
}

/** The older `models` field of a session/new response. */
function sessionModels() {
  return {
    currentModelId: currentModel,
    availableModels: [
      { modelId: "alpha", name: "Alpha" },
      { modelId: "beta", name: "Beta", description: "the other one" },
    ],
  };
}

function newSessionResult() {
  if (MODELS === "config") return { sessionId: "stub-session-1", configOptions: configOptions() };
  if (MODELS === "session") return { sessionId: "stub-session-1", models: sessionModels() };
  return { sessionId: "stub-session-1" };
}

/** The history frames of `REPLAY` finished turns. */
function replayFrames(sessionId) {
  const update = (body) => ({ sessionId, update: body });
  const frames = [];
  frames.push(update({ sessionUpdate: "usage_update", used: 100, size: 1000 }));
  frames.push(update({ sessionUpdate: "session_info_update", title: "Replayed title" }));
  frames.push(update({ sessionUpdate: "available_commands_update", availableCommands: [] }));
  for (let turn = 1; turn <= REPLAY; turn += 1) {
    frames.push(update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: `question ${turn} ` } }));
    frames.push(update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "part two" } }));
    frames.push(update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `thinking ${turn}` } }));
    frames.push(update({ sessionUpdate: "tool_call", toolCallId: `old-${turn}`, title: "Read file", kind: "read", status: "pending", rawInput: { path: `/f${turn}` } }));
    frames.push(update({ sessionUpdate: "tool_call_update", toolCallId: `old-${turn}`, status: "completed", content: [{ type: "content", content: { type: "text", text: `contents ${turn}` } }] }));
    frames.push(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer ${turn}` } }));
  }
  return frames;
}

let nextRequestId = 1000;
const awaitingClient = new Map();
let activeTurn = null;

/** Ask the client for permission and resolve when it answers. */
function requestPermission() {
  const id = nextRequestId++;
  const options = ASK_PERMISSION === "empty" ? [] : [
    { optionId: "yes", name: "Allow once", kind: "allow_once" },
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "no", name: "Deny", kind: "reject_once" },
  ];
  send({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId: "stub-session-1",
      toolCall: { toolCallId: "call-1", title: "Write src/index.ts", kind: "edit" },
      options,
    },
  });
  return new Promise((resolve) => awaitingClient.set(id, resolve));
}

/** Ask the client a form question and resolve with its answer. */
function requestElicitation(sessionId) {
  const id = nextRequestId++;
  send({
    jsonrpc: "2.0",
    id,
    method: "elicitation/create",
    params: { sessionId, mode: ELICIT.mode ?? "form", message: ELICIT.message ?? "Which one?", requestedSchema: ELICIT.requestedSchema },
  });
  return new Promise((resolve) => awaitingClient.set(id, resolve));
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The turn is over: answer the request that owns it and every steering prompt that was held for it. */
function endTurn(stopReason = STOP_REASON) {
  if (!activeTurn) return;
  const { id, held = [] } = activeTurn;
  activeTurn = null;
  reply(id, { stopReason, usage: PROMPT_USAGE });
  for (const heldId of held) reply(heldId, { stopReason });
}

async function runTurn(id, sessionId, prompt) {
  activeTurn = { id, sessionId };
  if (process.env.ACP_STUB_ECHO_TZ === "1") {
    notify("session/update", {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `tz:${process.env.TZ ?? ""}` } },
    });
  }
  if (ECHO_PROMPTS) {
    notify("session/update", {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "prompt-wire:" + JSON.stringify(prompt) } },
    });
  }
  if (ELICIT) {
    const answer = clientElicitsForms ? await requestElicitation(sessionId) : "unadvertised";
    notify("session/update", {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `elicitation:${JSON.stringify(answer)}` } },
    });
    endTurn();
    return;
  }
  if (ASK_PERMISSION) {
    const outcome = await requestPermission();
    notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `permission:${JSON.stringify(outcome)}` },
      },
    });
    endTurn();
    return;
  }
  if (PLAN) {
    notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: "Read the code", priority: "medium", status: "completed" },
          { content: "Write the fix", priority: "high", status: "in_progress" },
          { content: "Run the tests", priority: "low", status: "pending" },
        ],
      },
    });
  }
  if (USAGE) notify("session/update", { sessionId, update: { sessionUpdate: "usage_update", used: 2500, size: 10000 } });
  if (TITLE) notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", title: "Stub chat title" } });
  if (FRAMES) {
    for (const update of FRAMES) notify("session/update", { sessionId, update });
  } else if (!SILENT) {
    notify("session/update", {
      sessionId,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
    });
    for (const text of ["Hello", " world"]) {
      notify("session/update", {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
    }
  }
  const turn = activeTurn;
  if (DELAY_MS > 0) await sleep(DELAY_MS);
  if (activeTurn === turn) endTurn();
}

let buffer = "";
if (!CLI_MODE) process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let index = buffer.indexOf("\n");
  while (index !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    index = buffer.indexOf("\n");
    if (!line) continue;

    if (RECORD) {
      try { appendFileSync(RECORD, `${line}\n`); } catch { /* recording is best effort */ }
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    // A response to something THIS agent asked (a permission request) carries
    // an id and no method.
    if (message.method === undefined && message.id !== undefined) {
      const waiting = awaitingClient.get(message.id);
      if (waiting) {
        awaitingClient.delete(message.id);
        waiting(message.result ?? message.error ?? null);
      }
      continue;
    }
    if (message.id === undefined) {
      if (PROMPT_STEER && message.method === "session/cancel") endTurn("cancelled");
      continue; // a notification; nothing to answer
    }

    switch (message.method) {
      case "initialize":
        clientElicitsForms = Boolean(message.params?.clientCapabilities?.elicitation?.form);
        reply(message.id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: REPLAY > 0,
            ...(IMAGE_CAPABLE ? { promptCapabilities: { image: true } } : {}),
            ...(MCP_HTTP ? { mcpCapabilities: { http: true } } : {}),
          },
          ...(STEERING_CAPABLE ? { _meta: { steering: { supported: true } } } : {}),
        });
        break;
      case "session/new":
        if (AUTH_REQUIRED) {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Authentication required" } });
          break;
        }
        {
          const created = newSessionResult();
          reply(message.id, created);
          if (COMMANDS) notify("session/update", { sessionId: created.sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: COMMANDS } });
        }
        break;
      case "session/load":
        if (REPLAY <= 0) {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
          break;
        }
        {
          const frames = replayFrames(message.params?.sessionId);
          const trailing = REPLAY_TRAIL ? frames.pop() : null;
          for (const frame of frames) notify("session/update", frame);
          const loaded = newSessionResult();
          delete loaded.sessionId;
          reply(message.id, loaded);
          if (trailing) setTimeout(() => notify("session/update", trailing), 20);
        }
        break;
      case "session/set_config_option":
        // The model option, and the thought level when that switch is on;
        // anything else is the kind of mis-targeted switch this stub exists
        // to make visible.
        if (message.params?.configId === "mode" && AGY_MODES) {
          currentMode = message.params?.value;
          reply(message.id, { configOptions: configOptions() });
          break;
        }
        if (message.params?.configId === "thought_level" && THOUGHT) {
          if (CONFIG_BUSY && activeTurn) {
            send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "a turn is running" } });
            break;
          }
          currentThought = message.params?.value;
          reply(message.id, { configOptions: configOptions() });
          break;
        }
        if (message.params?.configId !== "model") {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `unexpected configId ${message.params?.configId}` } });
          break;
        }
        currentModel = message.params?.value;
        // The response republishes the whole set, exactly as the spec says.
        reply(message.id, { configOptions: configOptions() });
        break;
      case "session/set_model":
        currentModel = message.params?.modelId;
        reply(message.id, {});
        // …and the agent announces the new selection separately.
        notify("session/update", {
          sessionId: message.params?.sessionId,
          update: { sessionUpdate: "current_model_update", modelId: currentModel },
        });
        break;
      case "session/prompt":
        if (AUTH_REQUIRED) {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Authentication required" } });
          break;
        }
        if (process.env.ACP_STUB_PROMPT_ERROR === "1") {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "prompt refused" } });
          break;
        }
        if (PROMPT_STEER && activeTurn) {
          if (awaitingClient.size > 0) {
            // agy's own refusal while the running prompt waits on an approval.
            send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again" } });
            break;
          }
          // The agent folds a prompt sent mid-turn into the running one.
          const steerText = (message.params?.prompt ?? []).filter((block) => block.type === "text").map((block) => block.text).join("");
          notify("session/update", {
            sessionId: message.params?.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ` steered:${steerText}` } },
          });
          if (PROMPT_STEER_HOLD) (activeTurn.held ??= []).push(message.id);
          else if (PROMPT_STEER_HANDOVER) {
            reply(activeTurn.id, { stopReason: "end_turn", usage: PROMPT_USAGE });
            activeTurn.id = message.id;
          } else reply(message.id, { stopReason: "end_turn" });
          break;
        }
        void runTurn(message.id, message.params?.sessionId, message.params?.prompt);
        break;
      case "_session/steering":
        if (!activeTurn) {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32600, message: "no active turn" } });
          break;
        }
        reply(message.id, { outcome: STEERING_OUTCOME });
        if (ECHO_PROMPTS) {
          // The agent acts on the steer after it has taken it, never before.
          const { sessionId } = activeTurn;
          const wire = JSON.stringify(message.params?.prompt);
          setTimeout(() => notify("session/update", {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "steer-wire:" + wire } },
          }), 40);
        }
        break;
      default:
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    }
  }
});
