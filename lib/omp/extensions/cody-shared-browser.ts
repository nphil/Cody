// Loaded by omp itself (Bun), not by Cody's bundler. Its Cody import is the
// pure `lib/display/shared-browser-definition` (no imports), so it works
// unchanged in omp's runtime and in Cody's tests.
//
// Offers `shared_browser` to every agent in a chat: the main one AND its helper
// agents (subagents). omp passes Cody's host tools to the main chat only, so a
// helper never had the tool and verified web UIs in a private headless browser
// nobody watches (its screenshots never reached the user's Preview panel). An
// extension reaches every helper, so the tool lives here and calls Cody's own
// /api/internal/display route with `shared: true`, exactly as the MCP bridge
// does for ACP engines; lib/display/shared-browser-access.ts hands the engine
// the endpoint and a token that names the chat. A helper drives the PARENT
// chat's browser: the one the user watches.
//
// The tool is `discoverable`: omp lists it in one catalog line and runs it as a
// shell command (`shared_browser --url http://127.0.0.1:3000`, or
// `tool.shared_browser({url})` inside eval) instead of putting its schema in
// every request. An agent without a shell (a read-only scout) could never call
// it, and omp would then show it top-level with the full schema on every
// request, so it is switched off for such an agent when its session starts.
import { SHARED_BROWSER_TOOL } from "../../display/shared-browser-definition";

// -- what the extension needs from omp (a structural subset, so tests can fake it) --

type Content = { type: "text"; text: string };
export interface ToolResult {
  content: Content[];
  isError?: boolean;
}
interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: object;
  loadMode: "essential" | "discoverable";
  approval: "read" | "write" | "exec";
  execute(toolCallId: string, params: unknown, signal: AbortSignal | undefined): Promise<ToolResult>;
}
export interface OmpApi {
  registerTool(tool: ToolDefinition): void;
  getActiveTools(): string[];
  setActiveTools(toolNames: string[]): Promise<void>;
  on(event: "session_start", handler: () => Promise<void>): void;
}

export interface Deps {
  /** CODY_SHARED_BROWSER_ENDPOINT and CODY_SHARED_BROWSER_TOKEN: both, or no tool. */
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
}

/** Starting the renderer launches Chromium, which is slower than publishing a request. */
const START_TIMEOUT_MS = 60_000;

/**
 * omp's own browser API, which the server's engine-neutral answer cannot know:
 * `tab.screenshot()` returns the PATH of the file omp stored, never image
 * bytes, and omp's browser prompt documents neither that nor the `path` option.
 * Helpers wrote `Bun.write(file, await tab.screenshot())` and got `.png` files
 * that held a path as text, which a later `read` showed as text instead of the
 * picture. Said here, in the one result every agent that starts a browser reads.
 */
export const OMP_SCREENSHOT_NOTE =
  "In omp's eval browser, `await tab.screenshot({path: \"shot.png\"})` saves the image to that file itself, and its return value is a file path string, never image bytes. "
  + "Do not write that return value to a file (`Bun.write(file, await tab.screenshot())` makes a .png that only contains a path).";

function result(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

/** One field of a value that came from outside (omp's arguments, the server's JSON), or undefined when it is not an object. */
function field(source: unknown, key: string): unknown {
  return typeof source === "object" && source !== null ? Reflect.get(source, key) : undefined;
}

/** The server answers JSON: {text, ...} when the browser is up, {error} otherwise. Its words pass through unchanged. */
async function call(deps: Deps, params: unknown, signal: AbortSignal | undefined): Promise<ToolResult> {
  const { CODY_SHARED_BROWSER_ENDPOINT: endpoint, CODY_SHARED_BROWSER_TOKEN: token } = deps.env;
  if (!endpoint || !token) return result("Cody's shared browser is unavailable in this session.", true);
  const title = field(params, "title");
  const response = await deps.fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ url: field(params, "url"), ...(title === undefined ? {} : { title }), shared: true }),
    signal: AbortSignal.any([AbortSignal.timeout(START_TIMEOUT_MS), ...(signal ? [signal] : [])]),
  });
  const body: unknown = await response.json().catch(() => ({}));
  const error = field(body, "error");
  if (!response.ok) return result(typeof error === "string" ? error : `HTTP ${response.status}`, true);
  const text = field(body, "text");
  if (typeof text !== "string") return result("Cody answered without a shared browser.", true);
  return result(`${text}\n${OMP_SCREENSHOT_NOTE}`);
}

export function createSharedBrowser(deps: Deps): (pi: OmpApi) => void {
  return (pi) => {
    // Outside a Cody chat there is nothing to call: offer no tool rather than one that always fails.
    if (!deps.env.CODY_SHARED_BROWSER_ENDPOINT || !deps.env.CODY_SHARED_BROWSER_TOKEN) return;
    pi.on("session_start", async () => {
      const active = pi.getActiveTools();
      if (active.includes("bash") || active.includes("eval") || !active.includes(SHARED_BROWSER_TOOL.name)) return;
      await pi.setActiveTools(active.filter((name) => name !== SHARED_BROWSER_TOOL.name));
    });
    pi.registerTool({
      name: SHARED_BROWSER_TOOL.name,
      label: "Shared browser",
      description: SHARED_BROWSER_TOOL.description,
      parameters: SHARED_BROWSER_TOOL.parameters,
      loadMode: "discoverable",
      approval: "exec",
      async execute(_id, params, signal) {
        try {
          return await call(deps, params, signal);
        } catch (error) {
          return result(signal?.aborted ? "shared_browser was cancelled." : `Shared browser request failed: ${error instanceof Error ? error.message : String(error)}`, true);
        }
      },
    });
  };
}

export default createSharedBrowser({ env: process.env, fetch });
