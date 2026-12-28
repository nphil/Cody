import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { MessageView, SafeMarkdownBody, TaskResultPanel, getEditRejectionReason, getStructuredActivityStatus } = await jiti.import("./MessageView.tsx");
const { CodeBlock } = await jiti.import("./MermaidBlock.tsx");

test("large message content avoids the markdown pipeline until requested", () => {
  const largeMessage = "x".repeat(100_001);
  const html = renderToStaticMarkup(React.createElement(SafeMarkdownBody, null, largeMessage));

  assert.match(html, /Large message \(100 KB\)/);
  assert.doesNotMatch(html, /markdown-body/);
});

test("streaming code blocks avoid syntax-highlighter line markup", () => {
  const html = renderToStaticMarkup(React.createElement(CodeBlock, {
    code: "const value = 1;",
    lang: "ts",
    isStreaming: true,
  }));

  assert.match(html, /const value = 1;/);
  assert.doesNotMatch(html, /linenumber/);
});

test("streaming text renders the full buffer at once with a live indicator, no word-by-word reveal", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "The quick brown fox jumps over the lazy dog." }],
    },
  }));

  assert.match(html, /The quick brown fox jumps over the lazy dog/);
  assert.doesNotMatch(html, /stream-word/);
  assert.match(html, /live-dot/);
});

test("MCP mount notices stay out of the transcript", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "xdev-mount-notice",
      content: "The xd:// device inventory changed.",
      display: false,
    },
  }));

  assert.equal(html, "");
});

test("the hidden local-time line renders nothing in any activity mode", () => {
  for (const activityDisplayMode of ["full", "compact", "hidden"]) {
    const html = renderToStaticMarkup(React.createElement(MessageView, {
      activityDisplayMode,
      message: { role: "custom", customType: "cody-local-time", content: "Current local time: 2026-10-02 09:00 EDT", display: false },
    }));
    assert.equal(html, "", activityDisplayMode);
  }
});

test("other hidden custom messages still render as the slim engine note", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "custom", customType: "extension_debug", content: "hidden extension payload", display: false },
  }));

  assert.notEqual(html, "");
  assert.match(html, /hidden extension payload|Engine note/);
});

test("actionable hidden internal alerts show their content in every activity mode", () => {
  for (const activityDisplayMode of ["full", "compact", "hidden"]) {
    const html = renderToStaticMarkup(React.createElement(MessageView, {
      activityDisplayMode,
      message: { role: "custom", customType: "async-result", content: "Background job needs attention", display: false, details: { status: "failed" } },
    }));
    assert.match(html, /Background job needs attention/, activityDisplayMode);
    assert.match(html, /markdown-custom-message/, activityDisplayMode);
  }
});

test("user-attributed hidden custom questions stay visible in every activity mode", () => {
  for (const activityDisplayMode of ["full", "compact", "hidden"]) {
    const html = renderToStaticMarkup(React.createElement(MessageView, {
      activityDisplayMode,
      message: { role: "custom", customType: "irc:incoming", attribution: "user", content: "Can you review this?", display: false },
    }));
    assert.match(html, /Can you review this?/, activityDisplayMode);
    assert.match(html, /markdown-custom-message/, activityDisplayMode);
  }
});

test("streaming tool calls start collapsed when the interface preference is enabled", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    activityDisplayMode: "compact",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "foo.ts" } }],
    },
  }));

  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /<pre/);
});

test("streaming tool calls can still start expanded when the preference is disabled", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    activityDisplayMode: "full",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: { path: "foo.ts" } }],
    },
  }));

  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /<pre/);
});

test("thinking blocks stay collapsed by default", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "assistant",
      content: [{ type: "thinking", thinking: "weighing the options" }],
    },
  }));

  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /weighing the options/);
});

test("thinking blocks render open when the interface preference is enabled", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    thinkingDefaultExpanded: true,
    message: {
      role: "assistant",
      content: [{ type: "thinking", thinking: "weighing the options" }],
    },
  }));

  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /weighing the options/);
});

test("thinking blocks auto-expand while actively streaming, even when collapsed by preference", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    isStreaming: true,
    message: {
      role: "assistant",
      content: [{ type: "thinking", thinking: "weighing the options" }],
    },
  }));

  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /weighing the options/);
});


test("task tool results render a per-subagent summary panel", () => {
  const html = renderToStaticMarkup(React.createElement(TaskResultPanel, {
    details: {
      totalDurationMs: 360000,
      async: { state: "completed", jobId: "Scout", type: "task" },
      results: [
        { id: "Scout", agent: "scout", task: "Map the surface", exitCode: 0, tokens: 999000, cost: 1.25, durationMs: 360000, resolvedModel: "provider/gpt-5.6:medium" },
        { id: "Worker", agent: "worker", task: "Write the code", exitCode: 1, error: "Test failed", tokens: 500 },
      ],
    },
  }));

  assert.match(html, /Subagents/);
  assert.match(html, /Map the surface/);
  assert.match(html, /Write the code/);
  assert.match(html, /2 subagents/);
  assert.match(html, /999k tok/);
  assert.match(html, /GPT-5.6/);
  assert.match(html, /\u23a4|⤴/);
});

test("task panel renders nothing without task details", () => {
  assert.equal(renderToStaticMarkup(React.createElement(TaskResultPanel, { details: undefined })), "");
  assert.equal(renderToStaticMarkup(React.createElement(TaskResultPanel, { details: { patch: "p" } })), "");
});

test("async-only task details render the job as one started row", () => {
  const html = renderToStaticMarkup(React.createElement(TaskResultPanel, {
    details: { async: { state: "running", jobId: "AsyncAudit", type: "task" } },
  }));
  assert.match(html, /1 subagent/);
  assert.match(html, /AsyncAudit/);
  assert.doesNotMatch(html, /0 subagents/);
});

test("irc:incoming custom messages title with the sender name", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: {
      role: "custom",
      customType: "irc:incoming",
      content: "<irc>\nIncoming IRC message from agent `AuditUiComponents`:\n\nPlease review the current tree.\nThanks.",
      display: true,
    },
  }));
  assert.match(html, /AuditUiComponents/);
  assert.doesNotMatch(html, /irc:incoming/);
  assert.match(html, /Please review the current tree/);
  assert.doesNotMatch(html, /Incoming IRC message from agent/);
});

test("advisor custom messages use the localized advisor label", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "custom", customType: "advisor", content: "Consider handling the edge case.", display: true },
  }));
  assert.match(html, /Advisor/);
  assert.match(html, /Consider handling the edge case/);
  assert.doesNotMatch(html, /customType/);
});

test("a session-transfer marker shows a readable title, not its raw type", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, {
    message: { role: "custom", customType: "session-transfer", content: "This session arrived from /a and now lives in /b.", display: true, details: { kind: "arrived", fromCwd: "/a", cwd: "/b" } },
  }));
  assert.match(html, /Session moved/);
  assert.match(html, /now lives in/);
  assert.doesNotMatch(html, /session-transfer/);
});


test("activity modes leave user prose and assistant thinking/text untouched", () => {
  const user = renderToStaticMarkup(React.createElement(MessageView, { activityDisplayMode: "hidden", message: { role: "user", content: "ordinary user prose" } }));
  assert.match(user, /ordinary user prose/);
  const assistant = renderToStaticMarkup(React.createElement(MessageView, { activityDisplayMode: "hidden", thinkingDefaultExpanded: true, message: { role: "assistant", content: [{ type: "thinking", thinking: "private reasoning" }, { type: "text", text: "ordinary assistant prose" }, { type: "toolCall", toolCallId: "call-hidden", toolName: "read", input: { path: "x" } }] } }));
  assert.match(assistant, /private reasoning/);
  assert.match(assistant, /ordinary assistant prose/);
  assert.doesNotMatch(assistant, /call-hidden/);
});

test("structured async task status is compact, expandable in full, and hidden without losing errors", () => {
  const result = { role: "toolResult", toolCallId: "task-1", toolName: "task", content: [{ type: "text", text: "full task output" }], details: { async: { state: "completed", jobId: "Audit" } } };
  assert.equal(getStructuredActivityStatus(result), "completed");
  const message = { role: "assistant", content: [{ type: "toolCall", toolCallId: "task-1", toolName: "task", input: { task: "Audit" } }] };
  const compact = renderToStaticMarkup(React.createElement(MessageView, { activityDisplayMode: "compact", message, toolResults: new Map([["task-1", result]]) }));
  assert.match(compact, /completed/);
  assert.doesNotMatch(compact, /full task output/);
  const full = renderToStaticMarkup(React.createElement(MessageView, { activityDisplayMode: "full", message, toolResults: new Map([["task-1", result]]) }));
  assert.match(full, /full task output/);
  const hidden = renderToStaticMarkup(React.createElement(MessageView, { activityDisplayMode: "hidden", message, toolResults: new Map([["task-1", result]]) }));
  assert.equal(hidden, "");
  const error = { ...result, isError: true, content: [{ type: "text", text: "actionable tool failure" }] };
  const visibleError = renderToStaticMarkup(React.createElement(MessageView, { activityDisplayMode: "hidden", message, toolResults: new Map([["task-1", error]]) }));
  assert.match(visibleError, /actionable tool failure/);
});

test("a failed edit names why it was refused next to the error chip", () => {
  const failed = (details) => ({ role: "toolResult", toolCallId: "edit-1", toolName: "edit", isError: true, content: [{ type: "text", text: "tag is stale" }], ...(details ? { details } : {}) });
  assert.equal(getEditRejectionReason(failed({ errorKind: "stale_tag" })), "stale tag");
  assert.equal(getEditRejectionReason(failed({ errorKind: "no_match" })), "no match");
  // An older engine records no reason: the chip stays a bare "error".
  assert.equal(getEditRejectionReason(failed()), null);
  assert.equal(getEditRejectionReason(failed({ errorKind: "" })), null);
  assert.equal(getEditRejectionReason({ ...failed({ errorKind: "stale_tag" }), isError: false }), null);
  assert.equal(getEditRejectionReason({ ...failed({ errorKind: "stale_tag" }), toolName: "bash" }), null);
  assert.equal(getEditRejectionReason(undefined), null);
  // The status itself is unchanged by the reason.
  assert.equal(getStructuredActivityStatus(failed({ errorKind: "stale_tag" })), "error");
  const message = { role: "assistant", content: [{ type: "toolCall", toolCallId: "edit-1", toolName: "edit", input: { path: "a.txt" } }] };
  const html = renderToStaticMarkup(React.createElement(MessageView, { activityDisplayMode: "compact", message, toolResults: new Map([["edit-1", failed({ errorKind: "stale_tag" })]]) }));
  assert.match(html, /error · stale tag/);
  const plain = renderToStaticMarkup(React.createElement(MessageView, { activityDisplayMode: "compact", message, toolResults: new Map([["edit-1", failed()]]) }));
  assert.doesNotMatch(plain, /error · /);
});

test("a restart the chat comes back from by itself is a quiet line; one that needs the person stays an alert", async () => {
  const { engineCrashRow } = await jiti.import("../lib/engine-crash.ts");
  const role = (notice) => {
    const message = engineCrashRow({ detail: null, disk: null, quota: false, code: null, signal: null, at: Date.UTC(2026, 11, 28, 19, 28), ...notice });
    return /data-testid="engine-crash-row" role="(\w+)"/.exec(renderToStaticMarkup(React.createElement(MessageView, { message })))?.[1];
  };
  assert.equal(role({ reason: "server_restarted", stop: "update", detail: "0.110.0", recovery: "automatic" }), "status");
  assert.equal(role({ reason: "server_restarted", stop: "crash", recovery: "gave_up" }), "alert");
  assert.equal(role({ reason: "server_restarted", stop: "machine", recovery: "manual" }), "alert");
  assert.equal(role({ reason: "out_of_memory", recovery: "automatic" }), "alert");
});
