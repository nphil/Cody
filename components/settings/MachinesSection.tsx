"use client";

/**
 * Settings › System › Machines: which computers show CPU and memory meters in
 * the top bar. "This server" is always there (and can be renamed); any other
 * machine is one Cody reaches over ssh, named by an alias from `~/.ssh/config`
 * or `user@host`.
 *
 * The card builds against `GET/PUT /api/machines`, `POST /api/machines/test` and
 * `POST /api/machines/worker-check` (the "Use as worker" switch and its check),
 * and `GET/PUT /api/machines/page` for the "Workers page" row.
 * `PUT` takes the whole ssh list as it should be afterwards, so adding, editing
 * and removing are all "send the list again, changed". Gating is by what the
 * API reports, so no control is shown that would fail: a member sees names
 * only (the server omits addresses from them), and a server without an ssh
 * program cannot add, edit or test.
 */
import { AlertCircle, Check, ExternalLink, Loader2, Pencil, Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import { useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { toast } from "@/components/ui/toast";
import { fetchSettingsRoute, setSettingsRouteData, useSettingsRoute } from "@/hooks/useSettingsData";
import { formatRelativeTime } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { formatApiError } from "@/lib/i18n/api-error";
import {
  checkMachineDestination,
  checkMachineName,
  LOCAL_MACHINE_ID,
  MAX_MACHINES,
  MAX_NAME_LENGTH,
  type MachineConfig,
  type MachineFieldCode,
  type MachinesPayload,
  type MachinesUpdate,
  type MachineTestResult,
  type WorkerCheckResult,
  type WorkerCheckSummary,
  type WorkersPagePayload,
} from "@/lib/machines/types";
import {
  machineDisplayName,
  machineReasonKey,
  visibleWorkerTools,
  wholePercent,
  workerFactPieces,
  workerReasonKey,
} from "@/lib/machines/present";
import { dangerButtonStyle, primaryButtonStyle, smallButtonStyle } from "./account-controls";
import { cardStyle, cardTitleStyle, dimLineStyle, mutedLineStyle } from "./EngineRoster";
import { nativeInputStyle, SettingsHighlightContext, ToggleSwitch } from "./primitives";

export const MACHINES_ROUTE = "/api/machines";
const TEST_ROUTE = "/api/machines/test";
const WORKER_CHECK_ROUTE = "/api/machines/worker-check";
const PAGE_ROUTE = "/api/machines/page";
/** How often an open card asks whether the workers page answers. */
const PAGE_STATE_EVERY_MS = 5_000;

const RING_STYLE = { boxShadow: "0 0 0 2px var(--accent)", borderColor: "var(--accent)" } as const;

// ── Requests ─────────────────────────────────────────────────────────────────

async function putMachines(body: MachinesUpdate): Promise<MachinesPayload> {
  const response = await fetch(MACHINES_ROUTE, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(formatApiError(payload));
  return payload as MachinesPayload;
}

async function postTest(destination: string): Promise<MachineTestResult> {
  const response = await fetch(TEST_ROUTE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ destination }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(formatApiError(payload));
  return payload as MachineTestResult;
}

async function postWorkerCheck(id: string): Promise<WorkerCheckResult> {
  const response = await fetch(WORKER_CHECK_ROUTE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(formatApiError(payload));
  return payload as WorkerCheckResult;
}

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/** One in-flight test at a time per row or form; a newer run or a reset makes
 * an older answer irrelevant. */
function useMachineTest() {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<MachineTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const reset = useCallback(() => {
    seq.current += 1;
    setTesting(false);
    setResult(null);
    setError(null);
  }, []);

  const run = useCallback((destination: string) => {
    const mine = ++seq.current;
    setTesting(true);
    setResult(null);
    setError(null);
    void postTest(destination)
      .then((next) => { if (seq.current === mine) setResult(next); })
      .catch((failure: unknown) => { if (seq.current === mine) setError(messageOf(failure)); })
      .finally(() => { if (seq.current === mine) setTesting(false); });
  }, []);

  return { testing, result, error, run, reset };
}

/** What one row knows about its worker check: running now, the answer just received, or why it failed to run. */
interface WorkerCheckState {
  checking: boolean;
  result: WorkerCheckResult | null;
  error: string | null;
  run: (id: string) => void;
  reset: () => void;
}

/** One in-flight worker check per row; a newer run or a reset makes an older answer irrelevant. */
function useWorkerCheck(): WorkerCheckState {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<WorkerCheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const reset = useCallback(() => {
    seq.current += 1;
    setChecking(false);
    setResult(null);
    setError(null);
  }, []);

  const run = useCallback((id: string) => {
    const mine = ++seq.current;
    setChecking(true);
    setResult(null);
    setError(null);
    void postWorkerCheck(id)
      .then((next) => {
        if (seq.current !== mine) return;
        setResult(next);
        // The server saved what it read; bring the card's own copy up to date.
        void fetchSettingsRoute(MACHINES_ROUTE, { force: true });
      })
      .catch((failure: unknown) => { if (seq.current === mine) setError(messageOf(failure)); })
      .finally(() => { if (seq.current === mine) setChecking(false); });
  }, []);

  return { checking, result, error, run, reset };
}

// ── Small pieces ─────────────────────────────────────────────────────────────

function ErrorLine({ children }: { children: ReactNode }) {
  return (
    <div role="alert" style={{ display: "flex", gap: 6, alignItems: "flex-start", fontSize: 12, color: "var(--status-error)", minWidth: 0, overflowWrap: "anywhere" }}>
      <AlertCircle size={13} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
      <span style={{ minWidth: 0 }}>{children}</span>
    </div>
  );
}

function TestOutcome({ result, error }: { result: MachineTestResult | null; error: string | null }) {
  const { t } = useI18n();
  if (error) return <ErrorLine>{error}</ErrorLine>;
  if (!result) return null;
  if (result.ok) {
    const memory = wholePercent(result.memPercent);
    return (
      <div role="status" style={{ display: "flex", gap: 6, alignItems: "flex-start", fontSize: 12, color: "var(--status-success)", minWidth: 0 }}>
        <Check size={13} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
        <span style={{ minWidth: 0 }}>
          {result.cpuPercent === null
            ? t("machines.settings.testOkNoCpu", { memory })
            : t("machines.settings.testOk", { cpu: wholePercent(result.cpuPercent), memory })}
        </span>
      </div>
    );
  }
  return (
    <div role="alert" style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
      <ErrorLine>{t(machineReasonKey(result.reason))}</ErrorLine>
      {result.detail && (
        <div style={{ ...dimLineStyle, fontFamily: "var(--font-mono)", wordBreak: "break-all", paddingLeft: 19 }}>{result.detail}</div>
      )}
    </div>
  );
}

function TestButton({ testing, disabled, onClick, label }: { testing: boolean; disabled: boolean; onClick: () => void; label: string }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="ui-focus-ring"
      onClick={onClick}
      disabled={testing || disabled}
      aria-label={label}
      aria-busy={testing}
      style={{ ...smallButtonStyle, opacity: disabled && !testing ? 0.6 : 1 }}
    >
      {testing ? <Loader2 size={13} className="icon-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
      {t("machines.settings.test")}
    </button>
  );
}

function fieldMessage(code: MachineFieldCode): string {
  return formatApiError({ code });
}

// ── Add / edit form ──────────────────────────────────────────────────────────

function MachineForm({ existing, onCancel, onSaved }: {
  /** The saved machine this form edits, or null when it adds one. */
  existing: MachineConfig | null;
  onCancel: () => void;
  onSaved: (payload: MachinesPayload) => void;
}) {
  const { t } = useI18n();
  const uid = useId();
  const [name, setName] = useState(existing?.name ?? "");
  const [destination, setDestination] = useState(existing?.destination ?? "");
  const [nameTouched, setNameTouched] = useState(false);
  const [destinationTouched, setDestinationTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const test = useMachineTest();

  const checkedName = checkMachineName(name);
  const checkedDestination = checkMachineDestination(destination);
  const valid = checkedName.ok && checkedDestination.ok;
  // A worker check reads the machine as saved, so edits that are not saved yet are not what it would check.
  const dirty = existing !== null && (name !== existing.name || destination !== (existing.destination ?? ""));

  const submit = () => {
    if (!checkedName.ok || !checkedDestination.ok) return;
    const entry = { name: checkedName.value, destination: checkedDestination.value };
    setBusy(true);
    setError(null);
    void putMachines(existing ? { change: { id: existing.id, ...entry } } : { add: entry })
      .then(onSaved)
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() => setBusy(false));
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: 10, border: "1px solid var(--accent)", borderRadius: "var(--radius-card)", minWidth: 0 }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
        <label htmlFor={`${uid}-name`} style={{ fontSize: 12, fontWeight: 600 }}>{t("machines.settings.nameLabel")}</label>
        <input
          id={`${uid}-name`}
          value={name}
          onChange={(event) => setName(event.target.value)}
          onBlur={() => setNameTouched(true)}
          placeholder={t("machines.settings.namePlaceholder")}
          maxLength={MAX_NAME_LENGTH * 2}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={nameTouched && !checkedName.ok}
          style={{ ...nativeInputStyle, minWidth: 0, width: "100%", boxSizing: "border-box" }}
        />
        {nameTouched && !checkedName.ok && <ErrorLine>{fieldMessage(checkedName.code)}</ErrorLine>}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
        <label htmlFor={`${uid}-address`} style={{ fontSize: 12, fontWeight: 600 }}>{t("machines.settings.addressLabel")}</label>
        <input
          id={`${uid}-address`}
          value={destination}
          onChange={(event) => {
            setDestination(event.target.value);
            test.reset();
          }}
          onBlur={() => setDestinationTouched(true)}
          placeholder={t("machines.settings.addressPlaceholder")}
          disabled={busy}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={destinationTouched && !checkedDestination.ok}
          style={{ ...nativeInputStyle, minWidth: 0, width: "100%", boxSizing: "border-box", fontFamily: "var(--font-mono)" }}
        />
        {destinationTouched && !checkedDestination.ok
          ? <ErrorLine>{fieldMessage(checkedDestination.code)}</ErrorLine>
          : <span style={dimLineStyle}>{t("machines.settings.addressHint")}</span>}
      </div>

      <TestOutcome result={test.result} error={test.error} />
      {dirty && existing?.worker === true && <span style={dimLineStyle}>{t("machines.worker.saveFirst")}</span>}
      {error && <ErrorLine>{error}</ErrorLine>}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <TestButton
          testing={test.testing}
          disabled={busy || !checkedDestination.ok}
          onClick={() => { if (checkedDestination.ok) test.run(checkedDestination.value); }}
          label={t("machines.settings.test")}
        />
        <button
          type="button"
          className="ui-focus-ring"
          onClick={submit}
          disabled={busy || !valid}
          style={{ ...primaryButtonStyle, opacity: busy || !valid ? 0.6 : 1 }}
        >
          {busy ? <Loader2 size={13} className="icon-spin" aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
          {existing ? t("machines.settings.save") : t("machines.settings.add")}
        </button>
        <button type="button" className="ui-focus-ring" onClick={onCancel} disabled={busy} style={smallButtonStyle}>
          {t("machines.settings.cancel")}
        </button>
      </div>
    </div>
  );
}

// ── One ssh machine ──────────────────────────────────────────────────────────

function WorkerStatus({ machine, saved, check }: { machine: MachineConfig; saved: WorkerCheckSummary | null; check: WorkerCheckState }) {
  const { t, tn, locale } = useI18n();
  const facts = machine.workerFacts ?? null;
  // The answer just received carries ssh's own line; the saved one is newer only when another check ran since.
  const shown: WorkerCheckResult | WorkerCheckSummary | null = check.result && check.result.at >= (saved?.at ?? 0) ? check.result : saved;
  // "Checked 3 min ago" needs a clock; reading it during render is impure, so it ticks once a minute.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const ago = shown ? formatRelativeTime(new Date(shown.at).toISOString(), locale, Math.max(now, shown.at)) : null;
  const tools = facts ? visibleWorkerTools(facts.tools) : null;
  const diskGB = shown?.ok && shown.diskFreeMB !== undefined ? (shown.diskFreeMB / 1024).toFixed(1) : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
      {facts
        ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <div style={{ fontSize: 12, color: "var(--text-muted)", overflowWrap: "anywhere" }}>
              {workerFactPieces(facts, t, tn).join(" · ")}
            </div>
            {tools && (tools.shown.length > 0 || tools.hidden > 0) && (
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
                <span style={dimLineStyle}>{t("machines.worker.tools")}</span>
                {tools.shown.map((tool) => (
                  <span
                    key={tool}
                    style={{ padding: "0 6px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", fontSize: 11, lineHeight: "17px", fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}
                  >
                    {tool}
                  </span>
                ))}
                {tools.hidden > 0 && <span style={dimLineStyle}>{t("machines.worker.moreTools", { count: tools.hidden })}</span>}
              </div>
            )}
            {facts.onlyWhenIdle && <div style={dimLineStyle}>{t("machines.worker.onlyWhenIdle")}</div>}
          </div>
        )
        : !check.checking && <div style={dimLineStyle}>{t("machines.worker.noFacts")}</div>}

      {check.error
        ? <ErrorLine>{check.error}</ErrorLine>
        : shown && (shown.ok
          ? (
            <div role="status" style={{ display: "flex", gap: 6, alignItems: "flex-start", fontSize: 12, color: "var(--status-success)", minWidth: 0 }}>
              <Check size={13} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
              <span style={{ minWidth: 0 }}>
                {ago ? t("machines.worker.readyAgo", { ago }) : t("machines.worker.ready")}
                {diskGB !== null && !shown.diskLow && <span style={dimLineStyle}>{` · ${t("machines.worker.disk", { gb: diskGB })}`}</span>}
              </span>
            </div>
          )
          : (
            <div role="alert" style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
              <ErrorLine>{t(workerReasonKey(shown.reason))}</ErrorLine>
              {"detail" in shown && typeof shown.detail === "string" && shown.detail !== "" && (
                <div style={{ ...dimLineStyle, fontFamily: "var(--font-mono)", wordBreak: "break-all", paddingLeft: 19 }}>{shown.detail}</div>
              )}
              {ago && <div style={{ ...dimLineStyle, paddingLeft: 19 }}>{t("machines.worker.checkedAgo", { ago })}</div>}
            </div>
          ))}
      {!check.error && shown?.ok && shown.diskLow && diskGB !== null && (
        <div role="alert" style={{ fontSize: 12, color: "var(--status-warning)" }}>{t("machines.worker.diskLow", { gb: diskGB })}</div>
      )}
    </div>
  );
}

function MachineRow({ machine, workerCheck, canEdit, sshAvailable, busy, onEdit, onRemove, onSetWorker, onSetOnCall }: {
  machine: MachineConfig;
  /** The newest saved check of this machine as a worker, if any. */
  workerCheck: WorkerCheckSummary | null;
  canEdit: boolean;
  sshAvailable: boolean;
  busy: boolean;
  onEdit: () => void;
  onRemove: () => void;
  /** Saves the worker switch; resolves true when it was saved. */
  onSetWorker: (on: boolean) => Promise<boolean>;
  /** Saves "only when the others are full". */
  onSetOnCall: (on: boolean) => void;
}) {
  const { t } = useI18n();
  const test = useMachineTest();
  const check = useWorkerCheck();
  const destination = machine.destination;
  const isWorker = machine.worker === true;

  const toggleWorker = (on: boolean) => {
    if (!on) check.reset();
    void onSetWorker(on).then((saved) => {
      if (saved && on) check.run(machine.id);
    });
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 10, borderTop: "1px solid var(--border)", minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
        <div style={{ flex: "1 1 160px", minWidth: 0 }}>
          <div style={{ fontSize: 12.5, fontWeight: 650, overflowWrap: "anywhere" }}>{machine.name}</div>
          {canEdit && destination && (
            <div style={{ ...dimLineStyle, fontFamily: "var(--font-mono)", wordBreak: "break-all" }}>{destination}</div>
          )}
        </div>
        {canEdit && (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {sshAvailable && destination && (
              <TestButton
                testing={test.testing}
                disabled={busy}
                onClick={() => test.run(destination)}
                label={t("machines.settings.testAria", { name: machine.name })}
              />
            )}
            {sshAvailable && (
              <button
                type="button"
                className="ui-focus-ring"
                onClick={onEdit}
                disabled={busy}
                aria-label={t("machines.settings.editAria", { name: machine.name })}
                style={smallButtonStyle}
              >
                <Pencil size={13} aria-hidden="true" />
                {t("machines.settings.edit")}
              </button>
            )}
            <button
              type="button"
              className="ui-focus-ring"
              onClick={onRemove}
              disabled={busy}
              aria-label={t("machines.settings.removeAria", { name: machine.name })}
              style={dangerButtonStyle}
            >
              <Trash2 size={13} aria-hidden="true" />
              {t("machines.settings.remove")}
            </button>
          </div>
        )}
      </div>
      <TestOutcome result={test.result} error={test.error} />
      {canEdit && sshAvailable && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
            <ToggleSwitch checked={isWorker} onChange={toggleWorker} disabled={busy} label={t("machines.worker.switchAria", { name: machine.name })} />
            <div style={{ flex: "1 1 160px", minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 600 }}>{t("machines.worker.switch")}</div>
              <div style={dimLineStyle}>{t("machines.worker.switchHelp")}</div>
            </div>
            {isWorker && (
              <button
                type="button"
                className="ui-focus-ring"
                onClick={() => check.run(machine.id)}
                disabled={busy || check.checking}
                aria-label={t("machines.worker.checkAria", { name: machine.name })}
                aria-busy={check.checking}
                style={{ ...smallButtonStyle, opacity: busy && !check.checking ? 0.6 : 1 }}
              >
                {check.checking ? <Loader2 size={13} className="icon-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
                {check.checking ? t("machines.worker.checking") : t("machines.worker.check")}
              </button>
            )}
          </div>
          {isWorker && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
              <ToggleSwitch checked={machine.onCall === true} onChange={onSetOnCall} disabled={busy} label={t("machines.worker.onCallAria", { name: machine.name })} />
              <div style={{ flex: "1 1 160px", minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 600 }}>{t("machines.worker.onCall")}</div>
                <div style={dimLineStyle}>{t("machines.worker.onCallHelp")}</div>
              </div>
            </div>
          )}
          {isWorker && <WorkerStatus machine={machine} saved={workerCheck} check={check} />}
        </div>
      )}
    </div>
  );
}

// ── The workers page ────────────────────────────────────────────────────────

async function putWorkersPage(body: { url: string; token?: string }): Promise<WorkersPagePayload> {
  const response = await fetch(PAGE_ROUTE, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(formatApiError(payload));
  return payload as WorkersPagePayload;
}

/** The one "Workers page" row: where it is, whether it answers, and a way there. */
function WorkersPageRow() {
  const { t } = useI18n();
  const uid = useId();
  const route = useSettingsRoute<WorkersPagePayload>(PAGE_ROUTE);
  const payload = route.data;
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = payload !== null && payload.state !== "off";

  useEffect(() => {
    if (!set) return;
    const id = window.setInterval(() => void fetchSettingsRoute(PAGE_ROUTE, { force: true }), PAGE_STATE_EVERY_MS);
    return () => window.clearInterval(id);
  }, [set]);

  if (!payload || (!payload.canEdit && !set)) return null;

  const save = (body: { url: string; token?: string }) => {
    setBusy(true);
    setError(null);
    void putWorkersPage(body)
      .then((next) => {
        setSettingsRouteData(PAGE_ROUTE, next);
        setEditing(false);
        setToken("");
      })
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() => setBusy(false));
  };
  const submit = () => {
    if (!url.trim()) return;
    save({ url, ...(token ? { token } : {}) });
  };
  const color = payload.state === "connected" ? "var(--status-success)" : payload.state === "not_answering" ? "var(--status-error)" : "var(--text-dim)";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 10, borderTop: "1px solid var(--border)", minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
        <div style={{ flex: "1 1 160px", minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", columnGap: 8 }}>
            <span style={{ fontSize: 12.5, fontWeight: 650 }}>{t("machines.page.title")}</span>
            {payload.state !== "off" && (
              <span role="status" style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, color: "var(--text-muted)" }}>
                <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: "50%", background: color }} />
                {t(`machines.page.state.${payload.state}`)}
              </span>
            )}
          </div>
          {payload.url
            ? <div style={{ ...dimLineStyle, fontFamily: "var(--font-mono)", wordBreak: "break-all" }}>{payload.url}</div>
            : <div style={dimLineStyle}>{t("machines.page.help")}</div>}
        </div>
        {payload.canEdit && !editing && (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {payload.url && (
              <a className="ui-focus-ring" href={payload.url} target="_blank" rel="noreferrer" style={{ ...smallButtonStyle, textDecoration: "none" }}>
                <ExternalLink size={13} aria-hidden="true" />
                {t("machines.page.open")}
              </a>
            )}
            <button
              type="button"
              className="ui-focus-ring"
              onClick={() => {
                setUrl(payload.url ?? "");
                setError(null);
                setEditing(true);
              }}
              style={smallButtonStyle}
            >
              {set ? <Pencil size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />}
              {t(set ? "machines.settings.edit" : "machines.page.connect")}
            </button>
            {set && (
              <button type="button" className="ui-focus-ring" onClick={() => save({ url: "" })} disabled={busy} style={dangerButtonStyle}>
                <Trash2 size={13} aria-hidden="true" />
                {t("machines.settings.remove")}
              </button>
            )}
          </div>
        )}
      </div>
      {payload.canEdit && editing && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
          style={{ display: "flex", flexDirection: "column", gap: 8, padding: 10, border: "1px solid var(--accent)", borderRadius: "var(--radius-card)", minWidth: 0 }}
        >
          <label htmlFor={`${uid}-url`} style={{ fontSize: 12, fontWeight: 600 }}>{t("machines.page.address")}</label>
          <input
            id={`${uid}-url`}
            type="url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://workers.example.net"
            disabled={busy}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            style={{ ...nativeInputStyle, minWidth: 0, width: "100%", boxSizing: "border-box", fontFamily: "var(--font-mono)" }}
          />
          <label htmlFor={`${uid}-token`} style={{ fontSize: 12, fontWeight: 600 }}>{t("machines.page.token")}</label>
          <input
            id={`${uid}-token`}
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder={set ? t("machines.page.tokenKeep") : ""}
            disabled={busy}
            autoComplete="new-password"
            spellCheck={false}
            style={{ ...nativeInputStyle, minWidth: 0, width: "100%", boxSizing: "border-box", fontFamily: "var(--font-mono)" }}
          />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="submit" className="ui-focus-ring" disabled={busy || !url.trim()} style={{ ...primaryButtonStyle, opacity: busy || !url.trim() ? 0.6 : 1 }}>
              {busy ? <Loader2 size={13} className="icon-spin" aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
              {t("machines.settings.save")}
            </button>
            <button type="button" className="ui-focus-ring" onClick={() => setEditing(false)} disabled={busy} style={smallButtonStyle}>
              {t("machines.settings.cancel")}
            </button>
          </div>
        </form>
      )}
      {error && <ErrorLine>{error}</ErrorLine>}
    </div>
  );
}

// ── Card ─────────────────────────────────────────────────────────────────────

export function MachinesSection() {
  const { t } = useI18n();
  const uid = useId();
  const route = useSettingsRoute<MachinesPayload>(MACHINES_ROUTE);
  const payload = route.data;

  const highlightId = useContext(SettingsHighlightContext);
  const cardRef = useRef<HTMLElement | null>(null);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const cardHighlighted = highlightId === "machines";
  const addHighlighted = highlightId === "add-machine";
  useEffect(() => {
    if (cardHighlighted) cardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [cardHighlighted]);
  useEffect(() => {
    if (addHighlighted) (addRef.current ?? cardRef.current)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [addHighlighted, payload]);

  const local = payload?.machines.find((machine) => machine.kind === "local" || machine.id === LOCAL_MACHINE_ID) ?? null;
  // This server's default name is stored in English; show it in the reader's language (a name they chose shows as typed).
  const savedLocalName = local ? machineDisplayName(local, t) : t("machines.defaultName");
  const [localName, setLocalName] = useState(savedLocalName);
  const [localTouched, setLocalTouched] = useState(false);
  useEffect(() => { setLocalName(savedLocalName); }, [savedLocalName]);

  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Never show a card for an API this server does not have.
  if (route.unsupported) return null;

  const canEdit = payload?.canEdit === true;
  const sshAvailable = payload?.sshAvailable === true;
  const machines = payload?.machines ?? [];
  const sshMachines = machines.filter((machine) => machine.kind === "ssh");
  const atLimit = machines.length >= MAX_MACHINES;

  const checkedLocal = checkMachineName(localName);
  const localChanged = checkedLocal.ok && checkedLocal.value !== savedLocalName;

  const write = (body: MachinesUpdate, done?: () => void) => {
    setBusy(true);
    setError(null);
    void putMachines(body)
      .then((next) => {
        setSettingsRouteData(MACHINES_ROUTE, next);
        done?.();
      })
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() => setBusy(false));
  };

  const saveLocal = () => {
    if (!checkedLocal.ok || !localChanged) return;
    write({ localName: checkedLocal.value }, () => setLocalTouched(false));
  };

  const remove = (machine: MachineConfig) => {
    const gone = { name: machine.name, destination: machine.destination ?? "", worker: machine.worker === true };
    write({ remove: machine.id }, () => {
      toast.success(t("machines.settings.removed", { name: machine.name }), undefined, {
        durationMs: 8000,
        action: {
          label: t("machines.settings.undo"),
          onClick: () => {
            void putMachines({ add: gone })
              .then((next) => setSettingsRouteData(MACHINES_ROUTE, next))
              .catch((failure: unknown) => toast.error(t("machines.settings.undoFailed", { name: gone.name }), messageOf(failure)));
          },
        },
      });
    });
  };

  /** Switch one of a machine's worker settings. Resolves true once saved. */
  const setSwitch = async (machine: MachineConfig, change: { worker: boolean } | { onCall: boolean }): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const next = await putMachines({ change: { id: machine.id, ...change } });
      setSettingsRouteData(MACHINES_ROUTE, next);
      return true;
    } catch (failure: unknown) {
      setError(messageOf(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      ref={cardRef}
      data-search-id="machines"
      aria-label={t("machines.settings.title")}
      style={{ ...cardStyle, minWidth: 0, transition: "box-shadow var(--dur-fast), border-color var(--dur-fast)", ...(cardHighlighted ? RING_STYLE : {}) }}
    >
      <div style={cardTitleStyle}>
        <Server size={13} aria-hidden="true" />
        {t("machines.settings.title")}
      </div>
      <div style={mutedLineStyle}>{t("machines.settings.description")}</div>

      {route.loading && !payload && (
        <div style={{ display: "flex", gap: 6, alignItems: "center", ...mutedLineStyle }}>
          <Loader2 size={13} className="icon-spin" aria-hidden="true" />
          {t("machines.settings.loading")}
        </div>
      )}
      {route.error && !payload && <ErrorLine>{route.error}</ErrorLine>}

      {payload && (
        <>
          {/* This server */}
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <label htmlFor={`${uid}-local`} style={{ fontSize: 12, fontWeight: 600 }}>{t("machines.settings.thisServer")}</label>
            {canEdit
              ? (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", minWidth: 0 }}>
                  <input
                    id={`${uid}-local`}
                    value={localName}
                    onChange={(event) => setLocalName(event.target.value)}
                    onBlur={() => setLocalTouched(true)}
                    onKeyDown={(event) => { if (event.key === "Enter") saveLocal(); }}
                    placeholder={t("machines.defaultName")}
                    maxLength={MAX_NAME_LENGTH * 2}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={localTouched && !checkedLocal.ok}
                    style={{ ...nativeInputStyle, flex: "1 1 160px", minWidth: 0, boxSizing: "border-box" }}
                  />
                  <button
                    type="button"
                    className="ui-focus-ring"
                    onClick={saveLocal}
                    disabled={busy || !localChanged}
                    style={{ ...smallButtonStyle, opacity: busy || !localChanged ? 0.6 : 1 }}
                  >
                    {busy && localChanged ? <Loader2 size={13} className="icon-spin" aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
                    {t("machines.settings.save")}
                  </button>
                </div>
              )
              : <div id={`${uid}-local`} style={{ fontSize: 12.5, fontWeight: 650, overflowWrap: "anywhere" }}>{savedLocalName}</div>}
            {canEdit && localTouched && !checkedLocal.ok && <ErrorLine>{fieldMessage(checkedLocal.code)}</ErrorLine>}
            <span style={dimLineStyle}>{t("machines.settings.thisServerHint")}</span>
          </div>

          {/* ssh machines */}
          {sshMachines.length === 0 && !adding && <div style={dimLineStyle}>{t("machines.settings.none")}</div>}
          {sshMachines.map((machine) => (
            editingId === machine.id && canEdit && sshAvailable
              ? (
                <div key={machine.id} style={{ paddingTop: 10, borderTop: "1px solid var(--border)", minWidth: 0 }}>
                  <MachineForm
                    existing={machine}
                    onCancel={() => setEditingId(null)}
                    onSaved={(next) => {
                      setEditingId(null);
                      setSettingsRouteData(MACHINES_ROUTE, next);
                    }}
                  />
                </div>
              )
              : (
                <MachineRow
                  key={machine.id}
                  machine={machine}
                  workerCheck={payload.workerChecks?.[machine.id] ?? null}
                  canEdit={canEdit}
                  sshAvailable={sshAvailable}
                  busy={busy}
                  onEdit={() => {
                    setAdding(false);
                    setEditingId(machine.id);
                  }}
                  onRemove={() => remove(machine)}
                  onSetWorker={(on) => setSwitch(machine, { worker: on })}
                  onSetOnCall={(on) => void setSwitch(machine, { onCall: on })}
                />
              )
          ))}

          {error && <ErrorLine>{error}</ErrorLine>}

          {canEdit && sshAvailable && adding && (
            <MachineForm
              existing={null}
              onCancel={() => setAdding(false)}
              onSaved={(next) => {
                setAdding(false);
                setSettingsRouteData(MACHINES_ROUTE, next);
              }}
            />
          )}
          {canEdit && sshAvailable && !adding && !atLimit && (
            <button
              ref={addRef}
              type="button"
              className="ui-focus-ring"
              data-search-id="add-machine"
              onClick={() => {
                setEditingId(null);
                setAdding(true);
              }}
              disabled={busy}
              style={{ ...smallButtonStyle, alignSelf: "flex-start", ...(addHighlighted ? RING_STYLE : {}) }}
            >
              <Plus size={13} aria-hidden="true" />
              {t("machines.settings.addMachine")}
            </button>
          )}

          <WorkersPageRow />

          {!canEdit && <div style={dimLineStyle}>{t("machines.settings.readOnly")}</div>}
          {canEdit && !sshAvailable && <div style={dimLineStyle}>{t("machines.settings.noSsh")}</div>}
          {canEdit && sshAvailable && atLimit && <div style={dimLineStyle}>{t("machines.settings.limit", { count: MAX_MACHINES })}</div>}
          <div style={dimLineStyle}>{t("machines.settings.footnote")}</div>
        </>
      )}
    </section>
  );
}
