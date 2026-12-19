"use client";

import { Crosshair, Info, Timer, X } from "lucide-react";
import { useId, useState } from "react";
import type { CatchRecord, CatchState } from "@/lib/devices/catch";
import { useI18n } from "@/lib/i18n";
import { useSecondsUntil } from "./hooks";
import { Button, Notice } from "./ui";

/** The catch target this option drives. Only MediaTek ships (lib/devices/catch.ts `CATCH_TARGETS`). */
const TARGET_ID = "mtk";

/** What the panel hands a place that offers "Catch on power-on": the one shared state and its three actions. */
export interface CatchControls {
  state: CatchState;
  onArm: (targetId: string) => void;
  onCancel: () => void;
  onGrant: (targetId: string) => Promise<void>;
}

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function usbIds(record: Pick<CatchRecord, "vendorId" | "productId">): string {
  return `${record.vendorId.toString(16).padStart(4, "0")}:${record.productId.toString(16).padStart(4, "0")}`;
}

function ArmedRow({ expiresAt, onCancel }: { expiresAt: number; onCancel: () => void }) {
  const { t } = useI18n();
  const seconds = useSecondsUntil(expiresAt);
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <div role="timer" aria-live="off" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, fontWeight: 700, color: "var(--accent)", fontVariantNumeric: "tabular-nums" }}>
        <Timer size={16} aria-hidden="true" />
        <span>{t("devices.catchArmed", { time: clock(seconds) })}</span>
      </div>
      <Button tone="danger" icon={<X size={16} />} onClick={onCancel}>{t("devices.catchCancel")}</Button>
    </div>
  );
}

/**
 * What the catch is doing, said where the person is looking: the countdown with Cancel while armed, that the window closed,
 * or the one failure worth a sentence (a device was caught but could not be identified). Nothing at all while idle.
 */
export function CatchStatus({ catching }: { catching: CatchControls }): React.ReactElement | null {
  const { t } = useI18n();
  const { state } = catching;
  const failed = state.last?.error;
  const armed = state.phase === "armed" && state.expiresAt !== null;
  const expired = state.phase !== "armed" && state.ended === "expired";
  if (!armed && !expired && !failed) return null;
  return (
    <>
      {armed && state.expiresAt !== null && <ArmedRow expiresAt={state.expiresAt} onCancel={catching.onCancel} />}
      {expired && <div role="status" style={{ fontSize: 12, color: "var(--text-dim)" }}>{t("devices.catchExpired")}</div>}
      {failed && state.last && <Notice tone="error" role="status">{t("devices.catchFailed", { ids: usbIds(state.last), message: failed })}</Notice>}
    </>
  );
}

/**
 * "Catch on power-on" as one slim row where the job happens, never a card of its own: a quiet button that arms it (with an
 * info toggle for how it works) and, while armed, the countdown with Cancel in the same place. A caught device is the
 * ordinary job in Activity; only a catch that could not start is said here. The Android hint is not here: it appears
 * where a claim actually failed (the job's own error) or a device shows no serial number.
 */
export function CatchOption({ catching, label, defaultOpen = false }: { catching: CatchControls; label: string; defaultOpen?: boolean }): React.ReactElement {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const howId = useId();
  const { state } = catching;
  const armed = state.phase === "armed" && state.expiresAt !== null;
  return (
    <div role="group" aria-label={t("devices.catchTitle")} style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      {!armed && (
        <div style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
          <Button tone="quiet" icon={<Crosshair size={16} />} onClick={() => catching.onArm(TARGET_ID)} style={{ minWidth: 0 }}>{label}</Button>
          <Button tone="quiet" icon={<Info size={16} />} ariaLabel={t("devices.catchHow")} title={t("devices.catchHow")} expanded={open} controls={howId} onClick={() => setOpen((value) => !value)} />
        </div>
      )}
      <CatchStatus catching={catching} />
      {open && (
        <div id={howId} style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 12, lineHeight: 1.45, color: "var(--text-muted)" }}>
          <div>{t("devices.catchIntro")}</div>
          <div>{t("devices.catchScope")}</div>
          <div>{t("devices.catchGrantHint")}</div>
          <div><Button onClick={() => void catching.onGrant(TARGET_ID)}>{t("devices.catchGrant")}</Button></div>
        </div>
      )}
    </div>
  );
}
