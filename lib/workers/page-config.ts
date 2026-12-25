import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { normalizeBaseUrl, validateBaseUrl } from "../forge/config";
import { getAgentDir } from "../omp/paths";
import { isRecord } from "../type-guards";

/**
 * Where the workers page is: `cody-workers-page.json` in the instance data dir,
 * `{url, token}`, 0600 and written atomically because it holds a token. No file
 * means there is no page, and then nothing about it runs at all.
 */

const FILE_NAME = "cody-workers-page.json";
const MAX_URL_CHARS = 2048;
export const MAX_PAGE_TOKEN_CHARS = 512;
/** A token goes into an HTTP header: visible ASCII, no spaces. */
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;

export interface PageConfig {
  url: string;
  token: string;
}

export type PageConfigCode = "invalid_request" | "workers_page_url" | "workers_page_token";

export class PageConfigError extends Error {
  constructor(readonly code: PageConfigCode, message: string) {
    super(message);
    this.name = "PageConfigError";
  }
}

export function pageConfigPath(): string {
  return path.join(getAgentDir(), FILE_NAME);
}

/** The page's address, tidied; the rules for any outside address (plain http only on a private network), and nothing in it that could carry a secret. */
export function checkPageUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > MAX_URL_CHARS) throw new PageConfigError("workers_page_url", "Enter the workers page's address, for example https://workers.example.net");
  const value = normalizeBaseUrl(raw);
  const problem = validateBaseUrl(value);
  if (problem) throw new PageConfigError("workers_page_url", problem);
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) throw new PageConfigError("workers_page_url", "The address must not hold a user name, a password, a query or a fragment");
  return value;
}

/** The saved page, or null when there is none (or the file is damaged). */
export function readPageConfig(): PageConfig | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(pageConfigPath(), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.token !== "string" || !TOKEN_PATTERN.test(parsed.token) || parsed.token.length > MAX_PAGE_TOKEN_CHARS) return null;
  try {
    return { url: checkPageUrl(parsed.url), token: parsed.token };
  } catch {
    return null;
  }
}

/**
 * Save the page. The token is write-only: left out, the saved one stays, but
 * only for the same host, so a changed address can never receive the old
 * page's token.
 */
export function writePageConfig(rawUrl: unknown, rawToken: unknown): PageConfig {
  const url = checkPageUrl(rawUrl);
  if (rawToken !== undefined && typeof rawToken !== "string") throw new PageConfigError("invalid_request", "token must be a string");
  let token = rawToken?.trim() ?? "";
  if (!token) {
    const saved = readPageConfig();
    if (saved && new URL(saved.url).origin === new URL(url).origin) token = saved.token;
  }
  if (!TOKEN_PATTERN.test(token) || token.length > MAX_PAGE_TOKEN_CHARS) throw new PageConfigError("workers_page_token", "Enter the page's token");
  const target = pageConfigPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ url, token }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, target);
  return { url, token };
}

export function removePageConfig(): void {
  fs.rmSync(pageConfigPath(), { force: true });
}
