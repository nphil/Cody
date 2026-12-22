"use client";

/**
 * Settings › Storage › Free up: everything that can go without being missed,
 * with one button for all of it, then the person's own big folders nothing
 * touched for a month, then what Cody does by itself.
 */
import { Loader2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { ConfirmDialog } from "@/components/ui/field";
import { toast } from "@/components/ui/toast";
import { formatBytes } from "@/lib/format-bytes";
import type { FreeGroup, FreeItem, FreeRefusal, FreeRun, StorageOverview } from "@/lib/disk/storage-types";
import { useI18n } from "@/lib/i18n";
import { primaryButtonStyle } from "../account-controls";
import { Expander, Section, TickRow, whenText } from "./parts";
import { QuietFolders } from "./QuietFolders";
import { freeRequest, groupState, itemTicked, runPercent, safeBytes, spaceComesLater, toggleGroup, toggleItem, totalTicked, type Overrides } from "./selection";
import { TidyLine } from "./TidyLine";
import type { StorageData } from "./useStorage";

const LISTED_ITEMS = 12;
const NAMED = 3;

/** What a folder is called in a list: a cache by the tool it belongs to, build output by where it is. */
export function useItemName(): (item: FreeItem, group: FreeGroup["id"]) => string {
  const { t } = useI18n();
  return (item, group) => (group === "downloads" ? t(`storage.rule.${item.rule}`) : item.name);
}

function GroupRow({ group, overrides, disabled, now, onChange }: { group: FreeGroup; overrides: Overrides; disabled: boolean; now: number; onChange: (next: Overrides) => void }) {
  const { t, tn, locale } = useI18n();
  const nameOf = useItemName();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const title = t(`storage.group.${group.id}`);

  let sub: ReactNode;
  if (group.id === "downloads") {
    // One tool may keep two folders; it is named once.
    const names = [...new Set(group.items.map((item) => nameOf(item, group.id)))];
    const listed = names.slice(0, NAMED).join(", ");
    sub = names.length > NAMED ? t("storage.names.more", { names: listed, count: names.length - NAMED }) : listed;
  } else {
    sub = tn(`storage.group.${group.id}.sub`, group.count);
  }

  return (
    <div className="storage-entry">
      <div className="storage-row">
        <TickRow state={groupState(group, overrides)} disabled={disabled} onChange={() => onChange(toggleGroup(group, overrides))} title={title} sub={sub} size={formatBytes(group.bytes)} />
        {group.items.length > 1
          ? <Expander open={open} controls={listId} label={t(open ? "storage.hide" : "storage.show", { name: title })} onToggle={() => setOpen((value) => !value)} />
          : <span className="storage-expander" aria-hidden="true" />}
      </div>
      {open && (
        <div id={listId} className="storage-sublist">
          {group.items.slice(0, LISTED_ITEMS).map((item) => (
            <div key={item.path} className="storage-row">
              <TickRow
                state={itemTicked(group, item, overrides) ? "all" : "none"}
                disabled={disabled}
                onChange={() => onChange(toggleItem(group, item, overrides))}
                title={<span title={item.path}>{nameOf(item, group.id)}</span>}
                sub={[group.id === "downloads" ? `~/${item.name}` : null, item.changedMs > 0 ? t("storage.usedWhen", { when: whenText(item.changedMs, locale, now) }) : null].filter(Boolean).join(" · ")}
                size={formatBytes(item.bytes)}
              />
              <span className="storage-expander" aria-hidden="true" />
            </div>
          ))}
          {group.items.length > LISTED_ITEMS && (
            <p className="storage-note">
              {tn("storage.smaller", group.items.length - LISTED_ITEMS, { size: formatBytes(group.items.slice(LISTED_ITEMS).reduce((sum, item) => sum + item.bytes, 0)) })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** Why something was kept, in words, one line per thing. */
function Refusals({ refused }: { refused: readonly FreeRefusal[] }) {
  const { t, tn } = useI18n();
  if (refused.length === 0) return null;
  return (
    <details className="storage-details">
      <summary>{tn("storage.kept", refused.length)}</summary>
      <ul>
        {refused.map((entry) => (
          <li key={entry.target}>
            <b>{entry.name}</b> {t(`storage.refused.${entry.code}`, { minutes: entry.detail ?? "" })}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** The clean-up's own line: a calm bar while it runs, then what came of it. */
function RunStatus({ run, groups, availableNow }: { run: FreeRun; groups: readonly FreeGroup[]; availableNow: number }) {
  const { t } = useI18n();
  const nameOf = useItemName();
  if (run.finishedAt !== null) {
    return (
      <div className="storage-run" role="status">
        <b>{t("storage.freed", { size: formatBytes(run.freedBytes) })}</b>
        {spaceComesLater(run, availableNow) && <span>{t("storage.freedLater")}</span>}
        <Refusals refused={run.refused} />
      </div>
    );
  }
  const percent = runPercent(run);
  const group = groups.find((entry) => entry.items.some((item) => item.name === run.current));
  const item = group?.items.find((entry) => entry.name === run.current);
  const current = item && group ? nameOf(item, group.id) : run.current ? t(`storage.group.${run.current}`) : "";
  return (
    <div className="storage-run">
      <span role="status">{t("storage.clearing", { name: current })}</span>
      <div className="storage-progress" role="progressbar" aria-label={t("storage.clearing", { name: current })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <i style={{ width: `${percent}%` }} />
      </div>
      <span>{t("storage.clearedSoFar", { done: formatBytes(run.freedBytes), total: formatBytes(run.plannedBytes) })}</span>
    </div>
  );
}

export function FreeUpTab({ overview, storage }: { overview: StorageOverview; storage: StorageData }) {
  const { t } = useI18n();
  const [overrides, setOverrides] = useState<Overrides>({});
  const [starting, setStarting] = useState(false);
  const [confirmTrash, setConfirmTrash] = useState(false);

  const groups = overview.groups.filter((group) => group.bytes > 0);
  const run = overview.run;
  const running = run !== null && run.finishedAt === null;
  const ticked = totalTicked(groups, overrides);
  const safe = safeBytes(groups);
  const request = freeRequest(groups, overrides);

  const start = () => {
    setConfirmTrash(false);
    setStarting(true);
    storage.free(request)
      .then(() => setOverrides({}))
      .catch((failure: unknown) => toast.error(t("storage.freeFailed"), failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setStarting(false));
  };

  return (
    <>
      <Section title={t("storage.free.title")} total={safe > 0 ? formatBytes(safe) : undefined} intro={groups.length > 0 ? t("storage.free.intro") : undefined}>
        <div className="storage-list">
          {groups.length === 0 && <p className="storage-empty">{t("storage.free.nothing")}</p>}
          {groups.map((group) => (
            <GroupRow key={group.id} group={group} overrides={overrides} disabled={running || starting} now={storage.now} onChange={setOverrides} />
          ))}
          {(groups.length > 0 || run) && (
            <div className="storage-foot">
              {groups.length > 0 && !running && (
                <button
                  type="button"
                  className="storage-primary ui-focus-ring"
                  disabled={ticked === 0 || starting}
                  aria-busy={starting}
                  onClick={() => (request.groups.includes("trash") ? setConfirmTrash(true) : start())}
                  style={{ ...primaryButtonStyle, opacity: ticked === 0 || starting ? 0.6 : 1 }}
                >
                  {starting && <Loader2 size={15} className="icon-spin" aria-hidden="true" />}
                  {ticked === 0 ? t("storage.free.none") : t("storage.free.button", { size: formatBytes(ticked) })}
                </button>
              )}
              {run
                ? <RunStatus run={run} groups={groups} availableNow={overview.disk?.availableBytes ?? 0} />
                : <span className="storage-hint">{t("storage.free.inUse")}</span>}
            </div>
          )}
        </div>
      </Section>
      <QuietFolders overview={overview} storage={storage} />
      <TidyLine now={storage.now} />
      <ConfirmDialog
        open={confirmTrash}
        onOpenChange={setConfirmTrash}
        title={t("storage.trash.title")}
        description={t("storage.trash.body")}
        confirmLabel={t("storage.free.button", { size: formatBytes(ticked) })}
        cancelLabel={t("chatWindow.cancel")}
        danger
        onConfirm={start}
      />
    </>
  );
}
