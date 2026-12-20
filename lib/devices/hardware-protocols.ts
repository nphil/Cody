/**
 * The one list of hardware protocols. Every place that names them (the flasher type, the operation tools' enum and
 * messages, the device socket's candidate filter, the Devices panel's tables, the artifact-name rules, the MCP bridge's
 * enum) reads it from here. Adding a protocol starts in this file.
 *
 * Pure data, with no imports: `client.ts`, `socket.ts` and the browser bundle can all read it without pulling a flasher in.
 */

/** Every protocol Cody can run, in the order they are offered and listed in messages. */
export const HARDWARE_PROTOCOLS = ["esp", "adb", "fastboot", "gecko", "stm32", "stk500", "dfu", "edl", "mtk", "rockchip", "serial"] as const;
export type HardwareProtocol = (typeof HARDWARE_PROTOCOLS)[number];

/**
 * The chip-maker "download modes": a SoC's boot ROM (and then a loader the user supplies) that exposes the whole
 * disk. They share one workflow (connect, partition table, check, flash and erase, backup set, restore) and one
 * write layer (`edl-write.ts`, `edl-backup.ts`).
 */
export const DOWNLOAD_MODE_PROTOCOLS = ["edl", "mtk", "rockchip"] as const;
export type DownloadModeProtocol = (typeof DOWNLOAD_MODE_PROTOCOLS)[number];

export function isHardwareProtocol(value: unknown): value is HardwareProtocol {
  return typeof value === "string" && (HARDWARE_PROTOCOLS as readonly string[]).includes(value);
}

export function isDownloadMode(value: unknown): value is DownloadModeProtocol {
  return typeof value === "string" && (DOWNLOAD_MODE_PROTOCOLS as readonly string[]).includes(value);
}

/**
 * The protocols a USB interface descriptor can name (the device socket's candidate filter): the three standard ones and the
 * download modes. `serial` is a candidate of the client only and is never sent over the socket.
 */
export const DESCRIPTOR_PROTOCOLS = ["adb", "fastboot", "dfu", ...DOWNLOAD_MODE_PROTOCOLS] as const;
export type DescriptorProtocol = (typeof DESCRIPTOR_PROTOCOLS)[number];

export function isDescriptorProtocol(value: unknown): value is DescriptorProtocol {
  return typeof value === "string" && (DESCRIPTOR_PROTOCOLS as readonly string[]).includes(value);
}

/** Protocols a USB candidate can carry, including the serial class. */
export type CandidateProtocol = DescriptorProtocol | "serial";

/** Protocols whose backups and flashes are addressed by partition name (the job list measures them against the device's table). */
const PARTITION_PROTOCOLS: readonly string[] = ["fastboot", "dfu", ...DOWNLOAD_MODE_PROTOCOLS];

export function isPartitionProtocol(value: string): boolean {
  return PARTITION_PROTOCOLS.includes(value);
}

/** Protocols whose device leaves the bus on purpose and must come back as the SAME unit (matched by USB identity). */
export const SAME_UNIT_PROTOCOLS: readonly HardwareProtocol[] = ["adb", "mtk", "rockchip"];

/** "esp, adb, ..., or serial": the list as a sentence. */
export function protocolSentence(protocols: readonly string[] = HARDWARE_PROTOCOLS): string {
  return `${protocols.slice(0, -1).join(", ")}, or ${protocols[protocols.length - 1]}`;
}

/** What a download mode asks the user to supply, and how its modes are named, for a card that serves all of them. */
export interface DownloadModeSpec {
  /** The vendor's mode as people say it ("Qualcomm EDL"). */
  readonly label: string;
  /** What a device in this mode is called when its USB descriptor carries no product name (the boot ROMs have none). */
  readonly deviceName: string;
  /** The boot-ROM state, and the state with the user's loader running. */
  readonly modeNames: { readonly bootRom: string; readonly loader: string };
  /** What the user's file is called. */
  readonly loaderKind: "programmer" | "download agent package" | "loader";
  /** Extensions the file picker may filter to (lower case, with the dot); the file is still parsed and refused if it is not what it must be. */
  readonly loaderExtensions: readonly string[];
  /** The loader file is needed only while the device is still in its boot ROM. */
  readonly loaderRequired: "boot-rom-only";
  /** A second file some connects need, named by the option that carries its SHA-256. */
  readonly secondFile: null | { readonly kind: "preloader"; readonly option: "preloaderSha256" };
  /** The commands the card starts as `exec` (`dump`, `flash` and `erase` take a target). */
  readonly commands: readonly string[];
  /** The `options` key that names the one guarded partition a flash, erase or restore may touch (none for protocols without guarded partitions). */
  readonly allowGuardedOption: string | null;
  /** The prefix of the files the protocol saves ("rockchip-1a2b3c-set-p12-boot_a.bin"). */
  readonly artifactPrefix: string;
  /** Milliseconds to wait after a device (re-)appears before claiming it (the bridge frees it just after it appears). */
  readonly claimSettleMs: number;
}

export const DOWNLOAD_MODES: Readonly<Record<DownloadModeProtocol, DownloadModeSpec>> = {
  edl: {
    label: "Qualcomm EDL",
    deviceName: "Qualcomm EDL",
    modeNames: { bootRom: "EDL (9008)", loader: "EDL, programmer running" },
    loaderKind: "programmer",
    loaderExtensions: [".mbn", ".elf", ".bin", ".melf"],
    loaderRequired: "boot-rom-only",
    secondFile: null,
    commands: ["connect", "printgpt", "check", "backup", "restore", "erase", "reset", "setbootablestoragedrive"],
    allowGuardedOption: null,
    artifactPrefix: "edl",
    claimSettleMs: 0,
  },
  mtk: {
    label: "MediaTek download",
    deviceName: "MediaTek MT6768",
    modeNames: { bootRom: "MediaTek boot ROM / preloader", loader: "MediaTek, download agent running" },
    loaderKind: "download agent package",
    loaderExtensions: [".bin", ".da"],
    loaderRequired: "boot-rom-only",
    secondFile: { kind: "preloader", option: "preloaderSha256" },
    commands: ["connect", "printgpt", "check", "backup", "restore", "erase", "reset"],
    allowGuardedOption: null,
    artifactPrefix: "mtk",
    claimSettleMs: 500,
  },
  rockchip: {
    label: "Rockchip download",
    deviceName: "Rockchip RK3576",
    modeNames: { bootRom: "Rockchip MaskROM", loader: "Rockchip, loader running" },
    loaderKind: "loader",
    loaderExtensions: [".bin", ".ldr"],
    loaderRequired: "boot-rom-only",
    secondFile: null,
    commands: ["connect", "printgpt", "check", "backup", "restore", "erase", "reset", "reset-maskrom"],
    allowGuardedOption: "allowGuarded",
    artifactPrefix: "rockchip",
    claimSettleMs: 500,
  },
};

/** The `artifactPrefix` values as a regular-expression alternation ("edl|mtk|rockchip"), for the saved-file name rule. */
export const ARTIFACT_PREFIX_PATTERN = DOWNLOAD_MODE_PROTOCOLS.map((protocol) => DOWNLOAD_MODES[protocol].artifactPrefix).join("|");
