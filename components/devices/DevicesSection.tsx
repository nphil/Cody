"use client";

import { Info, Plus } from "lucide-react";
import { useCallback, useState } from "react";
import type { WirelessController } from "@/hooks/useWirelessAdb";
import type { DeviceOperationManager, DeviceOperationSnapshot } from "@/lib/devices/operations";
import type { DeviceArtifact } from "@/lib/devices/artifacts";
import type { DeviceActivity, DeviceCapabilities, DeviceInfo, DeviceKind } from "@/lib/devices/protocol";
import { useI18n } from "@/lib/i18n";
import { AddDevice, AddDeviceCard } from "./AddDevice";
import { CatchStatus, type CatchControls } from "./CatchOption";
import { DeviceCard } from "./DeviceCard";
import { Sheet } from "./PanelSheet";
import { Button, Notice, sectionHeadingStyle } from "./ui";
import { ForgetGuide, WirelessDeviceCard, WirelessPairSheet } from "./WirelessCard";

export interface DevicesSectionProps {
  sessionId: string;
  capabilities: DeviceCapabilities;
  devices: readonly DeviceInfo[];
  activity: Readonly<Record<string, DeviceActivity | undefined>>;
  manager: DeviceOperationManager | null;
  byDevice: ReadonlyMap<string, readonly DeviceOperationSnapshot[]>;
  connect: (kind: DeviceKind, bleOptionalServices?: readonly string[]) => Promise<void>;
  disconnect: (deviceId: string) => Promise<void> | void;
  catching: CatchControls;
  wireless: WirelessController;
  selectedInputId: string | null;
  input: DeviceArtifact | undefined;
  onChooseFile: () => void;
}

/**
 * Every device this chat can use, in one list: what the browser was handed (USB, serial, Bluetooth) and the paired Wi-Fi
 * tablet are the same kind of card. There is ONE way to add one: the Add button (or, while there is nothing yet, the one
 * card that says so), and Add opens the same choices in a sheet.
 */
export function DevicesSection({ sessionId, capabilities, devices, activity, manager, byDevice, connect, disconnect, catching, wireless, selectedInputId, input, onChooseFile }: DevicesSectionProps): React.ReactElement {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [aboutAgent, setAboutAgent] = useState(false);
  // Set after a tablet is removed, to say what is left to do on the tablet itself.
  const [removed, setRemoved] = useState<{ name: string | undefined } | null>(null);
  const closeAdd = useCallback(() => setAdding(false), []);
  const closePair = useCallback(() => setPairing(false), []);

  const tablet = wireless.snapshot?.device ?? null;
  // One tablet per chat; and nothing to pair when the server cannot do wireless at all.
  const offerWifi = !tablet && wireless.snapshot?.supported !== false;
  const addProps = { capabilities, connect, catching, onWifi: offerWifi ? () => { setAdding(false); setPairing(true); } : undefined };
  const empty = devices.length === 0 && !tablet;

  return (
    <section aria-label={t("devices.yourDevices")} style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
      {empty ? (
        <AddDeviceCard {...addProps} />
      ) : (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 4, minHeight: 44 }}>
            <h3 style={{ ...sectionHeadingStyle, flex: 1 }}>{t("devices.yourDevices")}</h3>
            <Button tone="quiet" icon={<Info size={16} />} ariaLabel={t("devices.agentHintLabel")} title={t("devices.agentHintLabel")} expanded={aboutAgent} onClick={() => setAboutAgent((value) => !value)} />
            <Button icon={<Plus size={16} />} onClick={() => setAdding(true)}>{t("devices.add")}</Button>
          </div>
          {aboutAgent && <Notice>{t("devices.agentHint")}</Notice>}
          <CatchStatus catching={catching} />
          {devices.map((device, index) => (
            <DeviceCard
              key={device.id}
              sessionId={sessionId}
              manager={manager}
              device={device}
              activity={activity[device.id]}
              operations={byDevice.get(device.id) ?? []}
              selectedInputId={selectedInputId}
              input={input}
              onChooseFile={onChooseFile}
              onDisconnect={() => void disconnect(device.id)}
              defaultOpen={index === 0}
            />
          ))}
        </>
      )}
      {/* Keyed on the chat: a half-typed address and the "finish on the tablet" note never survive a switch. */}
      {tablet && <WirelessDeviceCard key={`${sessionId}:${tablet.selectionId}`} wireless={wireless} onRemoved={(name) => setRemoved({ name })} />}
      {removed && !tablet && <ForgetGuide name={removed.name} onDone={() => setRemoved(null)} />}

      {adding && (
        <Sheet title={t("devices.connectTitle")} onClose={closeAdd}>
          <AddDevice {...addProps} onDone={closeAdd} />
        </Sheet>
      )}
      {pairing && <WirelessPairSheet key={sessionId} wireless={wireless} onClose={closePair} />}
    </section>
  );
}
