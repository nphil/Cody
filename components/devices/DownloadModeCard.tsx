"use client";

import { Check, Info, Loader2, Lock, Pencil, RefreshCw, Eraser, Download, Power, Shield, HardDrive } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { deviceArtifacts, type DeviceArtifact } from "@/lib/devices/artifacts";
import { formatBytes } from "@/lib/devices/edl-disk";
import type { DeviceOperationManager, DeviceOperationSnapshot } from "@/lib/devices/operations";
import { useI18n } from "@/lib/i18n";
import { backupChoices, chainStep, connectStage, lastBackupSet, lastCheck, planBackup, readTable, type DownloadRequest } from "./download-plan";
import { DOWNLOAD_SPECS, type DownloadModeSpec, type DownloadProtocol } from "./download-spec";
import { EraseSheet, RestoreSheet, SecondFileSheet, useModeText, WholeDiskSheet, WriteSheet } from "./DownloadModeSheets";
import { FILTER_FROM, narrow } from "./list-view";
import { isTerminalState } from "./OperationList";
import { RowMenu, type MenuItem } from "./RowMenu";
import { chosenIn, selectNone, toggle, type Picked } from "./selection";
import { selectionText } from "./set-text";
import { Button, CheckRow, Notice, sectionHeadingStyle, TextField } from "./ui";

export interface DownloadModeCardProps {
  protocol: DownloadProtocol;
  manager: DeviceOperationManager;
  sessionId: string;
  deviceId: string;
  /** This device's operations, newest last. */
  operations: readonly DeviceOperationSnapshot[];
  interfaceNumber?: number;
  alternateSetting?: number;
  /** The file chosen as the loader (or, for a write, the image): what the panel's file sheet picked. */
  input: DeviceArtifact | undefined;
  onChooseFile: () => void;
  /** Partitions (by the name the list shows) ticked at first; everything when absent. For tests of the list. */
  defaultPicked?: readonly string[];
}

/** How a row is marked: a guarded partition can be written once allowed, so it reads as protected, not as read only. */
function rowLevel(spec: DownloadModeSpec, name: string): "none" | "ordinary" | "protected" | "refused" {
  if (!name) return "none";
  return spec.guarded?.is(name) ? "protected" : spec.classify(name).level;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Every file of this session, kept current while mounted. */
function useSessionArtifacts(sessionId: string): readonly DeviceArtifact[] {
  const [artifacts, setArtifacts] = useState<readonly DeviceArtifact[]>(() => deviceArtifacts.list(sessionId));
  useEffect(() => deviceArtifacts.subscribe(sessionId, setArtifacts), [sessionId]);
  return artifacts;
}

/** One file row: what it is for, its name and size, and the way to change it. Empty, it is a dashed row that asks for a file. */
function FileRow({ label, file, onPick, aside }: { label: string; file: { name: string; size: number } | undefined; onPick: () => void; aside?: React.ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="dv-filerow" data-empty={file ? undefined : ""}>
      <div className="dv-filerow__text">
        {file ? (
          <>
            <span className="dv-filerow__label">{label}</span>
            <span className="dv-filerow__file"><span>{file.name}</span><span>{formatBytes(file.size)}</span></span>
          </>
        ) : <span style={{ fontSize: 13, color: "var(--text-muted)", overflowWrap: "anywhere" }}>{label}</span>}
      </div>
      {aside}
      <Button tone="quiet" onClick={onPick}>{file ? t("devices.dl.change") : t("devices.dl.chooseFile")}</Button>
    </div>
  );
}

/**
 * Qualcomm EDL, MediaTek and any other chip that boots from a loader file: ONE card, no tabs. A loader row, one Connect
 * (which connects and then reads the partition table: two operations, two entries in History), a checklist of the
 * partitions, and a bar of what to do with them. Writing, erasing, restoring and the whole-disk image each open a sheet.
 * What differs between protocols is `DOWNLOAD_SPECS`; nothing here names a protocol.
 */
export function DownloadModeCard(props: DownloadModeCardProps): React.ReactElement {
  const { protocol, manager, sessionId, deviceId, operations, interfaceNumber, alternateSetting, input, onChooseFile, defaultPicked } = props;
  const { t } = useI18n();
  const spec = DOWNLOAD_SPECS[protocol];
  const text = useModeText(spec);
  const artifacts = useSessionArtifacts(sessionId);
  const [error, setError] = useState("");
  const [about, setAbout] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(() => (defaultPicked ? new Set(defaultPicked) : null));
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [sheet, setSheet] = useState<{ kind: "write" | "erase"; name: string } | { kind: "restore" | "disk" | "second" } | null>(null);
  const [secondId, setSecondId] = useState<string | null>(null);
  const [chain, setChain] = useState<string | null>(null);

  const busy = operations.some((operation) => !isTerminalState(operation.state));
  const stage = connectStage(operations, protocol);
  const table = useMemo(() => readTable(operations, protocol), [operations, protocol]);
  const check = useMemo(() => lastCheck(operations, protocol), [operations, protocol]);
  const last = useMemo(() => lastBackupSet(operations, protocol), [operations, protocol]);
  const identityNote = useMemo(() => {
    const connected = operations.findLast((operation) => operation.request.protocol === protocol && operation.request.action === "exec" && operation.state === "succeeded" && typeof operation.result?.details?.identityNote === "string");
    const note = connected?.result?.details?.identityNote;
    return typeof note === "string" ? note : undefined;
  }, [operations, protocol]);
  const second = spec.secondFile
    ? artifacts.find((artifact) => artifact.id === secondId && artifact.id !== input?.id)
    : undefined;
  const secondCandidates = artifacts.filter((artifact) => artifact.id !== input?.id && !artifact.name.endsWith(".manifest.json"));
  const sets = useMemo(() => artifacts.filter((artifact) => artifact.name.startsWith(`${protocol}-`) && artifact.name.endsWith(".manifest.json")), [artifacts, protocol]);

  /** Starts one operation of this device; the loader (or image) rides along when the command uses one. Returns its id. */
  const start = (request: DownloadRequest, withFile: boolean): string | undefined => {
    const sent: DownloadRequest = withFile && second && spec.secondFile && request.action === "exec"
      ? { ...request, options: { ...request.options, [spec.secondFile.option]: second.sha256 } }
      : request;
    try {
      const result = manager.startUser({
        deviceId,
        protocol,
        ...sent,
        ...(interfaceNumber !== undefined ? { interfaceNumber, alternateSetting } : {}),
        ...(withFile && input ? { fileId: input.id, sha256: input.sha256 } : {}),
      });
      setError("");
      return result.id;
    } catch (caught) {
      setError(errorText(caught));
      return undefined;
    }
  };

  const connect = (): void => {
    const id = start({ action: "exec", command: "connect" }, true);
    if (id) setChain(id);
  };
  // Connect means "connect, then read what is there": when the connect we started has finished well, the table read follows.
  useEffect(() => {
    const step = chainStep(chain, operations);
    if (step === "none" || step === "wait") return;
    setChain(null);
    if (step === "read") start({ action: "exec", command: "printgpt" }, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `start` is rebuilt every render; only the finished connect should fire this.
  }, [chain, operations]);

  const parts = table && table.count === table.partitions.length ? table.partitions : [];
  const cut = table !== undefined && table.count > table.partitions.length;
  const choices = backupChoices(parts);
  const labels = choices.map((choice) => choice.label);
  const ticked = new Set(picked === null ? labels : chosenIn(labels, picked));
  const tickedBytes = choices.reduce((sum, choice) => (ticked.has(choice.label) ? sum + choice.bytes : sum), 0);
  const plan = planBackup(labels, picked);
  const { rows, capped } = narrow(choices, { query, showAll, nameOf: (choice) => choice.label });
  const totalBytes = table ? table.partitions.reduce((sum, part) => sum + part.bytes, 0) : 0;

  const rowMenu = (name: string): MenuItem[] => {
    const level = name ? rowLevel(spec, name) : "refused";
    return [
      { id: "write", label: t("devices.dl.writeImage"), icon: <Pencil size={16} />, disabled: !name || level === "refused", onSelect: () => setSheet({ kind: "write", name }) },
      { id: "erase", label: t("devices.dl.erase"), icon: <Eraser size={16} />, tone: "danger", disabled: !name || level === "refused", onSelect: () => setSheet({ kind: "erase", name }) },
      { id: "one", label: t("devices.dl.backupOne"), icon: <Download size={16} />, disabled: busy || !name, onSelect: () => { start({ action: "dump", target: name }, true); } },
    ];
  };

  const barMenu: MenuItem[] = [
    { id: "disk", label: t("devices.dl.wholeDisk"), icon: <HardDrive size={16} />, onSelect: () => setSheet({ kind: "disk" }) },
    { id: "leave", label: text("reset"), title: text("resetHint"), icon: <Power size={16} />, disabled: busy, onSelect: () => { start({ action: "exec", command: "reset" }, false); } },
    ...(spec.restartToBootRom ? [{ id: "maskrom", label: text("resetMaskrom"), title: text("resetMaskromHint"), icon: <Power size={16} />, disabled: busy, onSelect: () => { start({ action: "exec", command: "reset-maskrom" }, false); } }] : []),
  ];

  const statusText = stage === "connecting" ? t("devices.dl.connecting") : stage === "reading" ? t("devices.dl.reading") : table ? t("devices.dl.connected", { count: table.count, size: formatBytes(totalBytes) }) : "";

  return (
    <section aria-label={text("commandsTitle")} className="dv-dl">
      <div className="dv-dl__section">
        <FileRow
          label={text("loaderTitle")}
          file={input}
          onPick={onChooseFile}
          aside={<Button tone="quiet" icon={<Info size={16} />} ariaLabel={t("devices.dl.about")} title={t("devices.dl.about")} expanded={about} onClick={() => setAbout((value) => !value)} />}
        />
        {about && (
          <>
            <Notice>{text("untested")}</Notice>
            <Notice>{text("loaderNone")}</Notice>
          </>
        )}
        {spec.secondFile && <FileRow label={text("preloaderTitle")} file={second} onPick={() => setSheet({ kind: "second" })} />}
      </div>

      {stage === "idle" ? (
        <div className="dv-dl__section">
          <Button tone="primary" full icon={<RefreshCw size={16} />} disabled={busy} onClick={connect}>{t("devices.dl.connect")}</Button>
          <span style={{ fontSize: 12, lineHeight: 1.4, color: "var(--text-dim)" }}>{text("connectHint")}</span>
        </div>
      ) : (
        <div className="dv-dl__status" role="status">
          {stage === "connected" ? <Check size={16} aria-hidden="true" style={{ color: "var(--status-success)" }} /> : <Loader2 size={16} aria-hidden="true" className="icon-spin" />}
          <span>{statusText}</span>
          {stage === "connected" && <Button tone="quiet" icon={<RefreshCw size={16} />} ariaLabel={t("devices.dl.refresh")} title={t("devices.dl.refresh")} disabled={busy} onClick={() => { start({ action: "exec", command: "printgpt" }, true); }} />}
        </div>
      )}

      {error && <Notice tone="error" role="alert">{error}</Notice>}
      {stage === "connected" && identityNote && <Notice tone="warning">{identityNote}</Notice>}

      {table && (
        <div className="dv-dl__section" role="group" aria-label={t("devices.dl.partitions")}>
          <div className="dv-dl__head">
            <h4 style={sectionHeadingStyle}>{t("devices.dl.partitions")} · {table.count}</h4>
            {choices.length > 0 && (
              <>
                <Button tone="quiet" onClick={() => setPicked(null)}>{t("devices.files.selectAll")}</Button>
                <Button tone="quiet" onClick={() => setPicked(selectNone())}>{t("devices.files.selectNone")}</Button>
              </>
            )}
          </div>
          {cut && <Notice>{t("devices.edl.setPartitionsCut", { count: table.count, listed: table.partitions.length })}</Notice>}
          {choices.length > FILTER_FROM && <TextField label={t("devices.edl.setPartitionsFilter")} type="search" value={query} onChange={(event) => setQuery(event.target.value)} />}
          <ul className="dv-files">
            {rows.map((choice) => {
              const { name } = choice;
              const level = rowLevel(spec, name);
              return (
                <li key={choice.label} className="dv-file dv-file--pick" data-picked={ticked.has(choice.label) || undefined}>
                  {/* Against the latest choice, not the one this row was drawn with: two taps before the next draw must both count. */}
                  <CheckRow checked={ticked.has(choice.label)} onToggle={() => setPicked((current) => toggle(current ?? new Set(labels), choice.label))}>
                    <span className="dv-file__name">{choice.label}</span>
                    {level === "protected" && <span className="dv-level" data-level="protected"><Lock size={12} aria-hidden="true" />{t("devices.dl.levelProtected")}</span>}
                    {level === "refused" && <span className="dv-level" data-level="refused"><Shield size={12} aria-hidden="true" />{t("devices.dl.levelRefused")}</span>}
                    <span className="dv-file__size">{formatBytes(choice.bytes)}</span>
                  </CheckRow>
                  <RowMenu label={t("devices.dl.rowMenu", { name: choice.label })} items={rowMenu(name)} />
                </li>
              );
            })}
          </ul>
          {query && rows.length === 0 && <p className="dv-set__note">{t("devices.edl.setPartitionsNoMatch", { query: query.trim() })}</p>}
          {capped && <Button tone="quiet" onClick={() => setShowAll(true)}>{t("devices.files.showAll", { count: choices.length })}</Button>}
          {last && !last.restorable && <Notice tone="warning">{t("devices.edl.setNotRestorable", { reason: last.reason })}</Notice>}
        </div>
      )}

      {stage === "connected" && (
        <div className="dv-dl__bar">
          {choices.length > 0 && <span className="dv-dl__count" role="status">{selectionText(ticked.size, labels.length, formatBytes(tickedBytes), t)}</span>}
          <Button
            tone="primary"
            icon={<Download size={16} />}
            disabled={busy || !plan.request}
            onClick={() => { if (plan.request) start(plan.request, true); }}
            style={{ flex: "1 1 140px" }}
          >
            {plan.kind === "some" ? t("devices.dl.backupSome", { count: plan.chosen.length }) : t("devices.dl.backupAll")}
          </Button>
          <Button onClick={() => setSheet({ kind: "restore" })} style={{ flex: "1 1 110px" }}>{t("devices.dl.restore")}</Button>
          <RowMenu label={t("devices.dl.more")} items={barMenu} />
        </div>
      )}

      {sheet?.kind === "write" && table && <WriteSheet spec={spec} name={sheet.name} partitions={table.partitions} input={input} busy={busy} onChooseFile={onChooseFile} onStart={(request) => { start(request, true); }} onClose={() => setSheet(null)} />}
      {sheet?.kind === "erase" && <EraseSheet spec={spec} name={sheet.name} busy={busy} onStart={(request) => { start(request, false); }} onClose={() => setSheet(null)} />}
      {sheet?.kind === "restore" && <RestoreSheet spec={spec} sets={sets} input={input} busy={busy} onChooseFile={onChooseFile} onStart={(manifestSha256) => { start({ action: "exec", command: "restore", options: { manifestSha256 } }, true); }} onClose={() => setSheet(null)} />}
      {sheet?.kind === "disk" && <WholeDiskSheet spec={spec} check={check} busy={busy} onCheck={() => { start({ action: "exec", command: "check" }, true); }} onStart={(sectors) => { start({ action: "dump", target: "user-area", options: { sectors } }, true); }} onClose={() => setSheet(null)} />}
      {sheet?.kind === "second" && <SecondFileSheet spec={spec} candidates={secondCandidates} chosenId={second?.id ?? null} onChoose={setSecondId} onClose={() => setSheet(null)} />}
    </section>
  );
}
