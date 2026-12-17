import { workersEnv } from "../workers/access";
import { displayInternalEndpoint } from "./capability";

/**
 * How a helper agent reaches `shared_browser`.
 *
 * omp hands Cody's host tools to the main chat only; a helper agent (a
 * subagent) never sees them, but it does get every extension. So the tool is an
 * extension (lib/omp/extensions/cody-shared-browser.ts) that calls Cody's own
 * /api/internal/display route with `shared: true`. The chat has no session id
 * when its engine starts, so the token it is handed names the chat's scratch
 * folder, exactly as lib/workers/access.ts does for run_on_worker (the very
 * same token: it is the chat's identity for every internal route); the route
 * turns it back into the live chat.
 *
 * The environment an omp engine in `scratchDir` gets: where the route is and the
 * proof. Empty when this process has no internal secret or origin (anything but
 * the running server), so the extension then offers no tool.
 */
export function sharedBrowserEnv(scratchDir: string): Record<string, string> {
  const token = workersEnv(scratchDir).CODY_WORKERS_TOKEN;
  if (!token) return {};
  return { CODY_SHARED_BROWSER_ENDPOINT: displayInternalEndpoint(), CODY_SHARED_BROWSER_TOKEN: token };
}
