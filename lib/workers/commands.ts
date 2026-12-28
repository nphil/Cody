/**
 * Reading a shell command far enough to know two things about it: whether it
 * starts a whole build or test suite (which belongs on a worker), and which
 * toolchain paths it needs (a worker without them must not take it).
 *
 * Deliberately narrow: only a program in command position counts, so words in
 * a quoted string, a heredoc or an `ssh host "…"` argument never do. A command
 * it does not understand is simply not one of these.
 *
 * Pure: no imports, so the omp extension (loaded by omp under Bun), the server
 * and the tests share it.
 */

/** Put in front of a command, it says "this one must run on this server": the gate lets it through. */
export const RUN_HERE_MARK = "CODY_RUN_HERE=1";

interface Segment {
  words: string[];
  /** Where the segment's text starts and ends in the command (heredoc bodies removed). */
  start: number;
  end: number;
}

/** Heredoc bodies are data, not commands. */
function withoutHeredocs(command: string): string {
  if (!command.includes("<<")) return command;
  const kept: string[] = [];
  let terminator: string | null = null;
  for (const line of command.split("\n")) {
    if (terminator !== null) {
      if (line.trim() === terminator) terminator = null;
      continue;
    }
    kept.push(line);
    const opened = /(?<!<)<<(?!<)-?\s*\\?(["']?)([A-Za-z_]\w*)\1/.exec(line);
    if (opened) terminator = opened[2];
  }
  return kept.join("\n");
}

/** The simple commands of `text`, split at `;`, newlines, `&&`, `||`, `|`, `&` and parentheses, quotes respected. */
function segmentsOf(text: string): Segment[] {
  const segments: Segment[] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let start = -1;
  const endWord = (): void => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = (at: number): void => {
    endWord();
    if (words.length) segments.push({ words, start, end: at });
    words = [];
    start = -1;
  };
  const begin = (at: number): void => {
    if (start < 0) start = at;
    inWord = true;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      begin(i);
      const close = text.indexOf("'", i + 1);
      word += text.slice(i + 1, close < 0 ? text.length : close);
      i = close < 0 ? text.length : close;
    } else if (c === '"') {
      begin(i);
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\" && i + 1 < text.length) i++;
        word += text[i];
      }
    } else if (c === "\\") {
      if (text[i + 1] === "\n") {
        i++;
        continue;
      }
      begin(i);
      word += text[++i] ?? "";
    } else if (c === "#" && !inWord) {
      const newline = text.indexOf("\n", i);
      i = (newline < 0 ? text.length : newline) - 1;
    } else if (c === " " || c === "\t") {
      endWord();
    } else if (c === "\n" || c === ";" || c === "(" || c === ")" || c === "|" || (c === "&" && text[i - 1] !== ">" && text[i - 1] !== "<" && text[i + 1] !== ">")) {
      endSegment(i);
    } else {
      begin(i);
      word += c;
    }
  }
  endSegment(text.length);
  return segments;
}

const ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The words of a segment from the program on: assignments, keywords and wrappers (`timeout`, `nice`, `env`, `npx`…) dropped. */
function programOf(words: string[]): string[] {
  let i = 0;
  /** Past the options of a wrapper; `valued` are the ones that take the next word. */
  const options = (valued: RegExp): void => {
    while (i < words.length && words[i].startsWith("-")) i += valued.test(words[i]) ? 2 : 1;
  };
  for (;;) {
    const next = words[i];
    if (next === undefined) return [];
    if (ASSIGNMENT.test(next) || /^(?:then|do|else|if|while|!|\{|time|nohup|exec|setsid|command)$/.test(next)) {
      i++;
    } else if (next === "env") {
      i++;
      options(/^-[uC]$/);
    } else if (next === "timeout") {
      i++;
      options(/^-[ks]$/);
      i++;
    } else if (next === "nice" || next === "ionice" || next === "stdbuf") {
      i++;
      options(/^-[ncpioe]$/);
    } else if (next === "npx" || next === "bunx") {
      i++;
      options(/^-p$/);
    } else {
      return words.slice(i);
    }
  }
}

/** The program a command is about: the first one that is not only setting things up (`cd`, `export`, `source`); its base name, or null. */
export function programName(command: string): string | null {
  for (const { words } of segmentsOf(withoutHeredocs(command))) {
    const [first] = words;
    if (first === "cd" || first === "export" || first === "source" || first === "." || first === "set") continue;
    const program = programOf(words)[0];
    if (program) return baseName(program);
  }
  return null;
}

/** Options that take the next word, per tool: that word is a value, not a target. */
const CARGO_VALUED = /^(?:-C|-Z|--manifest-path|--config|--color)$/;
const PACKAGE_VALUED = /^(?:--prefix|-C|--filter|-F|-w|--workspace|--cwd)$/;
const PYTEST_VALUED = /^(?:-n|-p|-W|-c|-o|--rootdir|--tb|--maxfail|--timeout|--cov|--cov-report|--ignore|--ignore-glob|--deselect|--confcutdir|--junitxml|--durations|--color)$/;
const GRADLE_VALUED = /^(?:-p|-x|-b|-c|--project-dir|--exclude-task|--build-file|--settings-file|--console|--max-workers|--warning-mode)$/;

/** The arguments that are not options or option values. */
function positionals(args: string[], valued: RegExp): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (valued.test(arg)) i++;
    else if (arg !== "--" && !arg.startsWith("-") && !/^\d*[<>]/.test(arg)) found.push(arg);
    else if (/^\d*[<>]+$/.test(arg)) i++; // `> file`: the file is no argument either
  }
  return found;
}

/** Options that only ask a question: nothing is built or tested. */
const ASKS_ONLY = /^(?:--version|--help|-h|-V|--collect-only|--co)$/;

/** The arguments after `pytest`, wherever this program runs it, or null. */
function pytestArgs(program: string[]): string[] | null {
  const name = baseName(program[0]);
  if (name === "pytest" || name === "py.test") return program.slice(1);
  const runner = (name === "uv" || name === "poetry") && program[1] === "run";
  if (!runner && !/^python[\d.]*$/.test(name)) return null;
  for (let i = 1; i < program.length; i++) {
    if (program[i] === "-m" && program[i + 1] === "pytest") return program.slice(i + 2);
    if (runner && i > 1 && baseName(program[i]) === "pytest" && !/^(?:--with|--from|-m)$/.test(program[i - 1])) return program.slice(i + 1);
    // `python script.py …`: what follows belongs to the script.
    if (!runner && !program[i].startsWith("-")) return null;
  }
  return null;
}

/** The `[tool, file]` pairs of `CODY_TOOLS_EXTRA` (`name=/absolute/path`, separated by spaces): tools the owner names for this server because they are not on PATH. */
export function namedTools(pairs: string | undefined = process.env.CODY_TOOLS_EXTRA): Array<[tool: string, file: string]> {
  return (pairs ?? "").split(/\s+/).flatMap((pair) => {
    const [, tool, file] = /^([A-Za-z0-9._+-]+)=(\/\S+)$/.exec(pair) ?? [];
    return tool ? [[tool, file] as [string, string]] : [];
  });
}

export type JobKind = "gradle" | "cargo" | "swift" | "next" | "package" | "pytest" | "js-tests" | "named";

/** The kind of whole build or test suite this simple command starts, or null. `named`: a program of {@link namedTools}. */
function wholeKind(words: string[]): JobKind | null {
  const program = programOf(words);
  if (!program.length) return null;
  let name = baseName(program[0]);
  let args = program.slice(1);
  if (/^(?:sh|bash)$/.test(name) && args[0] && baseName(args[0]) === "gradlew") {
    name = "gradlew";
    args = args.slice(1);
  }
  const pytest = pytestArgs(program);
  if (pytest) {
    if (pytest.some((arg) => ASKS_ONLY.test(arg)) || pytest.some((arg) => /^(?:-k|-m|--lf|--last-failed)/.test(arg))) return null;
    return positionals(pytest, PYTEST_VALUED).some((arg) => arg.includes("::") || arg.endsWith(".py")) ? null : "pytest";
  }
  if (args.some((arg) => ASKS_ONLY.test(arg))) return null;
  if (name === "gradlew" || name === "gradle") {
    const tasks = positionals(args, GRADLE_VALUED).map((task) => task.slice(task.lastIndexOf(":") + 1));
    // Installing and device tests talk to a device plugged into this network's adb, so they stay where they were asked.
    if (tasks.some((task) => /^(?:install|uninstall|connected)/i.test(task))) return null;
    return tasks.some((task) => /^(?:assemble|bundle|build|test|check|lint|compile|verify|record|ksp|kapt)/i.test(task)) ? "gradle" : null;
  }
  if (name === "cargo") {
    const [first, second] = positionals(args.filter((arg) => !arg.startsWith("+")), CARGO_VALUED);
    return /^(?:build|b|test|t|check|c|clippy|bench|nextest|zigbuild)$/.test(first ?? "") || (first === "ndk" && args.includes("build") && second !== undefined) ? "cargo" : null;
  }
  if (name === "swift") return /^(?:build|test)$/.test(args[0] ?? "") && !args.includes("--show-bin-path") ? "swift" : null;
  if (name === "next") return args[0] === "build" ? "next" : null;
  if (name === "vitest" || name === "jest") {
    return args.includes("-t") || positionals(args, /^(?:-c|--config|--reporter|--root|--environment|--project)$/).some((arg) => arg !== "run") ? null : "js-tests";
  }
  if (/^(?:npm|pnpm|yarn|bun)$/.test(name)) {
    let [script, ...rest] = positionals(args, PACKAGE_VALUED);
    if (script === "run" || script === "run-script") [script, ...rest] = rest;
    // A file or filter after it means a part of the suite, which is quick.
    return /^(?:test|t|build)$/.test(script ?? "") && rest.length === 0 ? "package" : null;
  }
  return namedTools().some(([, file]) => baseName(file) === name) ? "named" : null;
}

export interface WholeJob {
  kind: JobKind;
  /** What to hand run_on_worker: the heavy command with the `export`/`source` lines before it. */
  command: string;
  /** The `cd` in force where it starts, or null. */
  cwd: string | null;
  /** The command did other things too (edits, git…), which a refusal also stops. */
  others: boolean;
  /** What to ask a worker for (run_on_worker's `tools`), where not every worker has it. */
  tool?: string;
}

/** The first whole build or test suite `command` starts, or null. `RUN_HERE_MARK` anywhere in it means null. */
export function wholeJob(command: string): WholeJob | null {
  if (command.includes(RUN_HERE_MARK)) return null;
  const text = withoutHeredocs(command);
  const setup: string[] = [];
  let cwd: string | null = null;
  let others = false;
  let found: { kind: JobKind; segment: Segment; cwd: string | null } | null = null;
  for (const segment of segmentsOf(text)) {
    const [first, second] = segment.words;
    const slice = text.slice(segment.start, segment.end).trim();
    if (first === "cd") {
      // A relative `cd` goes on from the directory in force.
      if (!found && second !== undefined) cwd = cwd === null || /^[/~$]/.test(second) ? second : `${cwd.replace(/\/$/, "")}/${second}`;
    } else if (first === "export" || first === "source" || first === "." || first === "set") {
      if (!found && first !== "set") setup.push(slice);
    } else {
      const kind: JobKind | null = found ? null : wholeKind(segment.words);
      if (kind) found = { kind, segment, cwd };
      else if (!/^(?:echo|tail|head|grep|true|false|cat)$/.test(first)) others = true;
    }
  }
  if (!found) return null;
  const own = text.slice(found.segment.start, found.segment.end).trim();
  const program = baseName(programOf(found.segment.words)[0]);
  const tool = found.kind === "swift" ? "swift" : found.kind === "named" ? namedTools().find(([, file]) => baseName(file) === program)?.[0] : undefined;
  return { kind: found.kind, command: [...setup, own].join("; "), cwd: found.cwd, others, ...(tool ? { tool } : {}) };
}

/**
 * The toolchain paths a command needs, as absolute paths: what an `…_HOME`,
 * `…_ROOT`, SDK, virtualenv or PATH variable is set to, a program run by its
 * full path from a `bin` directory, and a sourced file. `home` is what `~` and
 * `$HOME` mean; variables the command set earlier are expanded.
 */
export function toolPaths(command: string, home: string): string[] {
  const vars = new Map<string, string>([["HOME", home]]);
  const paths = new Set<string>();
  const expand = (value: string): string => value
    .replace(/^~(?=\/|$)/, home)
    .replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (whole, braced: string | undefined, bare: string | undefined) => vars.get(braced ?? bare ?? "") ?? whole);
  const need = (value: string): void => {
    const path = expand(value).replace(/\/+$/, "");
    if (/^\/[A-Za-z0-9_.@+\/-]+$/.test(path) && !path.split("/").includes("..")) paths.add(path);
  };
  for (const { words } of segmentsOf(withoutHeredocs(command))) {
    for (const word of words) {
      const assigned = ASSIGNMENT.exec(word);
      if (!assigned) continue;
      const [, name, value] = assigned;
      if (name === "PATH") value.split(":").forEach(need);
      else if (/(?:_HOME|_ROOT|_SDK|_SDK_ROOT|^VIRTUAL_ENV|^PYTHONPATH)$/.test(name)) value.split(":").forEach(need);
      vars.set(name, expand(value));
    }
    if ((words[0] === "source" || words[0] === ".") && words[1]) need(words[1]);
    const program = programOf(words)[0];
    if (program && /^(?:\/|~\/|\$)/.test(program) && expand(program).includes("/bin/")) need(program);
  }
  // Every worker has the system's own directories.
  return [...paths].filter((path) => !/^\/(?:usr|bin|sbin|opt|etc|dev|proc|sys|tmp)(?:\/|$)/.test(path));
}
