"use client";

/**
 * The composer quota ring's popover.
 *
 * Owns the whole quota-view pipeline: the pure `buildQuotaView` transform
 * (snapshot -> what the ring and this popover say) plus the popover itself,
 * so ChatInput only ever consumes the answer (`buildQuotaView`, the handful
 * of pure predicates the model dropdown needs, and the `<QuotaPopover>`
 * component) rather than owning the machinery. Moved out of ChatInput.tsx
 * wholesale (2026-09) when the owner's screenshot — several accounts per
 * provider, several models in flight — made the old flat "one card per
 * fact" popover unreadable. The information hierarchy is now: a single hero
 * (selected model, its binding window), an Accounts list only when there is
 * more than one to disambiguate, an always-visible "also in use" list for
 * other session models, and two disclosures (saved resets, other limits)
 * collapsed by default so a rarely-needed fact never outweighs the one that
 * matters right now.
 */
import React, { useCallback, useRef, useState } from "react";
import { ChevronRight, Info, RefreshCw } from "lucide-react";
import { toast } from "@/components/ui/toast";
import { formatRelativeTime, formatResetTime, usageToneColor } from "@/lib/format";
import { QuotaBar, clampQuotaPercent } from "@/components/QuotaBar";
import { OpenRouterCredits } from "./OpenRouterCredits";
import type { UseResetCreditsResult, ResetCredit, ResetCreditAccount } from "@/hooks/useUsage";
import type { UseOpenRouterAccountResult } from "@/hooks/useOpenRouterAccount";
import { evidenceFromSessionAccount, rankProviderAccounts, rankWindowsForRing, selectBindingWindow, selectRingWindow, selectWindowsForModel, type AccountEvidence, type ModelRef } from "@/lib/usage/select";
import { resolveModelAvailability } from "@/lib/usage/availability";
import { usageProviderFor } from "@/lib/usage/provider-map";
import type { UsageAccount, UsageAccountPolicy, UsageAccountService, UsageInUseBasis, UsageSnapshot, UsageWindow, UsageWindowAmount, UsageWindowState } from "@/lib/usage/types";
import { brandAccountLabel } from "@/lib/provider-brand";
import { ProviderIcon } from "./ProviderIcon";
import { translate, useI18n } from "@/lib/i18n";
import type { SessionActiveModel } from "@/lib/session-active-models";
import { Tooltip, Collapsible, CollapsibleTrigger, CollapsiblePanel } from "./ui/primitives";
import { ConfirmDialog } from "./ui/field";
import { useSettingsOpener } from "./settings/shell-context";
import type { UsageLimitState } from "@/lib/pi-types";
import { describeUsageLimit } from "@/lib/slow-mode-state";
import { credentialProviderName } from "@/hooks/credential-notices";
import { isSignedOutCause } from "@/lib/usage/credential-health";
import { newestReadingTime, readingTimeOf } from "@/lib/usage/reading-age";
import { creditExpiryState, describeAccountPolicy, describeCreditClears, describeWindowAmount, formatCreditDate, isFiveHourIdle, providerUsesPriority, type CopyTranslate } from "@/lib/usage/quota-copy";
import { AutoSpendSection } from "./QuotaAutoSpend";

/** Stable empty list keeps quota derivation memo-friendly when no session is live. */
const NO_ACTIVE_MODELS: readonly SessionActiveModel[] = [];

export interface QuotaWindowView {
  key: string;
  label: string;
  percent: number;
  color: string;
  state: UsageWindowState;
  exhausted: boolean;
  resetsAt: string | null;
  /** Set from ONE rejected request, never measured — omp's own deadline
   *  rather than a read utilization. Surfaced as short honesty text, never
   *  silently painted like a normal reading. */
  blocked: boolean;
  /** What a money or credit meter measured ("$3.20 of $10"); absent for a plain percentage window. */
  amount?: UsageWindowAmount;
}

/** A non-selected window that constrains work still active in this session. */
export interface QuotaInUseWindowView extends QuotaWindowView {
  provider: string;
  uses: SessionActiveModel["uses"];
}

/** One quota window the ring is deliberately NOT gauging — another provider's
 *  subscription, or another model tier on this one. Reported so a spent window
 *  is never a surprise, but kept out of everything that colours the ring. */
export interface QuotaOtherWindowView {
  key: string;
  /** Engine provider id, so the row can draw its brand mark. */
  provider: string;
  /** Account label, already branded ("Codex", never "Openai Codex"). */
  account: string;
  /** That account's binding window among the ones not shown above. */
  label: string;
  percent: number;
  state: UsageWindowState;
  exhausted: boolean;
  resetsAt: string | null;
  blocked: boolean;
  amount?: UsageWindowAmount;
}

/** What the popover can say about one account beyond its quota numbers. Every
 *  field is present only when it has something to say, so an account with
 *  nothing special keeps the plain shape it always had. Raw facts, not words:
 *  the popover words them (lib/usage/quota-copy) in the reader's language. */
export interface QuotaAccountFacts {
  /** omp's routing policy for this login: which one it uses first, how much
   *  quota it keeps back, and where this one stands right now. */
  policy?: UsageAccountPolicy;
  /** Another login of this provider has a non-default priority, so this
   *  one's policy line names its priority too. */
  showPriority?: boolean;
  /** No 5-hour window is reported yet: it starts counting with the next message. */
  fiveHourIdle?: boolean;
  /** ISO time of the earlier read these numbers are carried over from; set
   *  only when the newest read left this account out. */
  windowsStaleSince?: string;
  /** The reading is too old to present as current: omp could not refresh this
   *  account, and whatever numbers remain are only what was last known. */
  outdated?: boolean;
  /** ISO time omp measured those numbers (its own report time, not when Cody
   *  read omp); set with `outdated` so the age can be told. */
  measuredAt?: string;
}

/** Facts about the whole read, present on every view so the footer never has
 *  to guess whether the numbers on screen are current. */
export interface QuotaReadFacts {
  /** The newest read failed and the numbers shown are the last good ones:
   *  `readAt` is when they were read, `at` when the refresh failed. */
  refreshFailed?: { at: string; reason: string; readAt: string };
  /** Signed-in logins omp could not read a quota for, and which providers
   *  they belong to. Never who they are: identities can be email addresses. */
  unreported?: { count: number; providers: string[] };
}

/** One account among several serving the same provider as the selected
 *  model. omp routes to exactly one at a time (`serving`); every other
 *  reports `standby`, `limited`, `signed_out` or `disabled`. Rendered only
 *  when more than one account can serve the model — a single-account
 *  provider never grows this list. `label` is a position ("Primary",
 *  "Secondary", …), never the account's raw identity, which can be an email
 *  address or an org name. */
export interface QuotaAccountRowView extends QuotaAccountFacts {
  key: string;
  label: string;
  state: UsageAccountService;
  percent: number;
  resetsAt: string | null;
  planType: string | null;
  /** Position within the provider's own account list (0 = Primary) — the
   *  same index a saved-reset account reports, so the popover can offer a
   *  "Use reset" action on a limited row without guessing from `label`. */
  position: number;
  blocked: boolean;
  /** An out-of-date account with no window left to show: its percentage is
   *  unknown, which must not read as 0%. */
  noReading?: boolean;
}

export interface QuotaKnownView extends QuotaAccountFacts, QuotaReadFacts {
  known: true;
  /** Engine provider id of the binding account, for the header's brand mark. */
  provider: string;
  percent: number;
  color: string;
  state: UsageWindowState;
  label: string;
  resetsAt: string | null;
  /** When the window that binds the model by TERM — the one ranking and the
   *  server's own "When quota resets" plan go by: exhausted, then shortest —
   *  clears. The ring's own window (`resetsAt`) can be a longer, fuller one; the
   *  Send menu's quota row keeps waiting on this one, so it never promises a
   *  time the server will not use. */
  bindingResetsAt: string | null;
  blocked: boolean;
  amount?: UsageWindowAmount;
  windows: QuotaWindowView[];
  /** Non-selected models with work in this session, always expanded. */
  inUse: QuotaInUseWindowView[];
  /** Everything the section above does not cover, de-emphasised. */
  others: QuotaOtherWindowView[];
  /** Every account able to serve the selected model's provider, in use first.
   *  Empty unless more than one account can serve it. */
  accounts: QuotaAccountRowView[];
  /** What the in-use row rests on; null when there are no account rows. */
  accountsBasis: UsageInUseBasis | null;
  fetchedAt: string | null;
  stale: boolean;
  /** Subscription name only when the engine reported one. */
  planType: string | null;
  /** Banked rate-limit resets remain separate from quota windows. */
  resetCredits: UsageAccount["resetCredits"];
}

export interface QuotaAbsentView extends QuotaReadFacts {
  known: false;
  color: string;
  /** i18n key standing in for the headline percentage's meaning. */
  titleKey: string;
  /** i18n key for the explanation under the divider, if any. */
  noteKey: string | null;
  /** i18n key for the footer's scope line. */
  scopeKey: string;
  /** Engine-supplied prose explaining the gap, when it gave one. */
  reason: string | null;
  others: QuotaOtherWindowView[];
  inUse: QuotaInUseWindowView[];
  /** Set when every account that could serve the selected model's provider
   *  is unusable: its login expired and omp disabled it, or omp turned it
   *  off for another reason. Either way the only fix is signing in again.
   *  The ring wears the warning dot and the popover links to Settings ›
   *  Providers on `provider` (a usage-provider id). */
  signedOut?: { provider: string };
  /** ISO time of the newest reading behind an out-of-date view
   *  (QUOTA_OUTDATED); the age the ring and the popover quote. */
  outdatedSince?: string;
  /** Set only on the out-of-date view: the selected model's provider and its
   *  accounts, so the logins that still have a reading are not hidden behind
   *  the one that does not. */
  provider?: string;
  accounts?: QuotaAccountRowView[];
  accountsBasis?: UsageInUseBasis | null;
}

/** What the ring and the popover's quota half should say. A missing signal is
 *  a distinct shape — never a zero-percent reading — so nothing downstream can
 *  accidentally paint "0%" over an engine that simply does not report limits. */
export type QuotaView = QuotaKnownView | QuotaAbsentView;

/** The engine answered and reported no plan limits at all. Only reachable from
 *  an actual response — nothing else may claim this about an engine. */
const QUOTA_UNREPORTED: QuotaAbsentView = {
  known: false,
  color: "var(--text-muted)",
  titleKey: "usage.notReported",
  noteKey: "usage.notReportedNote",
  scopeKey: "usage.noQuotaSignal",
  reason: null,
  inUse: [],
  others: [],
};

/** No quota-reporting account serves the selected model's provider at all — a
 *  local runtime, say. Nothing this model spends is metered anywhere. */
const QUOTA_MODEL_UNMETERED: QuotaAbsentView = {
  known: false,
  color: "var(--text-muted)",
  titleKey: "usage.modelUnmetered",
  noteKey: "usage.modelUnmeteredNote",
  scopeKey: "usage.modelUnmeteredScope",
  reason: null,
  inUse: [],
  others: [],
};

/** The provider meters spend as a PREPAID BALANCE rather than a refilling
 *  window (OpenRouter). Saying "no plan limits" here would be false — money
 *  runs out, and it is the hardest limit there is — so the ring stays blank
 *  (there is no honest percentage of a balance the user can top up) while the
 *  credit section below states the real number. */
const QUOTA_MODEL_PREPAID: QuotaAbsentView = {
  known: false,
  color: "var(--text-muted)",
  titleKey: "usage.prepaidTitle",
  noteKey: null,
  scopeKey: "usage.prepaidScope",
  reason: null,
  inUse: [],
  others: [],
};

/** The selected model's provider has accounts, but none Cody can use is left:
 *  every login ended. Not a silence about limits — the quota cannot be read
 *  until the owner signs in again, and saying that is the whole point. The
 *  caller adds `signedOut` with the provider the link needs. */
const QUOTA_SIGNED_OUT: QuotaAbsentView = {
  known: false,
  color: "var(--status-warning)",
  titleKey: "usage.signedOutTitle",
  noteKey: "usage.signedOutNote",
  scopeKey: "usage.signedOutScope",
  reason: null,
  inUse: [],
  others: [],
};

/** Like QUOTA_SIGNED_OUT, but omp itself turned every login off for a reason
 *  that is not an ended sign-in (removed, replaced, switched off by an
 *  operator). Nothing can be read or spent, so it must not look like silence
 *  about limits, but it is not offered a sign-in either: there is no
 *  `signedOut` on it, so the ring wears no sign-in dot and the popover no
 *  button. The warning colour and the words are the whole message. */
const QUOTA_DISABLED: QuotaAbsentView = {
  known: false,
  color: "var(--status-warning)",
  titleKey: "usage.disabledTitle",
  noteKey: "usage.disabledNote",
  scopeKey: "usage.disabledScope",
  reason: null,
  inUse: [],
  others: [],
};

/** The account serving the selected model has no reading recent enough to
 *  show: omp could not refresh it (Claude's usage endpoint rate-limits bursts,
 *  a damaged saved cache cannot keep a new report) and what it last measured
 *  has since reset. The plan is metered — its CURRENT state is just unknown,
 *  which is neither "0%" nor "unmetered", so the ring stays blank and says so. */
const QUOTA_OUTDATED: QuotaAbsentView = {
  known: false,
  color: "var(--status-warning)",
  titleKey: "usage.outdatedTitle",
  noteKey: "usage.outdatedNote",
  scopeKey: "usage.outdatedScope",
  reason: null,
  inUse: [],
  others: [],
};

/** Providers that bill a prepaid balance instead of a refilling plan window,
 *  and therefore have a credit balance worth reading. Exported so the composer
 *  gates its OpenRouter poll on the SAME predicate the quota view branches on:
 *  a model that shows the prepaid state must be a model whose balance was
 *  fetched, or the popover says "prepaid" and then shows nothing. */
export function isPrepaidProvider(provider: string | null | undefined): boolean {
  return typeof provider === "string" && provider.trim().toLowerCase() === "openrouter";
}

/**
 * Whether the model picker should mark one option as spent, for ANY engine.
 *
 * `resolveModelAvailability` is already account-aware — a model reads
 * "exhausted" only when every account able to serve it is, so a healthy
 * sibling account never earns a mark here. This only adds the engine→provider
 * translation on top, and only marks on a positive "exhausted" verdict:
 * "unknown" (no mapping, or the snapshot has nothing to say) and "warning"
 * both render nothing extra, same as a model with quota on another account.
 * So does "unavailable" (every login of the provider is signed out or turned
 * off): that is a login problem the ring and popover already spell out for
 * the SELECTED model, not a spent limit, so the picker never grays out or
 * blocks a model whose login the owner may fix a moment later.
 */
export function modelLimitReached(
  snapshot: UsageSnapshot | null | undefined,
  engineId: string | null | undefined,
  optProvider: string,
  optModelId: string,
): { resetsAt: string | null } | null {
  if (!snapshot?.available) return null;
  const usageProvider = usageProviderFor(engineId, optProvider);
  if (!usageProvider) return null;
  const availability = resolveModelAvailability(snapshot, usageProvider, optModelId);
  return availability.state === "exhausted" ? { resetsAt: availability.resetsAt ?? null } : null;
}

/** The provider DOES report quota and none of it constrains this model (every
 *  window it reports is scoped to another model tier). Emphatically not the
 *  same as "no limits reported": the quota exists, it just cannot stop this
 *  model, and saying the former would hide a real limit the next model hits. */
const QUOTA_MODEL_UNCONSTRAINED: QuotaAbsentView = {
  known: false,
  color: "var(--text-muted)",
  titleKey: "usage.modelUnconstrained",
  noteKey: "usage.modelUnconstrainedNote",
  scopeKey: "usage.modelUnconstrainedScope",
  reason: null,
  inUse: [],
  others: [],
};

/** Cody never got an answer: the first read has not landed, or the last one
 *  failed (server restarting, proxy error page). Says nothing about the
 *  engine's limits, because nothing has established anything about them. */
const QUOTA_UNAVAILABLE: QuotaAbsentView = {
  known: false,
  color: "var(--text-muted)",
  titleKey: "usage.unavailableTitle",
  noteKey: "usage.unavailableNote",
  scopeKey: "usage.unavailableScope",
  reason: null,
  inUse: [],
  others: [],
};

/** A read is out and nothing has come back yet. */
const QUOTA_CHECKING: QuotaAbsentView = {
  known: false,
  color: "var(--text-muted)",
  titleKey: "usage.checking",
  noteKey: null,
  scopeKey: "usage.checkingScope",
  reason: null,
  inUse: [],
  others: [],
};

/** Machine reason codes ("engine_unsupported") must not reach the popover;
 *  only a sentence the server actually wrote for a human does. */
function readableReason(reason: string | null | undefined): string | null {
  if (typeof reason !== "string") return null;
  const trimmed = reason.trim();
  return trimmed.includes(" ") && trimmed.length <= 200 ? trimmed : null;
}

/** Severity ranking for the de-emphasised list: a refused window outranks a
 *  merely-full one, exactly as lib/usage/select ranks the binding one. */
const OTHER_STATE_RANK: Record<UsageWindowState, number> = { exhausted: 2, warning: 1, ok: 0 };

function accountWindowKey(accountIndex: number, account: UsageAccount, window: Pick<UsageWindow, "id">): string {
  return accountIndex + ":" + account.provider + ":" + window.id;
}

/** "Primary" / "Secondary" / "Account {n}" — never the raw identity, which
 *  can be an email address or an organization name the composer must not
 *  print. */
function accountPositionLabel(position: number): string {
  if (position === 0) return translate("usage.accountPrimary");
  if (position === 1) return translate("usage.accountSecondary");
  return translate("usage.accountNth", { n: position + 1 });
}

/** Brand name, plus a position discriminator when this account's provider
 *  has more than one — e.g. "Claude · Secondary". Built from the provider id
 *  and ORIGINAL snapshot position only, so it never touches `label`/`identity`. */
function brandedAccountLabel(accounts: UsageAccount[], account: UsageAccount): string {
  const branded = brandAccountLabel(account.provider, account.provider);
  // A provider with no brand of its own (Antigravity) reads as the engine's label, not its raw id.
  const brand = branded === account.provider ? account.label : branded;
  const siblings = accounts.filter((candidate) => candidate.provider === account.provider);
  return siblings.length > 1 ? `${brand} · ${accountPositionLabel(siblings.indexOf(account))}` : brand;
}

/** Tone for each per-account state dot — accent for the account in use,
 *  muted for a healthy standby, the shared error tone for anything blocked
 *  (limited or disabled alike), and the warning tone for a signed-out one:
 *  unlike a spent window the owner can fix it, right now. */
const ACCOUNT_STATE_COLOR: Record<UsageAccountService, string> = {
  in_use: "var(--accent)",
  standby: "var(--text-muted)",
  limited: "var(--status-error)",
  disabled: "var(--status-error)",
  signed_out: "var(--status-warning)",
};

/** i18n key for each per-account state, used as the dot's accessible name —
 *  the dot's colour carries the state visually, this carries it for anyone
 *  who cannot see colour. */
const ACCOUNT_STATE_LABEL_KEYS: Record<UsageAccountService, string> = {
  in_use: "usage.accountInUse",
  standby: "usage.accountStandby",
  limited: "usage.accountLimited",
  disabled: "usage.accountDisabled",
  signed_out: "usage.accountSignedOut",
};

/** What "In use" rests on, now surfaced through the Accounts header's info
 *  tooltip rather than an always-visible paragraph. */
const ACCOUNT_BASIS_NOTE_KEYS: Record<UsageInUseBasis, string> = {
  session: "usage.accountsBasisSession",
  recent: "usage.accountsBasisRecent",
  expected: "usage.accountsBasisExpected",
};

function isSelectedModel(active: SessionActiveModel, selected: ModelRef): boolean {
  return active.provider.trim().toLocaleLowerCase() === selected.provider.trim().toLocaleLowerCase()
    && active.modelId.trim() === selected.modelId.trim();
}

function mergeModelUses(target: SessionActiveModel["uses"], incoming: SessionActiveModel["uses"]): void {
  for (const use of incoming) {
    if (!target.some((candidate) => candidate.kind === use.kind && candidate.label === use.label)) {
      target.push({ kind: use.kind, label: use.label });
    }
  }
}

/** `{ amount }` only when the window measured one, so a plain percentage
 *  window keeps exactly the shape it always had. */
function amountOf(window: Pick<UsageWindow, "amount">): { amount?: UsageWindowAmount } {
  return window.amount ? { amount: window.amount } : {};
}

/** The routing and freshness facts worth a line under one account. Only the
 *  ones that have something to say are set, so a login on omp's default
 *  policy with a live 5-hour window keeps its plain shape. */
function accountFacts(accounts: readonly UsageAccount[], account: UsageAccount): QuotaAccountFacts {
  const facts: QuotaAccountFacts = {};
  const showPriority = providerUsesPriority(accounts, account.provider);
  // Asking for the words (with the keys standing in as the translation) is
  // how this knows what is worth saying: the default policy says nothing.
  if (account.policy && describeAccountPolicy(account.policy, (key) => key, { showPriority })) {
    facts.policy = account.policy;
    if (showPriority) facts.showPriority = true;
  }
  // An old reading cannot say whether the 5-hour window has started, nor is
  // "carried over from an earlier read" the whole story: it says it is out of
  // date, with the age of the numbers, instead.
  if (account.outdated) {
    facts.outdated = true;
    const measured = readingTimeOf(account);
    if (measured !== null) facts.measuredAt = new Date(measured).toISOString();
  } else {
    if (isFiveHourIdle(account)) facts.fiveHourIdle = true;
    if (typeof account.windowsStaleSince === "string") facts.windowsStaleSince = account.windowsStaleSince;
  }
  return facts;
}

/** What the whole read says about itself, added to whichever view came out:
 *  a refresh that failed (the numbers are the last good ones) and stored
 *  logins omp could not read. Providers only — never who the logins are. */
function withReadFacts(view: QuotaView, snapshot: UsageSnapshot): QuotaView {
  const facts: QuotaReadFacts = {};
  const failure = snapshot.refreshFailed;
  if (failure && typeof failure.at === "string") {
    facts.refreshFailed = { at: failure.at, reason: failure.reason, readAt: snapshot.fetchedAt };
  }
  const unreported = snapshot.unreportedAccounts ?? [];
  if (unreported.length > 0) {
    facts.unreported = { count: unreported.length, providers: [...new Set(unreported.map((account) => account.provider))] };
  }
  return facts.refreshFailed || facts.unreported ? { ...view, ...facts } : view;
}

/**
 * Windows for concrete non-selected models with attributable session work.
 * A shared provider window is rendered once with every reason it is active;
 * tiered windows remain separate, exactly like the selected model's rows.
 */
function buildInUseWindows(
  accounts: UsageAccount[],
  primary: { account: UsageAccount; windows: UsageWindow[] } | null,
  activeModels: readonly SessionActiveModel[],
  selectedModel: ModelRef,
  nameWindow: (account: UsageAccount, windowLabel: string) => string,
  evidenceFor: (provider: string) => AccountEvidence,
): QuotaInUseWindowView[] {
  const primaryAccountIndex = primary ? accounts.indexOf(primary.account) : -1;
  const primaryKeys = new Set(
    primary && primaryAccountIndex >= 0
      ? primary.windows.map((window) => accountWindowKey(primaryAccountIndex, primary.account, window))
      : [],
  );
  const rows = new Map<string, QuotaInUseWindowView>();

  for (const active of activeModels) {
    if (isSelectedModel(active, selectedModel) || active.uses.length === 0) continue;
    // Subagents inherit their parent's account affinity (omp copies it at
    // spawn), so the conversation's evidence applies to their models too.
    const match = selectWindowsForModel(accounts, active, evidenceFor(active.provider));
    if (!match) continue;
    const accountIndex = accounts.indexOf(match.account);
    if (accountIndex < 0) continue;

    for (const quotaWindow of match.windows) {
      const key = accountWindowKey(accountIndex, match.account, quotaWindow);
      if (primaryKeys.has(key)) continue;
      const existing = rows.get(key);
      if (existing) {
        mergeModelUses(existing.uses, active.uses);
        continue;
      }
      const percent = clampQuotaPercent(quotaWindow.utilization);
      rows.set(key, {
        key,
        provider: match.account.provider,
        label: nameWindow(match.account, quotaWindow.label),
        percent,
        color: usageToneColor(percent, quotaWindow.state),
        state: quotaWindow.state,
        exhausted: quotaWindow.state === "exhausted",
        resetsAt: quotaWindow.resetsAt,
        blocked: quotaWindow.source === "block",
        ...amountOf(quotaWindow),
        uses: active.uses.map((use) => ({ kind: use.kind, label: use.label })),
      });
    }
  }

  return [...rows.values()].sort((a, b) => (
    (OTHER_STATE_RANK[b.state] ?? 0) - (OTHER_STATE_RANK[a.state] ?? 0) || b.percent - a.percent
  ));
}

/**
 * Everything the selected model and the active-session rows do not cover,
 * one binding row per account. These limits remain visible, but explicitly
 * cannot stop the selected model.
 */
function buildOtherWindows(
  accounts: UsageAccount[],
  primary: { account: UsageAccount; windows: UsageWindow[] } | null,
  inUseKeys: ReadonlySet<string>,
  excludeProvider: string | null = null,
): QuotaOtherWindowView[] {
  const primaryAccountIndex = primary ? accounts.indexOf(primary.account) : -1;
  const primaryKeys = new Set(
    primary && primaryAccountIndex >= 0
      ? primary.windows.map((window) => accountWindowKey(primaryAccountIndex, primary.account, window))
      : [],
  );
  const rows: QuotaOtherWindowView[] = [];
  accounts.forEach((account, index) => {
    if (!account) return;
    if (excludeProvider !== null && account.provider === excludeProvider) return;
    const leftover = (account.windows ?? []).filter((window): window is UsageWindow => (
      Boolean(window)
      && !primaryKeys.has(accountWindowKey(index, account, window))
      && !inUseKeys.has(accountWindowKey(index, account, window))
    ));
    // Same pick as the ring's own, so the row a user reads first is the one
    // that threatens them most on that account.
    const pick = selectRingWindow([{ ...account, windows: leftover }]);
    if (!pick) return;
    rows.push({
      key: accountWindowKey(index, account, pick.window),
      provider: account.provider,
      account: brandedAccountLabel(accounts, account),
      label: pick.window.label,
      percent: clampQuotaPercent(pick.window.utilization),
      state: pick.window.state,
      exhausted: pick.window.state === "exhausted",
      resetsAt: pick.window.resetsAt,
      blocked: pick.window.source === "block",
      ...amountOf(pick.window),
    });
  });
  return rows.sort((a, b) => (
    (OTHER_STATE_RANK[b.state] ?? 0) - (OTHER_STATE_RANK[a.state] ?? 0) || b.percent - a.percent
  ));
}

/** Turns the usage snapshot into the ring's states. Pure, so the thresholds and
 *  the absence cases are testable without a DOM.
 *
 *  Quota is per provider, so the ring answers for the SELECTED model: an
 *  exhausted week on another provider says nothing about whether this model can
 *  run, and letting it drive the ring makes the gauge scream about a resource
 *  the conversation does not spend. With no model selected there is nothing to
 *  scope to, and the account-wide reading stands.
 *
 *  Absence comes in five flavours and they must not be conflated: still
 *  checking, could-not-read (never loaded, or the last read failed), the engine
 *  having genuinely answered "no limits here", this model's provider reporting
 *  no limits, and this model's provider reporting limits none of which apply to
 *  it. Only an actual answer is entitled to say anything about the engine. */
export function buildQuotaView(
  snapshot: UsageSnapshot | null,
  loading: boolean,
  failed = false,
  model?: ModelRef | null,
  activeModels: readonly SessionActiveModel[] = NO_ACTIVE_MODELS,
): QuotaView {
  const view = buildQuotaViewCore(snapshot, loading, failed, model, activeModels);
  return snapshot ? withReadFacts(view, snapshot) : view;
}

/** The view for one snapshot, before the facts about the read itself are added. */
function buildQuotaViewCore(
  snapshot: UsageSnapshot | null,
  loading: boolean,
  failed = false,
  model?: ModelRef | null,
  activeModels: readonly SessionActiveModel[] = NO_ACTIVE_MODELS,
): QuotaView {
  if (!snapshot) {
    // A first read still in flight says "checking"; once one has failed, the
    // retries keep saying "could not read" rather than flipping back to
    // "checking" every poll. Neither one may speak for the engine.
    if (loading && !failed) return QUOTA_CHECKING;
    return QUOTA_UNAVAILABLE;
  }
  const accounts = snapshot.accounts ?? [];
  if (!snapshot.available || accounts.length === 0) {
    return { ...QUOTA_UNREPORTED, reason: readableReason(snapshot.reason) };
  }
  // Every account the engine reports is unlimited (a local runtime, say):
  // there is no quota to gauge, which is different from having no signal.
  if (accounts.every((account) => account.unlimited)) {
    return {
      known: false,
      color: "var(--text-muted)",
      titleKey: "usage.unlimitedTitle",
      noteKey: "usage.unlimitedNote",
      scopeKey: "usage.unlimited",
      reason: readableReason(snapshot.reason),
      inUse: [],
      others: [],
    };
  }

  // One account needs no disambiguation; several do, so each window carries
  // the account it belongs to — under its brand name, which is how the owner
  // knows the subscription ("Claude", not "Anthropic").
  const multipleAccounts = accounts.length > 1;
  const nameWindow = (account: UsageAccount, windowLabel: string) => {
    if (!multipleAccounts) return windowLabel;
    const accountLabel = brandedAccountLabel(accounts, account);
    return accountLabel ? `${accountLabel} · ${windowLabel}` : windowLabel;
  };

  if (model) {
    const evidenceFor = (provider: string) => evidenceFromSessionAccount(snapshot.sessionAccounts?.[provider]);
    const ranks = rankProviderAccounts(accounts, model.provider, model.modelId, evidenceFor(model.provider));
    // The ring reads the account in use (ranks[0]); taking it from the same
    // ranking the list below renders guarantees they name the same account.
    const match = ranks[0] ? { account: ranks[0].account, windows: ranks[0].windows } : null;
    // The ring shows the window that most threatens the model (see
    // `selectRingWindow`), not the one that binds it by term. Ranked once here,
    // the ring, the hero and the list below it name the same window.
    const ringWindows = match ? rankWindowsForRing(match.windows) : [];
    const modelBinding = ringWindows[0] ?? null;
    const inUse = buildInUseWindows(accounts, match, activeModels, model, nameWindow, evidenceFor);
    // Only worth listing when more than one account can actually serve this
    // model — a single-account provider has nothing to disambiguate.
    const providerAccounts = accounts.filter((account) => account.provider === model.provider);
    const accountRows: QuotaAccountRowView[] = providerAccounts.length > 1
      ? ranks.map((rank) => {
          // Each row reads its account the way the ring reads the serving one
          // (the window that most threatens it), so the row in use always
          // agrees with the hero. The ORDER of the rows stays omp's rotation.
          const shown = rankWindowsForRing(rank.windows)[0] ?? null;
          return {
            key: rank.account.id,
            label: accountPositionLabel(providerAccounts.indexOf(rank.account)),
            state: rank.state,
            percent: clampQuotaPercent(shown?.utilization ?? 0),
            resetsAt: shown?.resetsAt ?? null,
            planType: rank.account.planType,
            position: providerAccounts.indexOf(rank.account),
            blocked: shown?.source === "block",
            ...(rank.account.outdated && !shown ? { noReading: true } : {}),
            ...accountFacts(accounts, rank.account),
          };
        })
      : [];
    const accountsBasis = accountRows.length > 0 ? (ranks.find((rank) => rank.state === "in_use")?.basis ?? null) : null;
    const others = buildOtherWindows(
      accounts,
      match,
      new Set(inUse.map((entry) => entry.key)),
      accountRows.length > 1 ? model.provider : null,
    );
    const reason = readableReason(snapshot.reason);

    if (!match || !modelBinding) {
      // A prepaid gateway is not a silence at all — it meters spend, just not
      // in windows. It has to be checked BEFORE the unmetered fallback, which
      // would otherwise claim "nothing it runs counts against a quota" about
      // an account that is literally spending money per token.
      if (isPrepaidProvider(model.provider)) return { ...QUOTA_MODEL_PREPAID, inUse, others };
      // Every login that could serve this provider has ended. Signing in
      // again is the one fix, so say that rather than "unmetered" — and name
      // the provider so the popover can open Settings on it.
      const lead = ranks[0];
      if (lead?.state === "signed_out") {
        return { ...QUOTA_SIGNED_OUT, signedOut: { provider: lead.account.provider }, inUse, others };
      }
      // Another cause: omp itself turned every login off. Said plainly, never
      // as "unmetered", and never with a sign-in the owner may not want.
      if (lead?.state === "disabled") {
        return { ...QUOTA_DISABLED, inUse, others };
      }
      // The account that would serve this model has an old reading with
      // nothing left that still applies: its quota exists but its current
      // state is unknown. Said as that — never "unmetered", never 0%.
      if (match?.account.outdated) {
        const since = accountFacts(accounts, match.account).measuredAt;
        return {
          ...QUOTA_OUTDATED,
          ...(since ? { outdatedSince: since } : {}),
          reason,
          provider: match.account.provider,
          accounts: accountRows,
          accountsBasis,
          inUse,
          others,
        };
      }
      // Three different silences, and the copy has to tell them apart: no
      // account serves this provider / the account is unmetered / the account
      // reports quota that all belongs to other models.
      const providerReportsQuota = match !== null
        && match.account.unlimited !== true
        && (match.account.windows ?? []).some(Boolean);
      return providerReportsQuota
        ? { ...QUOTA_MODEL_UNCONSTRAINED, reason, inUse, others }
        : { ...QUOTA_MODEL_UNMETERED, reason, inUse, others };
    }

    const accountIndex = accounts.indexOf(match.account);
    const modelPercent = clampQuotaPercent(modelBinding.utilization);
    return {
      known: true,
      provider: match.account.provider,
      percent: modelPercent,
      color: usageToneColor(modelPercent, modelBinding.state),
      state: modelBinding.state,
      label: nameWindow(match.account, modelBinding.label),
      resetsAt: modelBinding.resetsAt,
      // What a scheduled message waits on is the window that clears first (the
      // order ranking and the server's own plan use), which can be a shorter
      // one than the window the ring is showing.
      bindingResetsAt: match.windows[0]?.resetsAt ?? null,
      blocked: modelBinding.source === "block",
      ...amountOf(modelBinding),
      ...accountFacts(accounts, match.account),
      // Most worrying first, the ring's own window leading: the row a user
      // reads first is the one that threatens them most.
      windows: ringWindows.map((quotaWindow) => {
        const percent = clampQuotaPercent(quotaWindow.utilization);
        return {
          key: `${accountIndex}:${match.account.provider}:${quotaWindow.id}`,
          label: nameWindow(match.account, quotaWindow.label),
          percent,
          color: usageToneColor(percent, quotaWindow.state),
          state: quotaWindow.state,
          exhausted: quotaWindow.state === "exhausted",
          resetsAt: quotaWindow.resetsAt,
          blocked: quotaWindow.source === "block",
          ...amountOf(quotaWindow),
        };
      }),
      others,
      accounts: accountRows,
      accountsBasis,
      inUse,
      fetchedAt: snapshot.fetchedAt ?? null,
      stale: snapshot.stale === true,
      planType: match.account.planType,
      resetCredits: match.account.resetCredits,
    };
  }

  // The ring shows the window that most threatens the accounts (see
  // `selectRingWindow`); the list below still carries every window.
  const shown = selectRingWindow(accounts);
  if (!shown) {
    // Nothing to gauge because no login can be used is not the engine having
    // reported no limits: say what is wrong, and where it is fixed.
    const unusable = accounts.filter((account) => account.disabled);
    if (unusable.length > 0 && unusable.length === accounts.length) {
      const endedLogin = unusable.find((account) => isSignedOutCause(account.disabled?.cause));
      return endedLogin ? { ...QUOTA_SIGNED_OUT, signedOut: { provider: endedLogin.provider } } : QUOTA_DISABLED;
    }
    // Every reading is too old to gauge and nothing of it is left: the
    // engine did report limits — it is the numbers that stopped being current.
    const outdatedAccounts = accounts.filter((account) => account.outdated);
    if (outdatedAccounts.length > 0) {
      const newest = newestReadingTime({ accounts: outdatedAccounts });
      return {
        ...QUOTA_OUTDATED,
        ...(newest !== null ? { outdatedSince: new Date(newest).toISOString() } : {}),
        reason: readableReason(snapshot.reason),
      };
    }
    return { ...QUOTA_UNREPORTED, reason: readableReason(snapshot.reason) };
  }

  const windows: QuotaWindowView[] = accounts
    // Window ids are unique only WITHIN an account, so two subscriptions on
    // one provider can report the same id. The row key carries the account's
    // position too — the list is re-sorted on every refresh, and duplicate
    // keys freeze the second account's row on stale numbers.
    .flatMap((account, accountIndex) => (account.windows ?? []).map((quotaWindow) => {
      const percent = clampQuotaPercent(quotaWindow.utilization);
      return {
        key: `${accountIndex}:${account.provider}:${quotaWindow.id}`,
        label: nameWindow(account, quotaWindow.label),
        percent,
        color: usageToneColor(percent, quotaWindow.state),
        state: quotaWindow.state,
        exhausted: quotaWindow.state === "exhausted",
        resetsAt: quotaWindow.resetsAt,
        blocked: quotaWindow.source === "block",
        ...amountOf(quotaWindow),
      };
    }))
    .sort((a, b) => b.percent - a.percent);

  const percent = clampQuotaPercent(shown.window.utilization);
  return {
    known: true,
    provider: shown.account.provider,
    percent,
    color: usageToneColor(percent, shown.window.state),
    state: shown.window.state,
    label: nameWindow(shown.account, shown.window.label),
    resetsAt: shown.window.resetsAt,
    bindingResetsAt: selectBindingWindow(accounts)?.window.resetsAt ?? null,
    blocked: shown.window.source === "block",
    ...amountOf(shown.window),
    ...accountFacts(accounts, shown.account),
    windows,
    // The account-wide list above already shows every window there is.
    inUse: [],
    others: [],
    accounts: [],
    accountsBasis: null,
    fetchedAt: snapshot.fetchedAt ?? null,
    stale: snapshot.stale === true,
    planType: shown.account.planType,
    resetCredits: shown.account.resetCredits,
  };
}

/** Usage-window labels are presentation text, unlike opaque plan and model
 * identifiers. Give case-aware locales a readable capital to every visible
 * window segment without changing the reported value itself. */
function formatQuotaLabel(label: string, locale: string): string {
  return label.replace(/(^|·\s*)(\p{Ll})/gu, (_match, prefix: string, letter: string) => prefix + letter.toLocaleUpperCase(locale));
}

/** The small print after a window's percentage: what a money or credit meter
 *  measured ("$3.20 of $10"), the honesty tag for a window omp only knows from
 *  one rejected request, and when it resets. */
function windowMeta(
  entry: { blocked: boolean; resetsAt: string | null; amount?: UsageWindowAmount },
  locale: string,
  now: number,
  t: CopyTranslate,
): string | null {
  const resetTime = formatResetTime(entry.resetsAt, locale, now);
  return [
    describeWindowAmount(entry.amount, locale, t),
    entry.blocked ? t("usage.blockedTag") : null,
    resetTime ? t("usage.resetsAt", { time: resetTime }) : null,
  ].filter(Boolean).join(" · ") || null;
}

/** "Claude and Codex": provider ids as the owner knows them. */
function listProviderNames(providers: readonly string[], locale: string): string {
  return new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(providers.map(credentialProviderName));
}

/* ────────────────────────── Presentational rows ────────────────────────── */

/** One compact quota line: label, percent, an optional trailing meta fragment
 *  (reset time, block honesty), an optional secondary attribution line, and
 *  its own mini meter. Every de-emphasised or "also in use" row in the
 *  popover is one of these at a different volume — never a separate card. */
function WindowLine({
  icon,
  label,
  percent,
  color,
  metaText,
  subText,
  muted = false,
  meterHeight = 3,
}: {
  icon?: React.ReactNode;
  label: string;
  percent: number;
  color: string;
  metaText?: string | null;
  subText?: string | null;
  muted?: boolean;
  meterHeight?: number;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 5, minWidth: 0, overflow: "hidden" }}>
        {icon}
        <span style={{ flexShrink: 0, fontSize: 11, fontWeight: 600, color: muted ? "var(--text-dim)" : "var(--text-muted)" }}>
          {label}
        </span>
        <span style={{ flexShrink: 0, fontSize: 11, fontWeight: 700, color, fontVariantNumeric: "tabular-nums" }}>
          {`${Math.round(percent)}%`}
        </span>
        {metaText && (
          <span title={metaText} style={{ flex: 1, minWidth: 0, fontSize: 11, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {`· ${metaText}`}
          </span>
        )}
      </div>
      {subText && (
        <div style={{ fontSize: 11, lineHeight: 1.3, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {subText}
        </div>
      )}
      <QuotaBar percent={percent} color={color} height={meterHeight} dimmed={muted} />
    </div>
  );
}

/** A small warning tag: "Expires soon". */
function ExpiresSoonPill({ label, testId }: { label: string; testId: string }) {
  return (
    <span
      data-testid={testId}
      style={{ flexShrink: 0, padding: "0 6px", border: "1px solid var(--status-warning)", borderRadius: 999, color: "var(--status-warning)", fontSize: 10, fontWeight: 700, lineHeight: "15px", whiteSpace: "nowrap" }}
    >
      {label}
    </span>
  );
}

/** The quiet lines under an account: how omp routes to it, that its 5-hour
 *  window has not started yet, and that its numbers are carried over from an
 *  earlier read. Each shows only when it has something to say. */
function AccountFactLines({
  facts,
  locale,
  now,
  t,
  inset = 0,
  marginTop = 0,
}: {
  facts: QuotaAccountFacts;
  locale: string;
  now: number;
  t: CopyTranslate;
  /** Left padding in px, so the lines under an Accounts row line up with its label. */
  inset?: number;
  /** Space above the block, for when it follows other hero lines. */
  marginTop?: number;
}) {
  const policy = describeAccountPolicy(facts.policy, t, { showPriority: facts.showPriority });
  const asOf = facts.windowsStaleSince ? formatResetTime(facts.windowsStaleSince, locale, now) : null;
  const outdatedAgo = facts.outdated && facts.measuredAt ? formatRelativeTime(facts.measuredAt, locale, now) : null;
  if (!policy && !facts.fiveHourIdle && !asOf && !facts.outdated) return null;
  const line: React.CSSProperties = { fontSize: 11, lineHeight: 1.35, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 1, paddingLeft: inset, marginTop, minWidth: 0 }}>
      {policy && <div data-testid="quota-account-policy" title={policy.detail} style={line}>{policy.line}</div>}
      {facts.outdated && (
        <div data-testid="quota-reading-outdated" title={t("usage.outdatedReadingDetail")} style={{ ...line, color: "var(--status-warning)" }}>
          {outdatedAgo ? t("usage.outdatedReading", { ago: outdatedAgo }) : t("usage.outdatedTag")}
        </div>
      )}
      {facts.fiveHourIdle && (
        <div data-testid="quota-five-hour-idle" title={t("usage.fiveHourIdleDetail")} style={line}>{t("usage.fiveHourIdle")}</div>
      )}
      {asOf && <div data-testid="quota-windows-as-of" title={t("usage.windowsAsOfDetail")} style={line}>{t("usage.windowsAsOf", { time: asOf })}</div>}
    </div>
  );
}

/** One row in the Accounts list: a state dot, the account's position, and
 *  either its percentage or a "Limited · resets …" note in its place. A
 *  limited row with a redeemable saved reset gets a contextual "Use reset"
 *  action right on the row — the one place that shortcut belongs, since it
 *  is scoped to exactly the account it would clear. A signed-out row's note
 *  is itself the control: its login ended, and Settings › Providers is where
 *  it is signed in again. */
function AccountRow({
  account,
  reset,
  now,
  locale,
  t,
  onUseReset,
  onSignIn,
}: {
  account: QuotaAccountRowView;
  reset: ResetCreditAccount | null;
  now: number;
  locale: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUseReset: (reset: ResetCreditAccount, label: string) => void;
  onSignIn: () => void;
}) {
  const tone = ACCOUNT_STATE_COLOR[account.state];
  const resetTime = account.state === "limited" ? formatResetTime(account.resetsAt, locale, now) : null;
  const rightText = account.state === "limited"
    ? (resetTime ? t("usage.accountLimited", { time: resetTime }) : t("usage.accountLimitedNoTime"))
    : account.state === "disabled"
      ? t(ACCOUNT_STATE_LABEL_KEYS.disabled)
      // An old reading with nothing left in it: an unknown amount must not
      // read as 0%.
      : account.noReading
        ? "—"
        : null;
  // The limited state's own text has a "{time}" slot to fill, so a hover title
  // says what the state MEANS instead: omp stays on a fallback until the reset.
  const stateTitle = account.state === "limited" ? t("usage.accountLimitedTooltip") : t(ACCOUNT_STATE_LABEL_KEYS[account.state]);
  const canUseReset = account.state === "limited" && reset !== null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
        <span
          aria-hidden="true"
          title={stateTitle}
          style={{ flexShrink: 0, width: 7, height: 7, borderRadius: "50%", background: tone }}
        />
        <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {account.label}
          {/* Which account is serving has to read at a glance, not from a dot's
              hover title; limited/disabled already say so on the right. */}
          {(account.state === "in_use" || account.state === "standby") && (
            <span data-testid="quota-account-state" style={{ marginLeft: 6, fontSize: 11, color: account.state === "in_use" ? tone : "var(--text-dim)" }}>
              {t(ACCOUNT_STATE_LABEL_KEYS[account.state])}
            </span>
          )}
        </span>
        {canUseReset && (
          <button
            type="button"
            onClick={() => onUseReset(reset, account.label)}
            style={{ flexShrink: 0, padding: "1px 6px", border: "1px solid var(--border)", borderRadius: 5, background: "transparent", color: "var(--text-muted)", cursor: "pointer", fontSize: 11 }}
          >
            {t("usage.useReset")}
          </button>
        )}
        {account.state === "signed_out" ? (
          <button
            type="button"
            data-testid="quota-account-sign-in"
            title={t("usage.accountSignedOutTooltip")}
            onClick={onSignIn}
            className="ui-focus-ring"
            style={{ flexShrink: 0, padding: "1px 6px", border: `1px solid ${tone}`, borderRadius: 5, background: "transparent", color: tone, cursor: "pointer", fontSize: 11, fontWeight: 700 }}
          >
            {t(ACCOUNT_STATE_LABEL_KEYS.signed_out)}
          </button>
        ) : (
          <span
            title={account.blocked ? t("usage.blockedTag") : account.state === "limited" ? stateTitle : account.noReading ? t("usage.accountNoReading") : undefined}
            style={{ flexShrink: 0, fontSize: 11, fontWeight: 700, color: tone, fontVariantNumeric: "tabular-nums", opacity: account.outdated ? 0.6 : undefined }}
          >
            {rightText ?? `${Math.round(account.percent)}%`}
          </span>
        )}
      </div>
      {/* Indented by the dot and its gap, so the lines align with the label. */}
      <AccountFactLines facts={account} locale={locale} now={now} t={t} inset={14} />
    </div>
  );
}

/** One collapsed-by-default disclosure: a chevron + title trigger, and a
 *  panel that stays mounted (hidden, not unmounted) while closed so its
 *  content is still present for anyone who searches the page — and so a
 *  test can assert what lives inside it without simulating a click. */
function DisclosureSection({ title, badge, children }: { title: string; badge?: React.ReactNode; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger
          style={{
            display: "flex", alignItems: "center", gap: 5, width: "100%",
            background: "none", border: "none", padding: 0, cursor: "pointer",
            fontSize: 11, fontWeight: 600, color: "var(--text-muted)", textAlign: "left",
          }}
        >
          <ChevronRight
            size={11}
            strokeWidth={1.8}
            aria-hidden="true"
            style={{ flexShrink: 0, transform: open ? "rotate(90deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }}
          />
          <span>{title}</span>
          {badge}
        </CollapsibleTrigger>
        <CollapsiblePanel keepMounted style={{ marginTop: 8 }}>
          {children}
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

/** One saved credit on its own quiet line: when it ends (flagged when that is
 *  soon, or already past) and which limits it clears, when omp says. */
function SavedCreditLine({
  credit,
  now,
  locale,
  t,
}: {
  credit: ResetCredit;
  now: number;
  locale: string;
  t: CopyTranslate;
}) {
  const state = creditExpiryState(credit.expiresAt, now);
  const date = formatCreditDate(credit.expiresAt, locale, now);
  const clears = describeCreditClears(credit.clears, locale, t);
  if (!date && !clears) return null;
  return (
    <div data-testid="saved-reset-credit" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "1px 8px", minWidth: 0, fontSize: 11, color: "var(--text-dim)" }}>
      {date && (
        <span style={{ flexShrink: 0, color: state === "past" ? "var(--status-error)" : "var(--text-dim)" }}>
          {state === "past" ? t("usage.creditExpired", { time: date }) : t("usage.expiresAt", { time: date })}
        </span>
      )}
      {state === "soon" && <ExpiresSoonPill label={t("usage.expiresSoon")} testId="saved-reset-expires-soon" />}
      {clears && <span data-testid="saved-reset-clears">{clears}</span>}
    </div>
  );
}

/** One saved-reset account: brand, count and a contextual Use action on the
 *  first line, then one quiet line per credit (expiry, what it clears).
 *  Everything that used to be its own paragraph (the engine's description, a
 *  stale-check caveat, why it cannot be redeemed) lives in the first line's
 *  own `title` tooltip instead of taking a line of its own. */
function SavedResetRow({
  account,
  label,
  now,
  locale,
  t,
  onUse,
}: {
  account: ResetCreditAccount;
  label: string;
  now: number;
  locale: string;
  t: CopyTranslate;
  onUse: () => void;
}) {
  const credit = account.credits[0];
  const checked = account.stale && account.checkedAt ? formatRelativeTime(account.checkedAt, locale, now) : null;
  const canUse = Boolean(credit) && account.canRedeem && !account.retrying;
  const statusText = account.retrying
    ? t("usage.resetCreditRetrying")
    : account.error
      ? account.error
      : account.canRedeem || account.availableCount === 0
        ? t("usage.resetCount", { count: account.availableCount })
        : t("usage.resetCountUnusable", { count: account.availableCount });
  const tooltip = [
    credit?.title,
    checked ? t("usage.resetCreditAsOf", { time: checked }) : null,
    !account.error && !account.canRedeem && account.reason ? account.reason : null,
  ].filter(Boolean).join(" ") || undefined;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
      <div title={tooltip} style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {`${label} · ${statusText}`}
        </span>
        {canUse && (
          <button
            type="button"
            onClick={onUse}
            style={{ flexShrink: 0, padding: "1px 6px", border: "1px solid var(--border)", borderRadius: 5, background: "transparent", color: "var(--text-muted)", cursor: "pointer", fontSize: 11 }}
          >
            {t("usage.useReset")}
          </button>
        )}
      </div>
      {account.credits.map((entry) => (
        <SavedCreditLine key={entry.id} credit={entry} now={now} locale={locale} t={t} />
      ))}
    </div>
  );
}

/** The quota ring's popover keeps the selected model as one clear hero,
 * spelling out every other model with attributable work in this session as a
 * plain always-visible list, and pushes anything rarely needed (saved
 * resets, limits that cannot affect this model) into two disclosures closed
 * by default. Context usage and token traffic live in the top bar. Exported
 * so SSR tests can render it open, which the composer's own state never is. */
export function QuotaPopover({
  resetCredits,
  openRouter,
  quota,
  activeModels = NO_ACTIVE_MODELS,
  usageLimit = null,
  provider,
  modelName,
  now,
  failed = false,
  refreshing = false,
  onRefresh,
  anchorTop = null,
  anchorRight = null,
  onClose,
}: {
  resetCredits?: UseResetCreditsResult;
  /** Concrete models with work attributable to this session. */
  activeModels?: readonly SessionActiveModel[];
  /** OpenRouter's prepaid balance when it is selected or actively used by this
   * session. Absent otherwise: subscription providers have no credit balance
   * and must not grow a gateway section. */
  openRouter?: UseOpenRouterAccountResult;
  quota: QuotaView;
  /** Selected model's provider, naming the header before anything binds. */
  provider: string | null;
  modelName: string | null;
  now: number;
  /** The last usage read did not land. The numbers on screen are the previous
   * good ones, and saying "updated 2 min ago" about them would be a claim the
   * read never supported. */
  failed?: boolean;
  /** A read is in flight right now, so the age is about to change. */
  refreshing?: boolean;
  /** Re-read usage on demand. The ring is a snapshot of a moving number: the
   * only honest answer to "is this current?" is a way to ask again. */
  onRefresh?: () => void;
  anchorTop?: number | null;
  anchorRight?: number | null;
  /** Dismisses the popover; called just before it hands the owner to Settings,
   * so it never floats over the dialog it opened. */
  onClose?: () => void;
  /** The account's usage-limit stage (omp 18.6.3+), shown as one line under the hero. */
  usageLimit?: UsageLimitState | null;
}) {
  const { t, tn, locale } = useI18n();
  const openSettings = useSettingsOpener();
  // A login that ended is fixed in Settings › Providers: open the provider's
  // own drawer there (ProviderDirectory answers to this `provider-<id>` id,
  // the one its rows already carry as their search anchor).
  const openSignIn = (usageProvider: string) => {
    onClose?.();
    openSettings("providers", { highlight: `provider-${usageProvider}` });
  };
  const usageLimitText = usageLimit ? describeUsageLimit(usageLimit, t, (iso) => formatResetTime(iso, locale, now)) : null;
  const formatUse = (use: SessionActiveModel["uses"][number]): string => {
    if (use.kind === "main") return t("usage.useMain", { label: use.label });
    if (use.kind === "smart") return t("usage.useSmart", { label: use.label });
    if (use.kind === "subagent") return t("usage.useSubagent", { label: use.label });
    return t("usage.useFallback", { label: use.label });
  };
  // OpenRouter's balance lives in exactly one place: the hero when it is the
  // selected model (there is no percentage to gauge instead), or the "also in
  // use" list when a subagent/fallback spends it behind a different selection.
  const openRouterIsHero = isPrepaidProvider(provider);
  const openRouterUses: SessionActiveModel["uses"] = [];
  for (const active of activeModels) {
    if (isPrepaidProvider(active.provider)) mergeModelUses(openRouterUses, active.uses);
  }
  const openRouterSessionLabel = !openRouterIsHero && openRouterUses.length > 0
    ? t("usage.openRouterInUse", { uses: openRouterUses.map(formatUse).join(", ") })
    : null;
  // Mirrors OpenRouterCredits' own visibility rule (no key -> renders
  // nothing) so the section header's count never promises a row the
  // component itself declines to draw.
  const openRouterVisible = !openRouterIsHero && Boolean(openRouter) && (
    openRouter!.loading
    || (openRouter!.snapshot?.available === true && Boolean(openRouter!.snapshot?.credits))
    || (openRouter!.snapshot?.error != null && openRouter!.snapshot.error.code !== "no_key")
  );
  const alsoInUseCount = quota.inUse.length + (openRouterVisible ? 1 : 0);

  const [resetSelection, setResetSelection] = useState<{ accountId: string; creditId: string; account: string } | null>(null);
  const resetPendingRef = useRef(false);
  const redeemSelectedReset = useCallback(async () => {
    if (!resetSelection || !resetCredits || resetPendingRef.current) return;
    resetPendingRef.current = true;
    try {
      const outcome = await resetCredits.redeem(resetSelection.accountId, resetSelection.creditId);
      if (outcome.outcome === "reset" || outcome.outcome === "already_redeemed") {
        toast.success(t("usage.resetCreditUsed", { account: resetSelection.account }));
      } else if (outcome.outcome === "no_credit" || outcome.outcome === "nothing_to_reset") {
        toast.info(outcome.message ?? t("usage.resetCreditUnavailable"));
      } else {
        toast.error(t("usage.resetCreditFailed"), outcome.message ?? t("usage.resetCreditInconclusive"));
      }
      setResetSelection(null);
      resetCredits.refresh();
    } catch {
      toast.error(t("usage.resetCreditFailed"), t("usage.resetCreditInconclusive"));
    } finally {
      resetPendingRef.current = false;
    }
  }, [resetCredits, resetSelection, t]);

  const resetAccounts = resetCredits?.snapshot?.accounts ?? [];
  const availableResetCount = resetAccounts.reduce((count, account) => count + account.availableCount, 0);
  // The total remains visible even at zero. Per-account rows only earn their
  // space when they can explain a positive balance, an expiry, or a failure.
  const visibleResetAccounts = resetAccounts.filter((account) =>
    (account.availableCount > 0 || Boolean(account.error))
    && (resetAccounts.length > 1 || account.canRedeem || account.credits.length > 0 || Boolean(account.error)),
  );
  // Named exactly like the account list above ("Claude · Primary"), never by
  // the organization/email string omp reports, which the composer must not
  // print and which truncates to nothing useful anyway.
  const resetAccountLabel = (account: ResetCreditAccount): string => {
    if (!account.provider || account.position === undefined) return account.label;
    const siblings = resetAccounts.filter((candidate) => candidate.provider === account.provider).length;
    const brand = brandAccountLabel(account.provider, account.provider);
    return siblings > 1 ? `${brand} · ${accountPositionLabel(account.position)}` : brand;
  };
  // The contextual "Use reset" action on an Accounts row: does THIS account,
  // by provider + position, actually have a redeemable credit?
  const findResetFor = (accountProvider: string, position: number): ResetCreditAccount | null => (
    resetAccounts.find((candidate) => (
      candidate.provider === accountProvider && candidate.position === position
      && candidate.canRedeem && candidate.credits.length > 0
    )) ?? null
  );

  // A saved reset close to ending earns a tag on the disclosure's own line, so
  // it is seen without opening anything. omp raises no notice for this over its
  // remote protocol, so the credit's own end date is the only signal there is.
  const anyCreditExpiresSoon = resetAccounts.some((account) => (
    account.credits.some((credit) => creditExpiryState(credit.expiresAt, now) === "soon")
  ));
  // The providers whose saved resets are in play: the auto-spend switches are
  // offered for exactly those, and the engine's own settings say which exist.
  const autoSpendProviders = [...new Set(resetAccounts.flatMap((account) => (account.provider ? [account.provider] : [])))];
  // Providers whose list could not be read while another's was: the rows above
  // may be missing some, which is not the same as having none.
  const failedResetProviders = resetCredits?.snapshot?.failedProviders ?? [];

  const percentText = quota.known ? t("usage.percentUsed", { percent: Math.round(quota.percent) }) : null;
  const headlineReset = quota.known ? formatResetTime(quota.resetsAt, locale, now) : null;
  const age = quota.known && quota.fetchedAt ? formatRelativeTime(quota.fetchedAt, locale, now) : null;
  // How old the NUMBERS are: omp's own report time, not the moment Cody read
  // omp. An account omp could not refresh keeps serving its old report, so a
  // fresh "Updated 1m ago" can sit beside a week-old percentage.
  const outdatedSince = quota.known ? (quota.outdated ? quota.measuredAt : undefined) : quota.outdatedSince;
  const outdatedAgo = outdatedSince ? formatRelativeTime(outdatedSince, locale, now) : null;
  const heroOutdated = quota.known && quota.outdated === true;
  // Three different things, and the footer must not conflate them: a read
  // that just landed, a snapshot the server itself flagged as possibly out of
  // date, and a read that FAILED — where the numbers on screen are the last
  // good ones and their age is the age of that read, not of an answer.
  // The snapshot itself can say its newest read failed while a good earlier
  // reading is still on screen (omp's quota read timed out, say): name the time
  // the numbers are from and when the refresh failed, never "updated just now".
  const readFailure = !refreshing && !failed && quota.refreshFailed ? quota.refreshFailed : null;
  const readFailureReadAt = readFailure ? formatResetTime(readFailure.readAt, locale, now) : null;
  const readFailureAt = readFailure ? formatResetTime(readFailure.at, locale, now) : null;
  const failedFreshness = age ? t("usage.refreshFailedAge", { ago: age }) : t("usage.refreshFailed");
  const freshness = refreshing
    ? t("usage.refreshing")
    : failed
      ? failedFreshness
      : readFailure
        ? (readFailureReadAt && readFailureAt ? t("usage.refreshFailedShowing", { read: readFailureReadAt, failed: readFailureAt }) : failedFreshness)
        : age
          ? [t("usage.updatedAgo", { ago: age }), quota.known && quota.stale ? t("usage.stale") : null]
            .filter(Boolean).join(" · ")
          : null;
  // Only a sentence the engine wrote for a human may explain the failure.
  const readFailureReason = readFailure ? readableReason(readFailure.reason) : null;
  // The scope line used to be always-visible footer prose; it still carries
  // real meaning (which window this percentage is scoped to, or why there is
  // no percentage at all) but now lives on the hero's own tooltip.
  const heroTitle = quota.known
    ? (provider ? t("usage.modelScope") : t("usage.accountWide"))
    : [t(quota.scopeKey), quota.reason].filter(Boolean).join(" · ");
  const heroMetaLine = quota.known
    ? [
        formatQuotaLabel(quota.label, locale),
        quota.outdated ? t("usage.outdatedTag") : null,
        describeWindowAmount(quota.amount, locale, t),
        quota.blocked ? t("usage.blockedTag") : null,
        headlineReset ? t("usage.resetsAt", { time: headlineReset }) : null,
      ].filter(Boolean).join(" · ")
    : t(quota.titleKey);
  const secondaryWindows = quota.known
    ? quota.windows.filter((entry) => entry.label !== quota.label || entry.resetsAt !== quota.resetsAt)
    : [];
  // Set only when no account is left that Cody can use because its login
  // ended (see QUOTA_SIGNED_OUT): the hero then links to Settings.
  const signedOutProvider = quota.known ? null : quota.signedOut?.provider ?? null;
  // The Accounts list: the known view always carries it; the out-of-date view
  // does too, so the logins that still have a reading stay visible.
  const accountRows = quota.accounts ?? [];
  const accountsProvider = quota.provider ?? null;

  const anchor = anchorTop != null && anchorRight != null ? { top: anchorTop, right: anchorRight } : null;
  const innerMaxHeight = anchor ? `min(70vh, 560px, ${Math.max(0, anchor.top - 14)}px)` : "min(70vh, 560px)";

  return (
    <div
      role="dialog"
      aria-label={t("usage.title")}
      className="dropdown-surface"
      style={anchor ? {
        // Detach to the viewport: a composer control row can be narrower than
        // its visual viewport. Keep the trigger alignment where it fits, then
        // clamp both horizontal edges to the same 8px gutter.
        position: "fixed",
        bottom: (window.visualViewport?.height ?? window.innerHeight) - anchor.top + 6,
        left: `clamp(8px, ${anchor.right - 340}px, calc(100% - 348px))`,
        zIndex: 500,
        width: "min(340px, calc(100vw - 24px))",
      } : {
        position: "absolute",
        right: 0,
        bottom: "calc(100% + 8px)",
        zIndex: 120,
        width: "min(340px, calc(100vw - 24px))",
      }}
    >
      <div style={{ padding: 14, maxHeight: innerMaxHeight, overflowY: "auto" }}>
        {/* HERO — the selected model, its headline number, and the window
            that actually binds it. Everything else is context underneath. */}
        <div title={heroTitle} style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <ProviderIcon
            provider={quota.known ? quota.provider : provider}
            size={16}
            style={{ flexShrink: 0, color: "var(--text-muted)" }}
          />
          <div style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 700, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {modelName ?? t("usage.title")}
          </div>
          {percentText && (
            <div style={{ flexShrink: 0, fontSize: 13, fontWeight: 700, color: quota.color, fontVariantNumeric: "tabular-nums", opacity: heroOutdated ? 0.6 : undefined }}>
              {percentText}
            </div>
          )}
        </div>

        {/* The provider's usage-limit stage (low-priority lane / wrap-up
            allowance), one line right under the hero. Colour marks state;
            the full sentence is the tooltip. */}
        {usageLimitText && usageLimit && (
          <div
            data-testid="quota-usage-limit"
            title={usageLimitText.notice}
            style={{
              marginTop: 4, fontSize: 11, fontWeight: 600,
              color: usageLimit.stage === "wrap_up" ? "var(--status-error)" : "var(--status-warning)",
              overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
            }}
          >
            {usageLimitText.line}
          </div>
        )}

        {quota.known ? (
          <>
            <div title={heroMetaLine} style={{ marginTop: 4, fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {heroMetaLine}
            </div>
            <div style={{ marginTop: 6 }}>
              <QuotaBar percent={quota.percent} color={quota.color} height={6} dimmed={heroOutdated} />
            </div>
            {secondaryWindows.length > 0 && (
              <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                {secondaryWindows.map((entry) => (
                  <WindowLine
                    key={entry.key}
                    label={formatQuotaLabel(entry.label, locale)}
                    percent={entry.percent}
                    color={entry.color}
                    metaText={windowMeta(entry, locale, now, t)}
                  />
                ))}
              </div>
            )}
            {quota.planType && (
              <div style={{ marginTop: 6, fontSize: 11, color: "var(--text-dim)" }}>
                {t("usage.reportedPlan", { plan: quota.planType })}
              </div>
            )}
            {/* With several accounts the Accounts list below carries each one's
                own lines; a single account has no list, so they go here. */}
            {quota.accounts.length === 0 && <AccountFactLines facts={quota} locale={locale} now={now} t={t} marginTop={6} />}
          </>
        ) : openRouterIsHero && openRouter ? (
          <OpenRouterCredits account={openRouter} />
        ) : (
          <>
            {quota.noteKey && (
              <div style={{ marginTop: 4, fontSize: 11, lineHeight: 1.45, color: "var(--text-muted)" }}>
                {t(quota.noteKey)}
              </div>
            )}
            {quota.reason && (
              <div style={{ marginTop: 4, fontSize: 11, color: "var(--text-dim)" }}>{quota.reason}</div>
            )}
            {outdatedAgo && (
              <div data-testid="quota-reading-outdated" title={t("usage.outdatedReadingDetail")} style={{ marginTop: 4, fontSize: 11, color: "var(--status-warning)" }}>
                {t("usage.outdatedReading", { ago: outdatedAgo })}
              </div>
            )}
            {signedOutProvider !== null && (
              <button
                type="button"
                data-testid="quota-sign-in-again"
                title={t("usage.accountSignedOutTooltip")}
                onClick={() => openSignIn(signedOutProvider)}
                className="ui-focus-ring"
                style={{
                  marginTop: 6, display: "inline-flex", alignItems: "center", gap: 4, padding: 0,
                  border: "none", background: "transparent", color: "var(--accent)", fontSize: 12, fontWeight: 600, cursor: "pointer",
                }}
              >
                {t("usage.signInAgain")}
                <ChevronRight size={13} strokeWidth={2.2} aria-hidden="true" />
              </button>
            )}
          </>
        )}

        {/* ACCOUNTS — only when this provider has more than one, since a
            single-account provider has nothing to disambiguate. */}
        {accountsProvider !== null && accountRows.length > 1 && (
          <section style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)" }}>{t("usage.accountsHeading")}</span>
              {quota.accountsBasis && (
                <Tooltip content={t(ACCOUNT_BASIS_NOTE_KEYS[quota.accountsBasis])}>
                  <button
                    type="button"
                    aria-label={t("usage.accountsInfoLabel")}
                    style={{ display: "inline-flex", alignItems: "center", background: "none", border: "none", padding: 0, cursor: "pointer", color: "var(--text-dim)" }}
                  >
                    <Info size={11} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
            </div>
            <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 7 }}>
              {accountRows.map((account) => (
                <AccountRow
                  key={account.key}
                  account={account}
                  reset={findResetFor(accountsProvider, account.position)}
                  now={now}
                  locale={locale}
                  t={t}
                  onUseReset={(reset, label) => setResetSelection({
                    accountId: reset.id, creditId: reset.credits[0]!.id, account: label,
                  })}
                  onSignIn={() => openSignIn(accountsProvider)}
                />
              ))}
            </div>
          </section>
        )}

        {/* ALSO IN USE — other concrete models with attributable session
            work, always visible: this is active context, not diagnostics. */}
        {alsoInUseCount > 0 && (
          <section style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)" }}>
              {t("usage.alsoInUseSummary", { count: alsoInUseCount })}
            </div>
            <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 10 }}>
              {quota.inUse.map((entry) => (
                <WindowLine
                  key={entry.key}
                  icon={<ProviderIcon provider={entry.provider} size={11} style={{ flexShrink: 0, color: "var(--text-dim)" }} />}
                  label={formatQuotaLabel(entry.label, locale)}
                  percent={entry.percent}
                  color={entry.color}
                  metaText={windowMeta(entry, locale, now, t)}
                  subText={entry.uses.map(formatUse).join(", ")}
                />
              ))}
              {openRouterVisible && (
                <OpenRouterCredits account={openRouter!} usageLabel={openRouterSessionLabel ?? undefined} />
              )}
            </div>
          </section>
        )}

        {/* DISCLOSURES — rarely needed, collapsed by default: saved resets
            (including ones unrelated to the selected model), and every limit
            that cannot affect this model. */}
        {resetCredits && (
          <DisclosureSection
            title={t("usage.savedResets", { count: availableResetCount })}
            badge={anyCreditExpiresSoon ? <ExpiresSoonPill label={t("usage.expiresSoon")} testId="saved-resets-expires-soon" /> : null}
          >
            <div style={{ fontSize: 11, lineHeight: 1.4, color: "var(--text-dim)", marginBottom: visibleResetAccounts.length > 0 ? 6 : 0 }}>
              {t(availableResetCount === 0 ? "usage.savedResetsEmpty" : "usage.savedResetsNote")}
            </div>
            {resetCredits.loading && !resetCredits.snapshot && (
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("usage.resetCreditChecking")}</div>
            )}
            {visibleResetAccounts.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {visibleResetAccounts.map((account) => (
                  <SavedResetRow
                    key={account.id}
                    account={account}
                    label={resetAccountLabel(account)}
                    now={now}
                    locale={locale}
                    t={t}
                    onUse={() => {
                      const credit = account.credits[0];
                      if (!credit) return;
                      setResetSelection({ accountId: account.id, creditId: credit.id, account: resetAccountLabel(account) });
                    }}
                  />
                ))}
              </div>
            )}
            {resetCredits.snapshot && !resetCredits.snapshot.available && (
              <div style={{ marginTop: 6, fontSize: 11, color: "var(--text-muted)" }}>{resetCredits.snapshot.reason ?? t("usage.resetCreditUnavailable")}</div>
            )}
            {failedResetProviders.length > 0 && (
              <div data-testid="saved-reset-partial" style={{ marginTop: 6, fontSize: 11, lineHeight: 1.4, color: "var(--status-warning)" }}>
                {t("usage.resetsPartial", { providers: listProviderNames(failedResetProviders, locale) })}
              </div>
            )}
            {autoSpendProviders.length > 0 && <AutoSpendSection providers={autoSpendProviders} t={t} />}
          </DisclosureSection>
        )}

        {quota.others.length > 0 && (
          <DisclosureSection title={t("usage.otherLimitsSummary", { count: quota.others.length })}>
            <div style={{ fontSize: 11, lineHeight: 1.4, color: "var(--text-dim)", marginBottom: 8 }}>
              {t("usage.notForThisModelNote")}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {quota.others.map((entry) => (
                <WindowLine
                  key={entry.key}
                  icon={<ProviderIcon provider={entry.provider} size={11} style={{ flexShrink: 0, color: "var(--text-dim)" }} />}
                  label={t("usage.notForThisModelRow", { account: entry.account, window: formatQuotaLabel(entry.label, locale) })}
                  percent={entry.percent}
                  color={entry.exhausted ? "var(--status-error)" : "var(--text-dim)"}
                  metaText={windowMeta(entry, locale, now, t)}
                  muted
                />
              ))}
            </div>
          </DisclosureSection>
        )}

        {/* Stored logins omp had no quota for: the numbers above do not include
            them, which is worth one quiet line. Providers only, never who. */}
        {quota.unreported && (
          <div
            data-testid="quota-unreported"
            title={t("usage.unreportedAccountsDetail", { providers: listProviderNames(quota.unreported.providers, locale) })}
            style={{ marginTop: 10, fontSize: 11, lineHeight: 1.4, color: "var(--text-muted)" }}
          >
            {tn("usage.unreportedAccounts", quota.unreported.count)}
          </div>
        )}

        {/* FOOTER — just the reading's age, plus a way to take a new one. */}
        <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--border)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span title={readFailureReason ?? undefined} style={{ minWidth: 0, fontSize: 11, color: failed || readFailure ? "var(--status-warning)" : "var(--text-dim)", fontVariantNumeric: "tabular-nums", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {freshness ?? ""}
          </span>
          {onRefresh && (
            <button
              type="button"
              data-testid="usage-refresh"
              onClick={onRefresh}
              disabled={refreshing}
              aria-label={t("usage.refresh")}
              title={t("usage.refresh")}
              style={{
                flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center",
                width: 22, height: 22, background: "none", border: "none", borderRadius: 5,
                color: "var(--text-dim)", cursor: refreshing ? "default" : "pointer",
              }}
            >
              <RefreshCw size={12} strokeWidth={1.8} className={refreshing ? "icon-spin" : undefined} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={resetSelection !== null}
        onOpenChange={(open) => { if (!open) setResetSelection(null); }}
        title={t("usage.useOneReset")}
        description={resetSelection ? t("usage.resetCreditConfirm", { account: resetSelection.account }) : null}
        confirmLabel={t("usage.useOneReset")}
        cancelLabel={t("usage.cancelReset")}
        busy={resetCredits?.redeeming}
        onConfirm={() => void redeemSelectedReset()}
      />
    </div>
  );
}
