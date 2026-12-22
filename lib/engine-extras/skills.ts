import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SkillInfo } from "../api-types";

/**
 * The skills an engine's own folders do not cover. An omp chat sees every skill
 * Cody's skill roots hold (lib/skills-service.ts); an engine that reads only
 * some of those folders (Antigravity: `.agents/skills`, ~/.agents/skills) lists
 * the rest through the `skill` tool of the `cody_extras` bridge. The files are
 * read where they are: nothing is copied, and nothing is written into the
 * engine's own configuration.
 */

export interface GapSkill {
  name: string;
  description: string;
  baseDir: string;
  filePath: string;
}

/** What one skill read may return, so a runaway SKILL.md cannot flood the chat. */
export const MAX_SKILL_BYTES = 64 * 1024;
const MAX_LISTED = 60;
const MAX_DESCRIPTION = 140;

function isInside(file: string, root: string): boolean {
  const rel = relative(root, file);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** `<folder>/skills` for each of `folders`, in `cwd` and every parent up to the repository root: the project roots an engine reads. */
export function projectSkillRoots(cwd: string, folders: readonly string[]): string[] {
  const roots: string[] = [];
  let dir = resolve(cwd);
  for (;;) {
    for (const folder of folders) roots.push(join(dir, folder, "skills"));
    const parent = dirname(dir);
    if (existsSync(join(dir, ".git")) || parent === dir) return roots;
    dir = parent;
  }
}

/** Skills the model may invoke that none of `nativeRoots` covers, by name. */
export function gapSkills(skills: readonly SkillInfo[], nativeRoots: readonly string[]): GapSkill[] {
  return skills
    .filter((skill) => !skill.disableModelInvocation && !nativeRoots.some((root) => isInside(skill.filePath, root)))
    .map(({ name, description, baseDir, filePath }) => ({ name, description, baseDir, filePath }));
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The tool's description: what it is and which skills exist (names and a clipped line each; `skill` with no name lists them in full). */
export function describeSkillTool(skills: readonly GapSkill[]): string {
  const lines = skills.slice(0, MAX_LISTED).map((skill) => `- ${skill.name}${skill.description ? `: ${clip(skill.description, MAX_DESCRIPTION)}` : ""}`);
  if (skills.length > MAX_LISTED) lines.push(`- …and ${skills.length - MAX_LISTED} more (call with no name to list them all)`);
  return [
    "Cody's skills that this engine does not list itself: step-by-step instructions for a kind of task. When a task matches one, call this with its name and follow what it returns before you start. With no name it lists every skill.",
    "Skills:",
    ...lines,
  ].join("\n");
}

export function listSkills(skills: readonly GapSkill[]): string {
  if (skills.length === 0) return "There are no further skills.";
  return skills.map((skill) => `- ${skill.name}${skill.description ? `: ${clip(skill.description, 400)}` : ""}`).join("\n");
}

/** The skill's instructions, ready to follow. `read` returns the file's text; a file over MAX_SKILL_BYTES is cut and says so. */
export async function readSkill(skills: readonly GapSkill[], name: string, read: (file: string) => Promise<string>): Promise<{ text: string; isError: boolean }> {
  const skill = skills.find((candidate) => candidate.name === name);
  if (!skill) return { text: `There is no skill "${name}".\n${listSkills(skills)}`, isError: true };
  let body: string;
  try {
    body = await read(skill.filePath);
  } catch (error) {
    return { text: `Could not read the skill "${name}": ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
  const cut = Buffer.byteLength(body, "utf8") > MAX_SKILL_BYTES;
  const shown = cut ? Buffer.from(body, "utf8").subarray(0, MAX_SKILL_BYTES).toString("utf8") : body;
  return {
    text: `Skill ${skill.name} (files it mentions are relative to ${skill.baseDir}):\n\n${shown}${cut ? `\n\n[Cut at ${MAX_SKILL_BYTES / 1024} KB; the whole file is ${skill.filePath}.]` : ""}`,
    isError: false,
  };
}
