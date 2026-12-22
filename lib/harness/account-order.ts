import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import path from "path";
import type { OmpCredentialRow } from "./omp-credentials";

/**
 * The order of a provider's accounts: which one is Primary, Secondary, …
 *
 * omp has no such order. It lists credentials by row id, and signing in again
 * after a login ended inserts a NEW row and deletes the old one, so numbering
 * by row id moved the account the owner calls Primary to the end every time
 * its sign-in expired. Cody therefore remembers the order by ACCOUNT:
 *
 * - an account seen before keeps its place, whatever its row id is now;
 * - an account never seen goes last;
 * - `moveAccountFirst` is the owner's choice (Settings › Providers).
 *
 * An account that is gone stays remembered, so signing in to it again puts it
 * back where it was. Only `listOmpCredentials` reads this: every other surface
 * takes the order its rows come in. It names accounts; it does not decide which
 * one omp uses (omp ranks them by quota).
 */

const STORE_FILE = "cody-account-order.json";
/** Remembered accounts per provider; the oldest absent ones go first. */
const MAX_REMEMBERED = 20;

/** `pin` is omp's digest of account + organisation: exact, but absent on a disabled row, where `identity` stands in. */
interface RememberedAccount { pin: string | null; identity: string | null }
export type AccountOrder = Record<string, RememberedAccount[]>;

const identityOf = (row: OmpCredentialRow): string | null => row.identity?.trim().toLowerCase() || null;

/** Which remembered place each row holds. A digest match wins; an identity match counts only where one side has no digest. */
function placeRows(rows: readonly OmpCredentialRow[], remembered: readonly RememberedAccount[]): Map<OmpCredentialRow, number> {
  const places = new Map<OmpCredentialRow, number>();
  const taken = new Set<number>();
  const claim = (row: OmpCredentialRow, match: (entry: RememberedAccount) => boolean) => {
    if (places.has(row)) return;
    const index = remembered.findIndex((entry, at) => !taken.has(at) && match(entry));
    if (index < 0) return;
    places.set(row, index);
    taken.add(index);
  };
  for (const row of rows) if (row.pinHash) claim(row, (entry) => entry.pin === row.pinHash);
  for (const row of rows) {
    const identity = identityOf(row);
    if (identity) claim(row, (entry) => entry.identity === identity && (entry.pin === null || row.pinHash === null));
  }
  return places;
}

/** Rows in the remembered order, and the order to remember next (the same object when nothing changed). A provider's
 * accounts trade places only among themselves; a row nothing names (an API key) stays where omp listed it. Pure. */
export function applyAccountOrder(rows: readonly OmpCredentialRow[], order: AccountOrder): { rows: OmpCredentialRow[]; order: AccountOrder } {
  const byProvider = new Map<string, OmpCredentialRow[]>();
  for (const row of rows) if (row.pinHash || identityOf(row)) byProvider.set(row.provider, [...(byProvider.get(row.provider) ?? []), row]);
  const next: AccountOrder = { ...order };
  let changed = false;
  const ordered = [...rows];
  for (const [provider, group] of byProvider) {
    const known = order[provider] ?? [];
    // One account has no order to keep.
    if (group.length < 2 && known.length === 0) continue;
    const places = placeRows(group, known);
    const remembered = [...known];
    for (const row of group) {
      const identity = identityOf(row);
      const place = places.get(row);
      if (place === undefined) {
        places.set(row, remembered.push({ pin: row.pinHash, identity }) - 1);
        changed = true;
      } else if (row.pinHash && remembered[place]!.pin !== row.pinHash) {
        remembered[place] = { pin: row.pinHash, identity };
        changed = true;
      }
    }
    const slots = group.map((row) => rows.indexOf(row));
    [...group].sort((a, b) => places.get(a)! - places.get(b)!).forEach((row, index) => { ordered[slots[index]!] = row; });
    const present = new Set(places.values());
    let excess = remembered.length - MAX_REMEMBERED;
    next[provider] = remembered.filter((_, index) => present.has(index) || excess-- <= 0);
  }
  return { rows: ordered, order: changed ? next : order };
}

/** The order with one row's account first. Pure; `rows` are the provider's current rows. */
export function withAccountFirst(rows: readonly OmpCredentialRow[], order: AccountOrder, row: OmpCredentialRow): AccountOrder {
  const known = applyAccountOrder(rows, order).order[row.provider] ?? [];
  const place = placeRows(rows.filter((other) => other.provider === row.provider), known).get(row);
  if (place === undefined || place === 0) return { ...order, [row.provider]: known };
  return { ...order, [row.provider]: [known[place]!, ...known.filter((_, index) => index !== place)] };
}

export function readAccountOrder(agentDir: string): AccountOrder {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(agentDir, STORE_FILE), "utf8"));
    const providers = parsed && typeof parsed === "object" ? (parsed as { providers?: unknown }).providers : null;
    if (!providers || typeof providers !== "object") return {};
    return Object.fromEntries(Object.entries(providers).flatMap(([provider, entries]) => Array.isArray(entries)
      ? [[provider, entries.flatMap((entry: Partial<RememberedAccount> | null): RememberedAccount[] => {
        const pin = typeof entry?.pin === "string" ? entry.pin : null;
        const identity = typeof entry?.identity === "string" ? entry.identity : null;
        return pin || identity ? [{ pin, identity }] : [];
      })]]
      : []));
  } catch {
    return {};
  }
}

export function writeAccountOrder(agentDir: string, order: AccountOrder): void {
  const target = path.join(agentDir, STORE_FILE);
  const temp = `${target}.${process.pid}.tmp`;
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(temp, JSON.stringify({ version: 1, providers: order }), { mode: 0o600 });
  renameSync(temp, target);
}
