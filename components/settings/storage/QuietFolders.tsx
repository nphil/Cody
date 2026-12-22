"use client";

/** The person's own big folders that nothing changed for a month: theirs to decide, with the three things they can do. */
import { Folder } from "lucide-react";
import { useId, useState } from "react";
import type { QuietFolder, StorageOverview } from "@/lib/disk/storage-types";
import { formatBytes } from "@/lib/format-bytes";
import { useI18n } from "@/lib/i18n";
import { FolderActions } from "./FolderActions";
import { Expander, RowText, Section, whenText } from "./parts";
import type { StorageData } from "./useStorage";

const LISTED = 4;

function QuietRow({ folder, overview, storage }: { folder: QuietFolder; overview: StorageOverview; storage: StorageData }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const when = t("storage.changedWhen", { when: whenText(folder.changedMs, locale, storage.now) });
  const project = overview.projects.find((entry) => folder.path === entry.path || folder.path.startsWith(`${entry.path}/`));
  return (
    <div className="storage-entry" data-open={open || undefined}>
      <div className="storage-row">
        <button type="button" className="storage-open ui-focus-ring" aria-expanded={open} aria-controls={detailId} onClick={() => setOpen((value) => !value)}>
          <Folder size={18} aria-hidden="true" />
          <RowText title={<span title={folder.path}>{folder.name}</span>} sub={folder.project ? `${folder.project} · ${when}` : when} />
          <span className="storage-size">{formatBytes(folder.bytes)}</span>
        </button>
        <Expander open={open} controls={detailId} label={t(open ? "storage.hide" : "storage.show", { name: folder.name })} onToggle={() => setOpen((value) => !value)} />
      </div>
      {open && <div id={detailId}><FolderActions path={folder.path} projectPath={project?.path ?? folder.path} archive={overview.archive} storage={storage} /></div>}
    </div>
  );
}

export function QuietFolders({ overview, storage }: { overview: StorageOverview; storage: StorageData }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const folders = overview.quiet;
  if (folders.length === 0) return null;
  const rest = folders.length - LISTED;
  return (
    <Section title={t("storage.quiet.title")} total={formatBytes(folders.reduce((sum, folder) => sum + folder.bytes, 0))} intro={t("storage.quiet.intro")}>
      <div className="storage-list">
        {(all ? folders : folders.slice(0, LISTED)).map((folder) => (
          <QuietRow key={folder.path} folder={folder} overview={overview} storage={storage} />
        ))}
        {rest > 0 && (
          <button type="button" className="storage-more ui-focus-ring" onClick={() => setAll((value) => !value)}>
            {all ? t("storage.less") : t("storage.more", { count: rest })}
          </button>
        )}
      </div>
    </Section>
  );
}
