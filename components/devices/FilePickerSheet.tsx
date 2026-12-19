"use client";

import { Check, Plus, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { deviceArtifacts } from "@/lib/devices/artifacts";
import { formatBytes } from "@/lib/devices/edl-disk";
import { useI18n } from "@/lib/i18n";
import { Sheet } from "./PanelSheet";
import type { ArtifactsState } from "./useArtifacts";
import { Button, Notice } from "./ui";

/**
 * "Choose the loader or firmware": the files the person added to this chat, one tap to use one, and Add a file right there.
 * It opens over the panel from the place that needs the file (a download-mode card's loader row, a flash form), so nobody
 * has to find the file list at the bottom of the page and come back.
 */
export function FilePickerSheet({ sessionId, library, selectedInputId, onSelect, onClose }: {
  sessionId: string;
  library: ArtifactsState;
  selectedInputId: string | null;
  onSelect: (id: string | null) => void;
  onClose: () => void;
}): React.ReactElement {
  const { t } = useI18n();
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = async (files: readonly File[]): Promise<void> => {
    if (files.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      let last;
      for (const file of files) last = await deviceArtifacts.addInput(sessionId, file, file.name, "picker");
      if (last) { onSelect(last.id); onClose(); }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title={t("devices.pick.title")} onClose={onClose}>
      <input
        ref={picker}
        type="file"
        hidden
        onChange={(event) => {
          void add(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = "";
        }}
      />
      <Button tone="primary" full disabled={busy} icon={<Plus size={16} />} onClick={() => picker.current?.click()}>{t("devices.files.add")}</Button>
      {error && <Notice tone="error" role="alert">{error}</Notice>}
      {library.inputs.length === 0 ? (
        <p className="dv-inputs__empty"><Upload size={14} aria-hidden="true" /> {t("devices.dropFirmware")}</p>
      ) : (
        <ul className="dv-files" aria-label={t("devices.files.inputs")}>
          {library.inputs.map((artifact) => {
            const current = artifact.id === selectedInputId;
            return (
              <li key={artifact.id} className="dv-file" data-selected={current || undefined}>
                <button
                  type="button"
                  className="ui-focus-ring dv-pick"
                  aria-pressed={current}
                  onClick={() => { onSelect(artifact.id); onClose(); }}
                >
                  <span className="dv-file__icon" aria-hidden="true" style={{ width: 20, color: "var(--accent)" }}>{current && <Check size={16} />}</span>
                  <span className="dv-file__name">{artifact.name}</span>
                  <span className="dv-file__size">{formatBytes(artifact.size)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Sheet>
  );
}
