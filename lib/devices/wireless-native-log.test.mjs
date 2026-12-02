// Proves the stderr classifier against the real native client: a loopback peer plays an Android adbd that
// misbehaves in one specific way per mode, and the class `NativeLog` reports must be the expected one.
// Needs the installed `adb-wireless` and `openssl`; loopback only, no device, no LAN.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { once } from "node:events";
import { accessSync, constants } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createServer as createTlsServer } from "node:tls";
import { promisify } from "node:util";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { NativeLog } = await jiti.import("./wireless-diagnostic.ts");

const exec = promisify(execFile);
const binary = "/usr/local/libexec/cody/adb-wireless";
const banner = "device::ro.product.name=fixture;ro.product.model=cody;ro.product.device=fixture;features=shell_v2;";
const adbVersion = 0x01000001;
const stlsVersion = 0x01000000;
const installed = (() => {
  try {
    accessSync(binary, constants.X_OK);
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return process.platform === "linux";
  } catch {
    return false;
  }
})();

// Each mode names what the peer does and the class the native client's own stderr must classify as.
const modes = {
  tls13: undefined, // a healthy device: connects
  closed: "closed_before_upgrade",
  legacy: "unexpected_plaintext",
  "stls-badversion": "unexpected_plaintext",
  "closed-after-stls": "closed_in_tls",
  "close-in-tls": "closed_in_tls",
  garbage: "tls_failed",
  tls12: "tls_failed",
  "wrong-key": "key_not_recognized",
  "cert-rejected": "no_key_offered",
  "tls13-close": "rejected_after_tls",
  "verify-failed": "rejected_after_tls",
  refused: "connection_refused",
  slow: "tls_stalled",
  silent: "no_reply",
  "tls13-no-cnxn": "no_device_hello",
};

function packet(command, arg0, arg1, data = "") {
  const payload = Buffer.from(data);
  const header = Buffer.alloc(24);
  header.write(command, "ascii");
  header.writeUInt32LE(arg0, 4);
  header.writeUInt32LE(arg1, 8);
  header.writeUInt32LE(payload.length, 12);
  header.writeUInt32LE(payload.reduce((sum, byte) => sum + byte, 0), 16);
  header.writeUInt32LE((header.readUInt32LE(0) ^ 0xffffffff) >>> 0, 20);
  return Buffer.concat([header, payload]);
}

async function read(socket, count) {
  for (;;) {
    const data = socket.read(count);
    if (data?.length === count) return data;
    assert(!data && !socket.destroyed && !socket.readableEnded, "the peer lost the client");
    const { promise, resolve } = Promise.withResolvers();
    const wake = () => {
      socket.off("readable", wake).off("close", wake).off("end", wake);
      resolve();
    };
    socket.once("readable", wake).once("close", wake).once("end", wake);
    await promise;
  }
}

async function message(socket) {
  const header = await read(socket, 24);
  const length = header.readUInt32LE(12);
  assert(length <= 1024 * 1024);
  return { command: header.toString("ascii", 0, 4), data: length ? await read(socket, length) : Buffer.alloc(0) };
}

async function certificate(sandbox, label, subject, key) {
  const output = join(sandbox, `${label}.pem`);
  await exec("openssl", ["req", "-new", "-x509", "-key", key, "-days", "1", "-subj", subject, "-out", output], { timeout: 12_000 });
  return readFile(output);
}

/** Runs the real client against one misbehaving peer and returns the class its stderr classified as. */
async function observe(mode, key, cert) {
  const sandbox = await mkdtemp(join(tmpdir(), "native-log-"));
  const home = join(sandbox, "home");
  const spec = `localfilesystem:${join(sandbox, "adb.sock")}`;
  const sockets = new Set();
  let handle;
  const peer = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setTimeout(30_000, () => socket.destroy());
    void handle?.(socket).catch(() => socket.destroy());
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const address = `127.0.0.1:${peer.address().port}`;
  if (mode === "refused") peer.close();
  await mkdir(join(home, ".android"), { recursive: true, mode: 0o700 });
  const env = { HOME: home, TMPDIR: sandbox, LC_ALL: "C", CODY_ADB_PARENT_PID: String(process.pid), CODY_ADB_CONNECT_ADDRESS: address, ADB_TRACE: "adb,transport,auth" };
  const server = spawn(binary, ["-L", spec, "server", "nodaemon", "--reply-fd", "3"], { env, cwd: sandbox, stdio: ["ignore", "ignore", "pipe", "pipe"] });
  const native = new NativeLog();
  server.stderr.on("data", (chunk) => native.write(chunk));
  const exited = once(server, "close");
  try {
    for await (const part of server.stdio[3]) void part; // "OK\n": the daemon created its adbkey and listens
    const fingerprint = createHash("sha256").update(createPublicKey(await readFile(join(home, ".android", "adbkey"))).export({ type: "spki", format: "der" })).digest("hex").toUpperCase();
    const issuer = await certificate(sandbox, "issuer", `/O=AdbKey-0/CN=${mode === "wrong-key" ? "0".repeat(64) : fingerprint}`, key);
    const stranger = await certificate(sandbox, "stranger", "/CN=somebody else", key);
    const strict = mode === "cert-rejected" || mode === "verify-failed";
    const tls = createTlsServer({
      key: await readFile(key), cert, ca: [mode === "cert-rejected" ? stranger : issuer], requestCert: true, rejectUnauthorized: strict,
      minVersion: mode === "tls12" ? "TLSv1.2" : "TLSv1.3", maxVersion: mode === "tls12" ? "TLSv1.2" : "TLSv1.3",
    });
    tls.on("tlsClientError", () => {});
    handle = async (raw) => {
      if (mode === "closed") return raw.destroy();
      assert.equal((await message(raw)).command, "CNXN");
      if (mode === "silent") return;
      if (mode === "legacy") return void raw.write(packet("CNXN", adbVersion, 1048576, banner));
      if (mode === "stls-badversion") return void raw.write(packet("STLS", 0x02000000, 0));
      raw.write(packet("STLS", stlsVersion, 0));
      if (mode === "closed-after-stls") {
        await message(raw);
        return raw.destroy();
      }
      assert.equal((await message(raw)).command, "STLS");
      if (mode === "slow") return;
      if (mode === "garbage") return void raw.write(Buffer.alloc(200, 0x41));
      if (mode === "close-in-tls") return raw.destroy();
      tls.emit("connection", raw);
      tls.once("secureConnection", (secure) => {
        secure.on("error", () => {});
        if (mode === "tls13-no-cnxn") return;
        if (mode === "tls13-close") return secure.destroy();
        secure.write(packet("CNXN", adbVersion, 1048576, banner));
      });
    };
    const reply = await exec(binary, ["-L", spec, "connect", address], { timeout: 30_000, env }).then((r) => r.stdout, (e) => `${e.stdout ?? ""}`);
    await delay(100);
    return { reply: reply.trim().replace(address, "ADDR"), reason: native.reason() };
  } finally {
    for (const socket of sockets) socket.destroy();
    peer.close();
    server.kill("SIGKILL");
    await exited;
    await rm(sandbox, { recursive: true, force: true });
  }
}

test("the classifier names why the real native client stopped, for each way a device can fail", { skip: !installed && "needs the installed adb-wireless and openssl", timeout: 90_000 }, async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), "native-log-key-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const key = join(sandbox, "peer.key");
  await exec("openssl", ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", key], { timeout: 12_000 });
  const cert = await certificate(sandbox, "peer", "/CN=Cody fixture only", key);
  const results = Object.fromEntries(await Promise.all(Object.keys(modes).map(async (mode) => [mode, await observe(mode, key, cert)])));
  assert.deepEqual(
    Object.fromEntries(Object.entries(results).map(([mode, { reason }]) => [mode, reason])),
    Object.fromEntries(Object.entries(modes)),
  );
  assert.equal(results.tls13.reply, "connected to ADDR");
  for (const [mode, { reply }] of Object.entries(results)) if (mode !== "tls13") assert.match(reply, /^failed to connect to /, mode);
});
