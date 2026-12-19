"use client";

import { Eraser, Pencil, RotateCcw } from "lucide-react";
import { useState } from "react";
import { Select } from "@/components/ui/Select";
import type { DeviceArtifact } from "@/lib/devices/artifacts";
import { formatBytes } from "@/lib/devices/edl-disk";
import { useI18n } from "@/lib/i18n";
import { adviseFlash, type CheckOutcome, type DownloadRequest, type ListedPartition } from "./download-plan";
import { downloadTextKey, type DownloadModeSpec } from "./download-spec";
import { Sheet } from "./PanelSheet";
import { Button, CheckRow, Notice, Segmented } from "./ui";

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** `t` for one download mode's texts. */
export function useModeText(spec: DownloadModeSpec): Translate {
  const { t } = useI18n();
  return (name, vars) => t(downloadTextKey(spec, name), vars);
}

/** For a protocol with guarded partitions: the tick that allows writing this one, named exactly. Nothing for any other partition. */
function GuardedTick({ spec, name, checked, onChange }: { spec: DownloadModeSpec; name: string; checked: boolean; onChange: (value: boolean) => void }) {
  const text = useModeText(spec);
  if (!spec.guarded?.is(name)) return null;
  return <CheckRow checked={checked} onToggle={() => onChange(!checked)}>{text("guardedAllow", { name })}</CheckRow>;
}

/** The request options that carry the guarded tick, or none. */
function guardOptions(spec: DownloadModeSpec, name: string, allow: boolean): Record<string, string> {
  return spec.guarded && allow ? { [spec.guarded.option]: name } : {};
}

/** The image row of the Write sheet: its name and size, and the way to choose another. */
function ImageRow({ input, onChooseFile }: { input: DeviceArtifact | undefined; onChooseFile: () => void }) {
  const { t } = useI18n();
  return (
    <div className="dv-filerow" data-empty={input ? undefined : ""}>
      <div className="dv-filerow__text">
        <span className="dv-filerow__label">{t("devices.edl.imageTitle")}</span>
        {input ? (
          <span className="dv-filerow__file"><span>{input.name}</span><span>{formatBytes(input.size)}</span></span>
        ) : (
          <span style={{ fontSize: 13, color: "var(--text-muted)" }}>{t("devices.dl.chooseImage")}</span>
        )}
      </div>
      <Button tone="quiet" onClick={onChooseFile}>{input ? t("devices.dl.change") : t("devices.dl.chooseFile")}</Button>
    </div>
  );
}

/**
 * Write the chosen image into one partition. The sheet is the confirmation: it names the partition, says how the image
 * fits and whether it is protected, and the button says what it will do. The flasher still checks every rule again.
 */
export function WriteSheet({ spec, name, partitions, input, busy, onChooseFile, onStart, onClose }: {
  spec: DownloadModeSpec;
  name: string;
  partitions: readonly ListedPartition[];
  input: DeviceArtifact | undefined;
  busy: boolean;
  onChooseFile: () => void;
  onStart: (request: DownloadRequest) => void;
  onClose: () => void;
}): React.ReactElement {
  const { t } = useI18n();
  const text = useModeText(spec);
  const [pad, setPad] = useState<"none" | "zero" | "ff">("none");
  const [allow, setAllow] = useState(false);
  const part = partitions.find((entry) => entry.name === name);
  const advice = adviseFlash(name, partitions, input?.size, pad, busy, spec.protocol, allow ? [name] : []);
  const options = { ...(pad === "none" ? {} : { pad }), ...guardOptions(spec, name, allow) };
  return (
    <Sheet title={t("devices.dl.writeTitle", { name })} onClose={onClose}>
      <Notice>{text("flashIntro")}</Notice>
      <ImageRow input={input} onChooseFile={onChooseFile} />
      {part && input && (advice.fit === "tooBig"
        ? <Notice tone="error" role="alert">{t("devices.edl.fitTooBig", { image: formatBytes(input.size), name, partition: formatBytes(part.bytes) })}</Notice>
        : advice.fit === "needsPad"
          ? <Notice tone="warning">{t("devices.edl.fitNeedsPad", { image: formatBytes(input.size), name, partition: formatBytes(part.bytes) })}</Notice>
          : <Notice>{t("devices.edl.fitExact", { name })}</Notice>)}
      {advice.fit === "needsPad" && (
        <Segmented
          label={t("devices.edl.padTitle")}
          value={pad}
          onChange={setPad}
          options={[
            { value: "none", label: t("devices.edl.padNone") },
            { value: "zero", label: t("devices.edl.padZero") },
            { value: "ff", label: t("devices.edl.padFf") },
          ]}
        />
      )}
      {advice.level === "protected" && <Notice tone="warning">{text("classProtected", { name })}</Notice>}
      {advice.level === "refused" && <Notice tone="error" role="alert">{text("classRefused", { name })}</Notice>}
      <GuardedTick spec={spec} name={name} checked={allow} onChange={setAllow} />
      <Button
        tone="warning"
        full
        icon={<Pencil size={16} />}
        disabled={!advice.canFlash}
        onClick={() => { onStart({ action: "flash", target: name, ...(Object.keys(options).length > 0 ? { options } : {}) }); onClose(); }}
      >
        {t("devices.dl.write", { name })}
      </Button>
      <Button tone="quiet" full onClick={onClose}>{t("devices.dl.cancel")}</Button>
    </Sheet>
  );
}

/** Erase one partition: saved first, erased, read back (what the flasher does is said once, here). Kept at the end of its own sheet, red. */
export function EraseSheet({ spec, name, busy, onStart, onClose }: {
  spec: DownloadModeSpec;
  name: string;
  busy: boolean;
  onStart: (request: DownloadRequest) => void;
  onClose: () => void;
}): React.ReactElement {
  const { t } = useI18n();
  const text = useModeText(spec);
  const [allow, setAllow] = useState(false);
  const level = spec.classify(name, allow ? [name] : []).level;
  const options = guardOptions(spec, name, allow);
  return (
    <Sheet title={t("devices.dl.eraseTitle", { name })} onClose={onClose}>
      <Notice>{text("eraseHint")}</Notice>
      {level === "protected" && <Notice tone="warning">{text("classProtected", { name })}</Notice>}
      {level === "refused" && <Notice tone="error" role="alert">{text("classRefused", { name })}</Notice>}
      <GuardedTick spec={spec} name={name} checked={allow} onChange={setAllow} />
      <Button tone="danger" full icon={<Eraser size={16} />} disabled={busy || level === "refused"} onClick={() => { onStart({ action: "exec", command: "erase", target: name, ...(Object.keys(options).length > 0 ? { options } : {}) }); onClose(); }}>
        {t("devices.dl.eraseButton", { name })}
      </Button>
      <Button tone="quiet" full onClick={onClose}>{t("devices.dl.cancel")}</Button>
    </Sheet>
  );
}

/** Restore a whole backup set onto the same unit. A partial set is refused here as it is by the flasher. */
export function RestoreSheet({ spec, sets, input, busy, onChooseFile, onStart, onClose }: {
  spec: DownloadModeSpec;
  sets: readonly DeviceArtifact[];
  input: DeviceArtifact | undefined;
  busy: boolean;
  onChooseFile: () => void;
  onStart: (manifestSha256: string) => void;
  onClose: () => void;
}): React.ReactElement {
  const { t } = useI18n();
  const text = useModeText(spec);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const chosen = sets.find((artifact) => artifact.id === chosenId) ?? sets[0];
  const scope = chosen?.provenance?.scope;
  const partial = scope !== undefined && scope.chosen.length < scope.all.length;
  return (
    <Sheet title={t("devices.dl.restoreTitle")} onClose={onClose}>
      <Notice tone="warning">{text("restoreIntro")}</Notice>
      {sets.length > 0 ? (
        <Select
          aria-label={t("devices.edl.restorePick")}
          value={chosen?.id ?? null}
          onChange={setChosenId}
          placeholder={t("devices.edl.restorePick")}
          options={sets.map((artifact) => {
            const own = artifact.provenance?.scope;
            const isPartial = own !== undefined && own.chosen.length < own.all.length;
            return { value: artifact.id, label: t(isPartial ? "devices.edl.restoreOptionPartial" : "devices.edl.restoreOption", { name: artifact.name, id: artifact.sha256.slice(0, 8) }) };
          })}
        />
      ) : (
        <Notice>{t("devices.edl.restoreNone")}</Notice>
      )}
      {chosen && <small style={{ overflowWrap: "anywhere", color: "var(--text-muted)" }}>{t("devices.edl.restoreId", { id: chosen.sha256.slice(0, 8) })} SHA-256 {chosen.sha256}</small>}
      {partial && <Notice tone="warning">{t("devices.edl.restorePartialRefused")}</Notice>}
      <ImageLoaderRow spec={spec} input={input} onChooseFile={onChooseFile} />
      <Button tone="danger" full icon={<RotateCcw size={16} />} disabled={busy || !input || !chosen || partial} onClick={() => { if (chosen) { onStart(chosen.sha256); onClose(); } }}>
        {t("devices.edl.restoreStart")}
      </Button>
      <Button tone="quiet" full onClick={onClose}>{t("devices.dl.cancel")}</Button>
    </Sheet>
  );
}

function ImageLoaderRow({ spec, input, onChooseFile }: { spec: DownloadModeSpec; input: DeviceArtifact | undefined; onChooseFile: () => void }) {
  const { t } = useI18n();
  const text = useModeText(spec);
  return (
    <>
      {!input && <Notice>{text("restoreLoader")}</Notice>}
      <div className="dv-filerow" data-empty={input ? undefined : ""}>
        <div className="dv-filerow__text">
          <span className="dv-filerow__label">{text("loaderTitle")}</span>
          {input ? <span className="dv-filerow__file"><span>{input.name}</span><span>{formatBytes(input.size)}</span></span> : <span style={{ fontSize: 13, color: "var(--text-muted)" }}>{t("devices.dl.chooseFile")}</span>}
        </div>
        <Button tone="quiet" onClick={onChooseFile}>{input ? t("devices.dl.change") : t("devices.dl.chooseFile")}</Button>
      </div>
    </>
  );
}

/** A copy of the whole user area. Offered only after a disk check passed, never on a guess. */
export function WholeDiskSheet({ spec, check, busy, onCheck, onStart, onClose }: {
  spec: DownloadModeSpec;
  check: CheckOutcome | undefined;
  busy: boolean;
  onCheck: () => void;
  onStart: (sectors: number) => void;
  onClose: () => void;
}): React.ReactElement {
  const { t } = useI18n();
  const text = useModeText(spec);
  return (
    <Sheet title={t("devices.dl.wholeTitle")} onClose={onClose}>
      <Notice>{text("bootAreas")}</Notice>
      {!check ? <Notice>{t("devices.edl.wholeNoCheck")}</Notice>
        : check.ok ? <Notice>{t("devices.edl.wholePassed", { sectors: check.sectors, size: formatBytes(check.bytes) })}</Notice>
          : <Notice tone="warning">{t("devices.edl.wholeFailed", { reason: check.reason })}</Notice>}
      <Button full disabled={busy} onClick={onCheck}>{t("devices.edl.check")}</Button>
      <Button tone="warning" full disabled={busy || !check?.ok} onClick={() => { if (check) { onStart(check.sectors); onClose(); } }}>{t("devices.edl.wholeStart")}</Button>
      <Button tone="quiet" full onClick={onClose}>{t("devices.dl.cancel")}</Button>
    </Sheet>
  );
}

/** The second file a connect may need (MediaTek's preloader): chosen from the session's files other than the loader. */
export function SecondFileSheet({ spec, candidates, chosenId, onChoose, onClose }: {
  spec: DownloadModeSpec;
  candidates: readonly DeviceArtifact[];
  chosenId: string | null;
  onChoose: (id: string) => void;
  onClose: () => void;
}): React.ReactElement {
  const { t } = useI18n();
  const text = useModeText(spec);
  return (
    <Sheet title={text("preloaderTitle")} onClose={onClose}>
      <Notice>{text("preloaderHint")}</Notice>
      <Select
        aria-label={text("preloaderPick")}
        value={chosenId}
        onChange={onChoose}
        placeholder={text("preloaderNone")}
        options={candidates.map((artifact) => ({ value: artifact.id, label: `${artifact.name} — ${artifact.sha256.slice(0, 8)}` }))}
      />
      <Button tone="primary" full onClick={onClose}>{t("devices.dl.done")}</Button>
    </Sheet>
  );
}
