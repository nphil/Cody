import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { toolCommandCall, toolCommandRecords } = await jiti.import("./tool-command.ts");

// Shapes captured from a real omp 19.1.0 run (Cody's host tools and an MCP server mounted as tool commands):
// the bash call is `{ command, i }`, and the result's details name the command the shell ran.
const OPEN_URL = { command: `open_url -j '{"url":"http://127.0.0.1:3000","title":"Proof"}'`, i: "Calling open_url" };
const OPEN_URL_DETAILS = {
  wallTimeNoticeEmitted: false,
  timeoutSeconds: 300,
  wallTimeMs: 12.4,
  toolCommands: [{ tool: "open_url", mode: "execute", exitCode: 0, args: { url: "http://127.0.0.1:3000", title: "Proof" }, tier: "exec" }],
};

test("a tool command shows as its tool once the engine's record says so", () => {
  const call = toolCommandCall("bash", OPEN_URL, OPEN_URL_DETAILS);
  assert.equal(call?.tool, "open_url");
  assert.deepEqual(call?.args, { url: "http://127.0.0.1:3000", title: "Proof" });
  assert.equal(call?.rest, `-j '{"url":"http://127.0.0.1:3000","title":"Proof"}'`);
  const help = toolCommandCall("bash", { command: "open_url --help" }, { toolCommands: [{ tool: "open_url", mode: "help", exitCode: 0 }] });
  assert.equal(help?.tool, "open_url");
  assert.equal(help?.rest, "--help");
});

test("without a record only an MCP tool's own name proves a tool command", () => {
  // A running call and a reloaded history carry no record.
  assert.equal(toolCommandCall("bash", OPEN_URL), null, "open_url could be any program on the PATH");
  assert.equal(toolCommandCall("bash", OPEN_URL, {}), null);
  const mcp = toolCommandCall("bash", { command: `mcp__mini_echo -j '{"text":"hello"}'` });
  assert.equal(mcp?.tool, "mcp__mini_echo");
  assert.deepEqual(mcp?.args, { text: "hello" });
  assert.equal(toolCommandCall("bash", { command: "mcp__mini_ping" })?.rest, "");
  assert.equal(toolCommandCall("bash", { command: "mcp__mini_echo --json='{\"a\":1}'" })?.args?.a, 1);
  assert.equal(toolCommandCall("bash", { command: "mcp__mini_echo @args.json" })?.args, null);
});

test("only a bash call whose line is ONE simple command can be a tool command", () => {
  for (const command of [
    "mcp__mini_echo -j '{}'; echo done",
    "mcp__mini_echo -j '{}' && ls",
    "mcp__mini_echo | cat",
    "mcp__mini_echo > out.txt",
    "mcp__mini_echo $(whoami)",
    "mcp__mini_echo \"$HOME\"",
    "mcp__mini_echo `whoami`",
    "mcp__mini_echo -j '{}",
    "mcp__mini_echo\nls",
    "mcp__mini_echo # a comment",
    "echo mcp__mini_echo",
    "FOO=1 mcp__mini_echo",
    "",
    "   ",
  ]) {
    assert.equal(toolCommandCall("bash", { command }), null, JSON.stringify(command));
    assert.equal(toolCommandCall("bash", { command }, { toolCommands: [{ tool: "mcp__mini_echo" }] }), null, `with a record: ${JSON.stringify(command)}`);
  }
  assert.equal(toolCommandCall("write", { command: "mcp__mini_echo" }), null);
  assert.equal(toolCommandCall("bash", undefined), null);
  assert.equal(toolCommandCall("bash", { command: 7 }), null);
});

test("quotes and escapes are read as the shell reads them", () => {
  const call = toolCommandCall("bash", { command: `mcp__mini_echo -j "{\\"text\\":\\"a b\\"}"` });
  assert.deepEqual(call?.args, { text: "a b" });
  assert.deepEqual(toolCommandCall("bash", { command: `mcp__mini_echo -j '{"text":"it is #1; ok & $HOME"}'` })?.args, { text: "it is #1; ok & $HOME" });
  assert.equal(toolCommandCall("bash", { command: `mcp__mini_echo a#b` })?.tool, "mcp__mini_echo");
  assert.equal(toolCommandCall("bash", { command: `  mcp__mini_echo   -j   '{"x":1}'  ` })?.rest, `-j   '{"x":1}'`);
});

test("the record must be the only one and name the command's own first word", () => {
  const input = { command: "open_url -j '{}'" };
  assert.equal(toolCommandCall("bash", input, { toolCommands: [{ tool: "notify" }] }), null);
  assert.equal(toolCommandCall("bash", input, { toolCommands: [{ tool: "open_url" }, { tool: "notify" }] }), null);
  assert.equal(toolCommandCall("bash", input, { toolCommands: [] }), null);
  assert.equal(toolCommandCall("bash", input, { toolCommands: [{ tool: "open_url", args: { url: "x" } }] })?.args?.url, "x");
});

test("records are bounded and only well-formed ones count", () => {
  assert.deepEqual(toolCommandRecords(undefined), []);
  assert.deepEqual(toolCommandRecords({ toolCommands: "open_url" }), []);
  const records = toolCommandRecords({
    toolCommands: [
      { tool: "open_url", mode: "execute", exitCode: 0, args: { url: "x" }, tier: "exec", inner: { huge: "x".repeat(10) } },
      { tool: "" },
      { tool: "x".repeat(129) },
      { tool: 7 },
      "open_url",
      { tool: "notify", mode: "a-very-long-mode-name", exitCode: "1" },
    ],
  });
  assert.deepEqual(records, [
    { tool: "open_url", mode: "execute", exitCode: 0, args: { url: "x" } },
    { tool: "notify", mode: null, exitCode: null },
  ]);
  assert.equal(toolCommandRecords({ toolCommands: Array.from({ length: 50 }, () => ({ tool: "open_url" })) }).length, 8);
});

// Shapes captured from a real omp 19.8.2 run with a 15-tool MCP server named bigsrv (more than `mcp.namespaceThreshold`, 12):
// omp folds it into ONE command, `mcp-bigsrv`. Running a tool there records the registry name `mcp__bigsrv_<tool>`, not the
// command's own first word; a help or usage answer of the folded command itself records `mcp-bigsrv` (mode `help`).
const folded = (command, record) => toolCommandCall("bash", { command }, { toolCommands: [record] });

test("omp 19.8: a tool run through a folded `mcp-<server>` command shows as its registry tool, once the engine's record says so", () => {
  const grouped = folded("mcp-bigsrv cloud list", { tool: "mcp__bigsrv_cloud_list", mode: "execute", exitCode: 0, args: {}, tier: "write" });
  assert.equal(grouped?.tool, "mcp__bigsrv_cloud_list");
  assert.deepEqual(grouped?.args, {});
  assert.equal(grouped?.rest, "", "the group and command are the tool's name, not its arguments");
  const withFlag = folded("mcp-bigsrv status --text hi", { tool: "mcp__bigsrv_status", mode: "execute", exitCode: 0, args: { text: "hi" } });
  assert.equal(withFlag?.tool, "mcp__bigsrv_status");
  assert.equal(withFlag?.rest, "--text hi", "a command outside any group");
  assert.deepEqual(withFlag?.args, { text: "hi" });
  // a reloaded history keeps {tool, mode, exitCode} only: the arguments come from the command line
  const reloaded = folded(`mcp-bigsrv auth get_user -j '{"text":"x"}'`, { tool: "mcp__bigsrv_auth_get_user", mode: "execute", exitCode: 0 });
  assert.equal(reloaded?.tool, "mcp__bigsrv_auth_get_user");
  assert.deepEqual(reloaded?.args, { text: "x" });
  assert.equal(reloaded?.rest, `-j '{"text":"x"}'`);
  // the three spellings of one tool: grouped, the server's own tool name, dashes for underscores
  for (const command of ["mcp-bigsrv auth_get_user --help", "mcp-bigsrv auth get-user --help", "mcp-bigsrv auth get_user --help"]) {
    const help = folded(command, { tool: "mcp__bigsrv_auth_get_user", mode: "help", exitCode: 0 });
    assert.equal(help?.tool, "mcp__bigsrv_auth_get_user", command);
    assert.equal(help?.rest, "--help", command);
  }
  // a path word that is quoted is not read as the tool's name: the whole line after the command stays
  assert.equal(folded(`mcp-bigsrv 'cloud' list`, { tool: "mcp__bigsrv_cloud_list", mode: "execute", exitCode: 0 })?.rest, `'cloud' list`);
  // an argument that is not a path word is never dropped
  assert.equal(folded("mcp-bigsrv cloud get id1", { tool: "mcp__bigsrv_cloud_get", mode: "execute", exitCode: 0 })?.rest, "id1");
});

test("omp 19.8: the folded command's own help and usage answers keep the command as the tool; the record must belong to that server", () => {
  for (const [command, exitCode] of [["mcp-bigsrv --help", 0], ["mcp-bigsrv auth --help", 0], ["mcp-bigsrv nosuch", 2], ["mcp-bigsrv auth", 2]]) {
    const call = folded(command, { tool: "mcp-bigsrv", mode: "help", exitCode });
    assert.equal(call?.tool, "mcp-bigsrv", command);
    assert.equal(call?.rest, command.slice("mcp-bigsrv".length).trim(), command);
  }
  const record = { tool: "mcp__bigsrv_cloud_list", mode: "execute", exitCode: 0 };
  assert.equal(folded("mcp-other cloud list", record), null, "another server's tool");
  assert.equal(folded("mcp-bigsrv cloud list", { tool: "mcp__other_cloud_list" }), null);
  assert.equal(folded("mcp-bigsrv cloud list", { tool: "open_url" }), null, "not an MCP tool");
  assert.equal(folded("mcp-Big cloud list", record), null, "a server name is lowercase");
  assert.equal(toolCommandCall("bash", { command: "mcp-bigsrv cloud list" }, { toolCommands: [record, record] }), null, "two commands ran");
  assert.equal(toolCommandCall("bash", { command: "mcp-bigsrv cloud list; ls" }, { toolCommands: [record] }), null, "more than one command");
});

test("omp 19.8: without a record `mcp-<server>` proves nothing; a running call shows as plain bash", () => {
  // `mcp-` is a prefix other programs share (mcp-proxy, mcp-inspector); only the engine's record vouches for the command
  assert.equal(toolCommandCall("bash", { command: "mcp-bigsrv cloud list" }), null);
  assert.equal(toolCommandCall("bash", { command: "mcp-bigsrv cloud list" }, {}), null);
  assert.equal(toolCommandCall("bash", { command: "mcp-bigsrv --help" }, { toolCommands: [] }), null);
});
