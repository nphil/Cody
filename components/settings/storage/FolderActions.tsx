"use client";

/**
 * What a person can do with a folder of their own: look inside, move it to the
 * archive disk (a chat does that, because it is their only copy), or delete it.
 * Deleting asks first, with what is known about other copies, and the folder
 * goes to Recently deleted, so it can come back for three days.
 */
import { Archive, FolderOpen, Loader2, Trash2 } from "lucide-react";
import { useContext, useState } from "react";
import { ConfirmDialog } from "@/components/ui/field";
import { toast } from "@/components/ui/toast";
import type { RemoveFacts, StorageArchive } from "@/lib/disk/storage-types";
import { formatBytes } from "@/lib/format-bytes";
import { useI18n } from "@/lib/i18n";
import { requestShowInFiles } from "@/lib/show-in-files";
import { requestStartChat } from "@/lib/start-chat";
import { dangerButtonStyle, smallButtonStyle } from "../account-controls";
import { ShellContext } from "../shell-context";
import { whenText } from "./parts";
import type { StorageData } from "./useStorage";

export function FolderActions({ path, projectPath, archive, storage, onRemoved }: { path: string; projectPath: string; archive: StorageArchive | null; storage: StorageData; onRemoved?: () => void }) {
  const { t, locale } = useI18n();
  const shell = useContext(ShellContext);
  const [checking, setChecking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [facts, setFacts] = useState<RemoveFacts | null>(null);

  const failed = (detail?: string) => toast.error(t("storage.delete.failed"), detail);
  // The words follow the folder's name in the clean-up's list; alone they start with "It".
  const refusal = (refused: { code: string; detail?: string | number }) => (refused.detail === "worktree-changes"
    ? t("storage.refused.worktree")
    : t("storage.delete.kept", { reason: t(`storage.refused.${refused.code}`, { minutes: refused.detail ?? "" }) }));

  const ask = () => {
    setChecking(true);
    storage.previewRemove(path)
      .then((answer) => {
        if (answer.refused) failed(refusal(answer.refused));
        else setFacts(answer.facts ?? null);
      })
      .catch((failure: unknown) => failed(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setChecking(false));
  };

  const remove = () => {
    setRemoving(true);
    storage.remove(path)
      .then((answer) => {
        setFacts(null);
        if (!answer.trashId) {
          failed(answer.refused ? refusal(answer.refused) : undefined);
          return;
        }
        toast.success(t("storage.delete.done"), t("storage.delete.undo"));
        onRemoved?.();
      })
      .catch((failure: unknown) => failed(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setRemoving(false));
  };

  const moveToArchive = () => {
    if (!archive) return;
    requestStartChat({ cwd: projectPath, text: t("storage.archive.request", { path, archive: archive.path }) });
    shell?.callbacks.onClose();
  };

  return (
    <div className="storage-actions">
      {archive && archive.availableBytes !== null && (
        <button type="button" className="ui-focus-ring" onClick={moveToArchive} title={t("storage.archive.hint")} style={smallButtonStyle}>
          <Archive size={14} aria-hidden="true" />
          {t("storage.action.archive")}
        </button>
      )}
      {shell && (
        <button type="button" className="ui-focus-ring" onClick={() => { requestShowInFiles(path); shell.callbacks.onClose(); }} style={smallButtonStyle}>
          <FolderOpen size={14} aria-hidden="true" />
          {t("storage.action.show")}
        </button>
      )}
      <button type="button" className="ui-focus-ring" onClick={ask} disabled={checking} aria-busy={checking} style={{ ...dangerButtonStyle, opacity: checking ? 0.6 : 1 }}>
        {checking ? <Loader2 size={14} className="icon-spin" aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
        {t("storage.action.delete")}
      </button>
      <ConfirmDialog
        open={facts !== null}
        onOpenChange={(open) => { if (!open && !removing) setFacts(null); }}
        title={facts ? t("storage.delete.title", { name: facts.name }) : ""}
        description={facts && (
          <>
            {t("storage.delete.size", { size: formatBytes(facts.bytes), files: facts.files.toLocaleString(locale), when: whenText(facts.changedMs, locale, storage.now) })}
            {" "}
            <b style={{ color: facts.git === "pushed" ? "var(--text)" : "var(--status-warning)" }}>{t(`storage.delete.git.${facts.git}`)}</b>
            {" "}
            {facts.chats > 0 && `${t("storage.delete.chats")} `}
            {t("storage.delete.undo")}
          </>
        )}
        confirmLabel={t("storage.action.delete")}
        cancelLabel={t("chatWindow.cancel")}
        danger
        busy={removing}
        onConfirm={remove}
      />
    </div>
  );
}
