/**
 * What the agent reads about `shared_browser`: its name, its description and
 * the arguments it may pass.
 *
 * Pure data with no imports, because the words are needed in places that
 * cannot all import Cody's code: the omp extension that offers the tool
 * (lib/omp/extensions/cody-shared-browser.ts, loaded by omp itself under Bun)
 * and the MCP bridge for Claude and Codex (bin/cody-display-mcp.js, a plain
 * script that repeats the words; bin/cody-display-mcp.test.mjs fails when its
 * copy drifts).
 *
 * The FIRST sentence is what omp shows in the tool catalog (a tool offered as a
 * shell command is listed by the first ~200 characters of its description), so
 * it carries the whole reason to reach for the tool.
 */

export const SHARED_BROWSER_NAME = "shared_browser";

export interface SharedBrowserProperty {
  type: "string";
  description: string;
}

export interface SharedBrowserDefinition {
  name: string;
  description: string;
  parameters: { type: "object"; properties: { url: SharedBrowserProperty; title: SharedBrowserProperty }; required: string[] };
}

export const SHARED_BROWSER_TOOL: SharedBrowserDefinition = {
  name: SHARED_BROWSER_NAME,
  description:
    "Open a URL in the browser the user WATCHES LIVE in Cody's Preview panel and get its DevTools endpoint to drive it. "
    + "Use it, not your own headless browser, whenever you verify a web UI: the user sees every click and navigation as it happens and can take the mouse mid-run. "
    + "Helper agents can call it too; it is the same browser as the chat's. "
    + "Attach browser automation to the returned endpoint as a CDP url and drive the tab that is already open. Loopback URLs only.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "Container-local http(s) URL to open, for example http://127.0.0.1:3000" },
      title: { type: "string", description: "Optional short preview title." },
    },
    required: ["url"],
  },
};
