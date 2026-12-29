#!/usr/bin/env node
"use strict";

/* CommonJS is required so the packaged launcher can load Next and TypeScript modules directly. */
/* eslint-disable @typescript-eslint/no-require-imports */

const http = require("node:http");
const { randomBytes } = require("node:crypto");
const path = require("node:path");
const next = require("next");
const { WebSocket, WebSocketServer } = require("ws");
const { createJiti } = require("jiti");
const jiti = createJiti(__filename);
const { isAuthRequired, resolveCredentials } = jiti("../lib/auth/guard.ts");
const { canAccessDisplaySession } = jiti("../lib/display/access.ts");
const { attachDisplaySocket, disposeDisplayProviders } = jiti("../lib/display/provider.ts");
const { attachDeviceSocket } = jiti("../lib/devices/socket.ts");
const { createWirelessOriginGate } = jiti("../lib/devices/wireless-origin.ts");
const { closeNativeGateway, proxyNativeHttp, proxyNativeUpgrade } = jiti("../lib/display/native-gateway.ts");
const { getTerminalManager } = jiti("../lib/terminal-manager.ts");
const { startEngineHousekeeping, stopEngineHousekeeping } = jiti("../lib/harness/housekeeping.ts");
const { startQuotaWatch, stopQuotaWatch } = jiti("../lib/notifications/quota-watch.ts");
const { startMemoryWatch, stopMemoryWatch } = jiti("../lib/machines/memory-watch.ts");
const { startCpuWatch, stopCpuWatch } = jiti("../lib/machines/cpu-watch.ts");
const { startScheduledSender, stopScheduledSender } = jiti("../lib/scheduled/scheduler.ts");
const { startRunRecovery, stopRunRecovery } = jiti("../lib/run-recovery/supervisor.ts");
const { markServerShuttingDown } = jiti("../lib/run-recovery/shutdown.ts");
const { noteServerStopping } = jiti("../lib/run-recovery/server-life.ts");
const { stopMachineSampler } = jiti("../lib/machines/sampler.ts");
const { startPageReporter, stopPageReporter } = jiti("../lib/workers/page-report.ts");

function parseArgs(argv) {
  const options = { dev: false, hostname: "127.0.0.1", port: 3000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dev") options.dev = true;
    else if (arg === "-H" || arg === "--hostname") options.hostname = argv[++i];
    else if (arg === "-p" || arg === "--port") options.port = Number(argv[++i]);
    else if (arg === "--help") { console.log("Usage: cody-server [--dev] [-H hostname] [-p port]"); process.exit(0); }
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error("Invalid port");
  return options;
}

function reject(socket, status, message, headers = {}) {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
  socket.destroy();
}

/**
 * Same-origin gate for WebSocket upgrades. `credential` is the resolved
 * credential (lib/auth/guard.ts), because whether a missing Origin is
 * acceptable depends on which one arrived.
 *
 * Browsers ALWAYS send Origin on a handshake, so no Origin means a non-browser
 * client. Refusing that by default protects the credentials a browser attaches
 * by itself — the session cookie rides along on a cross-site upgrade the page
 * never consented to. A bearer token is different in kind: nothing attaches it
 * automatically, so it cannot be replayed from someone else's page, and an
 * Origin-less bearer upgrade is exactly the native client this exists for.
 *
 * A PRESENT but foreign Origin is still refused whatever the credential: that
 * is a browser telling us where it came from, and we believe it.
 */
function originAllowed(request, credential) {
  const origin = request.headers.origin;
  if (!origin) return credential?.kind === "bearer";
  try {
    const url = new URL(origin);
    const host = request.headers.host;
    const forwardedProto = request.headers["x-forwarded-proto"];
    const protocol = typeof forwardedProto === "string" ? forwardedProto.split(",")[0].trim() : request.headers["x-forwarded-ssl"] === "on" ? "https" : "http";
    return url.origin === `${protocol}://${host}`;
  } catch { return false; }
}

function terminalPath(url) { return /^\/api\/terminals\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/socket$/i.test(new URL(url, "http://localhost").pathname); }
function displayPath(url) { return new URL(url, "http://localhost").pathname === "/api/display/socket"; }
function devicePath(url) { return new URL(url, "http://localhost").pathname === "/api/devices/socket"; }

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const markWirelessOrigin = createWirelessOriginGate();
  process.env.CODY_INTERNAL_DISPLAY_SECRET ||= randomBytes(32).toString("base64url");
  process.env.CODY_INTERNAL_DISPLAY_ORIGIN = `http://127.0.0.1:${options.port}`;
  process.env.CODY_PACKAGE_DIR ||= path.resolve(__dirname, "..");
  const app = next({ dev: options.dev, hostname: options.hostname, port: options.port });
  await app.prepare();
  const handle = app.getRequestHandler();
  const upgrade = app.getUpgradeHandler();
  const terminalWs = new WebSocketServer({ noServer: true, maxPayload: 1_100_000 });
  const displayWs = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  // Frames are JSON with base64 payloads; a serial write of a firmware chunk
  // is the largest thing that crosses, and the client chunks anything bigger.
  const deviceWs = new WebSocketServer({ noServer: true, maxPayload: 1_100_000 });
  const server = http.createServer((request, response) => {
    markWirelessOrigin(request);
    if (!proxyNativeHttp(request, response)) handle(request, response);
  });

  server.on("upgrade", (request, socket, head) => {
    markWirelessOrigin(request, true);
    if (proxyNativeUpgrade(request, socket, head)) return;
    if (displayPath(request.url || "")) {
      const credential = resolveCredentials(request.headers.cookie || null, request.headers.authorization || null);
      const user = credential?.user ?? null;
      if (isAuthRequired() && !user) { reject(socket, 401, "Unauthorized"); return; }
      if (!originAllowed(request, credential)) { reject(socket, 403, "Forbidden"); return; }
      const parsed = new URL(request.url, "http://localhost");
      const sessionId = parsed.searchParams.get("sessionId") || "";
      // Ownership alone would admit any id: an UNKNOWN session is indistinguishable
      // from an unowned one, so the shared gate proves the session exists too.
      // ws documents async authentication before handleUpgrade; `head` is retained.
      void canAccessDisplaySession(sessionId, user)
        .then((allowed) => {
          if (!allowed) { reject(socket, 404, "Not Found"); return; }
          displayWs.handleUpgrade(request, socket, head, (ws) => attachDisplaySocket(sessionId, ws));
        })
        .catch(() => reject(socket, 404, "Not Found"));
      return;
    }
    if (devicePath(request.url || "")) {
      // Same gate as the display socket: the page is about to be handed the
      // right to drive hardware on the human's own machine on this session's
      // behalf, so it must be a credential that may see the session at all.
      const credential = resolveCredentials(request.headers.cookie || null, request.headers.authorization || null);
      const user = credential?.user ?? null;
      if (isAuthRequired() && !user) { reject(socket, 401, "Unauthorized"); return; }
      if (!originAllowed(request, credential)) { reject(socket, 403, "Forbidden"); return; }
      const parsed = new URL(request.url, "http://localhost");
      const sessionId = parsed.searchParams.get("sessionId") || "";
      void canAccessDisplaySession(sessionId, user)
        .then((allowed) => {
          if (!allowed) { reject(socket, 404, "Not Found"); return; }
          deviceWs.handleUpgrade(request, socket, head, (ws) => attachDeviceSocket(sessionId, ws));
        })
        .catch(() => reject(socket, 404, "Not Found"));
      return;
    }
    if (!terminalPath(request.url || "")) {
      void upgrade(request, socket, head).catch(() => socket.destroy());
      return;
    }
    // Browsers attach the session cookie to same-origin upgrades automatically;
    // a native client sends `Authorization: Bearer cody_pat_…` instead, and
    // Basic Auth stays accepted for pre-account clients. All three resolve in
    // lib/auth/guard.ts, so this gate never enumerates them.
    const credential = resolveCredentials(request.headers.cookie || null, request.headers.authorization || null);
    if (isAuthRequired() && !credential) {
      reject(socket, 401, "Unauthorized");
      return;
    }
    if (!originAllowed(request, credential)) { reject(socket, 403, "Forbidden"); return; }
    const parsed = new URL(request.url, "http://localhost");
    const id = parsed.pathname.split("/")[3];
    const cols = Number(parsed.searchParams.get("cols") || 80);
    const rows = Number(parsed.searchParams.get("rows") || 24);
    try { getTerminalManager().resize(id, cols, rows); } catch (error) { reject(socket, 400, error instanceof Error ? error.message : "Invalid terminal"); return; }
    terminalWs.handleUpgrade(request, socket, head, (ws) => {
      const manager = getTerminalManager();
      let unsubscribe;
      try {
        unsubscribe = manager.subscribe(id, (event) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event)); });
        ws.on("message", (raw, isBinary) => {
          if (isBinary || raw.length > 1_000_000) { ws.close(1009, "Frame too large"); return; }
          try {
            const frame = JSON.parse(raw.toString());
            if (!frame || typeof frame !== "object" || (frame.type !== "input" && frame.type !== "resize")) throw new Error("Invalid terminal frame");
            if (frame.type === "input") { if (typeof frame.data !== "string") throw new Error("Invalid input frame"); manager.write(id, frame.data); }
            else { if (!Number.isInteger(frame.cols) || !Number.isInteger(frame.rows)) throw new Error("Invalid resize frame"); manager.resize(id, frame.cols, frame.rows); }
          } catch (error) { ws.send(JSON.stringify({ type: "error", message: error instanceof Error ? error.message : "Invalid frame" })); }
        });
        ws.on("close", () => unsubscribe?.());
      } catch (error) { ws.send(JSON.stringify({ type: "error", message: error instanceof Error ? error.message : "Terminal unavailable" })); ws.close(1011); }
    });
  });
  const shutdown = () => {
    // First: every engine this is about to close is dying with the server, so its run in flight is to be picked up again at the next boot, not forgotten.
    markServerShuttingDown();
    noteServerStopping(Date.now());
    stopRunRecovery();
    getTerminalManager().dispose();
    stopEngineHousekeeping();
    stopQuotaWatch();
    stopMemoryWatch();
    stopCpuWatch();
    stopScheduledSender();
    stopPageReporter();
    stopMachineSampler();
    terminalWs.close();
    void disposeDisplayProviders();
    closeNativeGateway();
    displayWs.close();
    server.close(() => { void app.close(); });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  server.listen(options.port, options.hostname, () => {
    console.log(`Cody server Ready at http://${options.hostname}:${options.port}`);
    startEngineHousekeeping();
    startQuotaWatch();
    startMemoryWatch();
    startCpuWatch();
    startScheduledSender();
    startRunRecovery();
    startPageReporter();
  });
  return server;
}

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });
module.exports = { main, parseArgs, terminalPath, displayPath, originAllowed };
