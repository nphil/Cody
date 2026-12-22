/**
 * What is ticked under Settings › Storage › Free up, and how much the button
 * promises. Pure, no React.
 *
 * A tick is stored only when the person CHANGED it (`Overrides`): everything
 * else follows the default of its group, so a list that refreshes under an
 * open page keeps the person's choices and gives new folders the right start.
 */
import type { FreeGroup, FreeGroupId, FreeItem, FreeRequest, FreeRun, StorageProject } from "@/lib/disk/storage-types";

/** By folder path, or by group id for a group cleared as a whole. */
export type Overrides = Readonly<Record<string, boolean>>;

/** Ticked when the page opens. The other groups cost something: a slower next build, or an undo that is gone. */
const TICKED: Readonly<Record<FreeGroupId, boolean>> = {
  downloads: true,
  build: true,
  "build-recent": false,
  pictures: true,
  replay: true,
  trash: false,
};

export type TickState = "all" | "some" | "none";

const keysOf = (group: FreeGroup): string[] => (group.items.length > 0 ? group.items.map((item) => item.path) : [group.id]);

const isTicked = (group: FreeGroup, key: string, overrides: Overrides): boolean => overrides[key] ?? TICKED[group.id];

export function itemTicked(group: FreeGroup, item: FreeItem, overrides: Overrides): boolean {
  return isTicked(group, item.path, overrides);
}

export function groupState(group: FreeGroup, overrides: Overrides): TickState {
  const keys = keysOf(group);
  const ticked = keys.filter((key) => isTicked(group, key, overrides)).length;
  return ticked === 0 ? "none" : ticked === keys.length ? "all" : "some";
}

/** Tapping a group: everything on, unless everything already was. */
export function toggleGroup(group: FreeGroup, overrides: Overrides): Overrides {
  const next = groupState(group, overrides) !== "all";
  return { ...overrides, ...Object.fromEntries(keysOf(group).map((key) => [key, next])) };
}

export function toggleItem(group: FreeGroup, item: FreeItem, overrides: Overrides): Overrides {
  return { ...overrides, [item.path]: !itemTicked(group, item, overrides) };
}

/** Bytes of the group that are ticked. */
export function tickedBytes(group: FreeGroup, overrides: Overrides): number {
  if (group.items.length === 0) return isTicked(group, group.id, overrides) ? group.bytes : 0;
  return group.items.reduce((sum, item) => sum + (itemTicked(group, item, overrides) ? item.bytes : 0), 0);
}

export function totalTicked(groups: readonly FreeGroup[], overrides: Overrides): number {
  return groups.reduce((sum, group) => sum + tickedBytes(group, overrides), 0);
}

/** What the page calls "can go": the groups that start ticked, whatever the person ticked since. */
export function safeBytes(groups: readonly FreeGroup[]): number {
  return groups.reduce((sum, group) => sum + (TICKED[group.id] ? group.bytes : 0), 0);
}

export function freeRequest(groups: readonly FreeGroup[], overrides: Overrides): FreeRequest {
  const request: FreeRequest = { paths: [], groups: [] };
  for (const group of groups) {
    for (const item of group.items) {
      if (itemTicked(group, item, overrides)) request.paths.push(item.path);
    }
    if (group.items.length > 0 || !isTicked(group, group.id, overrides)) continue;
    if (group.id === "pictures" || group.id === "replay" || group.id === "trash") request.groups.push(group.id);
  }
  return request;
}

/** The project's build output that the clean-up can take. */
export function projectBuildItems(project: StorageProject, groups: readonly FreeGroup[]): FreeItem[] {
  return groups
    .filter((group) => group.id === "build" || group.id === "build-recent")
    .flatMap((group) => group.items.filter((item) => item.path.startsWith(`${project.path}/`)));
}

/**
 * True when a clean-up freed files but the disk did not give the space back:
 * its own undo points (snapshots) still hold them. Half is enough of a gap to
 * say so; other programs move the number a little all the time.
 */
export function spaceComesLater(run: FreeRun, availableNow: number): boolean {
  return run.finishedAt !== null && run.freedBytes > 1024 ** 3 && availableNow - run.availableBefore < run.freedBytes / 2;
}

/** 0 to 100 for the progress bar: by size, and by count when sizes say nothing. */
export function runPercent(run: FreeRun): number {
  const share = run.plannedBytes > 0 ? run.freedBytes / run.plannedBytes : run.total > 0 ? run.done / run.total : 1;
  return Math.max(2, Math.min(100, Math.round(share * 100)));
}
