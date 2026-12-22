import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The saved machine list decides which addresses this server connects to with
 * its own ssh keys, so what matters is who can put what in it: a destination is
 * an alias or user@host and nothing else (it ends up in an ssh command line and
 * in `ProxyCommand %h`), a hand-edited file can never smuggle one past that,
 * and a fresh install shows only "This server".
 */
const agentDir = mkdtempSync(join(tmpdir(), "cody-machines-store-"));
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url);
const store = await jiti.import("./store.ts");
const types = await jiti.import("./types.ts");

function reset() {
  rmSync(store.getMachinesConfigPath(), { force: true });
}

function ssh(list) {
  return list.filter((machine) => machine.kind === "ssh");
}

test("a fresh install lists only this server, called This server", () => {
  reset();
  assert.deepEqual(store.listMachineConfigs(), [{ id: "local", kind: "local", name: "This server" }]);
});

test("destinations are an alias or user@host; everything else is refused", () => {
  for (const good of ["proxmox", "pve-1", "my_box", "pve.local", "root@192.168.1.138", "nphil@pve.example.net", "fe80::1", "root@2001:db8::1", "_work"]) {
    assert.equal(types.checkMachineDestination(good).ok, true, `${good} should pass`);
  }
  const bad = [
    "", "   ", "-oProxyCommand=touch /tmp/x", "-v", "a b", "host;reboot", "host&&id", "$(id)", "`id`", "host|cat", "host\nid", "host'x", 'host"x',
    "user@", "@host", "a@b@c", "user name@host", "ssh://host", "host/path", "host%eth0", "host\\x", "a".repeat(97), ".host", "-host", "user@-host",
  ];
  for (const value of bad) {
    assert.equal(types.checkMachineDestination(value).ok, false, `${JSON.stringify(value)} must be refused`);
  }
  assert.equal(types.checkMachineDestination(42).ok, false);
  assert.equal(types.checkMachineDestination(null).ok, false);
});

test("names are one line of printable text, trimmed, at most 24 characters", () => {
  assert.deepEqual(types.checkMachineName("  Home   box "), { ok: true, value: "Home box" });
  assert.deepEqual(types.checkMachineName("プロキシモックス"), { ok: true, value: "プロキシモックス" });
  assert.equal(types.checkMachineName("x".repeat(24)).ok, true);
  assert.deepEqual(types.checkMachineName("x".repeat(25)), { ok: false, code: "machine_name_too_long" });
  assert.deepEqual(types.checkMachineName("   "), { ok: false, code: "machine_name_required" });
  assert.deepEqual(types.checkMachineName(7), { ok: false, code: "machine_name_required" });
  assert.deepEqual(types.checkMachineName("a\u0007b"), { ok: false, code: "machine_name_invalid" });
  assert.deepEqual(types.checkMachineName("a\u202eb"), { ok: false, code: "machine_name_invalid" }, "bidi override is a format character");
  assert.deepEqual(types.checkMachineName("a\u2028b\nc\td"), { ok: true, value: "a b c d" }, "line breaks and tabs collapse to one space");
});

test("this server can be renamed, and the list lives 0600 in the instance data dir", () => {
  reset();
  const list = store.updateMachinesConfig({ localName: "  Unraid  " });
  assert.deepEqual(list, [{ id: "local", kind: "local", name: "Unraid" }]);
  const file = store.getMachinesConfigPath();
  assert.ok(file.startsWith(agentDir), "next to the other Cody-level state");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).localName, "Unraid");
});

const add = (name, destination, worker) => store.updateMachinesConfig({ add: { name, destination, ...(worker === undefined ? {} : { worker }) } });

test("an ssh machine is added with a minted id and keeps it when edited", () => {
  reset();
  add("Proxmox", "proxmox");
  const [proxmox, pi] = ssh(add("Pi", "pi@raspberrypi.local"));
  assert.match(proxmox.id, /^m-[0-9a-f]{6}$/);
  assert.equal(proxmox.destination, "proxmox");
  assert.notEqual(proxmox.id, pi.id);

  const renamed = store.updateMachinesConfig({ change: { id: pi.id, name: "Raspberry" } });
  assert.deepEqual(ssh(renamed).map((machine) => [machine.id, machine.name, machine.destination]), [[proxmox.id, "Proxmox", "proxmox"], [pi.id, "Raspberry", "pi@raspberrypi.local"]]);
});

test("a change from a page loaded before a machine existed cannot drop it", () => {
  reset();
  const [proxmox] = ssh(add("Proxmox", "proxmox", true));
  // Another tab (or a hand edit of the file) adds the unRAID worker; the first page still holds only Proxmox.
  const stalePage = [proxmox];
  add("unRAID worker", "cody-worker-unraid", true);
  const kept = () => ssh(store.listMachineConfigs()).map((machine) => machine.name);

  store.updateMachinesConfig({ change: { id: stalePage[0].id, worker: false } });
  store.updateMachinesConfig({ change: { id: stalePage[0].id, name: "PVE" } });
  assert.deepEqual(kept(), ["PVE", "unRAID worker"]);
  assert.equal(ssh(store.listMachineConfigs())[1].worker, true, "and it stays a worker");

  // The list an old page used to send is refused outright, not applied.
  assert.throws(
    () => store.updateMachinesConfig({ machines: stalePage }),
    (error) => error instanceof store.MachinesConfigError && error.code === "machine_unknown",
  );
  assert.deepEqual(kept(), ["PVE", "unRAID worker"]);
});

test("a machine leaves the list only through remove, and its id is not reused", () => {
  reset();
  const [first] = ssh(add("A", "alpha"));
  add("B", "beta");
  assert.deepEqual(ssh(store.updateMachinesConfig({ remove: first.id })).map((machine) => machine.name), ["B"]);
  // Removing something already gone changes nothing else.
  assert.deepEqual(ssh(store.updateMachinesConfig({ remove: first.id })).map((machine) => machine.name), ["B"]);
  assert.notEqual(ssh(add("A again", "alpha"))[1].id, first.id);
  assert.throws(
    () => store.updateMachinesConfig({ change: { id: first.id, name: "Ghost" } }),
    (error) => error instanceof store.MachinesConfigError && error.code === "machine_unknown",
  );
});

test("leaving a field out leaves it alone", () => {
  reset();
  store.updateMachinesConfig({ localName: "Box" });
  add("A", "alpha");
  const renamed = store.updateMachinesConfig({ localName: "Server" });
  assert.equal(renamed[0].name, "Server");
  assert.equal(ssh(renamed).length, 1, "the ssh list was not mentioned, so it stays");
  const kept = store.updateMachinesConfig({});
  assert.equal(kept[0].name, "Server");
  assert.equal(ssh(kept).length, 1);
});

test("nothing is written unless every field is valid", () => {
  reset();
  add("A", "alpha");
  const [first] = ssh(store.listMachineConfigs());
  const before = readFileSync(store.getMachinesConfigPath(), "utf8");
  const rejected = [
    [{ localName: "ok", add: { name: "B", destination: "-oProxyCommand=x" } }, "machine_destination_invalid"],
    [{ add: { name: "", destination: "beta" } }, "machine_name_required"],
    [{ add: { name: "x".repeat(30), destination: "beta" } }, "machine_name_too_long"],
    [{ add: { name: "B", destination: "" } }, "machine_destination_required"],
    [{ change: { id: first.id, destination: "a b" } }, "machine_destination_invalid"],
    [{ add: { name: "a", destination: "gamma" } }, "machine_duplicate_name"],
    [{ add: { name: "B", destination: "ALPHA" } }, "machine_duplicate_destination"],
    [{ localName: "Dup", add: { name: "dup", destination: "delta" } }, "machine_duplicate_name"],
    [{ remove: first.id, add: { name: "B", destination: "a b" } }, "machine_destination_invalid"],
    [{ add: "alpha" }, "invalid_request"],
    [{ remove: 7 }, "invalid_request"],
    [{ change: { id: first.id, worker: "yes" } }, "invalid_request"],
  ];
  for (const [update, code] of rejected) {
    assert.throws(() => store.updateMachinesConfig(update), (error) => error instanceof store.MachinesConfigError && error.code === code, `${JSON.stringify(update).slice(0, 80)} → ${code}`);
  }
  assert.equal(readFileSync(store.getMachinesConfigPath(), "utf8"), before, "the saved list is untouched");
});

test("eleven ssh machines fit next to this server, the twelfth does not", () => {
  reset();
  for (let i = 0; i < 11; i++) add(`M${i}`, `host${i}`);
  assert.equal(store.listMachineConfigs().length, 12);
  assert.throws(() => add("M11", "host11"), (error) => error.code === "too_many_machines");
});

test("a hand-edited or damaged file never reaches ssh", () => {
  reset();
  const file = store.getMachinesConfigPath();
  writeFileSync(file, "{ not json");
  assert.deepEqual(store.listMachineConfigs().map((machine) => machine.id), ["local"]);

  writeFileSync(file, JSON.stringify({
    version: 1,
    localName: "x".repeat(60),
    machines: [
      { id: "m-aaaaaa", name: "Good", destination: "good-host" },
      { id: "m-bbbbbb", name: "Evil", destination: "-oProxyCommand=touch /tmp/pwned" },
      { id: "m-cccccc", name: "Spaced", destination: "a b" },
      { id: "local", name: "Impostor", destination: "other" },
      { id: "m-aaaaaa", name: "Twin", destination: "twin-host" },
      { id: "../../etc", name: "Path", destination: "path-host" },
      { name: "No id", destination: "no-id-host" },
    ],
  }));
  const list = store.listMachineConfigs();
  assert.equal(list[0].name, "This server", "an invalid saved name falls back to the default");
  assert.deepEqual(ssh(list).map((machine) => machine.destination), ["good-host"]);
});
