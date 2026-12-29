"use client";

/**
 * Settings › Extensions › App panels: the web apps registered as tabs of the
 * right panel (lib/app-panels). Admins add, edit and remove; everyone else sees
 * the list. The page's own route cache is written back after each change, so
 * the tabs follow at once.
 */
import { Plus } from "lucide-react";
import { useState } from "react";
import { Check, ConfirmDialog, Field, TextInput } from "@/components/ui/field";
import { Select } from "@/components/ui/Select";
import { setSettingsRouteData, useSettingsRoute } from "@/hooks/useSettingsData";
import {
  APP_PANELS_ROUTE, APP_PANEL_ICONS, MAX_APP_PANELS, MAX_APP_PANEL_NAME, appPanelSlug,
  type AppPanel, type AppPanelIcon, type AppPanelsPayload,
} from "@/lib/app-panels";
import { formatApiError } from "@/lib/i18n/api-error";
import { dangerButtonStyle, primaryButtonStyle, smallButtonStyle } from "./account-controls";
import { DangerZone } from "./DangerZone";
import { Directory } from "./Directory";
import { Drawer } from "./Drawer";

/** `id` is empty while the panel is new. */
type Draft = AppPanel;

const NEW_PANEL: Draft = { id: "", name: "", url: "", icon: "app" };
const PANEL_FIELDS = ["name", "url", "icon", "chat", "chatCwd", "tools"] as const;

export function AppPanelsSection() {
  const route = useSettingsRoute<AppPanelsPayload>(APP_PANELS_ROUTE);
  const panels = route.data?.panels ?? [];
  const canEdit = route.data?.canEdit === true;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const saved = panels.find((panel) => panel.id === draft?.id);
  const dirty = draft !== null && PANEL_FIELDS.some((key) => String(draft[key] ?? "") !== String((saved ?? NEW_PANEL)[key] ?? ""));
  // The on-demand toolsets to choose from; an engine without them answers an error and no choice is shown.
  const mcp = useSettingsRoute<{ onDemand?: { servers: { name: string }[] } }>("/api/mcp", { enabled: draft?.chat === true });
  // A toolset since removed stays listed while it is chosen, so it can be unticked.
  const toolsets = [...new Set([...(mcp.data?.onDemand?.servers.map((server) => server.name) ?? []), ...(draft?.tools ?? [])])];

  const open = (next: Draft) => {
    setError(null);
    setDraft(next);
  };

  const write = async (input: string, init: RequestInit) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(input, init);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) throw new Error(formatApiError(body as Parameters<typeof formatApiError>[0]));
      setSettingsRouteData(APP_PANELS_ROUTE, body as AppPanelsPayload);
      setDraft(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
      setConfirmRemove(false);
    }
  };

  const save = () => {
    if (!draft) return;
    const id = draft.id || appPanelSlug(draft.name, panels.map((panel) => panel.id));
    void write(APP_PANELS_ROUTE, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...draft, id }) });
  };

  return (
    <section data-search-id="app-panels" aria-label="App panels" style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
      <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
        Your own web apps as tabs in the right panel. When a tool result links to one, the panel opens on that page, and what you pick there lands in the message box.
      </p>
      {route.error && <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--status-error)" }}>{route.error}</p>}
      <Directory
        ariaLabel="App panels"
        sections={[{
          id: "panels",
          rows: panels.map((panel) => ({ id: panel.id, title: panel.name, subtitle: panel.url, ...(canEdit ? { onOpen: () => open(panel) } : {}) })),
          empty: route.data ? "No app panels yet." : "Loading…",
        }]}
      />
      {canEdit ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="ui-focus-ring" onClick={() => open(NEW_PANEL)} disabled={panels.length >= MAX_APP_PANELS} style={smallButtonStyle}>
            <Plus size={13} aria-hidden="true" />
            Add app panel
          </button>
          {panels.length >= MAX_APP_PANELS && <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{MAX_APP_PANELS} at most.</span>}
        </div>
      ) : route.data && <p style={{ margin: 0, fontSize: 11, color: "var(--text-dim)" }}>Only an administrator can change this list.</p>}

      <Drawer
        open={draft !== null}
        title={draft?.id ? "Edit app panel" : "Add app panel"}
        onClose={() => setDraft(null)}
        dirty={dirty}
        footer={(
          <>
            <button type="button" className="ui-focus-ring" onClick={() => setDraft(null)} disabled={busy} style={smallButtonStyle}>Cancel</button>
            <button type="button" className="ui-focus-ring" onClick={save} disabled={busy || !draft?.name.trim() || !draft.url.trim()} style={primaryButtonStyle}>Save</button>
          </>
        )}
      >
        {draft && (
          <>
            <Field label="Name">
              <TextInput value={draft.name} onChange={(name) => setDraft({ ...draft, name: name.slice(0, MAX_APP_PANEL_NAME) })} disabled={busy} autoComplete="off" />
            </Field>
            <Field label="Address" hint="The full address your browser opens, for example http://apps.example.lan:8080. A Cody served over https can only show https apps.">
              <TextInput value={draft.url} onChange={(url) => setDraft({ ...draft, url })} mono disabled={busy} autoComplete="off" spellCheck={false} placeholder="https://" />
            </Field>
            <Field label="Icon">
              <Select<AppPanelIcon>
                aria-label="Icon"
                value={draft.icon}
                onChange={(icon) => setDraft({ ...draft, icon })}
                options={APP_PANEL_ICONS.map((icon) => ({ value: icon, label: icon.replace(/^./, (c) => c.toUpperCase()) }))}
                disabled={busy}
                width="160px"
              />
            </Field>
            <Field label="Chat" hint="The app can then show this Cody's chat inside itself, for whoever is signed in here. Only allow apps you trust.">
              <Check label="May show Cody's chat" checked={draft.chat === true} onChange={(chat) => setDraft({ ...draft, chat: chat || undefined })} disabled={busy} />
            </Field>
            {draft.chat && (
              <Field label="Chat folder" hint="Chats started in the app work in this folder. Empty: apps/<name> in the home folder, made on first use.">
                <TextInput value={draft.chatCwd ?? ""} onChange={(chatCwd) => setDraft({ ...draft, chatCwd })} mono disabled={busy} autoComplete="off" spellCheck={false} placeholder="/path/to/folder" />
              </Field>
            )}
            {draft.chat && toolsets.length > 0 && (
              <Field label="Toolsets on from the start" hint="Loaded in chats started in the app, instead of when first asked for.">
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px" }}>
                  {toolsets.map((name) => (
                    <Check
                      key={name}
                      label={name}
                      checked={draft.tools?.includes(name) === true}
                      onChange={(on) => setDraft({ ...draft, tools: on ? [...(draft.tools ?? []), name] : draft.tools?.filter((tool) => tool !== name) })}
                      disabled={busy}
                    />
                  ))}
                </div>
              </Field>
            )}
            {error && <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--status-error)" }}>{error}</p>}
            {saved && (
              <DangerZone rows={[{
                title: "Remove this app panel",
                description: "Its tab disappears for everyone. The app itself is not touched.",
                action: <button type="button" className="ui-focus-ring" onClick={() => setConfirmRemove(true)} disabled={busy} style={dangerButtonStyle}>Remove</button>,
              }]} />
            )}
          </>
        )}
      </Drawer>
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={(next) => { if (!next) setConfirmRemove(false); }}
        title={`Remove ${saved?.name ?? "app panel"}?`}
        description="Its tab disappears for everyone who uses this Cody."
        confirmLabel="Remove"
        danger
        busy={busy}
        onConfirm={() => { if (saved) void write(`${APP_PANELS_ROUTE}?id=${encodeURIComponent(saved.id)}`, { method: "DELETE" }); }}
      />
    </section>
  );
}
