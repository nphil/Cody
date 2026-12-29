import { programName, wholeJob } from "./commands";

/**
 * A job's short plain name for the workers page: the agent's own intent for the
 * call when it gave one, else what the command is. Never the command line
 * itself and never a path.
 */

export const MAX_WHAT_CHARS = 40;

/** Looks like a path: starts like one, has two slashes in one word, or a slash and a file extension. */
const PATH_LIKE = /(?:^|\s)(?:\/|~\/|\.\.?\/)\S|\S*\/\S*\/|\S\/\S*\.\w+(?:\s|$)/;

const SAYS_NOTHING = new Set([
  "for", "while", "until", "if", "then", "else", "do", "done", "fi", "case", "esac", "set", "cd", "export", "source", ".", "eval", "exec", "test", "[", "true",
  "echo", "printf", "sleep", "mkdir", "rm", "cp", "mv", "ls", "pwd", "cat", "trap", "ulimit", "umask", "unset", "wait", "exit",
]);

function plainIntent(intent: string | undefined): string {
  if (!intent) return "";
  const text = intent.replace(/\p{C}+/gu, " ").replace(/\s+/g, " ").trim().replace(/\.+$/, "");
  if (!text || PATH_LIKE.test(text)) return "";
  const chars = [...text];
  if (chars.length <= MAX_WHAT_CHARS) return text;
  const cut = chars.slice(0, MAX_WHAT_CHARS + 1).join("");
  const space = cut.lastIndexOf(" ");
  return (space > MAX_WHAT_CHARS / 2 ? cut.slice(0, space) : chars.slice(0, MAX_WHAT_CHARS).join("")).trimEnd();
}

export function jobWhat(command: string, intent?: string): string {
  const said = plainIntent(intent);
  if (said) return said;
  const whole = wholeJob(command);
  if (whole) {
    // The heavy command is the last part; `export` and `source` lines come before it.
    const heavy = whole.command.split("; ").at(-1) ?? "";
    switch (whole.kind) {
      case "pytest": return "Python tests";
      case "next": return "Web build";
      case "gradle": return "Gradle build";
      case "cargo": return /\s(?:test|t|nextest)\b/.test(heavy) ? "Rust tests" : "Rust build";
      case "swift": return /\stest\b/.test(heavy) ? "Swift tests" : "Swift build";
      case "package": return /\sbuild\b/.test(heavy) ? "Web build" : "All tests";
      case "js-tests": return "All tests";
    }
  }
  // The first program that says something: `for`, `cd` and the like do not.
  for (const part of command.split(/[;\n]|&&|\|\|/)) {
    const name = programName(part.trim())?.replace(/[^A-Za-z0-9._+-]/g, "").slice(0, MAX_WHAT_CHARS);
    if (name && !SAYS_NOTHING.has(name)) return name;
  }
  return "Commands";
}

/** `bash tools/gate.sh 3`, `python3 bench.py`, `./run.sh`: a script by its own name. */
const SCRIPT = /(?:^|[\s;&|(])(?:(?:ba|z)?sh|python[\d.]*|node|bun|perl|ruby)\s+(?:-\w+\s+)*([\w./~$-]+\.(?:sh|bash|py|[cm]?[jt]s|pl|rb))\b|(?:^|[\s;&|(])((?:[\w.-]*\/)*[\w.-]+\.sh)\b/;

/**
 * The kind of work a job is, for judging one by others like it: what the
 * command is, and the tools it asked for. A script goes by its name: "bash" and
 * "node" put a two-second script and a half-hour gate into one kind.
 */
export function jobKind(command: string, tools: readonly string[]): string {
  const script = wholeJob(command) ? null : SCRIPT.exec(command);
  const what = script ? (script[1] ?? script[2]).split("/").at(-1) : jobWhat(command);
  return [what, ...[...tools].sort()].join(" ");
}
