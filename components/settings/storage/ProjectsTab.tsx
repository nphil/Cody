"use client";

/**
 * Settings › Storage › Projects: every project by size or by how long nobody
 * worked in it, with what is inside and what can be done about it, then the
 * chats, which are the other thing of the person's own on this disk.
 */
import { ChevronRight, FileClock, Folder, Hammer, MessagesSquare } from "lucide-react";
import { useState } from "react";
import { toast } from "@/components/ui/toast";
import type { ProjectFolder, StorageOverview, StorageProject } from "@/lib/disk/storage-types";
import { formatBytes } from "@/lib/format-bytes";
import { useI18n } from "@/lib/i18n";
import { smallButtonStyle } from "../account-controls";
import { Drawer } from "../Drawer";
import { SegmentedControl } from "../SegmentedControl";
import { ChatsList } from "./ChatsList";
import { FolderActions } from "./FolderActions";
import { Dot, PartsBar, RowText, Section, whenText } from "./parts";
import { projectBuildItems } from "./selection";
import { PART_COLORS } from "./StorageHeader";
import type { StorageData } from "./useStorage";

const LISTED = 10;
type ProjectSort = "size" | "unused";

const FOLDER_ICONS = { own: Folder, build: Hammer, history: FileClock } as const satisfies Record<ProjectFolder["kind"], unknown>;

function ProjectDrawer({ project, overview, storage, onClose }: { project: StorageProject; overview: StorageOverview; storage: StorageData; onClose: () => void }) {
  const { t, locale } = useI18n();
  const build = projectBuildItems(project, overview.groups);
  const buildBytes = build.reduce((sum, item) => sum + item.bytes, 0);
  const running = overview.run !== null && overview.run.finishedAt === null;

  const clearBuild = () => {
    storage.free({ paths: build.map((item) => item.path), groups: [] })
      .then(() => toast.success(t("storage.project.clearing")))
      .catch((failure: unknown) => toast.error(t("storage.freeFailed"), failure instanceof Error ? failure.message : String(failure)));
  };

  return (
    <Drawer open title={project.name} onClose={onClose}>
      <div className="storage-free" data-small>
        <strong>{formatBytes(project.bytes)}</strong>
        <span>{t("storage.changedWhen", { when: whenText(project.changedMs, locale, storage.now) })}</span>
      </div>
      <PartsBar
        parts={[
          { id: "own", value: project.bytes - project.buildBytes, color: PART_COLORS.projects },
          { id: "build", value: project.buildBytes, color: PART_COLORS.build },
        ]}
        total={project.bytes}
      />
      <ul className="storage-legend">
        <li><Dot color={PART_COLORS.projects} /><span>{t("storage.project.own")}</span><b>{formatBytes(project.bytes - project.buildBytes)}</b></li>
        <li><Dot color={PART_COLORS.build} /><span>{t("storage.part.build")}</span><b>{formatBytes(project.buildBytes)}</b></li>
      </ul>
      {buildBytes > 0 && (
        <button type="button" className="ui-focus-ring" onClick={clearBuild} disabled={running} aria-busy={running} style={{ ...smallButtonStyle, alignSelf: "flex-start", opacity: running ? 0.6 : 1 }}>
          <Hammer size={14} aria-hidden="true" />
          {t("storage.project.clearBuild", { size: formatBytes(buildBytes) })}
        </button>
      )}
      <Section title={t("storage.project.inside")}>
        <div className="storage-list">
          {project.folders.map((folder) => {
            const Icon = FOLDER_ICONS[folder.kind];
            return (
              <div key={folder.path} className="storage-row">
                <Icon size={16} aria-hidden="true" className="storage-icon" />
                <RowText title={<span title={folder.path}>{folder.name}</span>} sub={folder.kind === "own" ? t("storage.changedWhen", { when: whenText(folder.changedMs, locale, storage.now) }) : t(`storage.project.kind.${folder.kind}`)} />
                <span className="storage-size">{formatBytes(folder.bytes)}</span>
              </div>
            );
          })}
        </div>
      </Section>
      <FolderActions path={project.path} projectPath={project.path} archive={null} storage={storage} onRemoved={onClose} />
    </Drawer>
  );
}

export function ProjectsTab({ overview, storage }: { overview: StorageOverview; storage: StorageData }) {
  const { t, locale } = useI18n();
  const [sort, setSort] = useState<ProjectSort>("size");
  const [all, setAll] = useState(false);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [chats, setChats] = useState(false);

  const projects = [...overview.projects].sort((a, b) => (sort === "size" ? b.bytes - a.bytes : a.changedMs - b.changedMs));
  const biggest = Math.max(1, ...projects.map((project) => project.bytes));
  const opened = projects.find((project) => project.path === openPath) ?? null;
  const rest = projects.length - LISTED;
  const chatBytes = overview.parts.find((part) => part.id === "chats")?.bytes ?? 0;

  return (
    <>
      <Section title={t("storage.tab.projects")} total={formatBytes(projects.reduce((sum, project) => sum + project.bytes, 0))}>
        <div className="storage-tools">
          <span className="storage-key"><Dot color={PART_COLORS.projects} /> {t("storage.project.own")}</span>
          <span className="storage-key"><Dot color={PART_COLORS.build} /> {t("storage.part.build")}</span>
          <SegmentedControl
            label={t("storage.sort.aria")}
            value={sort}
            options={[{ id: "size", label: t("storage.sort.size") }, { id: "unused", label: t("storage.sort.unused") }]}
            onChange={(id) => setSort(id === "unused" ? "unused" : "size")}
            idPrefix="storage-sort"
            panelIdPrefix="storage-sort-list"
            fullWidth={false}
          />
        </div>
        <div className="storage-list" id={`storage-sort-list-${sort}`} role="tabpanel" aria-labelledby={`storage-sort-${sort}`}>
          {projects.length === 0 && <p className="storage-empty">{t("storage.project.none")}</p>}
          {(all ? projects : projects.slice(0, LISTED)).map((project) => (
            <button key={project.path} type="button" className="storage-row storage-project ui-focus-ring" onClick={() => setOpenPath(project.path)}>
              <span className="storage-project-body">
                <span>
                  <b title={project.path}>{project.name}</b>
                  <span>{whenText(project.changedMs, locale, storage.now)}</span>
                  <span className="storage-size">{formatBytes(project.bytes)}</span>
                </span>
                <PartsBar
                  slim
                  parts={[
                    { id: "own", value: project.bytes - project.buildBytes, color: PART_COLORS.projects },
                    { id: "build", value: project.buildBytes, color: PART_COLORS.build },
                  ]}
                  total={biggest}
                />
              </span>
              <ChevronRight size={16} aria-hidden="true" className="storage-icon" />
            </button>
          ))}
          {rest > 0 && (
            <button type="button" className="storage-more ui-focus-ring" onClick={() => setAll((value) => !value)}>
              {all ? t("storage.less") : t("storage.more", { count: rest })}
            </button>
          )}
        </div>
      </Section>

      {chatBytes > 0 && (
        <Section title={t("storage.chats.title")}>
          <div className="storage-list">
            <button type="button" className="storage-row storage-project ui-focus-ring" onClick={() => setChats(true)}>
              <MessagesSquare size={18} aria-hidden="true" className="storage-icon" />
              <RowText title={t("storage.chats.row")} sub={t("storage.chats.rowSub")} />
              <span className="storage-size">{formatBytes(chatBytes)}</span>
              <ChevronRight size={16} aria-hidden="true" className="storage-icon" />
            </button>
          </div>
        </Section>
      )}

      {opened && <ProjectDrawer project={opened} overview={overview} storage={storage} onClose={() => setOpenPath(null)} />}
      {chats && (
        <Drawer open title={t("storage.chats.title")} onClose={() => setChats(false)}>
          <ChatsList now={storage.now} onChanged={storage.reload} />
        </Drawer>
      )}
    </>
  );
}
