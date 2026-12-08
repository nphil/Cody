import { type ConnectOptions, type McpCallResult, type McpClient, type McpTool, DEFAULT_CALL_TIMEOUT_MS } from "../on-demand-mcp/mcp-client";
import { type OnDemandConfig, type OnDemandRegistry, onDemandToolName, registryEntry, registryNames } from "../on-demand-mcp/registry";

/**
 * On-demand MCP servers for engines that cannot load a tool into a live
 * session themselves (ACP engines: Antigravity). The `cody_extras` bridge
 * (bin/cody-extras-mcp.js) asks for a server by name; Cody's server connects to
 * it, keeps the connection for the chat and relays calls. Credentials of the
 * server (headers, environment) therefore never leave Cody's server, and the
 * servers' tool schemas cost the chat nothing until it asks for one: the same
 * promise "Load on demand" makes for omp (lib/omp/extensions/cody-on-demand-mcp.ts).
 *
 * One connection per (chat, server). A chat that goes quiet for IDLE_MS loses
 * its connections (the next call says so and `load_tools` brings them back);
 * the bridge also closes its chat when the engine exits.
 */

/** A tool as the engine will see it: `name` is the name it is called by, `tool` the server's own. */
export interface MountedTool {
  name: string;
  /** The on-demand server it belongs to. */
  server: string;
  tool: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface MountView {
  server: string;
  tools: MountedTool[];
  /** The server's own usage notes, when it sent any. */
  instructions?: string;
}

export interface MountsDeps {
  registry(): OnDemandRegistry;
  connect(config: OnDemandConfig, options: ConnectOptions): Promise<McpClient>;
  /** The environment servers inherit and `${VAR}` in their definitions reads. */
  env(): Record<string, string | undefined>;
  now?(): number;
}

interface Mounted {
  client: McpClient;
  view: MountView;
}

interface ChatMounts {
  servers: Map<string, Mounted>;
  loading: Map<string, Promise<MountView>>;
  /** Why a server that was loaded is not running any more. */
  stopped: Map<string, string>;
  touched: number;
}

export const IDLE_MS = 30 * 60_000;
/** The bridge's HTTP request must not outlive the server's own limit on one call; keep them apart by this much. */
const CALL_MARGIN_MS = 5_000;

function objectSchema(tool: McpTool): Record<string, unknown> {
  const schema = tool.inputSchema ?? {};
  const rest: Record<string, unknown> = { ...schema };
  delete rest.$schema;
  return { ...rest, type: "object", properties: typeof rest.properties === "object" && rest.properties !== null ? rest.properties : {} };
}

export class Mounts {
  private readonly chats = new Map<string, ChatMounts>();
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: MountsDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private chat(sessionId: string): ChatMounts {
    let chat = this.chats.get(sessionId);
    if (!chat) {
      chat = { servers: new Map(), loading: new Map(), stopped: new Map(), touched: this.now() };
      this.chats.set(sessionId, chat);
    }
    chat.touched = this.now();
    return chat;
  }

  /** What a chat can load, and what it has loaded. Never starts anything. */
  state(sessionId: string): { available: Array<{ name: string; purpose: string; loaded: boolean; stopped?: string }>; loaded: MountView[] } {
    const registry = this.deps.registry();
    const chat = this.chats.get(sessionId);
    const available = registryNames(registry).map((name) => ({
      name,
      purpose: registry.servers[name].purpose,
      loaded: chat?.servers.has(name) ?? false,
      ...(chat?.stopped.has(name) ? { stopped: chat.stopped.get(name) } : {}),
    }));
    return { available, loaded: chat ? [...chat.servers.values()].map((entry) => entry.view) : [] };
  }

  /** Connect to a server for this chat (a no-op that returns the same view when it is already loaded). */
  load(sessionId: string, server: string, cwd: string, signal?: AbortSignal): Promise<MountView> {
    const chat = this.chat(sessionId);
    const live = chat.servers.get(server);
    if (live) return Promise.resolve(live.view);
    const pending = chat.loading.get(server);
    if (pending) return pending;
    const entry = registryEntry(this.deps.registry(), server);
    if (!entry) return Promise.reject(new Error(`There is no on-demand toolset "${server}".`));
    const run = (async (): Promise<MountView> => {
      const client = await this.deps.connect(entry.config, { cwd, env: this.deps.env(), signal });
      let tools: McpTool[];
      try {
        tools = await client.listTools(signal);
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
      const seen = new Set<string>();
      const mounted: MountedTool[] = [];
      for (const tool of tools) {
        const name = onDemandToolName(server, tool.name);
        if (seen.has(name)) continue;
        seen.add(name);
        mounted.push({ name, server, tool: tool.name, description: tool.description ?? `MCP tool from ${server}`, inputSchema: objectSchema(tool) });
      }
      const view: MountView = { server, tools: mounted, ...(client.instructions ? { instructions: client.instructions } : {}) };
      client.onClose((reason) => {
        if (chat.servers.get(server)?.client !== client) return;
        chat.servers.delete(server);
        chat.stopped.set(server, reason);
      });
      chat.servers.set(server, { client, view });
      chat.stopped.delete(server);
      this.armSweeper();
      return view;
    })().finally(() => chat.loading.delete(server));
    chat.loading.set(server, run);
    return run;
  }

  async unload(sessionId: string, server: string): Promise<boolean> {
    const chat = this.chats.get(sessionId);
    const live = chat?.servers.get(server);
    if (!chat || !live) return false;
    chat.servers.delete(server);
    chat.stopped.set(server, "unloaded");
    await live.client.close().catch(() => {});
    return true;
  }

  async call(sessionId: string, server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    const chat = this.chats.get(sessionId);
    const live = chat?.servers.get(server);
    if (!chat || !live) {
      const why = chat?.stopped.get(server);
      throw new Error(`The "${server}" toolset is not running${why ? ` (${why})` : ""}. Call load_tools {"server":"${server}"} to start it again.`);
    }
    chat.touched = this.now();
    if (!live.view.tools.some((candidate) => candidate.tool === tool)) throw new Error(`"${server}" has no tool "${tool}".`);
    const configured = registryEntry(this.deps.registry(), server)?.config.timeout;
    const limit = typeof configured === "number" && configured > 0 ? configured : DEFAULT_CALL_TIMEOUT_MS;
    return live.client.callTool(tool, args, { signal, timeoutMs: Math.max(1_000, limit - CALL_MARGIN_MS) });
  }

  async closeSession(sessionId: string): Promise<void> {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    this.chats.delete(sessionId);
    await Promise.all([...chat.servers.values()].map(({ client }) => client.close().catch(() => {})));
    this.disarmIfEmpty();
  }

  /** Close every chat that has been quiet for IDLE_MS. Exposed for tests; the sweeper calls it. */
  async sweep(): Promise<void> {
    const cutoff = this.now() - IDLE_MS;
    await Promise.all([...this.chats].filter(([, chat]) => chat.touched < cutoff).map(([id]) => this.closeSession(id)));
  }

  /** Close everything now (the process is exiting): a server must not outlive Cody. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.chats.keys()].map((id) => this.closeSession(id)));
  }

  private armSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => void this.sweep(), 60_000);
    this.sweeper.unref();
  }

  private disarmIfEmpty(): void {
    if (this.chats.size > 0 || !this.sweeper) return;
    clearInterval(this.sweeper);
    this.sweeper = null;
  }
}
