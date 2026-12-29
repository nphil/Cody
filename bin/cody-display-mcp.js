#!/usr/bin/env node
"use strict";

async function main() {
  const [{ McpServer }, { StdioServerTransport }, { z }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/mcp.js"),
    import("@modelcontextprotocol/sdk/server/stdio.js"),
    import("zod"),
  ]);
  const endpoint = process.env.CODY_DISPLAY_ENDPOINT;
  const sessionsEndpoint = process.env.CODY_SESSIONS_ENDPOINT;
  const devicesEndpoint = process.env.CODY_DEVICES_ENDPOINT;
  const scheduledEndpoint = process.env.CODY_SCHEDULED_ENDPOINT;
  const messagingEndpoint = process.env.CODY_MESSAGING_ENDPOINT;
  const modelSwitchEndpoint = process.env.CODY_MODEL_SWITCH_ENDPOINT;
  const workersEndpoint = process.env.CODY_WORKERS_ENDPOINT;
  // An engine that ends any one tool call after a fixed time (Antigravity: 180 s) sets this. A worker job then answers
  // "still running, job J" 30 s before that, keeps running on the server, and is collected with wait_for_worker_job.
  const callLimitSeconds = Number(process.env.CODY_MCP_CALL_LIMIT_SECONDS) || 0;
  const yieldSeconds = callLimitSeconds > 0 ? Math.max(10, callLimitSeconds - 30) : 0;
  const capability = process.env.CODY_DISPLAY_CAPABILITY;
  const sessionId = process.env.CODY_DISPLAY_SESSION_ID;
  if (!endpoint || !capability) throw new Error("Cody display capability is unavailable");

  /** Shared by the three session-awareness tools below: same endpoint,
   * same envelope, same error shape — one place to keep them in lockstep
   * rather than three fetch blocks that could drift. */
  async function callSessionTool(tool, toolArgs) {
    if (!sessionsEndpoint || !sessionId) throw new Error("Cody session capability is unavailable");
    const response = await fetch(sessionsEndpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, tool, arguments: toolArgs }),
      // Longer than the display calls' 5s: a transcript read is bounded in
      // OUTPUT but not in the work behind it (a long session file, or a status
      // sweep over every running session), and a timeout here costs the model
      // a whole tool call.
      signal: AbortSignal.timeout(15_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "HTTP " + response.status);
    return typeof body.text === "string" ? body.text : "";
  }

  /** Same envelope as callSessionTool, for scheduling. The wait is longer: a quota-mode message reads the account's usage first. */
  async function callScheduledTool(tool, toolArgs) {
    if (!scheduledEndpoint || !sessionId) throw new Error("Cody scheduling capability is unavailable");
    const response = await fetch(scheduledEndpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, tool, arguments: toolArgs }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "HTTP " + response.status);
    return typeof body.text === "string" ? body.text : "";
  }

  /** Same envelope as callSessionTool, for messaging another chat. The wait outlasts the server's own 15s bound on that chat's engine taking the message (a chat with no live engine is started for it). */
  async function callMessagingTool(tool, toolArgs) {
    if (!messagingEndpoint || !sessionId) throw new Error("Cody messaging capability is unavailable");
    const response = await fetch(messagingEndpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, tool, arguments: toolArgs }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "HTTP " + response.status);
    return typeof body.text === "string" ? body.text : "";
  }

  /** Same envelope as callSessionTool, for switching a chat's model. The wait outlasts a chat with no live engine being started to read its catalog, and the engine commands that follow. */
  async function callModelSwitchTool(tool, toolArgs) {
    if (!modelSwitchEndpoint || !sessionId) throw new Error("Cody model switching capability is unavailable");
    const response = await fetch(modelSwitchEndpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, tool, arguments: toolArgs }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "HTTP " + response.status);
    return typeof body.text === "string" ? body.text : "";
  }

  /** Same envelope as callSessionTool, for run_on_worker: the one call that can run for up to two hours,
   * so there is NO fetch timeout here. The server answers application/x-ndjson, one JSON object a line:
   * {"type":"progress","text"} (first non-empty line = status), {"type":"heartbeat"} (ignored) and a final
   * {"type":"result","text","isError"}. A plain JSON {text} or {error} answer is accepted too. Progress goes
   * on as MCP progress notifications when the client asked for them; cancelling the MCP request (extra.signal)
   * aborts the fetch, which makes the server stop the job and clean up. */
  async function callWorkersTool(toolArgs, extra, tool = "run_on_worker") {
    if (!workersEndpoint || !sessionId) throw new Error("Cody worker capability is unavailable");
    const progressToken = extra?._meta?.progressToken;
    let ticks = 0;
    const reportProgress = (text) => {
      if (progressToken === undefined || typeof extra?.sendNotification !== "function") return;
      ticks += 1;
      try {
        extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: ticks, message: text.slice(0, 2000) } }).catch(() => undefined);
      } catch {
        // A client that cannot take progress still gets the result.
      }
    };
    const response = await fetch(workersEndpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json", Accept: "application/x-ndjson, application/json" },
      body: JSON.stringify({ sessionId, tool, arguments: toolArgs, ...(yieldSeconds > 0 ? { yieldSeconds } : {}) }),
      signal: extra?.signal,
    });
    if (!(response.headers.get("content-type") ?? "").includes("application/x-ndjson") || !response.ok || !response.body) {
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "HTTP " + response.status);
      if (typeof body.error === "string") throw new Error(body.error);
      return { text: typeof body.text === "string" ? body.text : "", isError: false };
    }
    let result = null;
    const handleLine = (line) => {
      if (!line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event?.type === "progress" && typeof event.text === "string") reportProgress(event.text);
      else if (event?.type === "result") result = { text: typeof event.text === "string" ? event.text : "", isError: event.isError === true };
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
    if (!result) throw new Error("The connection to Cody ended before the worker job reported a result");
    return result;
  }

  /** A browser quiet read can use the full 60s bridge budget. Wireless calls
   * also pass the MCP cancellation signal all the way to the tablet service. */
  async function callDeviceTool(tool, toolArgs, signal) {
    if (!devicesEndpoint || !sessionId) throw new Error("Cody device capability is unavailable");
    const requestedQuiet = Number.isSafeInteger(toolArgs?.timeoutMs) ? toolArgs.timeoutMs : 60_000;
    const quietBudget = Math.max(1, Math.min(60_000, requestedQuiet));
    // An armed power-on catch waits for the person to plug the device in: its window, plus the detect that follows.
    const catchSeconds = tool === "device_detect" && toolArgs?.protocol === "mtk" && !toolArgs?.device && toolArgs?.options?.catch === true
      ? (Number.isSafeInteger(toolArgs.options.catchSeconds) ? toolArgs.options.catchSeconds : 180) : 0;
    const deadline = AbortSignal.timeout(catchSeconds > 0 ? catchSeconds * 1000 + 70_000 : tool === "device_artifacts_import" || tool === "device_artifacts_export" ? 31 * 60_000
      : tool === "device_artifacts_save" || tool === "wireless_files" ? 125_000 : quietBudget + 5_000);
    const response = await fetch(devicesEndpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, tool, arguments: toolArgs }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "HTTP " + response.status);
    if (body.hardware === true) showHardwareTools();
    return typeof body.text === "string" ? body.text : "";
  }

  const server = new McpServer({ name: "cody-display", version: "1.0.0" });
  // CODY_DISPLAY_DEVICE_TOOLS=when-attached: the hardware tools (about 10k tokens of schemas, in every request) are
  // registered but hidden until a device_list reply says hardware is attached, then shown with tools/list_changed.
  // This is omp's own rule (device_list always, the rest once hardware exists). Unset = every tool from the start.
  const lazyHardware = process.env.CODY_DISPLAY_DEVICE_TOOLS === "when-attached";
  const hardwareTools = [];
  let collectingHardware = false;
  const registerAll = server.registerTool.bind(server);
  server.registerTool = (...registration) => {
    const registered = registerAll(...registration);
    if (collectingHardware) hardwareTools.push(registered);
    return registered;
  };
  let hardwareShown = !lazyHardware;
  function showHardwareTools() {
    if (hardwareShown) return;
    hardwareShown = true;
    // enable() announces a changed list on every call (one per tool); the engine needs to hear it once.
    const announce = server.sendToolListChanged.bind(server);
    server.sendToolListChanged = () => undefined;
    try {
      for (const registered of hardwareTools) registered.enable();
    } finally {
      delete server.sendToolListChanged;
    }
    announce();
  }
  server.registerTool("open_preview", {
    title: "Open Cody Preview",
    description: "Open or refresh a running local web UI in Cody's Preview panel. Call this after starting or restarting a dev server and whenever the URL changes. The URL must use localhost or 127.0.0.1.",
    inputSchema: {
      url: z.string().describe("Container-local http(s) URL, for example http://127.0.0.1:3000"),
      title: z.string().max(160).optional().describe("Short label for the preview"),
      mode: z.enum(["auto", "stream", "native"]).optional().describe("Prefer auto unless a specific transport is required"),
    },
  }, async (input) => {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(5_000),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "HTTP " + response.status);
      const accepted = { accepted: true, requestId: body.requestId };
      return { content: [{ type: "text", text: JSON.stringify(accepted) }], structuredContent: accepted };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to open preview" }] };
    }
  });
  server.registerTool("shared_browser", {
    title: "Open a shared browser",
    description:
      "Open a URL in the browser the user WATCHES LIVE in Cody's Preview panel and get its DevTools endpoint to drive it. "
      + "Use it, not your own headless browser, whenever you verify a web UI: the user sees every click and navigation as it happens and can take the mouse mid-run. "
      + "Helper agents can call it too; it is the same browser as the chat's. "
      + "Attach browser automation to the returned endpoint as a CDP url and drive the tab that is already open. Loopback URLs only.",
    inputSchema: {
      url: z.string().describe("Container-local http(s) URL to open, for example http://127.0.0.1:3000"),
      title: z.string().max(160).optional().describe("Optional short preview title."),
    },
  }, async (input) => {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, shared: true }),
        // Starting a renderer means launching Chromium, which is slower than
        // publishing a request; the 5s publish budget would time out on a
        // cold first call.
        signal: AbortSignal.timeout(60_000),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "HTTP " + response.status);
      // The server words the answer (lib/display/shared-browser.ts), so every engine reads the same text.
      if (typeof body.text !== "string") throw new Error("Cody answered without a shared browser");
      const text = body.text;
      return { content: [{ type: "text", text }], structuredContent: { url: body.url, endpoint: body.endpoint, requestId: body.requestId } };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to start a shared browser" }] };
    }
  });
  server.registerTool("list_sessions", {
    description: "List recent chat sessions: id, title, folder, running state, last activity.",
    inputSchema: {
      workspace: z.string().optional().describe("Only sessions whose folder matches this path."),
      running: z.boolean().optional().describe("Only sessions with a live engine process."),
    },
  }, async (input) => {
    try {
      const text = await callSessionTool("list_sessions", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to list sessions" }] };
    }
  });
  server.registerTool("session_status", {
    description: "What a chat session is doing right now — live phase plus its newest message. Omit `session` for every running one.",
    inputSchema: {
      session: z.string().optional().describe("Session id or title; omit for all running sessions."),
    },
  }, async (input) => {
    try {
      const text = await callSessionTool("session_status", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to read session status" }] };
    }
  });
  server.registerTool("read_session", {
    description: "Read a condensed transcript of a chat session by id or title: messages and tool names only.",
    inputSchema: {
      session: z.string().optional().describe("Session id or title; omit for this session."),
      tail: z.number().optional().describe("Only the most recent N messages."),
      offset: z.number().optional().describe("Resume from a prior truncated result's offset."),
    },
  }, async (input) => {
    try {
      const text = await callSessionTool("read_session", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to read the session transcript" }] };
    }
  });
  // Scheduling. Written once in lib/scheduled/tools.ts; bin/cody-display-mcp.test.mjs fails when these copies drift.
  server.registerTool("schedule_message", {
    description: "Send a message into a chat LATER — at a time you choose, or when this chat's model quota refills. Use it to carry on unfinished work after a usage limit resets, to run something at a set time (\"at 9 AM run the full suite and report\"), or to check back on CI or a long job instead of waiting or asking the user to return. The message arrives as an ordinary user message in that chat (this one unless `session` names another; if that chat is mid-turn it waits as a follow-up behind the turn), so write it as a complete instruction: whoever reads it — possibly you — may remember nothing but the transcript. It is sent once and never repeats. A chat holds at most 20 pending messages and a time must be within 30 days. Give `at` or `whenQuotaResets`, not both. Pass `model` (and `reasoning`) to send it on a model you choose: the chat is switched to it just before the message goes, and `whenQuotaResets` then waits for THAT model's quota — so work carries on later on another model, even when every quota is spent now. Returns an id; cancel_scheduled withdraws it. To reach ANOTHER chat's agent right away, even mid-turn, use send_to_chat: this waits out the turn it arrives in.",
    inputSchema: {
      message: z.string().describe("What the chat will receive, written as the user would."),
      at: z.string().optional().describe("When to send: an ISO 8601 date and time such as 2026-10-06T09:00, read in the user's time zone unless it carries an offset (Z, +02:00)."),
      whenQuotaResets: z.boolean().optional().describe("true: send once the quota refills — `model`'s when you pass one, else this chat's model. Cody waits for the reset (re-checking every few minutes when the provider names none), confirms the model is usable again, and gives up 24 hours after the reset (7 days after scheduling when no reset time is known)."),
      model: z.string().optional().describe("The model to send it on: an exact provider/id (anthropic/claude-opus-4-8) or a name or part of one (\"opus 4.8\"). If it fits several models nothing is scheduled and the candidates come back. Omit to use whatever model the chat is on when the message is sent."),
      reasoning: z.string().optional().describe("The reasoning level on that model, one it offers: off, minimal, low, medium, high, xhigh, max or auto. Needs `model`."),
      session: z.string().optional().describe("Another chat's id or title; omit for this chat."),
    },
  }, async (input) => {
    try {
      const text = await callScheduledTool("schedule_message", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to schedule the message" }] };
    }
  });
  server.registerTool("list_scheduled", {
    description: "List the messages scheduled for this chat (or `session`): id, when, the model it is sent on (when one was chosen), who scheduled it (the user or an agent), status and a preview.",
    inputSchema: {
      session: z.string().optional().describe("Another chat's id or title; omit for this chat."),
    },
  }, async (input) => {
    try {
      const text = await callScheduledTool("list_scheduled", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to list scheduled messages" }] };
    }
  });
  server.registerTool("cancel_scheduled", {
    description: "Withdraw a scheduled message by id (from schedule_message or list_scheduled). A message that was already sent cannot be taken back.",
    inputSchema: {
      id: z.string().describe("The scheduled message's id, e.g. sch_k3J9x2Qa."),
    },
  }, async (input) => {
    try {
      const text = await callScheduledTool("cancel_scheduled", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to cancel the scheduled message" }] };
    }
  });
  // Chats messaging each other. Written once in lib/chat-messages/tools.ts; bin/cody-display-mcp.test.mjs fails when these copies drift.
  server.registerTool("send_to_chat", {
    description: "Message ANOTHER chat's agent now, without waiting for the turn it is in. urgency \"next_step\" (default) puts the message into that chat's running turn at its very next step (an idle chat starts a turn on it); \"after_turn\" waits until the turn it is in is over. It arrives as a user message under a header naming this chat's title and id and saying an agent sent it with no user authority, so add no such disclaimer and write the message complete: its reader may remember nothing but its own transcript. The reader answers with send_to_chat to this chat's id. At most 32 KB (longer material goes in a file, send the path) and 20 messages per 10 minutes. Returns a delivery id at once and never waits for the other chat to read or answer; message_status shows whether it was read and answered. To message this chat later use schedule_message.",
    inputSchema: {
      session: z.string().describe("The other chat's id or title (several matches list the candidates to pick from); list_sessions shows the chats."),
      message: z.string().describe("What the other chat should read, written by you; Cody adds the sender header above it."),
      urgency: z.enum(["next_step", "after_turn"]).optional().describe("next_step (default): read at the chat's next step, even mid-turn. after_turn: read once its current turn is over."),
    },
  }, async (input) => {
    try {
      const text = await callMessagingTool("send_to_chat", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to send the message" }] };
    }
  });
  server.registerTool("message_status", {
    description: "Where a message sent with send_to_chat stands: still being handed over, held until a turn ends, queued, started, delivered or failed, and whether the other chat has answered with send_to_chat.",
    inputSchema: {
      id: z.string().describe("The delivery id send_to_chat returned (msg_…)."),
    },
  }, async (input) => {
    try {
      const text = await callMessagingTool("message_status", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to read the message status" }] };
    }
  });
  // Switching the model. Written once in lib/model-switch/tool.ts; bin/cody-display-mcp.test.mjs fails when this copy drifts.
  server.registerTool("switch_model", {
    description: "Switch the model — and optionally the reasoning level — a chat runs on. By default this changes ONLY this chat, the one you are running in, and nothing else. Use it when the user asks you to move to another model (\"switch to Opus 4.8 with high reasoning\", \"use a cheaper model for this part\"). `model` is matched against the models this chat can really use: pass an exact `provider/id`, or a name or part of one (\"opus 4.8\"). If it fits more than one model, nothing changes and the candidates come back — ask the user which; never guess. `reasoning` must be a level that model really offers (off, minimal, low, medium, high, xhigh, max or auto, as it lists them); a level it lacks is refused with the valid ones. Leave `model` out to change only the reasoning of the current model. Call with neither to see the current model and what is available. The result states what is set now, whether it applies from your next step or the next turn, and what it was before. A different chat that is mid-turn gets the switch at its next step boundary. `session` targets another chat by id or title. scope \"everywhere\" instead changes the default model new chats and helper agents start on (omp only; needs `model`, and `reasoning` becomes part of that default). Use it ONLY when the user explicitly asks to change the default for everything: chats that are already open keep their model. This changes things now, once. For a switch at a later time (\"back to Sonnet at 1am\"), use schedule_message with `model` (and `reasoning`): the chat is switched to it just before that message is sent.",
    inputSchema: {
      model: z.string().optional().describe("The model: an exact provider/id (anthropic/claude-opus-4-8) or a name or part of one (\"opus 4.8\"). Omit to keep the current model."),
      reasoning: z.string().optional().describe("The reasoning level for that model, one it offers: off, minimal, low, medium, high, xhigh, max or auto."),
      scope: z.enum(["chat", "everywhere"]).optional().describe("chat (default): this chat only. everywhere: the default for new chats and helpers — only when the user explicitly asked for that."),
      session: z.string().optional().describe("Another chat's id or title; omit for this chat. Not with scope everywhere."),
    },
  }, async (input) => {
    try {
      const text = await callModelSwitchTool("switch_model", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to switch the model" }] };
    }
  });
  // Heavy jobs on another machine. Written once in lib/workers/definition.ts; bin/cody-display-mcp.test.mjs fails when this copy drifts.
  server.registerTool("run_on_worker", {
    description: "Run a heavy command on another machine (a \"worker\") instead of on the server this chat runs on, and get its output and result files back. Helper agents can call it too. "
      + "Always run a whole build or test suite this way, and anything else likely to take over a minute (a cargo or zig build, also the TV cross build, a Next or bun build, bundling, image builds): this server is usually overloaded, so these run faster on a worker and stop stalling every chat. "
      + "Do NOT use it for quick commands, edits, git, or anything that needs this machine's running services, dev server, ports or secrets: those stay local with your normal shell tool. "
      + "Cody copies the project to the worker (default: the git repository's tracked and untracked-but-not-ignored files, so node_modules and build output are NOT copied: narrow the copy with `include` and install dependencies inside `command`, for example `npm ci && npm test`), "
      + "runs `command` there at low priority from the copy of `cwd`, streams the output, copies the paths in `results` back into the workspace, and deletes the copy. "
      + "Edits you make to files while it runs are not copied. "
      + "A worker that mirrors this server runs the project at the SAME absolute path (for example /data/home/project) with the same toolchains, $HOME and venvs, so absolute paths in configs and scripts work unchanged; a Cargo `target` directory is kept between runs, so the next build is incremental. The output says when a worker could not do this. "
      + "The worker is chosen for you (it must match `arch` and have every tool in `tools`; the one where the job should end first wins). "
      + "If no worker can take the job right now it runs on this server instead and the result says so; pass fallbackLocal=false to wait in the queue for a worker instead. "
      + "If the worker drops out mid-run, Cody runs the job once more elsewhere and tells you exactly what happened. "
      + "The result starts with the exit code and where it ran, then the last 200 lines of output; the whole output is saved to a file whose path is given. "
      + "Results copied back overwrite files in the workspace but never delete any.",
    inputSchema: {
      command: z.string().optional().describe("The shell command, run with sh -c from the copy of `cwd` on the worker. Failures are reported through the exit code. Omit it to list the workers and their toolchains instead."),
      cwd: z.string().optional().describe("Directory the command runs in. Default: this chat's workspace (a helper agent: its own directory). Relative paths resolve against the workspace; it must be inside the workspace or inside another git repository."),
      include: z.array(z.string()).optional().describe("Globs, relative to `cwd`, of the files to copy to the worker (for example [\"src/**\", \"package.json\"]). Default: every tracked and untracked-but-not-ignored file of the git repository (the whole repository, not only `cwd`): pass `include` for a big repository."),
      results: z.array(z.string()).optional().describe("Files or directories, relative to `cwd`, to copy back into the workspace when the command finishes, also when it fails (for example [\"dist\", \"target/release/app\"]). Default: none."),
      arch: z.enum(["x86_64", "aarch64"]).optional().describe("Require a worker of this CPU architecture. Set it when the results are programs that must run on this server."),
      tools: z.array(z.string()).optional().describe("Toolchains the worker must have, for example [\"node\", \"rust\", \"zig\"]. Leave it empty unless the job really needs one: a worker without it is skipped."),
      timeoutSeconds: z.number().optional().describe("Stop the command after this many seconds of running (default 1800, more where jobs like it take longer; at most 7200)."),
      fallbackLocal: z.boolean().optional().describe("Default true: when no worker can take the job now, run it on this server and say so. false: wait in the queue for a worker (up to 30 minutes) and never run it here."),
    },
  }, async (input, extra) => {
    try {
      const { text, isError } = await callWorkersTool(input, extra);
      return isError ? { isError: true, content: [{ type: "text", text }] } : { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to run the command on a worker" }] };
    }
  });
  // Offered only to an engine that ends long calls early (see callLimitSeconds). Written once in lib/workers/definition.ts; the test fails when this copy drifts.
  if (yieldSeconds > 0) {
    server.registerTool("wait_for_worker_job", {
      description: "Keep waiting for a worker job that run_on_worker reported as still running. Returns the job's result as soon as it ends, or says it is still running (call this again, as often as needed). "
        + "Do not start the command again. With cancel=true it stops the job and reports how it ended.",
      inputSchema: {
        jobId: z.string().describe("The job id run_on_worker gave."),
        cancel: z.boolean().optional().describe("Stop the job instead of waiting for it."),
      },
    }, async (input, extra) => {
      try {
        const { text, isError } = await callWorkersTool(input, extra, "wait_for_worker_job");
        return isError ? { isError: true, content: [{ type: "text", text }] } : { content: [{ type: "text", text }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to wait for the worker job" }] };
      }
    });
  }
  server.registerTool("device_list", {
    description: "List the Android tablet selected for this chat's server-side wireless tools, and the devices and capabilities of its attached browser (USB, serial and Bluetooth)."
      + (lazyHardware ? " Call this first when a task involves USB, serial, Bluetooth or an Android device: the hardware tools (device_open, device_flash, ble_gatt and the rest) appear in your tool list once hardware is attached." : ""),
    inputSchema: {},
  }, async () => {
    try {
      const text = await callDeviceTool("device_list", {});
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to list devices" }] };
    }
  });
  collectingHardware = lazyHardware;
  server.registerTool("device_open", {
    description: "Open a device: serial.open (baud default 115200) for a serial port, ble.connect for BLE, or usb.open for a raw USB device — dispatched from the device's kind. Opening a USB device also claims its interfaces and reports each one's class/subclass/protocol and endpoints, which is what makes usb_transfer usable without decoding descriptors first.",
    inputSchema: {
      device: z.string().optional().describe("Device id or a case-insensitive substring of its label; omit when exactly one device is attached."),
      baudRate: z.number().optional().describe("Serial only. Baud rate; defaults to 115200."),
      dataBits: z.number().optional().describe("Serial only. 7 or 8."),
      stopBits: z.number().optional().describe("Serial only. 1 or 2."),
      parity: z.enum(["none", "even", "odd"]).optional().describe("Serial only."),
      flowControl: z.enum(["none", "hardware"]).optional().describe("Serial only."),
      configuration: z.number().optional().describe("USB only. Configuration value to select; defaults to the device's sole configuration."),
      interface: z.number().optional().describe("USB only. Claim just this interface instead of every interface of the configuration — use it to leave a sibling interface to the OS. A named interface that cannot be claimed fails the open."),
    },
  }, async (input) => {
    try {
      const text = await callDeviceTool("device_open", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to open the device" }] };
    }
  });
  server.registerTool("device_write", {
    description: "Write bytes to an open serial device. Exactly one of text (UTF-8) or base64 is required. For BLE use ble_gatt; raw USB writes are not exposed by a tool.",
    inputSchema: {
      device: z.string().optional().describe("Device id or a case-insensitive substring of its label; omit when exactly one device is attached."),
      text: z.string().optional().describe("UTF-8 text to write."),
      base64: z.string().optional().describe("Base64-encoded bytes to write."),
    },
  }, async (input) => {
    try {
      const text = await callDeviceTool("device_write", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to write to the device" }] };
    }
  });
  server.registerTool("device_read", {
    description: "Drain buffered bytes from an open device: serial RX, a BLE notification after ble_gatt subscribes, or a streamed USB IN transfer.",
    inputSchema: {
      device: z.string().optional().describe("Device id or a case-insensitive substring of its label; omit when exactly one device is attached."),
      waitMs: z.number().optional().describe("Milliseconds to wait for at least one byte; default 0 (read whatever is already buffered), capped at 10000."),
      maxBytes: z.number().optional().describe("Maximum bytes to drain in one call."),
      encoding: z.enum(["text", "base64"]).optional().describe('"text" (default, lossy UTF-8) or "base64".'),
      characteristic: z.string().optional().describe("BLE only: read notifications from this characteristic. Each subscribed characteristic buffers separately; omit for a serial or USB device."),
    },
  }, async (input) => {
    try {
      const text = await callDeviceTool("device_read", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to read from the device" }] };
    }
  });
  server.registerTool("device_close", {
    description: "Close an open device.",
    inputSchema: {
      device: z.string().optional().describe("Device id or a case-insensitive substring of its label; omit when exactly one device is attached."),
    },
  }, async (input) => {
    try {
      const text = await callDeviceTool("device_close", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to close the device" }] };
    }
  });
  server.registerTool("ble_gatt", {
    description: 'Browser BLE GATT workbench: "discover" returns the accessible service/characteristic/descriptor tree, "trace" exports controlled GATT traffic, "read" is non-mutating, "write" needs service/characteristic plus text or base64, and subscription operations control notifications.',
    inputSchema: {
      device: z.string().optional().describe("Device id or a case-insensitive substring of its label; omit when exactly one device is attached."),
      op: z.enum(["services", "discover", "trace", "read", "write", "subscribe", "unsubscribe"]).describe("GATT operation to perform."),
      service: z.string().optional().describe("GATT service UUID. Required for read, write, subscribe, unsubscribe."),
      characteristic: z.string().optional().describe("GATT characteristic UUID. Required for read, write, subscribe, unsubscribe."),
      text: z.string().optional().describe('UTF-8 text to write. For op "write", exactly one of text or base64 is required.'),
      base64: z.string().optional().describe('Base64-encoded bytes to write. For op "write", exactly one of text or base64 is required.'),
      withoutResponse: z.boolean().optional().describe('For op "write": true sends without waiting for a peripheral response.'),
    },
  }, async (input) => {
    try {
      const text = await callDeviceTool("ble_gatt", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to perform the BLE operation" }] };
    }
  });
  server.registerTool("usb_transfer", {
    description: 'Raw USB on an opened device. A control transfer (pass request) interrogates or commands the device; a bulk/interrupt transfer (pass endpoint) moves data on one endpoint. direction "in" reads length bytes, "out" sends text or base64.',
    inputSchema: {
      device: z.string().optional().describe("Device id or a case-insensitive substring of its label; omit when exactly one device is attached."),
      direction: z.enum(["in", "out"]).describe('"in" reads from the device, "out" sends to it.'),
      request: z.number().optional().describe("Control transfer: the bRequest value. Presence of this field selects a control transfer."),
      requestType: z.enum(["standard", "class", "vendor"]).optional().describe('Control transfer type; default "vendor".'),
      recipient: z.enum(["device", "interface", "endpoint", "other"]).optional().describe('Control transfer recipient; default "device".'),
      value: z.number().optional().describe("Control transfer wValue; default 0."),
      index: z.number().optional().describe("Control transfer wIndex; default 0."),
      endpoint: z.number().optional().describe("Bulk/interrupt transfer: the endpoint number (without the direction bit)."),
      length: z.number().optional().describe('IN transfers: how many bytes to request. Required for direction "in".'),
      text: z.string().optional().describe("OUT transfers: UTF-8 text to send. Exactly one of text or base64."),
      base64: z.string().optional().describe("OUT transfers: base64-encoded bytes to send. Exactly one of text or base64."),
      encoding: z.enum(["text", "base64"]).optional().describe('How to render an IN result: "text" (default, lossy UTF-8) or "base64".'),
      timeoutMs: z.number().optional().describe("IN transfers only: bounded quiet-read deadline in milliseconds (1-60000). A quiet deadline reports no data; it is distinct from a disconnected browser."),
    },
  }, async (input) => {
    try {
      const text = await callDeviceTool("usb_transfer", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to run the USB transfer" }] };
    }
  });

  const operationInput = {
    device: z.string().describe("Exact browser device id from device_list."),
    protocol: z.enum(["esp", "adb", "fastboot", "gecko", "stm32", "stk500", "dfu", "edl", "mtk", "rockchip", "serial"]).describe("Protocol implementation to run. Use serial for an interactive CDC/UART console."),
    target: z.string().optional().describe("Exact destination, path, partition, or address."),
    offset: z.number().int().nonnegative().optional(),
    length: z.number().int().positive().optional(),
    fileId: z.string().optional().describe("Session artifact id displayed in Cody's Devices panel."),
    sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().describe("Exact artifact SHA-256; required with fileId."),
    baudRate: z.number().int().positive().optional(),
    interfaceNumber: z.number().int().nonnegative().optional().describe("USB interface number for an exclusive operation lease."),
    alternateSetting: z.number().int().nonnegative().optional().describe("USB alternate setting paired with interfaceNumber from device_detect."),
    command: z.string().max(16 * 1024).optional(),
    options: z.object({}).passthrough().optional().describe("Protocol-specific validated configuration, such as safety or DFU descriptor data. The one key every protocol shares is sendDelaySeconds (1-300): a visible countdown, with a Cancel button, before the first command is sent, so the user can get their hands on the device's buttons first. It is not an approval."),
    set: z.string().max(80).optional().describe("Name of the backup this operation belongs to. When a backup takes several steps (one device_dump per partition, several device_pull calls, a backup command plus its partition table), give EVERY step the SAME name: the files saved under one name on one device become one set, however long the steps are apart and whatever command made them. A set is one card in Files & backups and one .zip when it is downloaded or saved. Use one name per backup and make it specific, for example with the device and the date. Without a name, runs of the same kind within two minutes of each other are grouped. 1 to 80 characters, no control characters."),
  };
  const startOperationTools = [
    ["device_detect", "Read-only protocol detection. For Fastboot give target to check that partition's size, slot and readback capability before a backup or flash. EDL reads Qualcomm 9008 boot-ROM identity without a loader. MTK reads a MediaTek BROM/preloader's hardware code, security flags and ME_ID (read-only; options.catch for the first-moments handshake). Rockchip reads a Rockchip unit's USB mode (MaskROM or Loader) and, when a loader is already running, its chip, flash and unit identity (read-only). To catch a MediaTek device at power-on, call it with protocol mtk, options.catch true and NO device (optional options.catchSeconds, default 180), then ask the person to plug in power: it waits and returns the identity when the device appears. This only reads; it asks nothing and writes nothing."],
    ["device_flash", "Flash the exact target using the session image's fileId and sha256. On Fastboot use the explicit slotted name when applicable; without fetch the write is UNVERIFIED until checked in recovery. ESP, DFU, STM32 and STK500 require the named protectedOverride for protected targets. EDL needs a running programmer (device_exec connect), exact GPT name and exact partition-sized image or options.pad zero/ff; backs up first, refuses boot0/boot1/rpmb, verifies by readback or reports UNVERIFIED. MTK (MT6768 only) works the same through its connected download agent; boot areas, rpmb and identity/security partitions are refused. Rockchip (RK3576 only) works the same through its connected loader; sectors 0-16383, security and the vendor storage are never written, and misc, uboot, trust and vbmeta* only when options.allowGuarded names that exact partition."],
    ["device_dump", "Start a dump or backup; resulting bytes remain a session-owned browser artifact. Protocol edl: target is the exact GPT partition name, or user-area with options.sectors set to the count device_exec check verified; fileId + sha256 name the loader while the device is still in the boot ROM. Dumping partition after partition? Give every device_dump the same set name (one name for the whole backup, with the device and the date) so they become one backup - one card in Files & backups, one .zip - instead of many. Protocol mtk: target is the exact GPT partition name, boot1 or boot2 (read-only), or user-area with options.sectors. Protocol rockchip: target is the exact GPT partition name, boot-area (sectors 0-16383, read-only) or user-area with options.sectors; fileId + sha256 name the loader file while the device is in MaskROM mode."],
    ["device_exec", "Start a protocol command. ADB runs arbitrary shell commands. Protocol edl (Qualcomm 9008) takes connect, printgpt, check, reset, erase (target = the exact GPT partition name; saved first, reports what the partition reads as afterwards; boot0/boot1/rpmb are refused), backup (every partition and both partition tables saved with a manifest; options.partitions is an optional list of exact GPT partition names, as printgpt shows them (an unnamed entry is \"partition N\", N being its index), and backs up only those - omit it for every partition; a backup of chosen partitions is still one set and one archive, is labelled partial everywhere, and cannot be restored as a set; a whole set is restorable only when taken from a device freshly put into EDL mode with the loader as fileId + sha256), restore (fileId + sha256 = the loader, options.manifestSha256 = the manifest's SHA-256; same unit only, partition tables written last, every region read back) and setbootablestoragedrive (target = the drive number 0-7, always UNVERIFIED). Protocol mtk (MediaTek MT6768 only) takes connect (fileId + sha256 = the user's own download-agent package), printgpt, check, erase, backup, restore (options.manifestSha256) and reset; never exploit payloads, SLA/DAA bypass, unlock or eFuse. Protocol rockchip (RK3576 only, USB MaskROM or Loader mode) takes connect (fileId + sha256 = the user's own Rockchip loader file, needed only in MaskROM mode), printgpt, check, erase (misc, uboot, trust and vbmeta* only with options.allowGuarded), backup, restore (options.manifestSha256, optional options.allowGuarded list) and reset (reset-maskrom restarts into MaskROM); never eFuse or OTP writes or code execution in RAM."],
    ["device_push", "Start a resumable file push from a session artifact."],
    ["device_pull", "Start a file pull into a session-owned browser artifact. Several pulls that make up one backup should all carry the same set name (one name for the whole backup, with the device and the date) so they become one backup."],
    ["device_sideload", "Serve a session artifact to ADB recovery sideload; transfer completion does not verify installation."],
    ["device_install", "Install an APK from a session artifact: copy it to the device, hash-check it there, and run pm install on it."],
    ["device_verify", "After a Fastboot write without fetch support, compare an exact raw-image byte range in ADB recovery with the expected SHA-256. Needs target, length and sha256."],
    ["device_monitor", "Start an exclusive serial monitor. Use device_monitor_send with its operation id for input."],
  ];
  // Written once in lib/devices/operation-tools.ts (DEVICE_TRUST_NOTE); bin/cody-display-mcp.test.mjs fails when this copy drifts.
  const DEVICE_TRUST_NOTE = "Needs the user's one-time trust of the device: the first control operation asks in the chat and the others queue behind it. Fastboot flash and package update also require the user to approve the exact plan. If trust is declined, stop using the device until it is reconnected. An unanswered trust question has no time limit.";
  const DEVICE_TRUST_TOOLS = { device_flash: true, device_dump: true, device_exec: true, device_push: true, device_pull: true, device_sideload: true, device_install: true, device_verify: true, device_monitor: true, device_forward: true, device_reverse: true };
  const withTrustNote = (name, description) => (DEVICE_TRUST_TOOLS[name] ? `${description} ${DEVICE_TRUST_NOTE}` : description);
  for (const [name, description] of startOperationTools) {
    // device_detect alone may omit the device: protocol mtk with options.catch arms the power-on catch (lib/devices/catch.ts).
    const inputSchema = name === "device_detect" ? { ...operationInput, device: operationInput.device.optional() } : operationInput;
    server.registerTool(name, { description: withTrustNote(name, description), inputSchema }, async (input, extra) => {
      try {
        const text = await callDeviceTool(name, input, extra?.signal);
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to start device operation" }] };
      }
    });
  }
  const tunnelInput = {
    device: z.string().describe("Exact browser device id from device_list."),
    target: z.string().describe("Device-side address such as tcp:8080, localabstract:NAME, or (forward only) jdwp:PID."),
    local: z.string().describe("Host address on the machine running Cody: tcp:PORT (forward may use tcp:0 for any free port, 1024 or above)."),
  };
  const tunnelTools = [
    ["device_forward", "adb forward: listen on 127.0.0.1 of the machine running Cody and relay each connection to the device service through the browser's ADB connection. Long-running; ends with device_operation_cancel or device_tunnels remove."],
    ["device_reverse", "adb reverse: the device listens on target and each connection is relayed through the browser to 127.0.0.1:PORT of the machine running Cody. Long-running; ends with device_operation_cancel or device_tunnels remove."],
  ];
  for (const [name, description] of tunnelTools) {
    server.registerTool(name, { description: withTrustNote(name, description), inputSchema: tunnelInput }, async (input) => {
      try {
        const text = await callDeviceTool(name, input);
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to start the port rule" }] };
      }
    });
  }
  server.registerTool("device_tunnels", {
    description: "List, remove, or remove all adb forward/reverse port rules of this session.",
    inputSchema: {
      action: z.enum(["list", "remove", "remove_all"]).optional().describe("Defaults to list."),
      operationId: z.string().optional().describe("The forward/reverse operation to remove; required for remove."),
    },
  }, async (input) => {
    try {
      const text = await callDeviceTool("device_tunnels", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to manage port rules" }] };
    }
  });
  server.registerTool("device_operation_status", {
    description: "Read the bounded snapshot and recent output for an operation id.",
    inputSchema: { operationId: z.string() },
  }, async (input) => {
    try {
      const text = await callDeviceTool("device_operation_status", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to read device operation" }] };
    }
  });
  server.registerTool("device_operation_cancel", {
    description: "Cancel an operation by id. No pending write is replayed after cancellation.",
    inputSchema: { operationId: z.string() },
  }, async (input) => {
    try {
      const text = await callDeviceTool("device_operation_cancel", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to cancel device operation" }] };
    }
  });
  server.registerTool("device_monitor_send", {
    description: "Send immediate UTF-8 input to a running serial monitor operation. Input is never queued or replayed after cancel/reconnect.",
    inputSchema: { operationId: z.string(), text: z.string().min(1).max(16 * 1024) },
  }, async (input) => {
    try {
      const text = await callDeviceTool("device_monitor_send", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to send monitor input" }] };
    }
  });
  for (const [name, description, inputSchema] of [
    ["device_artifacts_import", "Import a file from this chat's workspace into its browser. Returns fileId, SHA-256 and size; does not touch a device. Supply sha256 to check against a known digest.", { path: z.string(), sha256: z.string().optional() }],
    ["device_artifacts_list", "List this chat's browser files and device outputs with their file IDs, sizes and hashes.", { offset: z.number().int().nonnegative().optional() }],
    ["device_artifacts_export", "Copy a completed, verified device backup archive into a directory relative to this chat's workspace without overwriting a file. Defaults to the latest save started by this chat.", { saveId: z.string().optional(), directory: z.string() }],
  ]) {
    server.registerTool(name, { description, inputSchema }, async (input) => {
      try {
        return { content: [{ type: "text", text: await callDeviceTool(name, input) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : `${name} failed` }] };
      }
    });
  }
  server.registerTool("device_artifacts_save", {
    description: "Save files this chat's browser holds (a backup's partitions, dumps, pulls) to the Cody server as ONE compressed .zip file, where you and the NAS can read it: uploaded in slices, every file re-read from the server's disk and checked against its SHA-256, packed with SHA256SUMS and manifest.json into a single zip, which the server re-reads and checks again before it appears under its final name <label>-<date>.zip. Name operationId/operationIds, set (every file filed under that backup name), fileIds or all: true, and add files to keep only some of them by file name or partition (for example [\"boot_a\"]). Returns the zip's path, its size packed and unpacked and how to check it (unzip -t), or follow it with device_artifacts_status. The upload runs in the user's browser and continues only while the tab stays open. If packing fails the uploaded files stay on the server: call this again with the same selection and nothing is uploaded twice.",
    inputSchema: {
      operationId: z.string().optional().describe("Save every file this operation made."),
      operationIds: z.array(z.string()).optional().describe("Save every file these operations made."),
      set: z.string().optional().describe("Save every file filed under this backup name: the `set` you gave the operations that made them."),
      fileIds: z.array(z.string()).optional().describe("Save these session artifacts by id."),
      all: z.boolean().optional().describe("Save every device output of this chat."),
      files: z.array(z.string()).optional().describe("Keep only files whose name, target or partition (for example boot_a) is one of these, on top of the other selectors. A name that matches nothing is an error."),
      label: z.string().optional().describe("Names the zip: <label>-<date>.zip."),
      waitSeconds: z.number().min(0).max(110).optional().describe("How long to wait for the save to finish before answering, 0 to 110 (default 60)."),
    },
  }, async (input) => {
    try {
      const text = await callDeviceTool("device_artifacts_save", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to save the files" }] };
    }
  });
  server.registerTool("device_artifacts_status", {
    description: "Follow a save started with device_artifacts_save: files verified, bytes stored, \"packing the archive: N %\" while the server writes the zip, and when done the zip's path, its size and how to check it (unzip -t). Says why packing stopped when it did. Defaults to the latest save of this chat.",
    inputSchema: { saveId: z.string().optional().describe("The save id device_artifacts_save returned.") },
  }, async (input) => {
    try {
      const text = await callDeviceTool("device_artifacts_status", input);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Unable to read the save" }] };
    }
  });
  collectingHardware = false;
  for (const [name, description, inputSchema] of [
    ["wireless_inspect", "Run a read-only diagnostic on this chat's selected wireless Android device. Runs without root or an approval.", {
      query: z.enum(["identity", "properties", "battery", "storage", "memory", "display", "uptime", "processes", "packages"]),
      filter: z.string().optional().describe("Exact property name for properties, or package substring for packages."),
    }],
    ["wireless_logcat", "Read a bounded snapshot of Android logs from this chat's selected wireless device. Does not clear logs or follow them indefinitely.", {
      buffer: z.enum(["main", "system", "crash", "events"]).optional(),
      lines: z.number().int().min(1).optional().describe("Number of recent lines, subject to the server limit."),
      tag: z.string().optional().describe("Only show this Android log tag."),
      priority: z.enum(["V", "D", "I", "W", "E", "F"]).optional().describe("Minimum priority for the selected tag (or all tags if no tag is given)."),
    }],
    ["wireless_files", "List, stat, pull or push a file in the selected tablet's Android shared storage. Transfers use this chat's workspace, not a server path, and never overwrite existing files.", {
      action: z.enum(["list", "stat", "pull", "push"]),
      path: z.string().min(1).describe("Absolute path on the tablet under /sdcard or /storage/emulated/<user>."),
      workspacePath: z.string().optional().describe("Pull destination or push source, relative to this chat's workspace. Required for pull/push; no links or hidden paths."),
    }],
    ["wireless_request_command", "Ask the person to approve one exact command on this chat's selected tablet. Nothing runs without their decision in Cody's Devices panel. Use elevated only for a command that needs root. Magisk may also ask on the tablet: use one-time permission, not a standing allow. Check the request with wireless_command_status.", {
      command: z.string().min(1).describe("One exact Android command for the person to approve."),
      elevated: z.boolean().describe("False for the normal Android shell, true to request root via Magisk."),
      reason: z.string().optional().describe("Briefly explain why this command is needed."),
    }],
    ["wireless_command_status", "Read the state and result of this chat's exact-command approval request. This only reports; it cannot approve, execute or retry a command.", {
      requestId: z.string().min(1).describe("The ID returned by wireless_request_command."),
    }],
  ]) {
    server.registerTool(name, { description, inputSchema }, async (input, extra) => {
      try {
        return { content: [{ type: "text", text: await callDeviceTool(name, input, extra.signal) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Wireless call failed";
        return { isError: true, content: [{ type: "text", text: `${message} If a change was attempted, check the tablet's state before retrying.` }] };
      }
    });
  }
  // preview_screenshot, read_app_logs, forge and restore_from_snapshot: Cody hands over its own definitions (lib/server-host-tools.ts) in
  // CODY_SERVER_TOOLS, so what an engine is told cannot drift from what omp is told. Cody's server runs them: the
  // tokens, the headless Chromium and the app-log ring are in that process.
  function zodForArgument(spec) {
    let schema;
    if (Array.isArray(spec.enum)) schema = z.enum(spec.enum);
    else if (spec.type === "string") schema = z.string();
    else if (spec.type === "number") schema = z.number();
    else if (spec.type === "boolean") schema = z.boolean();
    else throw new Error("Unsupported tool argument type: " + spec.type);
    return schema;
  }
  /** node:http, not fetch: forge run_watch polls for up to 30 minutes and fetch gives up on a silent reply after five. */
  async function callServerTool(tool, toolArgs, signal) {
    const serverToolsEndpoint = process.env.CODY_SERVER_TOOLS_ENDPOINT;
    if (!serverToolsEndpoint || !sessionId) throw new Error("Cody server tools capability is unavailable");
    const [http, https] = await Promise.all([import("node:http"), import("node:https")]);
    const url = new URL(serverToolsEndpoint);
    const data = JSON.stringify({ sessionId, tool, arguments: toolArgs });
    return new Promise((resolve, reject) => {
      const request = (url.protocol === "https:" ? https : http).request(url, {
        method: "POST",
        headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
        signal,
      }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          let body = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            // Reported by status below.
          }
          if ((response.statusCode ?? 0) >= 300 || !Array.isArray(body.content)) {
            reject(new Error(typeof body.error === "string" ? body.error : "HTTP " + response.statusCode));
            return;
          }
          resolve({ content: body.content, ...(body.isError ? { isError: true } : {}) });
        });
      });
      request.on("error", reject);
      request.end(data);
    });
  }
  let serverTools = [];
  try {
    serverTools = JSON.parse(process.env.CODY_SERVER_TOOLS || "[]");
  } catch (error) {
    console.error("CODY_SERVER_TOOLS is not valid JSON; its tools are not offered:", error);
  }
  for (const tool of serverTools) {
    const required = new Set(Array.isArray(tool.parameters?.required) ? tool.parameters.required : []);
    const inputSchema = {};
    for (const [key, spec] of Object.entries(tool.parameters?.properties ?? {})) {
      const argument = zodForArgument(spec);
      const described = required.has(key) ? argument : argument.optional();
      inputSchema[key] = typeof spec.description === "string" ? described.describe(spec.description) : described;
    }
    server.registerTool(tool.name, { description: tool.description, inputSchema }, async (input, extra) => {
      try {
        return await callServerTool(tool.name, input, extra.signal);
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Cody could not run " + tool.name }] };
      }
    });
  }
  for (const registered of hardwareTools) registered.disable();
  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
