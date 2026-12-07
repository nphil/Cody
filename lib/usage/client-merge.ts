import { LAST_GOOD_MAX_AGE_MS, carryForwardMissingAccounts } from "./last-good";
import { newestReadingTime, withOutdatedReadings } from "./reading-age";
import type { UsageSnapshot } from "./types";

/**
 * What the browser keeps when a poll of /api/usage comes back.
 *
 * The server already keeps its last good reading through a failed read (see
 * cache.ts), but the browser has its own gap: a poll that lands while the
 * server has nothing to give (a restarting server, a first read that failed)
 * answers `available: false`, and replacing the numbers on screen with that
 * turns a good reading into "no data". So a good reading on screen is only
 * ever replaced by a newer good reading; a failed one marks it `stale`, and
 * says when the attempt failed, instead of erasing it.
 *
 * An account the screen holds that a newer good reading does not mention (a
 * restarted server whose first read of one engine failed) is kept for the same
 * half hour the server keeps it, labelled with the reading it comes from
 * (`carryForwardMissingAccounts`): one failed probe must not blink it out.
 *
 * A reading kept on screen keeps ageing: whatever is returned has its
 * out-of-date marks refreshed against `now` (see `withOutdatedReadings`), so a
 * number the tab held for an hour is shown as an hour old, not as current.
 */
export function mergeUsageRead(
  previous: UsageSnapshot | null | undefined,
  next: UsageSnapshot | null | undefined,
  now: number = Date.now(),
): UsageSnapshot | null {
  if (!next) return previous ? withOutdatedReadings(previous, now) : null;
  if (next.available) {
    const readAt = previous?.available ? Date.parse(previous.fetchedAt) : Number.NaN;
    const carried = previous?.available ? carryForwardMissingAccounts({ snapshot: previous, readAt: Number.isFinite(readAt) ? readAt : now }, next, now) : next;
    return withOutdatedReadings(carried, now);
  }
  if (!previous?.available) return next;
  // How old the reading is: its own newest measurement, else the moment the
  // server read it (an engine that prints no per-account time).
  const readAt = newestReadingTime(previous) ?? Date.parse(previous.fetchedAt);
  // A reading too old to describe the present is not worth keeping on screen.
  if (Number.isFinite(readAt) && now - readAt > LAST_GOOD_MAX_AGE_MS) return next;
  return withOutdatedReadings(
    {
      ...previous,
      stale: true,
      refreshFailed: previous.refreshFailed ?? { at: new Date(now).toISOString(), reason: next.reason?.trim() || "the usage read failed" },
    },
    now,
  );
}
