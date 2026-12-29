// The registered app panels: `<agent dir>/cody-app-panels.json`, Cody state
// (not the engine's), instance-wide. Entries and fields this version does not
// know are written back as they were; a file that cannot be read as version 1
// is never overwritten. Relative imports only (proxy.ts reads it for the CSP).
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { APP_PANEL_OPTIONAL_FIELDS, AppPanelsError, MAX_APP_PANELS, parseAppPanel, type AppPanel } from "./app-panels";
import { getAgentDir } from "./omp/paths";
import { isRecord } from "./type-guards";

export function appPanelsPath(): string {
  return path.join(getAgentDir(), "cody-app-panels.json");
}

interface AppPanelsFile extends Record<string, unknown> {
  version: 1;
  panels: unknown[];
}

/** The file as written, an empty one when absent, or null when it is not ours to rewrite. */
function load(): AppPanelsFile | null {
  let text: string;
  try {
    text = readFileSync(appPanelsPath(), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { version: 1, panels: [] } : null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) && parsed.version === 1 && Array.isArray(parsed.panels) ? (parsed as AppPanelsFile) : null;
  } catch {
    return null;
  }
}

/** The usable entries, in file order, first of each id. */
function panelsOf(file: AppPanelsFile): AppPanel[] {
  const panels: AppPanel[] = [];
  for (const entry of file.panels) {
    if (panels.length >= MAX_APP_PANELS) break;
    const parsed = parseAppPanel(entry);
    if ("panel" in parsed && !panels.some((panel) => panel.id === parsed.panel.id)) panels.push(parsed.panel);
  }
  return panels;
}

export function readAppPanels(): AppPanel[] {
  const file = load();
  return file ? panelsOf(file) : [];
}

function writable(): AppPanelsFile {
  const file = load();
  if (!file) throw new AppPanelsError("cody-app-panels.json cannot be read; fix or remove it first", "corrupt_file");
  return file;
}

function save(file: AppPanelsFile): AppPanel[] {
  const target = appPanelsPath();
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, target);
  return panelsOf(file);
}

const hasId = (entry: unknown, id: string): boolean => isRecord(entry) && entry.id === id;

/** Add a panel, or replace the fields of the one with the same id. */
export function putAppPanel(value: unknown): AppPanel[] {
  const parsed = parseAppPanel(value);
  if ("error" in parsed) throw new AppPanelsError(parsed.error, "invalid_panel");
  const { panel } = parsed;
  const file = writable();
  const index = file.panels.findIndex((entry) => hasId(entry, panel.id));
  if (index === -1) {
    if (panelsOf(file).length >= MAX_APP_PANELS) throw new AppPanelsError(`At most ${MAX_APP_PANELS} app panels`, "panel_limit");
    file.panels.push(panel);
  } else {
    // Fields this version does not know are kept; the optional ones it does know are exactly what was sent.
    const kept = { ...(file.panels[index] as Record<string, unknown>) };
    for (const field of APP_PANEL_OPTIONAL_FIELDS) delete kept[field];
    file.panels[index] = { ...kept, ...panel };
  }
  return save(file);
}

export function removeAppPanel(id: string): AppPanel[] {
  const file = writable();
  const kept = file.panels.filter((entry) => !hasId(entry, id));
  if (kept.length === file.panels.length) return panelsOf(file);
  file.panels = kept;
  return save(file);
}
