import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { buildDisk, fakeRockchipDevice, rockchipContext, SECTOR, sha256 } from "./rockchip.test-helper.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { rockchipFlasher } = await jiti.import("./rockchip.ts");
const { edlTimeouts } = await jiti.import("./edl-link.ts");
const { rockTimeouts } = await jiti.import("./rockchip-usb.ts");
const { ROCKCHIP_TRANSFER_LADDER } = await jiti.import("./rockchip-session.ts");

Object.assign(rockTimeouts, { command: 300, dataInactivity: 300, writeAck: 400, resyncQuiet: 30, resync: 300, resetStatus: 100 });
Object.assign(edlTimeouts, { cancelGrace: 200 });

const disk = () => buildDisk({ sectors: 65536, partitions: [{ name: "uboot", first: 16384, sectors: 64 }, { name: "userdata", sectors: 4000 }] }).disk;
const dump = async (hardware, target = "boot-area") => {
  const env = rockchipContext(hardware);
  env.context.reacquireTransport = async () => hardware.transport;
  return rockchipFlasher.run({ protocol: "rockchip", action: "dump", target }, env.context);
};
const lbaReads = (hardware) => hardware.reads.filter((read) => read.kind === "lba");

test("the ladder runs from the biggest blocks down, three steps, each smaller than the one before", () => {
  const { profiles } = ROCKCHIP_TRANSFER_LADDER;
  assert.deepEqual(profiles.map((profile) => profile.name), ["fast", "medium", "safe"]);
  assert.deepEqual(profiles.map((profile) => [profile.readSectors, profile.writeSectors]), [[2048, 1024], [512, 256], [128, 64]]);
  for (let index = 1; index < profiles.length; index++) {
    assert.ok(profiles[index].readSectors < profiles[index - 1].readSectors);
    assert.ok(profiles[index].writeSectors < profiles[index - 1].writeSectors);
  }
  assert.ok(profiles.every((profile) => profile.readSectors <= 0xffff && profile.writeSectors <= 0xffff), "a count fits the command's 16 bits");
});

test("a dump starts with the fastest block size and never steps down without a fault", async () => {
  const hardware = fakeRockchipDevice({ disk: disk() });
  const result = await dump(hardware);
  assert.equal(result.sha256, sha256(hardware.disk.subarray(0, 16384 * SECTOR)));
  assert.deepEqual(lbaReads(hardware).map((read) => read.count), Array(8).fill(2048));
  assert.equal(result.details.transfer.profile, "fast");
  assert.deepEqual(result.details.transfer.stepDowns, []);
});

test("after a cut-off read the next block size is smaller, the same range is asked again, and the rest of the dump keeps the smaller size", async () => {
  const hardware = fakeRockchipDevice({ disk: disk(), readFault: { atRead: 2, kind: "stall", afterBytes: 4096 } });
  const result = await dump(hardware);
  assert.equal(result.sha256, sha256(hardware.disk.subarray(0, 16384 * SECTOR)));
  const reads = lbaReads(hardware);
  assert.equal(reads[1].count, 2048);
  assert.equal(reads[2].lba, reads[1].lba, "the same range again");
  assert.ok(reads[2].count < 2048);
  assert.ok(reads.slice(2).every((read) => read.count <= reads[2].count), "it does not climb back up");
  assert.equal(result.details.transfer.stepDowns.length, 1);
  assert.equal(result.details.transfer.profile, "medium");
});
