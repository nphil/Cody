import * as path from "node:path";
import { HOME_CACHES, isProjectFolderName, isWithin, labelFor, matchRebuildRule } from "./usage-rules";
import type { ScanCandidate, ScanData, ScanNode, UsageContext } from "./usage";

/** The scan read as the screen and the janitor's tidy see it: the person's projects, their build output, the package caches. */

export interface ProjectBuild extends ScanCandidate {
  rule: string;
  /** Made by compiling; downloaded dependencies and environments are not. */
  compiled: boolean;
}

export interface Project {
  path: string;
  name: string;
  node: ScanNode;
  /** When its own files last changed: build output and `.git` do not count. */
  changedMs: number;
  builds: ProjectBuild[];
}

export interface CacheFolder {
  path: string;
  /** Path below home. */
  rel: string;
  rule: string;
  bytes: number;
  changedMs: number;
  /** Another disk is mounted here. */
  mount: boolean;
}

/** The home folder's top folders that are the person's own, with their build output. */
export function projectsOf(scan: ScanData, context: UsageContext): Project[] {
  const home = scan.roots.find((root) => root.label === "home");
  if (!home) return [];
  const projects: Project[] = (home.node.children ?? [])
    .filter((node) => node.dir && isProjectFolderName(node.name))
    .map((node) => ({ path: path.join(home.path, node.name), name: node.name, node, changedMs: node.ownChangedMs ?? node.changedMs, builds: [] }));
  for (const candidate of scan.candidates) {
    if (isWithin(candidate.path, context.agentDir)) continue;
    const label = labelFor({ path: candidate.path, parentMarks: candidate.parentMarks, ownMarks: candidate.marks }, context);
    if (label?.kind !== "rebuild") continue;
    const project = projects.find((entry) => isWithin(candidate.path, entry.path));
    const rule = matchRebuildRule(path.basename(candidate.path), candidate.parentMarks, candidate.marks);
    if (project && rule) project.builds.push({ ...candidate, rule: label.rule, compiled: rule.compiled });
  }
  return projects;
}

/** The package caches the scan measured. */
export function cacheFolders(scan: ScanData, context: UsageContext): CacheFolder[] {
  return HOME_CACHES.flatMap(({ rel, id }) => {
    const full = path.join(context.home, rel);
    const watched = scan.watched[full];
    return watched ? [{ path: full, rel, rule: id, bytes: watched.bytes, changedMs: watched.changedMs, mount: watched.mount === true }] : [];
  });
}
