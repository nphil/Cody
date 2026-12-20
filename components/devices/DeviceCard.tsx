"use client";

import { Activity, ArchiveRestore, Bluetooth, Cable, FolderOpen, Info, Network, ShieldCheck, ShieldOff, Smartphone, Terminal, Unplug, Usb, Zap } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { DeviceOperationManager, DeviceOperationSnapshot } from "@/lib/devices/operations";
import type { DeviceActivity, DeviceInfo } from "@/lib/devices/protocol";
import type { DeviceTrustLevel } from "@/lib/devices/trust";
import type { DeviceArtifact } from "@/lib/devices/artifacts";
import { isAndroidBrowser, selectUsbHint } from "@/lib/devices/android-hints";
import { adbBannerState, availableGroups, deviceMode, formActions, offeredProtocols, type ActionGroup, type DeviceMode } from "@/lib/devices/ui-model";
import type { HardwareProtocol } from "@/lib/devices/hardware-protocols";
import { useI18n } from "@/lib/i18n";
import { ActionForm } from "./ActionForm";
import { ActivityLine } from "./ActivityLine";
import { DeviceTerminal } from "./DeviceTerminal";
import { FastbootCommand } from "./FastbootCommand";
import { DeviceHead, type HeadPart } from "./DeviceHead";
import { DownloadModeCard } from "./DownloadModeCard";
import { DOWNLOAD_PROTOCOLS, isDownloadProtocol } from "./download-spec";
import { isTerminalState } from "./OperationList";
import { Sheet } from "./PanelSheet";
import type { MenuItem } from "./RowMenu";
import { Button, cardStyle, Disclosure, Notice, sectionHeadingStyle, TOUCH } from "./ui";
import { useTrustLevel } from "./useTrustLevel";

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const GROUP_ICON: Record<ActionGroup, React.ReactNode> = {
  overview: <Info size={16} />,
  terminal: <Terminal size={16} />,
  commands: <Terminal size={16} />,
  serial: <Activity size={16} />,
  files: <FolderOpen size={16} />,
  flash: <Zap size={16} />,
  backup: <ArchiveRestore size={16} />,
  ports: <Network size={16} />,
};

function hex4(value: number | undefined): string {
  return (value ?? 0).toString(16).padStart(4, "0");
}

function modeIcon(mode: DeviceMode, device: DeviceInfo): React.ReactNode {
  if (device.kind === "ble") return <Bluetooth size={20} />;
  if (mode.id === "serial") return <Cable size={20} />;
  if (mode.id === "adb") return <Smartphone size={20} />;
  return <Usb size={20} />;
}

/** The most recent finished identify result for a protocol on this device, if any. */
function lastDetect(operations: readonly DeviceOperationSnapshot[], protocol: string): Record<string, unknown> | undefined {
  for (let index = operations.length - 1; index >= 0; index--) {
    const operation = operations[index];
    if (operation.request.protocol === protocol && operation.request.action === "detect" && operation.state === "succeeded" && operation.result?.details) return operation.result.details as Record<string, unknown>;
  }
  return undefined;
}

function modeLabel(mode: DeviceMode, operations: readonly DeviceOperationSnapshot[], t: Translate): string {
  switch (mode.id) {
    case "adb": {
      const state = adbBannerState(lastDetect(operations, "adb")?.banner);
      if (state === "recovery") return t("devices.modeAdbRecovery");
      if (state === "sideload") return t("devices.modeAdbSideload");
      if (state === "bootloader") return t("devices.modeAdbBootloader");
      return t("devices.modeAdb");
    }
    case "fastboot": return t("devices.modeFastboot");
    case "dfu": return t("devices.modeDfu");
    case "edl": return t("devices.modeEdl");
    case "mtk": return t("devices.modeMtk");
    case "rockchip": return t("devices.modeRockchip");
    case "serial": {
      const chip = lastDetect(operations, "esp")?.chip;
      return typeof chip === "string" && chip ? t("devices.modeSerialChip", { chip }) : t("devices.modeSerial");
    }
    case "ble": return t("devices.modeBle");
    case "unknown-usb": return t("devices.modeUnknownUsb");
  }
}

function groupLabel(group: ActionGroup, t: Translate): string {
  return t(`devices.group.${group}`);
}

function Facts({ device, mode, t }: { device: DeviceInfo; mode: DeviceMode; t: Translate }) {
  const rows: Array<[string, string]> = [];
  if (device.vendorId !== undefined || device.productId !== undefined) rows.push([t("devices.factIds"), `${hex4(device.vendorId)}:${hex4(device.productId)}`]);
  if (device.serialNumber) rows.push([t("devices.factSerialNumber"), device.serialNumber]);
  if (device.transport) rows.push([t("devices.factTransport"), device.transport === "web-serial" ? t("devices.transportWebSerial") : t("devices.transportWebUsb")]);
  if (device.baudRate) rows.push([t("devices.operationBaudRate"), String(device.baudRate)]);
  if (mode.protocols.length > 0) rows.push([t("devices.factProtocols"), mode.protocols.map((protocol) => t(`devices.protocol.${protocol}`)).join(", ")]);
  if (device.services && device.services.length > 0) rows.push([t("devices.factServices"), device.services.join(", ")]);
  if (rows.length === 0) return null;
  return (
    <dl style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: 8, margin: 0, fontSize: 12 }}>
      {rows.map(([label, value]) => (
        <div key={label} style={{ minWidth: 0, padding: "6px 8px", borderRadius: "var(--radius-control)", background: "var(--bg)" }}>
          <dt style={{ color: "var(--text-dim)", fontSize: 11 }}>{label}</dt>
          <dd style={{ margin: 0, color: "var(--text)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)" }}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Trust, in the Details sheet: what the person told the agent about this device, in full (the header only says "Trusted"),
 * and the way to take it back. Nothing shows until the agent has asked. The question itself is asked in the chat.
 */
export function TrustDetails({ level, onForget, busy, error, device, t }: { level: DeviceTrustLevel; onForget: () => void; busy: boolean; error: string | null; device: DeviceInfo; t: Translate }): React.ReactElement | null {
  if (level === "none") return null;
  return (
    <section aria-label={t("devices.trustHeading")} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <h4 style={sectionHeadingStyle}>{t("devices.trustHeading")}</h4>
      {level === "remembered" && <Notice tone="info" icon={<ShieldCheck size={14} />}>{t("deviceTrust.chipRememberedHint")}</Notice>}
      {level === "session" && <Notice tone="info">{t("deviceTrust.chipSession")}. {t("deviceTrust.chipSessionHint")}</Notice>}
      {level === "declined" && <Notice tone="warning">{t("deviceTrust.chipDeclined")}. {t("deviceTrust.chipDeclinedHint")}</Notice>}
      {(level === "remembered" || level === "session") && (
        <div><Button icon={<ShieldOff size={16} />} ariaLabel={t("deviceTrust.forgetLabel", { device: device.label })} disabled={busy} onClick={onForget}>{t("deviceTrust.forget")}</Button></div>
      )}
      {error && <Notice tone="error" role="alert">{error}</Notice>}
    </section>
  );
}

/** One row of tabs that never wraps. The row scrolls sideways and fades only while more is hidden past its edge. */
function TabStrip({ label, groups, tab, onSelect, idFor, panelFor }: { label: string; groups: readonly ActionGroup[]; tab: ActionGroup; onSelect: (group: ActionGroup) => void; idFor: (group: ActionGroup) => string; panelFor: (group: ActionGroup) => string }) {
  const { t } = useI18n();
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = strip.current;
    if (!element) return;
    const sync = (): void => {
      if (element.scrollLeft + element.clientWidth >= element.scrollWidth - 2) element.setAttribute("data-end", "");
      else element.removeAttribute("data-end");
    };
    sync();
    element.addEventListener("scroll", sync, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    observer?.observe(element);
    return () => { element.removeEventListener("scroll", sync); observer?.disconnect(); };
  }, [groups.length]);
  return (
    <div
      ref={strip}
      role="tablist"
      aria-label={label}
      className="dv-tabs"
      onKeyDown={(event) => {
        const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (step === 0) return;
        event.preventDefault();
        const next = groups[(groups.indexOf(tab) + step + groups.length) % groups.length];
        onSelect(next);
        document.getElementById(idFor(next))?.focus();
      }}
    >
      {groups.map((group) => {
        const active = group === tab;
        return (
          <button
            key={group}
            id={idFor(group)}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={panelFor(group)}
            tabIndex={active ? 0 : -1}
            className="ui-focus-ring dv-btn"
            onClick={() => onSelect(group)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              minHeight: TOUCH,
              padding: "0 14px",
              borderRadius: "var(--radius-control)",
              border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
              background: active ? "var(--bg-selected)" : "var(--bg)",
              color: "var(--text)",
              fontSize: 13,
              fontWeight: active ? 700 : 500,
              whiteSpace: "nowrap",
              cursor: "pointer",
            }}
          >
            <span aria-hidden="true" style={{ display: "inline-flex", color: active ? "var(--accent)" : "var(--text-muted)" }}>{GROUP_ICON[group]}</span>
            {t(`devices.group.${group}`)}
          </button>
        );
      })}
    </div>
  );
}

interface DeviceCardProps {
  sessionId: string;
  manager: DeviceOperationManager | null;
  device: DeviceInfo;
  activity: DeviceActivity | undefined;
  operations: readonly DeviceOperationSnapshot[];
  selectedInputId: string | null;
  input: DeviceArtifact | undefined;
  /** Opens the sheet that picks the loader or firmware file the actions will use. */
  onChooseFile: () => void;
  onDisconnect: () => void;
  /** Open when it first appears: the device in use takes the room, the others are one line. */
  defaultOpen?: boolean;
}

/** The state word under a device's name: the most pressing thing first, so a question waiting on the person is never hidden behind "Ready". */
export function deviceStateWord(device: DeviceInfo, operations: readonly DeviceOperationSnapshot[]): { key: string; tone?: "warn" } {
  if (operations.some((operation) => operation.state === "awaiting-trust")) return { key: "deviceTrust.stateAwaiting", tone: "warn" };
  if (operations.some((operation) => operation.state === "countdown")) return { key: "deviceTrust.stateCountdown" };
  if (operations.some((operation) => !isTerminalState(operation.state))) return { key: "devices.operationStateRunning" };
  if (device.gone) return { key: device.gone === "restarted" ? "devices.stateRestarted" : "devices.stateUnplugged" };
  return { key: device.open ? "devices.stateInUse" : "devices.stateReady" };
}

/**
 * A USB device that left the bus and has nothing running on it: it can no longer be used, so its card offers no actions (only
 * Forget and Disconnect). While an operation still runs on it the card stays whole: a restart is in progress and the
 * operation's own forms and results must not vanish under it.
 */
export function deviceIsGone(device: DeviceInfo, operations: readonly DeviceOperationSnapshot[]): boolean {
  return device.gone !== undefined && operations.every((operation) => isTerminalState(operation.state));
}

/** One granted device: who it is and what it is doing in one header, then only the actions its mode supports. */
export function DeviceCard({ sessionId, manager, device, activity, operations, selectedInputId, input, onChooseFile, onDisconnect, defaultOpen = true }: DeviceCardProps): React.ReactElement {
  const { t } = useI18n();
  const baseId = useId();
  const mode = useMemo(() => deviceMode(device), [device]);
  const [open, setOpen] = useState(defaultOpen);
  const [details, setDetails] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [selected, setSelected] = useState<ActionGroup | null>(null);
  const [forgetBusy, setForgetBusy] = useState(false);
  const [forgetError, setForgetError] = useState<string | null>(null);
  const level = useTrustLevel(manager, device.id);
  const protocols = offeredProtocols(mode, showAll);
  // Download-mode protocols (Qualcomm EDL, MediaTek, Rockchip) have their own card; the tabs are for the rest.
  const tabProtocols = useMemo((): readonly HardwareProtocol[] => protocols.filter((protocol) => !isDownloadProtocol(protocol)), [protocols]);
  const groups = useMemo((): ActionGroup[] => availableGroups(tabProtocols).filter((group) => group !== "overview"), [tabProtocols]);
  const tab = selected && groups.includes(selected) ? selected : groups[0];
  const label = modeLabel(mode, operations, t);
  const state = deviceStateWord(device, operations);
  const gone = deviceIsGone(device, operations);

  const adbCandidates = device.protocolCandidates?.filter((candidate) => candidate.protocol === "adb") ?? [];
  const fastbootCandidates = device.protocolCandidates?.filter((candidate) => candidate.protocol === "fastboot") ?? [];
  const serialCandidates = device.protocolCandidates?.filter((candidate) => candidate.protocol === "serial") ?? [];
  const downloadModes = DOWNLOAD_PROTOCOLS.filter((protocol) => protocols.includes(protocol)).map((protocol) => ({ protocol, candidate: device.protocolCandidates?.find((candidate) => candidate.protocol === protocol) }));

  const form = (group: ActionGroup, forProtocols: readonly HardwareProtocol[] = tabProtocols) => manager && (
    <ActionForm key={group} sessionId={sessionId} manager={manager} device={device} group={group} protocols={forProtocols} selectedInputId={selectedInputId} onChooseFile={onChooseFile} />
  );

  const forget = async (): Promise<void> => {
    if (!manager) return;
    setForgetBusy(true);
    setForgetError(null);
    try {
      await manager.withdrawTrust(device.id);
    } catch (caught) {
      setForgetError(t("deviceTrust.forgetFailed", { message: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      setForgetBusy(false);
    }
  };

  const renderGroup = (group: ActionGroup): React.ReactNode => {
    if (!manager) return <Notice>{t("devices.operationsUnavailable")}</Notice>;
    switch (group) {
      case "overview":
        return null;
      case "terminal":
        return (
          <>
            {(adbCandidates.length > 0 ? adbCandidates : [undefined]).map((candidate) => (
              <DeviceTerminal key={candidate ? `${candidate.interfaceNumber}:${candidate.alternateSetting}` : "adb"} manager={manager} deviceId={device.id} label={device.label} interfaceNumber={candidate?.interfaceNumber} alternateSetting={candidate?.alternateSetting} showTitle={adbCandidates.length > 1} />
            ))}
            <Disclosure summary={t("devices.runOneCommand")}>{form("terminal")}</Disclosure>
          </>
        );
      case "commands":
        return (
          <>
            {tabProtocols.includes("fastboot") && (fastbootCandidates.length > 0 ? fastbootCandidates : [undefined]).map((candidate) => (
              <FastbootCommand key={candidate ? `${candidate.interfaceNumber}:${candidate.alternateSetting}` : "fastboot"} manager={manager} deviceId={device.id} label={device.label} interfaceNumber={candidate?.interfaceNumber} alternateSetting={candidate?.alternateSetting} input={input} showTitle={fastbootCandidates.length > 1} />
            ))}
            {tabProtocols.some((protocol) => formActions("commands", protocol).length > 0) && form("commands")}
          </>
        );
      case "serial":
        return (
          <>
            {device.kind === "serial" || serialCandidates.length === 0 ? (
              <DeviceTerminal manager={manager} deviceId={device.id} label={device.label} protocol="serial" />
            ) : serialCandidates.map((candidate) => (
              <DeviceTerminal key={`${candidate.interfaceNumber}:${candidate.alternateSetting}`} manager={manager} deviceId={device.id} label={device.label} protocol="serial" interfaceNumber={candidate.interfaceNumber} alternateSetting={candidate.alternateSetting} showTitle={serialCandidates.length > 1} />
            ))}
            <Disclosure summary={t("devices.lineCommand")}>{form("serial")}</Disclosure>
          </>
        );
      case "files":
        return form("files");
      case "flash":
        return (
          <>
            <Notice tone="warning">{t("devices.flashWarning")}</Notice>
            {form("flash")}
          </>
        );
      case "backup":
        return (
          <>
            <Notice>{t("devices.backupRestoreNote")}</Notice>
            {form("backup")}
          </>
        );
      case "ports":
        return (
          <>
            <Notice>{t("devices.portsHostNote")}</Notice>
            {form("ports")}
          </>
        );
    }
  };

  const parts: HeadPart[] = [
    { key: "mode", text: label },
    { key: "state", text: t(state.key), tone: state.tone },
    ...(device.kind !== "ble" && level !== "none"
      ? [level === "declined"
        ? { key: "trust", text: t("deviceTrust.chipDeclined"), tone: "warn" as const, icon: <ShieldOff size={12} /> }
        : { key: "trust", text: t("deviceTrust.chipRemembered"), tone: "good" as const, icon: <ShieldCheck size={12} /> }]
      : []),
  ];
  const items: MenuItem[] = [
    { id: "details", label: t("devices.menuDetails"), icon: <Info size={16} />, onSelect: () => setDetails(true) },
    ...(device.kind !== "ble" && manager && (level === "remembered" || level === "session")
      ? [{ id: "forget", label: t("deviceTrust.forget"), icon: <ShieldOff size={16} />, disabled: forgetBusy, onSelect: () => void forget() }]
      : []),
    { id: "disconnect", label: t("devices.disconnectLabel", { label: device.label }), icon: <Unplug size={16} />, tone: "danger", onSelect: onDisconnect },
  ];
  const goneNotice = device.gone === "restarted" ? t("devices.goneRestarted") : t("devices.goneUnplugged");
  const bodyId = `${baseId}-body`;
  const tabId = (group: ActionGroup) => `${baseId}-tab-${group}`;
  const panelId = (group: ActionGroup) => `${baseId}-panel-${group}`;
  const hint = device.kind === "usb" && selectUsbHint({ android: isAndroidBrowser(), serialNumber: device.serialNumber }) === "no-serial";

  return (
    <article aria-label={device.label} style={cardStyle}>
      <DeviceHead
        icon={modeIcon(mode, device)}
        name={device.label}
        parts={parts}
        menuLabel={t("devices.deviceMenu", { device: device.label })}
        items={items}
        expanded={open}
        controls={bodyId}
        onToggle={() => setOpen((value) => !value)}
      />

      {/* Closed only hides: a terminal or form keeps its state and its running operation. */}
      <div id={bodyId} hidden={!open} style={{ display: open ? "flex" : "none", flexDirection: "column", gap: 12, minWidth: 0 }}>
        {gone && <Notice>{goneNotice}</Notice>}
        {!gone && hint && <Notice tone="warning">{t("devices.hintNoSerial")}</Notice>}
        {device.kind === "ble" && <Notice>{t("devices.bleAgentOnly")}</Notice>}
        {!gone && mode.id === "unknown-usb" && <Notice tone="warning">{t("devices.modeUnknownHint")}</Notice>}
        {!gone && activity?.lastError && <ActivityLine activity={activity} />}
        {forgetError && <Notice tone="error" role="alert">{forgetError}</Notice>}
        {!gone && !manager && <Notice>{t("devices.operationsUnavailable")}</Notice>}

        {!gone && manager && downloadModes.map((download) => (
          <DownloadModeCard
            key={download.protocol}
            protocol={download.protocol}
            manager={manager}
            sessionId={sessionId}
            deviceId={device.id}
            operations={operations}
            interfaceNumber={download.candidate?.interfaceNumber}
            alternateSetting={download.candidate?.alternateSetting}
            input={input}
            onChooseFile={onChooseFile}
          />
        ))}

        {!gone && groups.length > 1 && tab && <TabStrip label={t("devices.actionsFor", { device: device.label })} groups={groups} tab={tab} onSelect={setSelected} idFor={tabId} panelFor={panelId} />}
        {!gone && groups.map((group) => (
          <div
            key={group}
            id={panelId(group)}
            role={groups.length > 1 ? "tabpanel" : undefined}
            aria-labelledby={groups.length > 1 ? tabId(group) : undefined}
            hidden={group !== tab}
            style={{ display: group === tab ? "flex" : "none", flexDirection: "column", gap: 12, minWidth: 0 }}
          >
            {renderGroup(group)}
          </div>
        ))}
      </div>

      {details && (
        <Sheet title={t("devices.detailsTitle", { device: device.label })} onClose={() => setDetails(false)}>
          <Facts device={device} mode={mode} t={t} />
          {activity && <ActivityLine activity={activity} />}
          {device.kind !== "ble" && <TrustDetails level={level} onForget={() => void forget()} busy={forgetBusy} error={forgetError} device={device} t={t} />}
          {!gone && device.kind !== "ble" && manager && protocols.some((protocol) => formActions("overview", protocol).length > 0) && (
            <section aria-label={t("devices.action.detect")} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <h4 style={sectionHeadingStyle}>{t("devices.identifyTitle")}</h4>
              {form("overview", protocols)}
            </section>
          )}
          {!gone && device.kind !== "ble" && mode.id !== "unknown-usb" && (
            <Disclosure summary={t("devices.advanced")}>
              <div style={{ fontSize: 12, lineHeight: 1.45, color: "var(--text-muted)" }}>{t("devices.showAllProtocolsHint")}</div>
              <div><Button pressed={showAll} onClick={() => setShowAll((current) => !current)}>{showAll ? t("devices.showAllProtocolsOn") : t("devices.showAllProtocolsOff")}</Button></div>
            </Disclosure>
          )}
        </Sheet>
      )}
    </article>
  );
}
