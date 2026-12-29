import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/**
 * run_on_worker through the REAL route, the scheduler, a real command (here: no machine is switched on as a worker) and
 * back: what the agent, its parent and the chat's page hear while a helper's job hangs. Only the live chat is a
 * stand-in, and a second counts as ten minutes.
 */
const root = mkdtempSync(join(tmpdir(), "cody-workers-route-"));
after(() => rmSync(root, { recursive: true, force: true }));
const project = join(root, "project");
const scratchDir = join(root, "scratch", "abcdef012345");
for (const dir of [project, scratchDir]) mkdirSync(dir, { recursive: true });
writeFileSync(join(project, "package.json"), "{}");
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: join(root, "agent"), CODY_ACCOUNTS_DIR: join(root, "accounts"), CODY_SCRATCH_ROOT: join(root, "scratch"),
  CODY_INTERNAL_DISPLAY_SECRET: randomBytes(32).toString("base64url"), CODY_INTERNAL_DISPLAY_ORIGIN: "http://127.0.0.1:30178", CODY_OMP_BIN: join(root, "no-such-omp"),
});

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { POST } = await jiti.import("../../app/api/internal/workers/route.ts");
const { workersEnv } = await jiti.import("./access.ts");

const SESSION = "chat-one";
const chat = { sessionId: SESSION, cwd: project, scratchDir, frames: [], sent: [], isAlive: () => true, isRunning: () => true, announce: (frame) => chat.frames.push(frame), send: async (command) => void chat.sent.push(command) };
(globalThis.__ompSessions ??= new Map()).set(SESSION, chat);

function call(body) {
  const env = workersEnv(scratchDir);
  return POST(new Request("http://cody.test/api/internal/workers", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.CODY_WORKERS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: env.CODY_WORKERS_SESSION, tool: "run_on_worker", ...body }),
  }));
}
const linesOf = async (response) => (await response.text()).trim().split("\n").map((line) => JSON.parse(line));

test("a helper's job that hangs: the helper is asked, its parent from the second time on, the page shows it, and the job ends as if nothing had been", { timeout: 60_000 }, async () => {
  const { now } = Date;
  const { setInterval: every } = globalThis;
  const from = now();
  Date.now = () => from + (now() - from) * 600;
  globalThis.setInterval = (run, ms, ...args) => every(run, Math.min(ms, 50), ...args);
  let lines;
  try {
    const response = await call({ agent: "RescueRead", arguments: { command: "echo case 1 of 7; sleep 5; echo done", i: "Rescue test" } });
    assert.equal(response.status, 200);
    lines = await linesOf(response);
  } finally {
    Date.now = now;
    globalThis.setInterval = every;
  }
  const of = (type) => lines.filter((line) => line.type === type);
  const result = lines.at(-1);
  assert.equal(result.type, "result");
  assert.ok(result.text.startsWith("Exit code 0:"), result.text);
  const [log] = of("log");
  assert.equal(readFileSync(log.path, "utf8"), "case 1 of 7\ndone\n");
  assert.ok(lines.indexOf(log) < lines.indexOf(of("question")[0]), "the log's place is told before anything can go wrong");
  const questions = of("question");
  assert.ok(questions.length >= 2, "asked again when it had run twice as long");
  assert.match(questions[0].text, /on this server\. Is it stuck\? Its last output came .+ ago: "case 1 of 7"\./);

  assert.equal(chat.sent.length, questions.length - 1, "its parent hears of it from the second time on");
  assert.ok(chat.sent[0].message.includes("Your helper `RescueRead`") && chat.sent[0].message.includes(questions[1].text));
  const late = chat.frames.filter((frame) => frame.type === "cody_late_jobs");
  assert.deepEqual(late[0].jobs.map(({ agent, what }) => ({ agent, what })), [{ agent: "RescueRead", what: "Rescue test" }]);
  assert.deepEqual(late.at(-1).jobs, [], "gone from the page when it ended");
});

test("a name that is none is not passed on", async () => {
  chat.sent.length = 0;
  const lines = await linesOf(await call({ agent: "x`; rm -rf /", arguments: { command: "echo hi" } }));
  assert.equal(lines.at(-1).isError, false);
  assert.equal(chat.sent.length, 0);
});
