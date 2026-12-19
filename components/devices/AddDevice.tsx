"use client";

import { Bluetooth, Cable, Usb, Wifi } from "lucide-react";
import { useState } from "react";
import type { DeviceCapabilities, DeviceKind } from "@/lib/devices/protocol";
import { useI18n } from "@/lib/i18n";
import { CatchOption, type CatchControls } from "./CatchOption";
import { cardStyle, Disclosure, Notice, TextField } from "./ui";

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** Every reason named here checks exactly the capability flag that would let the button work, so a disabled tile never hides behind a generic "not supported". */
function serialDisabledReason(capabilities: DeviceCapabilities, t: Translate): string | null {
  if (!capabilities.secureContext) return t("devices.reasonInsecureContext");
  if (capabilities.serial || capabilities.serialViaUsb) return null;
  return t("devices.reasonNoSerial");
}

function usbDisabledReason(capabilities: DeviceCapabilities, t: Translate): string | null {
  if (!capabilities.secureContext) return t("devices.reasonInsecureContext");
  if (capabilities.usb) return null;
  return t("devices.reasonNoUsb");
}

function bluetoothDisabledReason(capabilities: DeviceCapabilities, t: Translate): string | null {
  if (!capabilities.secureContext) return t("devices.reasonInsecureContext");
  if (capabilities.bluetooth) return null;
  return t("devices.reasonNoBluetooth");
}

function ConnectTile({ icon, label, unavailableLabel, buttonLabel, disabledReason, onClick }: {
  icon: React.ReactNode;
  label: string;
  /** Short words for the tile when this method cannot work here; the full reason is the accessible name and is listed under the tiles. */
  unavailableLabel: string;
  buttonLabel: string;
  disabledReason: string | null;
  onClick: () => void;
}) {
  const disabled = disabledReason !== null;
  return (
    <button
      type="button"
      className="ui-focus-ring dv-btn dv-tile"
      onClick={onClick}
      disabled={disabled}
      title={disabledReason ?? buttonLabel}
      aria-label={disabledReason ?? buttonLabel}
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
        minHeight: 72,
        padding: "8px 10px",
        border: `1px solid ${disabled ? "var(--border)" : "color-mix(in srgb, var(--accent) 45%, var(--border))"}`,
        borderRadius: "var(--radius-card)",
        background: "var(--bg-panel)",
        color: disabled ? "var(--text-dim)" : "var(--text)",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.65 : 1,
      }}
    >
      <span aria-hidden="true" style={{ display: "inline-flex", color: disabled ? "var(--text-dim)" : "var(--accent)" }}>{icon}</span>
      <span style={{ fontSize: 14, fontWeight: 700 }}>{label}</span>
      {disabled && <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{unavailableLabel}</span>}
    </button>
  );
}

export interface AddDeviceProps {
  capabilities: DeviceCapabilities;
  connect: (kind: DeviceKind, bleOptionalServices?: readonly string[]) => Promise<void>;
  /** Opens the Wi-Fi pairing sheet. Absent when a tablet is already paired in this chat (one per chat) or wireless is not offered. */
  onWifi?: () => void;
  catching?: CatchControls;
  /** Called after a choice that leaves this place (a tile pressed, the catch armed): a sheet closes itself. */
  onDone?: () => void;
}

/**
 * Step one: pick or grant a device. USB, serial and Bluetooth are the ways a browser can be handed hardware, and Wi-Fi is the
 * tablet that pairs once over the network; each is one tile. A tile this browser cannot use says so in two words and the
 * exact reason is listed once under the tiles, only then. "Catch on power-on" is one slim row under them.
 */
export function AddDevice({ capabilities, connect, onWifi, catching, onDone }: AddDeviceProps): React.ReactElement {
  const { t } = useI18n();
  const [bleOptionalServices, setBleOptionalServices] = useState("");
  const usbReason = usbDisabledReason(capabilities, t);
  const serialReason = serialDisabledReason(capabilities, t);
  const bleReason = bluetoothDisabledReason(capabilities, t);
  const reasons = [...new Set([usbReason, serialReason, bleReason].filter((reason): reason is string => reason !== null))];
  const done = onDone ?? (() => undefined);
  const arming: CatchControls | undefined = catching && { ...catching, onArm: (target) => { catching.onArm(target); done(); } };
  const unavailable = t("devices.notAvailableHere");
  return (
    <>
      <div className="dv-tiles">
        <ConnectTile icon={<Usb size={22} />} label={t("devices.kindUsb")} unavailableLabel={unavailable} buttonLabel={t("devices.connectUsb")} disabledReason={usbReason} onClick={() => { void connect("usb"); done(); }} />
        <ConnectTile icon={<Cable size={22} />} label={capabilities.serial || !capabilities.serialViaUsb ? t("devices.kindSerial") : t("devices.kindSerialViaUsb")} unavailableLabel={unavailable} buttonLabel={t("devices.connectSerial")} disabledReason={serialReason} onClick={() => { void connect("serial"); done(); }} />
        <ConnectTile icon={<Bluetooth size={22} />} label={t("devices.kindBluetooth")} unavailableLabel={unavailable} buttonLabel={t("devices.connectBluetooth")} disabledReason={bleReason} onClick={() => { void connect("ble", bleOptionalServices.split(/[\s,]+/).filter(Boolean)); done(); }} />
        {onWifi && <ConnectTile icon={<Wifi size={22} />} label={t("devices.kindWifi")} unavailableLabel={unavailable} buttonLabel={t("devices.connectWifi")} disabledReason={null} onClick={() => { onWifi(); }} />}
      </div>
      {arming && usbReason === null && <CatchOption catching={arming} label={t("devices.catchOption")} />}
      {reasons.map((reason) => <Notice key={reason} tone="warning">{reason}</Notice>)}
      <Disclosure summary={t("devices.bluetoothMore")}>
          <TextField
            label={t("devices.bleServicesLabel")}
            hint={t("devices.bleServicesHint")}
            value={bleOptionalServices}
            onChange={(event) => setBleOptionalServices(event.target.value)}
            placeholder={t("devices.bleServicesPlaceholder")}
            mono
          />
          <div aria-label={t("devices.bluetoothMatrix")} style={{ display: "grid", gap: 6, fontSize: 12, color: "var(--text-dim)" }}>
            {([
              ["devices.bleBrowserGatt", capabilities.bluetoothGatt, capabilities.bluetoothReasons?.bluetoothGatt],
              ["devices.bleAdvertisements", capabilities.bluetoothAdvertisements, capabilities.bluetoothReasons?.bluetoothAdvertisements],
              ["devices.bleNativeCompanion", capabilities.nativeBluetooth, capabilities.bluetoothReasons?.nativeBluetooth],
              ["devices.bleClassic", capabilities.classicBluetooth, capabilities.bluetoothReasons?.classicBluetooth],
              ["devices.bleLocalHci", capabilities.localHci, capabilities.bluetoothReasons?.localHci],
              ["devices.bleOtaSniffer", capabilities.bluetoothOta, capabilities.bluetoothReasons?.bluetoothOta],
            ] as const).map(([key, available, reason]) => (
              <div key={key}>
                <strong style={{ color: available ? "var(--status-success)" : "var(--text-muted)" }}>{t(key)}: {available ? t("devices.available") : t("devices.unavailable")}</strong>
                {!available && reason ? " — " + reason : ""}
              </div>
            ))}
          </div>
      </Disclosure>
    </>
  );
}

/** The first thing a panel with no device shows: one card with the way to add one, nothing else. */
export function AddDeviceCard(props: AddDeviceProps): React.ReactElement {
  const { t } = useI18n();
  return (
    <section aria-label={t("devices.connectTitle")} style={{ ...cardStyle, gap: 14 }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, textAlign: "center", padding: "6px 0 2px" }}>
        <Cable size={28} aria-hidden="true" style={{ color: "var(--accent)" }} />
        <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: "var(--text)" }}>{t("devices.connectTitle")}</h3>
        <p style={{ margin: 0, fontSize: 12, lineHeight: 1.4, color: "var(--text-muted)" }}>{t("devices.connectIntro")}</p>
      </div>
      <AddDevice {...props} />
    </section>
  );
}
