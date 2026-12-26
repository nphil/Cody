// App panels: web apps an admin registers as tabs of the right workspace panel.
// Browser-safe types and the one validator the store, the route and the Settings
// form share. The server half (the file) is lib/app-panels-store.ts.
import { isRecord } from "./type-guards";

export const APP_PANEL_ICONS = ["box", "chart", "map", "music", "image", "app"] as const;
export type AppPanelIcon = (typeof APP_PANEL_ICONS)[number];

export const MAX_APP_PANELS = 6;
export const MAX_APP_PANEL_NAME = 24;
const MAX_ID = 40;
const MAX_URL = 2_000;

export const APP_PANELS_ROUTE = "/api/app-panels";

export interface AppPanel {
  id: string;
  name: string;
  /** Absolute http(s) address without credentials. */
  url: string;
  icon: AppPanelIcon;
}

export interface AppPanelsPayload {
  panels: AppPanel[];
  /** Whether this viewer may add, change and remove panels. */
  canEdit: boolean;
}

export class AppPanelsError extends Error {
  constructor(message: string, readonly code: "invalid_panel" | "panel_limit" | "corrupt_file") {
    super(message);
    this.name = "AppPanelsError";
  }
}

/**
 * The origin a panel is framed and messaged from, or null for an address a
 * panel cannot have: not http(s), with credentials, or a host that is not a
 * plain name or IPv4 address. The URL parser lets `*` and `;` into host names,
 * which in the page's CSP would widen or break `frame-src`, and browsers ignore
 * bracketed IPv6 there.
 */
export function appPanelOrigin(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || !/^[a-z0-9._-]+$/.test(parsed.hostname)) return null;
  return parsed.origin;
}

/** A slug for a new panel's name, unique among `taken`. */
export function appPanelSlug(name: string, taken: readonly string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, MAX_ID - 3) || "app";
  let slug = base;
  for (let suffix = 2; taken.includes(slug); suffix += 1) slug = `${base}-${suffix}`;
  return slug;
}

/** One whole entry, normalized, or the reason it is not one. */
export function parseAppPanel(value: unknown): { panel: AppPanel } | { error: string } {
  if (!isRecord(value)) return { error: "A panel is an object" };
  const id = value.id;
  if (typeof id !== "string" || id.length > MAX_ID || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
    return { error: "id must be a slug: lowercase letters, digits and single dashes" };
  }
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!name || name.length > MAX_APP_PANEL_NAME) return { error: `name is required, at most ${MAX_APP_PANEL_NAME} characters` };
  const raw = typeof value.url === "string" ? value.url.trim() : "";
  if (!raw || raw.length > MAX_URL || !appPanelOrigin(raw)) return { error: "url must be an http(s) address without a user name or password" };
  const icon = value.icon === undefined ? "app" : value.icon;
  if (!APP_PANEL_ICONS.includes(icon as AppPanelIcon)) return { error: `icon must be one of ${APP_PANEL_ICONS.join(", ")}` };
  return { panel: { id, name, url: new URL(raw).href, icon: icon as AppPanelIcon } };
}
