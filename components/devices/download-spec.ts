import { parseEdlCommand } from "@/lib/devices/edl";
import { classifyEdlPartition, type PartitionClass } from "@/lib/devices/edl-protect";
import { DOWNLOAD_MODE_PROTOCOLS, type DownloadModeProtocol } from "@/lib/devices/hardware-protocols";
import { parseMtkCommand } from "@/lib/devices/mtk";
import { classifyMtkPartition } from "@/lib/devices/mtk-protect";
import { parseRockchipCommand } from "@/lib/devices/rockchip";
import { ALLOW_GUARDED_OPTION, classifyRockchipPartition, isGuardedName } from "@/lib/devices/rockchip-protect";

/**
 * The download-mode protocols that share ONE card (`DownloadModeCard`): a chip that boots from a loader file you supply and
 * then lets Cody read and write its storage by partition. Everything that differs between them is a row in `DOWNLOAD_SPECS`
 * below, so a new one is a new row (plus its driver in lib/devices), never a new card.
 */
export const DOWNLOAD_PROTOCOLS = DOWNLOAD_MODE_PROTOCOLS;
export type DownloadProtocol = DownloadModeProtocol;

export function isDownloadProtocol(protocol: string): protocol is DownloadProtocol {
  return (DOWNLOAD_PROTOCOLS as readonly string[]).includes(protocol);
}

export interface DownloadModeSpec {
  readonly protocol: DownloadProtocol;
  /**
   * Where the wording lives: `devices.edl.*` has every text; a protocol that words some of them differently names them in
   * `ownText` and has those under `devices.<own>.*`.
   */
  readonly textPrefix: DownloadProtocol;
  readonly ownText: readonly string[];
  /** The command an operation of this protocol ran, in its canonical spelling (throws on one that is not a command). */
  readonly parseCommand: (command: string | undefined) => string;
  /** How the flasher will treat a partition name: written freely, written with a warning, or never written. */
  readonly classify: (name: string, allowed?: readonly string[]) => PartitionClass | { readonly level: "ordinary" };
  /** Guarded partitions: refused unless the request names that exact partition in this option (the card shows a tick for it). Null when the protocol has none. */
  readonly guarded: { readonly option: string; readonly is: (name: string) => boolean } | null;
  /** Whether the device can be restarted into its boot ROM again (offered in the bar's menu; the wording says it is untested). */
  readonly restartToBootRom: boolean;
  /** A second file the connect needs besides the loader (MediaTek's preloader, for its memory settings), sent as this option. */
  readonly secondFile: { readonly option: "preloaderSha256" } | null;
}

const MTK_OWN_TEXT: readonly string[] = [
  "commandsTitle", "untested", "loaderTitle", "loaderNone", "preloaderTitle", "preloaderHint", "preloaderPick", "preloaderNone",
  "connectHint", "reset", "resetHint", "bootAreas", "flashIntro", "classRefused", "classProtected", "eraseHint", "restoreIntro", "restoreLoader",
];

const ROCKCHIP_OWN_TEXT: readonly string[] = [
  "commandsTitle", "untested", "loaderTitle", "loaderNone", "connectHint", "reset", "resetHint", "resetMaskrom", "resetMaskromHint",
  "classRefused", "classProtected", "guardedAllow", "eraseHint", "restoreIntro",
];

export const DOWNLOAD_SPECS: Readonly<Record<DownloadProtocol, DownloadModeSpec>> = {
  edl: {
    protocol: "edl",
    textPrefix: "edl",
    ownText: [],
    parseCommand: parseEdlCommand,
    classify: (name) => classifyEdlPartition(name),
    guarded: null,
    restartToBootRom: false,
    secondFile: null,
  },
  mtk: {
    protocol: "mtk",
    textPrefix: "mtk",
    ownText: MTK_OWN_TEXT,
    parseCommand: parseMtkCommand,
    classify: (name) => classifyMtkPartition(name),
    guarded: null,
    restartToBootRom: false,
    secondFile: { option: "preloaderSha256" },
  },
  rockchip: {
    protocol: "rockchip",
    textPrefix: "rockchip",
    ownText: ROCKCHIP_OWN_TEXT,
    parseCommand: parseRockchipCommand,
    classify: classifyRockchipPartition,
    guarded: { option: ALLOW_GUARDED_OPTION, is: isGuardedName },
    restartToBootRom: true,
    secondFile: null,
  },
};

/** The i18n key of one text of a download mode: its own when it words it differently, the shared one otherwise. */
export function downloadTextKey(spec: DownloadModeSpec, name: string): string {
  return `devices.${spec.ownText.includes(name) ? spec.textPrefix : "edl"}.${name}`;
}
