import { createHash, randomUUID } from "crypto";
import { createReadStream, createWriteStream, existsSync, type WriteStream } from "fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readlink, rename, rm, symlink } from "fs/promises";
import { join } from "path";
import { pipeline } from "stream/promises";
import { createGunzip } from "zlib";

/**
 * Installs Google's `agy` binary the way Google's own updater does, without
 * running its shell-profile installer: read the release manifest, download the
 * release from Google's HTTPS storage, verify its SHA-512, keep it in a
 * versioned folder and switch a symlink to it.
 *
 * Layout under Cody's tools directory (never under ~/.gemini, which holds the
 * person's login):
 *   <toolsDir>/antigravity/<version>/agy      the release
 *   <toolsDir>/bin/agy                         symlink to the current release
 * A running chat keeps using the file it started from, so switching the
 * symlink never disturbs it.
 */

const MANIFEST_BASE_URL = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const RELEASE_HOST = "storage.googleapis.com";
/** A release is hundreds of MB: only silence aborts a download, never the total time. */
const DOWNLOAD_STALL_MS = 60_000;
const MANIFEST_TIMEOUT_MS = 30_000;
const VERSION_PATTERN = /^[0-9][a-zA-Z0-9._-]*$/;

interface ReleaseManifest {
  version: string;
  url: string;
  sha512: string;
}

export interface AgyInstallOptions {
  /** Cody's tools directory. */
  toolsDir: string;
  onProgress?: (line: string) => void;
  /** Tests only: a manifest server other than Google's. */
  manifestBaseUrl?: string;
  /** Tests only: which release URLs count as trusted. Default: Google's HTTPS release storage. */
  isTrustedRelease?: (url: URL) => boolean;
  /** Tests only: the manifest's platform key. Default: this machine's. */
  platformKey?: string;
  fetchImpl?: typeof fetch;
}

export function isGoogleReleaseUrl(url: URL): boolean {
  return url.protocol === "https:" && url.hostname === RELEASE_HOST;
}

/** Google's manifest platform key, including Alpine's musl userland. */
export function agyPlatformKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
  if (!cpu) throw new Error(`Antigravity has no release for ${platform}/${arch}`);
  switch (platform) {
    case "darwin":
      return `darwin_${cpu}`;
    case "win32":
      return `windows_${cpu}`;
    case "android":
      return `android_${cpu}`;
    case "linux": {
      const loader = `/lib/libc.musl-${cpu === "amd64" ? "x86_64" : "aarch64"}.so.1`;
      return `linux_${cpu}${existsSync(loader) ? "_musl" : ""}`;
    }
    default:
      throw new Error(`Antigravity has no release for ${platform}/${arch}`);
  }
}

function isManifest(value: unknown): value is ReleaseManifest {
  if (!value || typeof value !== "object") return false;
  const { version, url, sha512 } = value as Record<string, unknown>;
  return typeof version === "string" && VERSION_PATTERN.test(version)
    && typeof url === "string"
    && typeof sha512 === "string" && /^[a-fA-F0-9]{128}$/.test(sha512);
}

export function agyReleaseDir(toolsDir: string): string {
  return join(toolsDir, "antigravity");
}

export function agyBinLink(toolsDir: string): string {
  return join(toolsDir, "bin", "agy");
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Streams the release into `target`, aborting when no bytes arrive for a minute, and returns its SHA-512. */
async function download(url: URL, target: string, fetchImpl: typeof fetch, onProgress?: (line: string) => void): Promise<string> {
  const stall = new AbortController();
  let timer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_MS);
  let received = 0;
  try {
    const response = await fetchImpl(url, { signal: stall.signal, redirect: "error" });
    if (!response.ok) throw new Error(`Antigravity download failed: HTTP ${response.status}`);
    if (!response.body) throw new Error("Antigravity download returned no body");
    const total = Number(response.headers.get("content-length")) || 0;
    const hash = createHash("sha512");
    const out = createWriteStream(target);
    let lastReport = 0;
    const source = async function* () {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_MS);
        hash.update(chunk);
        received += chunk.byteLength;
        if (onProgress && received - lastReport >= 16 * 1024 * 1024) {
          lastReport = received;
          onProgress(total ? `Downloaded ${formatMb(received)} of ${formatMb(total)}` : `Downloaded ${formatMb(received)}`);
        }
        yield chunk;
      }
    };
    await pipeline(source, out);
    return hash.digest("hex");
  } catch (error) {
    if (!stall.signal.aborted) throw error;
    throw new Error(`Antigravity download stalled: no data for ${DOWNLOAD_STALL_MS / 1000}s after ${formatMb(received)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Writes the member named `wanted` out of a .tar.gz without holding the archive in memory. */
async function extractFromTarGz(archive: string, wanted: string, destination: string): Promise<boolean> {
  let pending: Buffer = Buffer.alloc(0);
  let remaining = 0;
  let padding = 0;
  let out: WriteStream | null = null;
  let found = false;
  const finishFile = async () => {
    if (!out) return;
    const done = out;
    out = null;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    done.once("error", reject);
    done.end(resolve);
    await promise;
  };
  for await (const chunk of createReadStream(archive).pipe(createGunzip())) {
    let data: Buffer = Buffer.from(chunk as Buffer);
    while (data.length > 0) {
      if (remaining > 0) {
        const take = Math.min(remaining, data.length);
        if (out) out.write(data.subarray(0, take));
        remaining -= take;
        data = data.subarray(take);
        if (remaining === 0) await finishFile();
        continue;
      }
      if (padding > 0) {
        const skip = Math.min(padding, data.length);
        padding -= skip;
        data = data.subarray(skip);
        continue;
      }
      pending = Buffer.concat([pending, data]);
      data = Buffer.alloc(0);
      if (pending.length < 512) break;
      const header = pending.subarray(0, 512);
      data = pending.subarray(512);
      pending = Buffer.alloc(0);
      if (header.every((byte) => byte === 0)) continue;
      const name = header.toString("utf8", 0, 100).replace(/\0.*$/, "");
      const size = parseInt(header.toString("utf8", 124, 136).replace(/\0.*$/, "").trim() || "0", 8);
      const type = String.fromCharCode(header[156] || 48);
      const base = name.split("/").pop() ?? name;
      remaining = Number.isFinite(size) ? size : 0;
      padding = (512 - (remaining % 512)) % 512;
      if ((type === "0" || type === "\0") && base === wanted && !found) {
        found = true;
        out = createWriteStream(destination);
        if (remaining === 0) await finishFile();
      }
    }
  }
  await finishFile();
  return found;
}

async function listVersions(root: string): Promise<string[]> {
  try {
    return await readdir(root);
  } catch {
    return [];
  }
}

/** Never stage or publish through a link: it could point the install anywhere. */
async function refuseSymlinks(paths: string[]): Promise<void> {
  for (const path of paths) {
    const link = await lstat(path).then((stat) => stat.isSymbolicLink(), () => false);
    if (link) throw new Error(`${path} is a symlink; refusing to install through it`);
  }
}

/** An already-downloaded release is only reused when it is a plain file, nothing above it is a link, and it hashes to the manifest's SHA-512. */
async function isVerifiedRelease(toolsDir: string, binary: string, sha512: string): Promise<boolean> {
  try {
    for (const dir of [toolsDir, agyReleaseDir(toolsDir), join(binary, "..")]) {
      if ((await lstat(dir)).isSymbolicLink()) return false;
    }
    if (!(await lstat(binary)).isFile()) return false;
    const hash = createHash("sha512");
    await pipeline(createReadStream(binary), hash);
    return hash.digest("hex") === sha512.toLowerCase();
  } catch {
    return false;
  }
}

const running = new Map<string, Promise<{ version: string; path: string }>>();

/** Installs (or updates to) Google's current release and points `<toolsDir>/bin/agy` at it. */
export function installAgy(options: AgyInstallOptions): Promise<{ version: string; path: string }> {
  const existing = running.get(options.toolsDir);
  if (existing) return existing;
  const operation = runInstall(options).finally(() => running.delete(options.toolsDir));
  running.set(options.toolsDir, operation);
  return operation;
}

async function runInstall(options: AgyInstallOptions): Promise<{ version: string; path: string }> {
  const { toolsDir, onProgress } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const trusted = options.isTrustedRelease ?? isGoogleReleaseUrl;
  const platform = options.platformKey ?? agyPlatformKey();

  onProgress?.("Checking Google's release manifest…");
  const response = await fetchImpl(`${options.manifestBaseUrl ?? MANIFEST_BASE_URL}/${platform}.json`, {
    signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    // A redirect could hand the manifest (and so the checksum) to another host.
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Antigravity release manifest request failed: HTTP ${response.status}`);
  const manifest: unknown = await response.json();
  if (!isManifest(manifest)) throw new Error("Malformed Antigravity release manifest");
  const url = new URL(manifest.url);
  if (!trusted(url)) throw new Error("Antigravity release manifest did not reference Google's HTTPS release storage");

  const root = agyReleaseDir(toolsDir);
  const versionDir = join(root, manifest.version);
  const binary = join(versionDir, "agy");
  const rawPayload = !url.pathname.endsWith(".tar.gz");
  if (rawPayload && (await isVerifiedRelease(toolsDir, binary, manifest.sha512))) {
    onProgress?.(`Antigravity ${manifest.version} is already downloaded and verified.`);
  } else {
    // Everything is built in a private folder inside the tools dir (same
    // filesystem, so the final rename is atomic) and only a verified file
    // is moved into place.
    await refuseSymlinks([toolsDir, join(toolsDir, "bin"), root]);
    await mkdir(toolsDir, { recursive: true });
    const work = await mkdtemp(join(toolsDir, ".agy-install-"));
    try {
      const payload = join(work, "download");
      const staged = join(work, "agy");
      onProgress?.(`Downloading Antigravity ${manifest.version}…`);
      const digest = await download(url, payload, fetchImpl, onProgress);
      if (digest !== manifest.sha512.toLowerCase()) throw new Error("The Antigravity download failed its SHA-512 check");
      onProgress?.("Checksum verified.");
      if (rawPayload) {
        await rename(payload, staged);
      } else if (!(await extractFromTarGz(payload, "antigravity", staged))) {
        throw new Error("The Antigravity archive has no antigravity executable");
      }
      await chmod(staged, 0o755);
      // Replace the executable itself with one atomic rename: the live link
      // never dangles, and a failed rename leaves the old install working.
      await mkdir(versionDir, { recursive: true });
      await refuseSymlinks([root, versionDir]);
      await rename(staged, binary);
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Switch the link atomically: a chat starting this instant sees the old or the new file, never neither.
  const link = agyBinLink(toolsDir);
  await refuseSymlinks([toolsDir, join(toolsDir, "bin")]);
  await mkdir(join(toolsDir, "bin"), { recursive: true });
  const previous = await readlink(link).catch(() => null);
  const staged = `${link}.${randomUUID()}.tmp`;
  await symlink(binary, staged);
  await rename(staged, link);

  // Keep the new release and the one it replaced (a rollback, and chats still running it).
  const keep = new Set([manifest.version]);
  if (previous && previous.startsWith(`${root}/`)) keep.add(previous.slice(root.length + 1).split("/")[0] ?? "");
  for (const entry of await listVersions(root)) {
    if (!keep.has(entry)) await rm(join(root, entry), { recursive: true, force: true }).catch(() => {});
  }
  onProgress?.(`Installed Antigravity ${manifest.version}.`);
  return { version: manifest.version, path: link };
}

/**
 * Removes what installAgy put under Cody's tools directory. Never touches
 * ~/.gemini (the person's login and conversations) or a binary that came from
 * CODY_AGY_BIN or PATH.
 */
export async function removeAgy(toolsDir: string): Promise<{ removed: boolean }> {
  const link = agyBinLink(toolsDir);
  const root = agyReleaseDir(toolsDir);
  const hadLink = await readlink(link).then(() => true, () => false);
  const hadRoot = existsSync(root);
  await rm(link, { force: true });
  await rm(root, { recursive: true, force: true });
  return { removed: hadLink || hadRoot };
}
