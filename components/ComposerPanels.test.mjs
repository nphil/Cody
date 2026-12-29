import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { ComposerPanels } = await jiti.import("./ComposerPanels.tsx");

const noop = () => {};

test("renders nothing when there are no tasks or subagents", () => {
  assert.equal(renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: [],
    onSelectSubagent: noop,
  })), "");
});

test("attaches todo plan and subagent roster with live states", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [{ name: "Implementation", tasks: [{ content: "Wire panels", status: "in_progress" }] }],
    subagents: [
      { id: "s1", agent: "scout", status: "started", task: "Map the surface", index: 0 },
      { id: "s2", agent: "worker", status: "completed", task: "Write the code", index: 1 },
    ],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));

  assert.match(html, /Tasks/);
  assert.match(html, /Wire panels/);
  assert.match(html, /Subagents/);
  assert.match(html, /scout/);
  assert.match(html, /Map the surface/);
  assert.match(html, /worker/);
  assert.match(html, /aria-label="1 running · 2 total"/);
  assert.doesNotMatch(html, />1 running · 2 total</);
});

test("panels stack as full-width rows so every expansion state stays aligned", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [{ name: "Implementation", tasks: [{ content: "Wire panels", status: "in_progress" }] }],
    subagents: [{ id: "s1", agent: "scout", status: "started", task: "Map the surface", index: 0 }],
    onSelectSubagent: noop,
  }));

  // A stacked column, not the old fit-content wrap: mixed states (one panel
  // expanded, the other collapsed) previously left a chip floating mid-air
  // beside a tall card at a different width.
  assert.match(html, /^<div style="display:flex;flex-direction:column;gap:6px;margin-bottom:8px">/);
  const fullWidth = html.match(/width:100%(?:;|")/g) ?? [];
  assert.ok(fullWidth.length >= 2, `both panels fill their row (saw ${fullWidth.length} width:100%)`);
  assert.doesNotMatch(html, /width:fit-content/);
});

test("panels start collapsed with live summary in their headers", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [{ name: "Implementation", tasks: [{ content: "Wire panels", status: "in_progress" }] }],
    subagents: [{ id: "s1", agent: "scout", status: "started", task: "Map the surface", index: 0 }],
    onSelectSubagent: noop,
  }));
  // Headers (with live counts) are visible...
  assert.match(html, /Tasks/);
  assert.match(html, /0\/1 complete/);
  assert.match(html, /Subagents/);
  assert.match(html, /aria-label="1 running · 1 total"/);
  assert.doesNotMatch(html, />1 running · 1 total</);
  // ...but both panels start collapsed: toggle headers only, no content.
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /Wire panels/);
  assert.doesNotMatch(html, /Map the surface/);
});

test("plan-keeper subtasks nest under their parent with an n/m count, ready to ellipsize", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [{
      name: "Implementation",
      tasks: [
        { content: "Map the surface", status: "completed" },
        { content: "Wire panels", status: "in_progress" },
      ],
    }],
    planOverlay: {
      subtasks: {
        "Wire panels": [
          { content: "Add subtask type", status: "completed" },
          { content: "Render nested rows", status: "pending" },
          { content: "Style the connector", status: "pending" },
        ],
      },
      autoCompleted: [],
      updatedAt: 1,
    },
    subagents: [],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  assert.match(html, /1\/3/, "parent shows the n/m subtask count");
  const subtaskRows = [...html.matchAll(/data-testid="todo-subtask"/g)];
  assert.equal(subtaskRows.length, 3, "all three subtasks render as their own rows");
  assert.match(html, /Add subtask type/);
  assert.match(html, /Render nested rows/);
  assert.match(html, /Style the connector/);
  // Nested, not appended as more top-level rows: the subtask block sits
  // between the parent's own row and the connector, indented under it.
  assert.match(html, /border-l border-border/, "a thin connector marks the nesting");
  // The completed task ("Map the surface") has no subtasks of its own and
  // must not carry a stray n/m count.
  const mapIdx = html.indexOf("Map the surface");
  const wireIdx = html.indexOf("Wire panels");
  assert.ok(!html.slice(mapIdx, wireIdx).includes("1/3"));
  // Ellipsis-ready at any width, including a 390px composer: the text span
  // itself carries both the truncation classes and min-w-0, so a long
  // subtask string clips instead of stretching the card.
  const addIdx = html.indexOf(">Add subtask type<");
  const spanStart = html.lastIndexOf("<span", addIdx);
  const spanTag = html.slice(spanStart, html.indexOf(">", spanStart) + 1);
  assert.match(spanTag, /min-w-0/);
  assert.match(spanTag, /truncate/);
  assert.doesNotMatch(html, /planKeeper\./, "no raw translation keys leak into markup");
});

test("plan-keeper auto-mark shows only for autoCompleted task contents", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [{
      name: "Implementation",
      tasks: [
        { content: "Map the surface", status: "completed" },
        { content: "Wire panels", status: "in_progress" },
      ],
    }],
    planOverlay: { subtasks: {}, autoCompleted: ["Map the surface"], updatedAt: 1 },
    subagents: [],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  const marks = [...html.matchAll(/data-testid="todo-auto-mark"/g)];
  assert.equal(marks.length, 1, "exactly one auto-mark, not one per task");
  const mapIdx = html.indexOf("Map the surface");
  const wireIdx = html.indexOf("Wire panels");
  const markIdx = html.indexOf('data-testid="todo-auto-mark"');
  assert.ok(mapIdx < markIdx && markIdx < wireIdx, "the mark sits with the auto-completed task, not the other one");
  // Quiet marker, never a colored badge: the icon colors from --text-dim
  // specifically, bounded to the marker's own markup (not the rest of the
  // page) so this actually fails if a future edit swaps in an accent color.
  const markStart = html.indexOf('data-testid="todo-auto-mark"');
  const markMarkup = html.slice(markStart, html.indexOf("</span>", markStart));
  assert.match(markMarkup, /stroke="var\(--text-dim\)"/, "wand icon colors from --text-dim: " + markMarkup);
  assert.doesNotMatch(markMarkup, /var\(--(accent|status-[a-z]+)\)/, "never a colored badge: " + markMarkup);
});

test("plan-keeper overlay adds no click handlers and disappears cleanly when absent", () => {
  const phases = [{ name: "Implementation", tasks: [{ content: "Wire panels", status: "in_progress" }] }];
  const withOverlay = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: phases,
    planOverlay: {
      subtasks: { "Wire panels": [{ content: "Add subtask type", status: "pending" }] },
      autoCompleted: ["Wire panels"],
      updatedAt: 1,
    },
    subagents: [],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  // SSR never serializes React event handlers as attributes; this also
  // guards against a literal inline handler ever being added to a row.
  assert.doesNotMatch(withOverlay, /onclick=/i);
  const withoutOverlay = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: phases,
    subagents: [],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  assert.doesNotMatch(withoutOverlay, /data-testid="todo-subtask"/);
  assert.doesNotMatch(withoutOverlay, /data-testid="todo-auto-mark"/);
  assert.match(withoutOverlay, /Wire panels/, "the plan itself is unaffected when no keeper overlay exists");
});

test("plan-keeper overlay with a malformed subtasks map never crashes the render", () => {
  const phases = [{ name: "Implementation", tasks: [{ content: "Wire panels", status: "in_progress" }] }];
  // A server bug or a future refactor could hand this component an overlay
  // whose `subtasks` is missing or explicitly null instead of `{}` — the
  // component must degrade to "no subtasks" instead of throwing mid-render,
  // which would take down the whole composer, not just one row.
  for (const planOverlay of [
    { autoCompleted: ["Wire panels"], updatedAt: 1 },
    { subtasks: null, autoCompleted: ["Wire panels"], updatedAt: 1 },
    { subtasks: undefined, autoCompleted: ["Wire panels"], updatedAt: 1 },
  ]) {
    const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
      todoPhases: phases,
      planOverlay,
      subagents: [],
      onSelectSubagent: noop,
      defaultExpanded: true,
    }));
    assert.match(html, /Wire panels/);
    assert.doesNotMatch(html, /data-testid="todo-subtask"/);
    // autoCompleted is independent of subtasks and still renders correctly.
    assert.match(html, /data-testid="todo-auto-mark"/);
  }
});

test("live chips show current tool, telemetry, and async marker", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: [{
      id: "s1",
      agent: "scout",
      status: "started",
      task: "Map the surface",
      index: 0,
      detached: true,
      progress: {
        currentTool: "read",
        lastIntent: "Inspect foo.ts",
        tokens: 2200,
        cost: 0.0041,
        contextTokens: 8000,
        contextWindow: 32000,
        resolvedModel: "provider/gpt-x:high",
        thinkingLevel: "high",
      },
    }],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));

  assert.match(html, /Map the surface/);
  assert.match(html, /read: Inspect foo\.ts/);
  assert.match(html, /data-subagent-metric="2\.2k tok"/);
  assert.match(html, /data-subagent-metric="8k\/32k ctx"/);
  assert.match(html, /aria-label="gpt-x · High"/);
  assert.doesNotMatch(html, />2\.2k tok</);
  assert.doesNotMatch(html, />8k\/32k ctx</);
  assert.match(html, /⤴/);
});

test("retrying chips surface retry state instead of the activity line", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: [{
      id: "s1",
      agent: "worker",
      status: "started",
      task: "Write the code",
      index: 0,
      progress: { retryState: { attempt: 2, maxAttempts: 5, delayMs: 1000, errorMessage: "429", startedAtMs: 1 } },
    }],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  assert.match(html, /data-subagent-metric="retrying 2\/5"/);
  assert.doesNotMatch(html, />retrying 2\/5</);
});

test("a chip prefers the running call's own intent over the last intent seen (omp 18.4)", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: [{
      id: "s1",
      agent: "scout",
      status: "started",
      task: "Map the surface",
      index: 0,
      progress: { currentTool: "grep", lastIntent: "Inspect foo.ts", currentToolIntent: "Find leftovers" },
    }],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  assert.match(html, /grep: Find leftovers/);
  assert.doesNotMatch(html, /Inspect foo\.ts/);
});

test("history chips render terminal telemetry without pulsing state", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: [{
      id: "s1",
      agent: "scout",
      status: "completed",
      task: "Map the surface",
      index: 0,
      source: "history",
      progress: { status: "completed", tokens: 999000, cost: 1.23, durationMs: 360000, resolvedModel: "provider/gpt-5.6:medium" },
    }],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  assert.match(html, /Map the surface/);
  assert.match(html, /data-subagent-metric="999k tok"/);
  assert.match(html, /data-subagent-metric="6m"/);
  assert.match(html, /GPT-5.6/);
  // History chips must not show the pulsing live dot.
  assert.doesNotMatch(html, /live-pulse/);
});

test("chips show agent source, nested count, and async marker", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: [{
      id: "s1",
      agent: "scout",
      status: "started",
      task: "Map the surface",
      index: 0,
      agentSource: "user",
      detached: true,
      progress: {
        lastIntent: "Inspect foo.ts",
        inflightTaskDetails: { progress: [{ id: "g1", agent: "task" }, { id: "g2", agent: "task" }] },
      },
    }],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  assert.match(html, /Inspect foo\.ts/);
  assert.match(html, /data-subagent-metric="user"/);
  assert.match(html, /data-subagent-metric="2 nested"/);
  assert.match(html, /⤴/);
});

test("history chips mark detached async spawns", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: [{
      id: "s1",
      agent: "scout",
      status: "started",
      task: "Async audit",
      index: 0,
      source: "history",
      detached: true,
    }],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  assert.match(html, /⤴/);
});


test("zero context tokens never print a null gauge", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: [{
      id: "s1",
      agent: "scout",
      status: "started",
      task: "Map the surface",
      index: 0,
      progress: { currentTool: "read", contextTokens: 0, contextWindow: 32000 },
    }],
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  assert.doesNotMatch(html, /null/);
  assert.match(html, /read/);
});

const roster = (statuses) => statuses.map((status, index) => ({
  id: `s${index + 1}`,
  agent: `agent${index + 1}`,
  status,
  task: `Task ${index + 1}`,
  index,
}));

test("large rosters truncate to seven chips, actives first, behind Show all", () => {
  // 12 mixed agents: actives at positions 2, 5, 8, 11 (s3, s6, s9, s12).
  const subagents = roster([
    "completed", "failed", "started", "completed", "aborted", "started",
    "completed", "completed", "started", "failed", "completed", "started",
  ]);
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents,
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));

  // Header summary reflects the full roster, not the visible chips.
  assert.match(html, /aria-label="4 running · 12 total"/);
  // All four actives are visible and precede every terminal chip.
  for (const active of ["agent3", "agent6", "agent9", "agent12"]) assert.match(html, new RegExp(active));
  // The three remaining slots go to the most recent terminals (s8, s10, s11).
  for (const recent of ["agent8", "agent10", "agent11"]) assert.match(html, new RegExp(recent));
  for (const hidden of ["agent1", "agent2", "agent4", "agent5", "agent7"]) {
    assert.doesNotMatch(html, new RegExp(`${hidden}\\b`));
  }
  assert.ok(html.indexOf("agent12") < html.indexOf("agent8"), "actives render before terminals");
  assert.match(html, /Show all \(12\)/);
  assert.doesNotMatch(html, /Show fewer/);
});

test("rosters at or under the cap render every chip without a toggle", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: roster(["completed", "started", "failed", "started", "completed", "aborted", "started"]),
    onSelectSubagent: noop,
    defaultExpanded: true,
  }));
  for (let index = 1; index <= 7; index += 1) assert.match(html, new RegExp(`agent${index}\\b`));
  assert.doesNotMatch(html, /Show all/);
  // Actives (s2, s4, s7) still sort ahead of terminals.
  assert.ok(html.indexOf("agent7") < html.indexOf("agent1"), "actives render before terminals");
});

test("selectVisibleSubagents orders stably and caps all-terminal rosters", async () => {
  const { selectVisibleSubagents } = await jiti.import("./ComposerPanels.tsx");
  const mixed = roster([
    "completed", "failed", "started", "completed", "aborted", "started",
    "completed", "completed", "started", "failed", "completed", "started",
  ]);
  // Expanded: full roster, actives first, both groups newest-first.
  assert.deepEqual(
    selectVisibleSubagents(mixed, true).map((subagent) => subagent.id),
    ["s12", "s9", "s6", "s3", "s11", "s10", "s8", "s7", "s5", "s4", "s2", "s1"],
  );
  // Collapsed: actives claim slots, most recent terminals fill the rest.
  assert.deepEqual(
    selectVisibleSubagents(mixed, false).map((subagent) => subagent.id),
    ["s12", "s9", "s6", "s3", "s11", "s10", "s8"],
  );
  // All-terminal rosters keep the same seven-chip cap: the most recent seven.
  const settled = roster(Array.from({ length: 10 }, () => "completed"));
  assert.deepEqual(
    selectVisibleSubagents(settled, false).map((subagent) => subagent.id),
    ["s10", "s9", "s8", "s7", "s6", "s5", "s4"],
  );
  // More actives than slots: the seven most recent actives win.
  const busy = roster(Array.from({ length: 9 }, () => "started"));
  assert.deepEqual(
    selectVisibleSubagents(busy, false).map((subagent) => subagent.id),
    ["s9", "s8", "s7", "s6", "s5", "s4", "s3"],
  );
});


function goalView(status, goalOverrides = {}, stateOverrides = {}) {
  const goal = { id: "g1", objective: "Ship the export feature", status, tokensUsed: 12_400, timeUsedSeconds: 307, createdAt: 1, updatedAt: 2, ...goalOverrides };
  const enabled = status === "active" || status === "budget-limited";
  return { state: { enabled, mode: status === "complete" ? "exiting" : "active", goal, ...stateOverrides }, receivedAt: Date.now(), ageMs: 0 };
}

function renderGoal(props) {
  return renderToStaticMarkup(React.createElement(ComposerPanels, { todoPhases: [], subagents: [], onSelectSubagent: noop, ...props }));
}

test("a goal alone is enough to show the panel row", () => {
  const html = renderGoal({ goal: goalView("active") });
  assert.match(html, /aria-label="Goal"/);
  assert.match(html, /Ship the export feature/);
});

test("an active goal starts collapsed with its status, objective and spend in the header", () => {
  const html = renderGoal({ goal: goalView("active", { tokenBudget: 200_000 }) });
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /Active/);
  assert.match(html, /12k tokens/);
  assert.match(html, /5m 07s/);
  assert.doesNotMatch(html, /data-goal-action/, "no buttons until it is opened");
});

test("a paused goal opens itself and offers Resume and Drop, never Pause", () => {
  const html = renderGoal({ goal: goalView("paused", {}, { enabled: false }), onGoalOp: noop });
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /data-goal-action="resume"/);
  assert.match(html, /data-goal-action="drop"/);
  assert.doesNotMatch(html, /data-goal-action="pause"/);
  assert.match(html, /the agent leaves the goal alone until you resume it/);
});

test("a goal that used up its budget can only be dropped, and says how far over it went", () => {
  const html = renderGoal({ goal: goalView("budget-limited", { tokenBudget: 10_000, tokensUsed: 12_400 }), onGoalOp: noop });
  assert.match(html, /data-goal-action="drop"/);
  assert.doesNotMatch(html, /data-goal-action="(pause|resume)"/);
  assert.match(html, /Budget reached/);
  assert.match(html, /12,400 of 10,000/);
  assert.match(html, /role="progressbar"[^>]*aria-valuenow="100"/, "the bar stops at full");
  assert.match(html, /The token budget is used up/);
});

test("a finished goal stays on screen as complete, with only a way to dismiss it", () => {
  const html = renderGoal({ goal: goalView("complete", { tokenBudget: 50_000 }), onGoalOp: noop, onGoalDismiss: noop });
  assert.match(html, /Complete/);
  assert.match(html, /data-goal-action="dismiss"/);
  assert.doesNotMatch(html, /data-goal-action="(pause|resume|drop)"/);
  assert.doesNotMatch(html, /data-goal-auto-continue/, "nothing left to keep working on");
  assert.match(html, /The agent says this goal is done/);
});

test("Keep working automatically shows its state and what it means", () => {
  const off = renderGoal({ goal: goalView("paused", {}, { enabled: false }), goalAutoContinue: { enabled: false, pending: false, onChange: noop } });
  assert.match(off, /role="switch"[^>]*aria-checked="false"/);
  assert.match(off, /Keep working automatically/);
  assert.match(off, /the agent works on the goal when you send a message/);
  const on = renderGoal({ goal: goalView("paused", {}, { enabled: false }), goalAutoContinue: { enabled: true, pending: false, onChange: noop } });
  assert.match(on, /aria-checked="true"/);
  assert.match(on, /carries on by itself/);
  const absent = renderGoal({ goal: goalView("paused", {}, { enabled: false }), goalAutoContinue: null });
  assert.doesNotMatch(absent, /role="switch"/, "no switch when the setting cannot be read");
});

test("an engine without goal mode leaves a note that can be dismissed, not controls it cannot honour", () => {
  const html = renderGoal({ fallbackGoal: { objective: "Ship the export feature", startedAt: Date.now() - 65_000 }, onGoalOp: noop, onGoalDismiss: noop, engineName: "pi" });
  assert.match(html, /Ship the export feature/);
  assert.match(html, /1m 05s/);
  assert.match(html, /aria-expanded="false"/);
  // The engine's own goal wins when both exist.
  const both = renderGoal({ goal: goalView("paused", {}, { enabled: false }), fallbackGoal: { objective: "an old note", startedAt: 0 } });
  assert.doesNotMatch(both, /an old note/);
});

const tierPanel = (subagents, extra = {}) => renderToStaticMarkup(React.createElement(ComposerPanels, {
  todoPhases: [], subagents, onSelectSubagent: noop, defaultExpanded: true, ...extra,
}));

test("an expensive helper's chip carries the reason the parent gave, on one calm line", () => {
  const html = tierPanel([{
    id: "h1", agent: "heavy-task", status: "started", index: 0, task: "Find the leak",
    assignment: "# Context\nSomething leaks.\n\nWhy heavy-task: task could not find the root cause twice.\n",
  }]);
  assert.match(html, /data-helper-tier="given"/);
  assert.match(html, /Why this tier: task could not find the root cause twice\./);
  assert.doesNotMatch(html, /no reason given/);
});

test("an expensive helper with an assignment that states no reason shows a muted warning", () => {
  const html = tierPanel([{
    id: "h1", agent: "deep-task", status: "started", index: 0, task: "Rewrite parser", assignment: "Rewrite the parser.",
  }]);
  assert.match(html, /data-helper-tier="missing"/);
  assert.match(html, /Why this tier: no reason given/);
  assert.match(html, /var\(--status-warning\)/);
});

test("a chip says nothing about the tier before the assignment text has arrived, and for cheap helpers", () => {
  const html = tierPanel([
    { id: "h1", agent: "heavy-task", status: "started", index: 0 },
    { id: "t1", agent: "task", status: "started", index: 1, assignment: "Do a small thing", progress: { modelRole: "task" } },
  ]);
  assert.doesNotMatch(html, /data-helper-tier/);
});

test("any agent running on the default or slow role gets the tier line", () => {
  const html = tierPanel([{
    id: "r1", agent: "reviewer", status: "started", index: 0, task: "Review", assignment: "Review it.", progress: { modelRole: "slow" },
  }]);
  assert.match(html, /data-helper-tier="missing"/);
});

test("the panel header totals cost per helper kind, dearest first, on one ellipsised line", () => {
  const html = tierPanel([
    { id: "a", agent: "task", status: "completed", index: 0, progress: { cost: 0.7 } },
    { id: "b", agent: "task", status: "started", index: 1, progress: { cost: 0.5 } },
    { id: "c", agent: "heavy-task", status: "started", index: 2, progress: { cost: 8.4 } },
    { id: "d", agent: "scout", status: "started", index: 3 },
  ], { defaultExpanded: false });
  assert.match(html, /data-subagent-tier-totals/);
  assert.match(html, /aria-label="Cost this run by helper kind: heavy-task \$8\.40 · task \$1\.20"/);
  assert.match(html, /whitespace-nowrap/);
  assert.doesNotMatch(html, /scout \$/);
});

test("no cost yet means no totals in the header", () => {
  assert.doesNotMatch(tierPanel([{ id: "a", agent: "task", status: "started", index: 0 }]), /data-subagent-tier-totals/);
});

test("a helper whose worker job runs far longer than usual says so in its chip, and the collapsed header counts it", () => {
  const minute = 60_000;
  const now = Date.now();
  const late = (over) => ({ id: "j-1", agent: "RescueRead", what: "Rescue test", startedAt: now - 70 * minute, quietSince: now - 40 * minute, usualMs: 10 * minute, ...over });
  const render = (lateJobs, defaultExpanded = true) => renderToStaticMarkup(React.createElement(ComposerPanels, {
    todoPhases: [],
    subagents: [{ id: "RescueRead", agent: "task", status: "started", task: "Rescue test", index: 0, source: "live" }, { id: "Other", agent: "task", status: "started", task: "Other work", index: 1, source: "live" }],
    lateJobs,
    onSelectSubagent: noop,
    defaultExpanded,
  }));
  const html = render([late(), late({ id: "j-2", agent: null, what: "The chat's own" })]);
  assert.equal(html.match(/data-late-job/g).length, 1, "beside its helper only");
  assert.match(html, /Rescue test · 1h 10m · usually 10m · no output for 40m/);
  assert.match(render([late({ usualMs: null, quietSince: now - minute })]), /Rescue test · 1h 10m</, "only what is known and worth saying");
  assert.match(render([late()], false), /Worker jobs that run far longer than usual: 1/);
  assert.doesNotMatch(render([]), /data-late-job|far longer/);
});
