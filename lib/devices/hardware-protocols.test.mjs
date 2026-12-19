import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const registry = await jiti.import("./hardware-protocols.ts");
const { parseRockchipCommand } = await jiti.import("./rockchip.ts");
const { DEVICE_OPERATION_TOOLS } = await jiti.import("./operation-tools.ts");

test("every download mode is a hardware protocol, and the descriptor and partition rules follow from the one list", () => {
  assert.deepEqual([...registry.DOWNLOAD_MODE_PROTOCOLS].sort(), Object.keys(registry.DOWNLOAD_MODES).sort());
  for (const protocol of registry.DOWNLOAD_MODE_PROTOCOLS) {
    assert.ok(registry.isHardwareProtocol(protocol) && registry.isDownloadMode(protocol) && registry.isDescriptorProtocol(protocol) && registry.isPartitionProtocol(protocol), protocol);
  }
  assert.equal(registry.isDownloadMode("serial"), false);
  assert.equal(registry.isHardwareProtocol("rk3576"), false);
  assert.ok(registry.SAME_UNIT_PROTOCOLS.every((protocol) => registry.isHardwareProtocol(protocol)));
  assert.equal(registry.ARTIFACT_PREFIX_PATTERN, "edl|mtk|rockchip");
});

test("the commands the Rockchip card starts are exactly the ones the flasher accepts", () => {
  for (const command of registry.DOWNLOAD_MODES.rockchip.commands) assert.equal(parseRockchipCommand(command), command);
  assert.equal(registry.DOWNLOAD_MODES.rockchip.allowGuardedOption, "allowGuarded");
});

test("every operation tool that takes a protocol offers exactly the registry's list", () => {
  const withProtocol = DEVICE_OPERATION_TOOLS.filter((tool) => tool.parameters.properties.protocol?.enum);
  assert.ok(withProtocol.length > 0);
  for (const tool of withProtocol) assert.deepEqual(tool.parameters.properties.protocol.enum, [...registry.HARDWARE_PROTOCOLS], tool.name);
  assert.match(registry.protocolSentence(), /mtk, rockchip, or serial$/);
});
