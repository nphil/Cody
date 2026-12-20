import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { scratchEnv, writeScratchEnvFile } from "../disk/scratch";
import { diskAreaPaths } from "../disk/status";
import { getAgentDir } from "../omp/paths";
import { isRecord } from "../type-guards";
import { normalizeTimeZone } from "../time-zone";
import { PROVIDER_CATALOG, PROVIDER_VARIABLE_NAMES, type ProviderDefinition } from "./provider-catalog";

/**
 * Cody-managed provider keys: the credentials an admin types into Settings,
 * handed to every engine child as environment variables.
 *
 * Why this exists: an engine with no credentials does not fail loudly. Pi ends
 * the turn with an empty assistant message carrying `stopReason: "error"`,
 * Codex asks for a login in a terminal the
 * user is not looking at. The only way to configure any of them used to be a
 * terminal inside the container. Storing keys here and injecting them at
 * spawn (`engineChildEnv`) gives all four engines one in-app path, without
 * Cody writing four engines' private auth files.
 *
 * Lives in the instance data dir like every other piece of Cody-level state,
 * so it survives engine switches and image updates; written 0600 and
 * atomically because it holds secrets. Values NEVER leave the server: the API
 * reports which variables are set, not what they hold.
 */

const FILE_NAME = "cody-provider-keys.json";

interface KeysFile {
  version: 1;
  keys: Record<string, string>;
}

export function getProviderKeysPath(): string {
  return path.join(getAgentDir(), FILE_NAME);
}

function readFile(): KeysFile {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(getProviderKeysPath(), "utf8"));
    if (!isRecord(parsed) || !isRecord(parsed.keys)) return { version: 1, keys: {} };
    const keys: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed.keys)) {
      // The same gate as the write side. The file lives where an engine's own
      // file tools can reach it, and a name outside the catalogue (PATH,
      // NODE_OPTIONS) would otherwise ride into every child and terminal.
      if (typeof value === "string" && value.length > 0 && isKnownProviderVariable(name)) keys[name] = value;
    }
    return { version: 1, keys };
  } catch {
    return { version: 1, keys: {} };
  }
}

/** Atomic replace, 0600 throughout: a crash mid-write can never truncate the
 * file, and nothing on the box but Cody can read it. */
function writeFile(file: KeysFile): void {
  const target = getProviderKeysPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, target);
}

/** The stored variables, values included. Server-side only. */
export function readProviderKeys(): Record<string, string> {
  return readFile().keys;
}

export function isKnownProviderVariable(name: string): boolean {
  return PROVIDER_VARIABLE_NAMES.has(name);
}

/** Store one variable. An empty value removes it. Unknown names are refused
 * so the file only ever holds variables an engine actually reads. */
export function setProviderKey(name: string, value: string): void {
  if (!isKnownProviderVariable(name)) throw new Error(`Unknown provider variable: ${name}`);
  const file = readFile();
  const trimmed = value.trim();
  if (trimmed) file.keys[name] = trimmed;
  else delete file.keys[name];
  writeFile(file);
}

export interface ProviderVariableStatus {
  name: string;
  label: string;
  secret: boolean;
  hint?: string;
  /** The engine works without it, so its absence must not make the provider
   * read as unconfigured. */
  optional?: boolean;
  /** Saved through Cody. */
  stored: boolean;
  /** Present in Cody's own environment (set on the container), which the
   * engines would see even with nothing stored. A stored value overrides it. */
  fromEnvironment: boolean;
}

export interface ProviderStatus {
  id: string;
  name: string;
  engines: readonly string[];
  variables: ProviderVariableStatus[];
  /** Every variable the provider needs is available from somewhere. */
  configured: boolean;
}

/** What the panel shows: which providers are set up, and by which route —
 * never the values themselves. */
export function describeProviders(engineId?: string): ProviderStatus[] {
  const stored = readFile().keys;
  const providers: ProviderDefinition[] = engineId
    ? PROVIDER_CATALOG.filter((provider) => provider.engines.includes(engineId))
    : [...PROVIDER_CATALOG];
  return providers.map((provider) => {
    const variables = provider.variables.map((variable) => ({
      name: variable.name,
      label: variable.label,
      secret: variable.secret,
      ...(variable.hint ? { hint: variable.hint } : {}),
      ...(variable.optional ? { optional: true } : {}),
      stored: variable.name in stored,
      fromEnvironment: typeof process.env[variable.name] === "string" && process.env[variable.name] !== "",
    }));
    return {
      id: provider.id,
      name: provider.name,
      engines: provider.engines,
      variables,
      // OPTIONAL variables must not gate this. The engine works without them
      // (Bedrock falls back to a default region; OpenRouter needs no
      // management key), so counting them would report a fully working
      // provider as unconfigured — and `provider-directory` already treats
      // their absence as a row hint rather than a missing credential.
      configured: variables.every((variable) => variable.optional || variable.stored || variable.fromEnvironment),
    };
  });
}

/** Variables Cody stores for its OWN use and must never hand to an engine
 * child. `OPENROUTER_MANAGEMENT_KEY` is provisioning-scoped: it can mint and
 * revoke API keys for the whole OpenRouter account, while an engine only ever
 * needs the inference key. Putting it in the child's environment would expose
 * it to the agent's own bash and file tools for no benefit. */
const CODY_ONLY_VARIABLES: Record<string, true> = { OPENROUTER_MANAGEMENT_KEY: true };

/**
 * The environment an engine child runs with: Cody's own, the stored keys on
 * top, then whatever the caller adds (an adapter's `engineEnv()`, a
 * terminal's TERM). Stored keys win over the container's environment because
 * they are the more recent, deliberate choice — the panel says when both are
 * present. Every spawn of an engine goes through here: the rpc dialect
 * (lib/omp/rpc-process.ts), ACP (lib/harness/acp-session.ts) and Cody
 * terminals (lib/terminal-manager.ts), so a key typed into Settings reaches a
 * `pi /login` prompt exactly as it reaches a chat session.
 *
 * `CODY_ONLY_VARIABLES` are withheld — see that set for why.
 *
 * `options.timeZone` is the zone the child's clock runs in: it becomes `TZ`,
 * so `date`, logs and scripts the agent runs read local time instead of the
 * server's. It is applied before `extra`, so an adapter's own `TZ` would still
 * win, and a value that is not a zone is ignored — the child then simply
 * inherits the server's. This is the ONE place a zone reaches an engine
 * process; callers pass the zone, they never assemble `TZ` themselves.
 *
 * `options.scratchDir` is the chat's own scratch dir (lib/disk/scratch.ts):
 * `TMPDIR`, `TMP`, `TEMP` and `CODY_SCRATCH` all name it, so everything the
 * agent and its tools throw away lands in a directory Cody owns, measures and
 * deletes instead of the shared /tmp. Like the zone it is applied before
 * `extra`. Terminals, one-shot helpers and logins pass none and keep the
 * server's temp dir.
 *
 * `options.workspace` + `options.sessionId` mark a MAIN chat's engine launch: the child also gets
 * `CODY_WORKSPACE` (the chat's project folder) and `CODY_SESSION_ID`, and once the whole environment is final
 * (adapter extras and tokens other code adds included) the per-chat `CODY_*` values are saved to
 * `<scratch>/.cody-env.json` (`writeScratchEnvFile`) so the Python hook can restore them in processes that
 * lost them (omp's Python kernel keeps only an allow-list). Docs: docs/agents/safety.md.
 *
 * `CODY_DISK_AREAS` is always set, whoever spawns: the filesystems the
 * disk-budget extension (lib/omp/extensions/cody-disk-budget.ts) probes. It
 * runs inside omp with no Cody imports, so Cody tells it where to look — as
 * `[{id, path}]`, the shape of `diskAreaPaths()` — and a value inherited from
 * a Cody that launched this one is replaced rather than trusted.
 */
export function engineChildEnv(
  extra?: Record<string, string | undefined> | ReadonlyArray<{ name: string; value: string }>,
  options?: { timeZone?: string | null; scratchDir?: string | null; workspace?: string | null; sessionId?: string | null },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [name, value] of Object.entries(readProviderKeys())) {
    if (!CODY_ONLY_VARIABLES[name]) env[name] = value;
  }
  // A Cody-only variable set on the CONTAINER is inherited through
  // `process.env` above, so it has to be removed explicitly too.
  for (const name of Object.keys(CODY_ONLY_VARIABLES)) delete env[name];
  const timeZone = normalizeTimeZone(options?.timeZone);
  if (timeZone) env.TZ = timeZone;
  if (options?.scratchDir) Object.assign(env, scratchEnv(options.scratchDir));
  if (options?.workspace) env.CODY_WORKSPACE = options.workspace;
  if (options?.sessionId) env.CODY_SESSION_ID = options.sessionId;
  env.CODY_DISK_AREAS = JSON.stringify(diskAreaPaths());
  if (Array.isArray(extra)) {
    for (const { name, value } of extra as ReadonlyArray<{ name: string; value: string }>) env[name] = value;
  } else if (extra) {
    for (const [name, value] of Object.entries(extra as Record<string, string | undefined>)) {
      if (value !== undefined) env[name] = value;
    }
  }
  if (options?.scratchDir && options.workspace) writeScratchEnvFile(options.scratchDir, env);
  return env;
}
