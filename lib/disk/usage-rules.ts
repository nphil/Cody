import * as path from "node:path";
import type { UsageKind } from "./usage-types";

/**
 * The only place that decides what a folder is and whether it may be cleared:
 * `build output` and `package caches`. Anything not named here is never
 * clearable. The scan is handed these rules as data to find build output, and
 * the same functions re-label a path right before it is deleted, so what the
 * screen showed is never trusted. Build output is only build output beside its
 * project's own marker, inside one of the person's own folders.
 */

/** Names the scanner records on each folder that holds them. */
export const MARKER_FILES: readonly string[] = [
  ".git",
  "Cargo.toml",
  "package.json",
  "build.zig",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "pyproject.toml",
  "requirements.txt",
  "setup.py",
  "Pipfile",
  "pyvenv.cfg",
  "platformio.ini",
  ".rustc_info.json",
];

/** A folder that is itself a project is never somebody's build output. */
export const PROJECT_MARKERS: readonly string[] = [".git", "Cargo.toml", "package.json", "build.zig", "pyproject.toml", "setup.py"];

const GRADLE_MARKERS = ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"];
const PYTHON_MARKERS = ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"];

export interface RebuildRule {
  id: string;
  /** Exact folder names, or `target-*` / `*-target` patterns. */
  names: readonly string[];
  parentHasAny: readonly string[];
  ownHasAny: readonly string[];
  /** Made by compiling, so the janitor may clear it on its own. Downloaded
   *  dependencies and environments are not: they are only offered to a person. */
  compiled: boolean;
}

export const REBUILD_RULES: readonly RebuildRule[] = [
  { id: "cargo-target", names: ["target"], parentHasAny: ["Cargo.toml"], ownHasAny: [], compiled: true },
  { id: "cargo-target", names: ["target", "target-*", "*-target"], parentHasAny: [], ownHasAny: [".rustc_info.json"], compiled: true },
  { id: "node-modules", names: ["node_modules"], parentHasAny: ["package.json"], ownHasAny: [], compiled: false },
  { id: "web-build", names: [".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".angular"], parentHasAny: ["package.json"], ownHasAny: [], compiled: true },
  { id: "zig-cache", names: [".zig-cache", "zig-out", "zig-cache"], parentHasAny: ["build.zig"], ownHasAny: [], compiled: true },
  { id: "gradle-project", names: [".gradle"], parentHasAny: GRADLE_MARKERS, ownHasAny: [], compiled: true },
  { id: "android-build", names: ["build"], parentHasAny: ["build.gradle", "build.gradle.kts"], ownHasAny: [], compiled: true },
  { id: "platformio", names: [".pio"], parentHasAny: ["platformio.ini"], ownHasAny: [], compiled: true },
  { id: "python-cache", names: ["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"], parentHasAny: [], ownHasAny: [], compiled: true },
  { id: "python-venv", names: [".venv", "venv"], parentHasAny: PYTHON_MARKERS, ownHasAny: ["pyvenv.cfg"], compiled: false },
];

/** Downloaded packages, by path under the home folder: everything here is
 *  fetched again when a build or an install next needs it. Under `~/.cache`
 *  only these names count: any other folder there may be an installed program. */
export const HOME_CACHES: ReadonlyArray<{ rel: string; id: string }> = [
  ...Object.entries({
    uv: "uv",
    pip: "pip",
    pypoetry: "poetry",
    "pre-commit": "pre-commit",
    zig: "zig",
    "go-build": "go-build",
    gocache: "go-build",
    "node-gyp": "node-gyp",
    node: "node",
    yarn: "yarn",
    pnpm: "pnpm",
    bun: "bun",
    deno: "deno",
    typescript: "typescript",
    sccache: "sccache",
    ccache: "ccache",
    clang: "clang",
    clangd: "clang",
    "org.swift.swiftpm": "swift",
    "org.swift.foundation.URLCache": "swift",
    "golangci-lint": "tool-cache",
    esbuild: "tool-cache",
    "cargo-zigbuild": "tool-cache",
    matplotlib: "tool-cache",
    fontconfig: "tool-cache",
    mesa_shader_cache: "tool-cache",
    mesa_shader_cache_db: "tool-cache",
    mypy: "tool-cache",
    ruff: "tool-cache",
    black: "tool-cache",
  }).map(([name, id]) => ({ rel: `.cache/${name}`, id })),
  { rel: ".npm/_cacache", id: "npm" },
  { rel: ".cargo/registry", id: "cargo-registry" },
  { rel: ".cargo/git", id: "cargo-registry" },
  { rel: ".gradle/caches", id: "gradle" },
  { rel: ".gradle/wrapper", id: "gradle" },
  { rel: ".m2/repository", id: "maven" },
  { rel: ".bun/install/cache", id: "bun" },
  { rel: ".pnpm-store", id: "pnpm" },
  { rel: ".local/share/pnpm/store", id: "pnpm" },
  { rel: ".nuget/packages", id: "nuget" },
  { rel: ".rustup/downloads", id: "rustup" },
  { rel: "go/pkg/mod", id: "go-modules" },
];

/** Top folders of a home that hold installed programs, besides the dot folders. */
export const PROGRAM_FOLDERS: readonly string[] = ["toolchains", "go"];

/** Is this top folder of a home one of the person's own (a project)? */
export function isProjectFolderName(name: string): boolean {
  return !name.startsWith(".") && name !== "tmp" && !PROGRAM_FOLDERS.includes(name);
}

export function isWithin(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function nameMatches(pattern: string, name: string): boolean {
  if (pattern.startsWith("*")) return name.length >= pattern.length && name.endsWith(pattern.slice(1));
  if (pattern.endsWith("*")) return name.length >= pattern.length && name.startsWith(pattern.slice(0, -1));
  return name === pattern;
}

/** The rule that makes `name` (with these markers around and inside it) build output. */
export function matchRebuildRule(name: string, parentMarks: readonly string[], ownMarks: readonly string[]): RebuildRule | null {
  if (PROJECT_MARKERS.some((marker) => ownMarks.includes(marker))) return null;
  return (
    REBUILD_RULES.find(
      (rule) =>
        rule.names.some((pattern) => nameMatches(pattern, name)) &&
        (rule.parentHasAny.length === 0 || rule.parentHasAny.some((marker) => parentMarks.includes(marker))) &&
        (rule.ownHasAny.length === 0 || rule.ownHasAny.some((marker) => ownMarks.includes(marker))),
    ) ?? null
  );
}

export interface UsageLabel {
  kind: UsageKind;
  rule: string;
}

export interface LabelContext {
  home: string;
}

export interface LabelInput {
  path: string;
  /** Markers in the parent folder / in the folder itself. */
  parentMarks: readonly string[];
  ownMarks: readonly string[];
}

/**
 * What the folder at `path` is: a package cache, the build output of a project,
 * or an installed program under `~/.cache`. Null for anything else, which is
 * never clearable.
 */
export function labelFor(input: LabelInput, context: LabelContext): UsageLabel | null {
  if (input.path === context.home || !isWithin(input.path, context.home)) return null;
  const parts = path.relative(context.home, input.path).split(path.sep);
  const rel = parts.join("/");
  const cache = HOME_CACHES.find((entry) => entry.rel === rel);
  if (cache) return { kind: "cache", rule: cache.id };
  if (parts.length === 2 && parts[0] === ".cache") return { kind: "program", rule: "installed-tool" };
  // Dot folders and program folders hold installed tools, never a project's output.
  if (!isProjectFolderName(parts[0])) return null;
  const rule = matchRebuildRule(path.basename(input.path), input.parentMarks, input.ownMarks);
  return rule ? { kind: "rebuild", rule: rule.id } : null;
}
