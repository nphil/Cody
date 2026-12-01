import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { parse as parseYaml } from "yaml";

// skills-service.ts imports via the "@/" path alias, which jiti resolves only
// when it is told the project root.
const jiti = createJiti(import.meta.url, { alias: { "@": new URL("..", import.meta.url).pathname.replace(/\/$/, "") } });
const {
  discoverSkills,
  getSkillScanRootDirs,
  parseSkillFrontmatter,
  readDisableModelInvocation,
  setDisableModelInvocation,
} = await jiti.import("./skills-service.ts");
// The toggle route authorizes paths with this helper against the scan roots.
const { isExistingPathWithinRoots } = await jiti.import("./path-security.ts");
const { invalidateOmpCliCache } = await jiti.import("./omp/omp-cli.ts");

/** Run `body` while a stand-in omp package reports `version`. The scan reads the
 * engine's version from its package.json and nothing else, so a manifest and an
 * empty bin file are all it takes; the real binaries are never started. */
function withEngine(version, body) {
  const root = mkdtempSync(join(tmpdir(), "cody-fake-omp-"));
  const pkg = join(root, "lib", "node_modules", "@oh-my-pi", "pi-coding-agent");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@oh-my-pi/pi-coding-agent", version }), "utf8");
  const bin = join(pkg, "bin", "omp");
  writeFileSync(bin, "#!/bin/sh\n", "utf8");
  const previous = process.env.CODY_OMP_BIN;
  process.env.CODY_OMP_BIN = bin;
  invalidateOmpCliCache();
  try {
    return body();
  } finally {
    if (previous === undefined) delete process.env.CODY_OMP_BIN;
    else process.env.CODY_OMP_BIN = previous;
    invalidateOmpCliCache();
    rmSync(root, { recursive: true, force: true });
  }
}

function skillFile(frontmatter) {
  return `---\nname: demo\ndescription: A demo skill.\n${frontmatter}---\n\n# Demo\n\nBody text.\n`;
}

function flagOf(content) {
  return readDisableModelInvocation(parseSkillFrontmatter(content).frontmatter);
}

test("adds the standard key when no variant is present", () => {
  const out = setDisableModelInvocation(skillFile(""), true);
  assert.match(out, /^---\ndisable-model-invocation: true\nname: demo\n/);
  assert.equal(flagOf(out), true);
});

for (const key of ["disable-model-invocation", "disableModelInvocation", "hide"]) {
  test(`replaces an existing ${key} line instead of duplicating it`, () => {
    const out = setDisableModelInvocation(skillFile(`${key}: false\n`), true);
    assert.equal(out.match(/^(disable-model-invocation|disableModelInvocation|hide)\s*:/gm).length, 1);
    assert.equal(out.includes(`${key}: true`), true);
    // Duplicate keys would make the frontmatter unparseable YAML.
    assert.doesNotThrow(() => parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(out)[1]));
    assert.equal(flagOf(out), true);
  });

  test(`clears ${key} when re-enabling model invocation`, () => {
    const out = setDisableModelInvocation(skillFile(`${key}: true\n`), false);
    assert.doesNotMatch(out, /disable-model-invocation|disableModelInvocation|hide/);
    assert.equal(flagOf(out), false);
    assert.match(out, /name: demo/);
  });
}

test("collapses duplicate variants written by earlier versions", () => {
  const corrupt = skillFile("disable-model-invocation: true\nhide: true\n");
  assert.equal(flagOf(setDisableModelInvocation(corrupt, false)), false);
  assert.doesNotMatch(setDisableModelInvocation(corrupt, false), /hide:/);

  const reenabled = setDisableModelInvocation(corrupt, true);
  assert.equal(reenabled.match(/^(disable-model-invocation|disableModelInvocation|hide)\s*:/gm).length, 1);
  assert.equal(flagOf(reenabled), true);
});

test("leaves indented keys of nested mappings alone", () => {
  const content = skillFile("metadata:\n  hide: true\n");
  const out = setDisableModelInvocation(content, true);
  assert.match(out, /metadata:\n {2}hide: true/);
  assert.match(out, /^disable-model-invocation: true$/m);
});

test("prepends frontmatter when the file has none", () => {
  const out = setDisableModelInvocation("# Demo\n\nBody.\n", true);
  assert.equal(out, "---\ndisable-model-invocation: true\n---\n# Demo\n\nBody.\n");
  assert.equal(setDisableModelInvocation("# Demo\n", false), "# Demo\n");
});

test("preserves CRLF line endings", () => {
  const content = "---\r\nname: demo\r\nhide: true\r\n---\r\nBody\r\n";
  const out = setDisableModelInvocation(content, false);
  assert.equal(out, "---\r\nname: demo\r\n---\r\nBody\r\n");
});

test("scan roots cover the compat directories the app installs into", () => {
  const dir = mkdtempSync(join(tmpdir(), "cody-skill-roots-"));
  const agentDir = join(dir, ".omp", "agent");
  const claudeDir = join(dir, ".claude");
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // Setting CLAUDE_CONFIG_DIR is itself omp's opt-in for that user-level source
  // (isUserSourceEnabled), so ~/.claude/skills is expected below on an omp that
  // still has the opt-in (up to 19.2); ~/.codex/skills is opt-in only and has
  // its own test.
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  try {
    const roots = withEngine("19.2.1", () => getSkillScanRootDirs());
    for (const expected of [
      join(agentDir, "skills"),
      join(agentDir, "managed-skills"),
      join(claudeDir, "skills"),
      join(homedir(), ".agent", "skills"),
      join(homedir(), ".agents", "skills"),
    ]) {
      assert.ok(roots.includes(expected), `missing scan root ${expected}`);
    }
  } finally {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = oldClaudeDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discovery honors all three frontmatter spellings", async () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "cody-skill-scan-"));
  process.env.PI_CODING_AGENT_DIR = join(dir, ".omp", "agent");
  try {
    const fixtures = [
      [join(process.env.PI_CODING_AGENT_DIR, "skills", "kebab"), "kebab", "disable-model-invocation: true\n", true],
      [join(dir, "project", ".claude", "skills", "camel"), "camel", "disableModelInvocation: true\n", true],
      [join(dir, "project", ".agents", "skills", "hidden"), "hidden", "hide: true\n", true],
      [join(dir, "project", ".codex", "skills", "plain"), "plain", "", false],
    ];
    for (const [skillDir, name, extra] of fixtures) {
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name} fixture.\n${extra}---\n\nBody\n`,
        "utf8",
      );
    }
    const cwd = join(dir, "project");
    mkdirSync(cwd, { recursive: true });

    const { skills } = await discoverSkills(cwd);
    const byName = new Map(skills.map((s) => [s.name, s]));
    const allowedRoots = new Set(getSkillScanRootDirs(cwd));
    for (const [, name, , expected] of fixtures) {
      assert.equal(byName.get(name)?.disableModelInvocation, expected, `${name} flag`);
      // Every discovered skill must be togglable — this is the exact check the
      // PATCH route runs, and the old hardcoded allowlist failed it here.
      assert.ok(
        isExistingPathWithinRoots(byName.get(name).filePath, allowedRoots),
        `${name} is discoverable but rejected by the toggle allowlist`,
      );
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Scan roots for a fresh instance whose omp config.yml holds `config`, run
 * against an omp of `version`. The cwd is a project directory well away from
 * home and marked as a repository root, so a user-level root and its
 * project-level namesake cannot be confused for one another. */
function rootsForConfig(config, version, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cody-skill-gate-"));
  const agentDir = join(dir, ".omp", "agent");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(dir, "project", ".git"), { recursive: true });
  if (config) writeFileSync(join(agentDir, "config.yml"), config, "utf8");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.CLAUDE_CONFIG_DIR;
  Object.assign(process.env, extraEnv);
  try {
    return { roots: withEngine(version, () => getSkillScanRootDirs(join(dir, "project"))), project: join(dir, "project") };
  } finally {
    for (const key of Object.keys(extraEnv)) delete process.env[key];
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = previousClaudeDir;
    rmSync(dir, { recursive: true, force: true });
  }
}

// omp 18.1.5 made another tool's ~/ skills directory opt-in and defaults both
// flags to false. Listing a root omp does not read offers skills the session
// cannot invoke, so Cody's walk has to follow the same rule.
for (const version of ["19.2.1", "19.3.0", "19.4.0"]) {
  test(`foreign user-level skill roots are omitted until omp ${version} is opted in`, () => {
    const { roots, project } = rootsForConfig("", version);
    assert.equal(roots.includes(join(homedir(), ".claude", "skills")), false, "~/.claude/skills is opt-in");
    assert.equal(roots.includes(join(homedir(), ".codex", "skills")), false, "~/.codex/skills is opt-in");
    // Project-level compat dirs are unaffected by those flags and still load.
    assert.ok(roots.includes(join(project, ".claude", "skills")), "project .claude/skills still scanned");
    assert.ok(roots.includes(join(project, ".codex", "skills")), "project .codex/skills still scanned");
  });
}

test("the per-source flag opts a foreign user root back in", () => {
  const { roots } = rootsForConfig("skills:\n  enableCodexUser: true\n", "19.2.1");
  assert.ok(roots.includes(join(homedir(), ".codex", "skills")), "~/.codex/skills returns when enabled");
  assert.equal(roots.includes(join(homedir(), ".claude", "skills")), false, "the other source stays opt-in");
});

test("enabledProviders opts a foreign user root back in", () => {
  // omp's own second door: `isUserSourceEnabled` admits a provider listed in
  // enabledProviders even with the per-source flag off.
  const { roots } = rootsForConfig("enabledProviders:\n  - claude\n", "19.2.1");
  assert.ok(roots.includes(join(homedir(), ".claude", "skills")), "~/.claude/skills returns when the provider is enabled");
  assert.equal(roots.includes(join(homedir(), ".codex", "skills")), false, "the other source stays opt-in");
});

// omp 19.3.0 removed the opt-in together with the rest of the foreign-config
// import: no setting, provider list or CLAUDE_CONFIG_DIR brings a user-level
// ~/.claude or ~/.codex directory back, and the `.github` provider is gone.
// What stays: the project-level .claude/.codex dirs and the .agent(s) ones.
for (const version of ["19.3.0", "19.4.0"]) {
  test(`omp ${version} reads no foreign user-level skills even when opted in`, () => {
    const claudeDir = join(tmpdir(), "cody-never-claude");
    const { roots, project } = rootsForConfig(
      "skills:\n  enableClaudeUser: true\n  enableCodexUser: true\nenabledProviders:\n  - '*'\n  - claude\n  - codex\n",
      version,
      { CLAUDE_CONFIG_DIR: claudeDir },
    );
    assert.equal(roots.includes(join(claudeDir, "skills")), false, "CLAUDE_CONFIG_DIR/skills is no longer read");
    assert.equal(roots.includes(join(homedir(), ".claude", "skills")), false, "~/.claude/skills is no longer read");
    assert.equal(roots.includes(join(homedir(), ".codex", "skills")), false, "~/.codex/skills is no longer read");
    assert.equal(roots.includes(join(project, ".github", "skills")), false, "the .github provider is gone");
    for (const kept of [
      join(project, ".claude", "skills"),
      join(project, ".codex", "skills"),
      join(project, ".agents", "skills"),
      join(homedir(), ".agents", "skills"),
    ]) {
      assert.ok(roots.includes(kept), `${kept} is still read`);
    }
  });
}

test("omp before 19.3.0 still reads the .github skills directory", () => {
  const { roots, project } = rootsForConfig("", "19.2.1");
  assert.ok(roots.includes(join(project, ".github", "skills")));
});
