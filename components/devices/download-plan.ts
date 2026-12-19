import { partitionLabel } from "@/lib/devices/edl-gpt";
import type { DeviceOperationSnapshot } from "@/lib/devices/operations";
import { isTerminalState } from "./OperationList";
import { DOWNLOAD_SPECS, type DownloadModeSpec, type DownloadProtocol } from "./download-spec";
import { chosenIn, type Picked } from "./selection";

/**
 * What the download-mode card reads out of a device's finished operations, and what pressing its buttons asks for. All pure:
 * the card only draws these answers, so every rule here is pinned without a browser.
 */

export type DownloadRequest =
  | { action: "exec"; command: string; options?: Record<string, string | string[]>; target?: string }
  | { action: "dump"; target: string; options?: Record<string, number> }
  | { action: "flash"; target: string; options?: Record<string, string> };

export interface ListedPartition {
  name: string;
  bytes: number;
  /** Its place in the table: how an unnamed partition is told apart. */
  index?: number;
}

/** The command an operation of this protocol ran, in its canonical spelling, or undefined when it is not one. */
function commandOf(operation: DeviceOperationSnapshot, spec: DownloadModeSpec): string | undefined {
  if (operation.request.protocol !== spec.protocol || operation.request.action !== "exec") return undefined;
  try {
    return spec.parseCommand(operation.request.command);
  } catch {
    return undefined;
  }
}

function lastResult(operations: readonly DeviceOperationSnapshot[], command: string, spec: DownloadModeSpec): Record<string, unknown> | undefined {
  for (let index = operations.length - 1; index >= 0; index--) {
    const operation = operations[index];
    if (commandOf(operation, spec) === command && operation.state === "succeeded" && operation.result?.details) return operation.result.details;
  }
  return undefined;
}

export function listedPartitions(details: Record<string, unknown> | undefined): ListedPartition[] {
  const raw = details?.partitions;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || !("name" in entry) || !("bytes" in entry)) return [];
    if (typeof entry.name !== "string" || typeof entry.bytes !== "number") return [];
    return [{ name: entry.name, bytes: entry.bytes, ...("index" in entry && typeof entry.index === "number" ? { index: entry.index } : {}) }];
  });
}

/** How many partitions the table really has: a read of a very long table lists only its first entries and says the real count beside them. */
export function partitionCount(details: Record<string, unknown> | undefined, listed: number): number {
  const count = details?.partitionCount;
  return typeof count === "number" && count > listed ? count : listed;
}

export interface PartitionTable {
  readonly partitions: readonly ListedPartition[];
  /** The table's real length, which is more than `partitions` when a long table was cut. */
  readonly count: number;
  readonly details: Record<string, unknown>;
}

/**
 * The partition table the person can act on now: the last successful read, unless the device was restarted out of download
 * mode since (a table of a device that left download mode is a table of nothing).
 */
export function readTable(operations: readonly DeviceOperationSnapshot[], protocol: DownloadProtocol): PartitionTable | undefined {
  const spec = DOWNLOAD_SPECS[protocol];
  for (let index = operations.length - 1; index >= 0; index--) {
    const operation = operations[index];
    if (operation.state !== "succeeded") continue;
    const command = commandOf(operation, spec);
    if (command === "reset") return undefined;
    if (command === "printgpt" && operation.result?.details) {
      const partitions = listedPartitions(operation.result.details);
      return { partitions, count: partitionCount(operation.result.details, partitions.length), details: operation.result.details };
    }
  }
  return undefined;
}

export interface CheckOutcome {
  ok: boolean;
  sectors: number;
  bytes: number;
  reason: string;
}

export function lastCheck(operations: readonly DeviceOperationSnapshot[], protocol: DownloadProtocol): CheckOutcome | undefined {
  const check = lastResult(operations, "check", DOWNLOAD_SPECS[protocol])?.check;
  if (typeof check !== "object" || check === null || !("ok" in check) || !("measuredSectors" in check) || !("sectorSize" in check) || !("reasons" in check)) return undefined;
  const { ok, measuredSectors, sectorSize, reasons } = check;
  if (typeof ok !== "boolean" || typeof measuredSectors !== "number" || typeof sectorSize !== "number") return undefined;
  return { ok, sectors: measuredSectors, bytes: measuredSectors * sectorSize, reason: Array.isArray(reasons) ? reasons.filter((item): item is string => typeof item === "string").join(" ") : "" };
}

export interface LastSet {
  id: string;
  partitions: number;
  restorable: boolean;
  reason: string;
}

/** The backup set the last successful `backup` saved, as its result describes it. */
export function lastBackupSet(operations: readonly DeviceOperationSnapshot[], protocol: DownloadProtocol): LastSet | undefined {
  const details = lastResult(operations, "backup", DOWNLOAD_SPECS[protocol]);
  const manifest = details?.manifest;
  if (typeof manifest !== "object" || manifest === null || !("sha256" in manifest) || typeof manifest.sha256 !== "string") return undefined;
  const listed = details?.partitions;
  const reasons = details?.notRestorableBecause;
  return {
    id: manifest.sha256.slice(0, 8),
    partitions: Array.isArray(listed) ? listed.length : 0,
    restorable: details?.restorable === true,
    reason: Array.isArray(reasons) ? reasons.filter((item): item is string => typeof item === "string").join(" ") : "",
  };
}

/** One partition the backup can be limited to, by the name the backup knows it by: an unnamed one is "partition N", as in the backup's own record. */
export interface BackupChoice {
  label: string;
  bytes: number;
  /** The partition's own name, as the table lists it (empty for an unnamed one, which can be backed up but not addressed by name). */
  name: string;
}

export function backupChoices(partitions: readonly ListedPartition[]): BackupChoice[] {
  // Exactly the name the backup accepts for it (control characters replaced, "partition N" for an unnamed one): nothing can be ticked that the backup would then refuse.
  return partitions.flatMap((part) => (part.name || part.index !== undefined ? [{ label: partitionLabel({ name: part.name, index: part.index ?? 0 }), bytes: part.bytes, name: part.name }] : []));
}

export interface BackupPlan {
  /** Everything (no partition list is sent), only some of the partitions, or nothing. */
  readonly kind: "all" | "some" | "none";
  /** The chosen partitions in the order the table lists them. */
  readonly chosen: readonly string[];
  /** Every partition the table lists. */
  readonly total: number;
  /** What to start; absent when nothing is chosen. */
  readonly request?: DownloadRequest;
}

/**
 * What starting the backup asks for. `picked` is null until the person has touched the list, which means every partition;
 * with no table read (`table` empty) it is also a full backup. Only a subset sends `options.partitions`, so choosing
 * everything is exactly the request the card has always made.
 */
export function planBackup(table: readonly string[], picked: Picked | null): BackupPlan {
  const chosen = picked === null ? [...table] : chosenIn(table, picked);
  if (chosen.length === table.length) return { kind: "all", chosen, total: table.length, request: { action: "exec", command: "backup" } };
  if (chosen.length === 0) return { kind: "none", chosen, total: table.length };
  return { kind: "some", chosen, total: table.length, request: { action: "exec", command: "backup", options: { partitions: chosen } } };
}

export interface FlashAdvice {
  /** How the flasher will treat the name: not chosen yet, an ordinary partition, a protected one (boot chain, radio, identity; it writes it and logs a note), or one it never writes. */
  level: "none" | "ordinary" | "protected" | "refused";
  /** How the image compares with the partition, when both are known. */
  fit: "unknown" | "exact" | "tooBig" | "needsPad";
  /** Whether the Write button may be pressed. The flasher checks all of this again; the button only avoids starting what it will refuse. */
  canFlash: boolean;
}

export function adviseFlash(name: string, partitions: readonly { name: string; bytes: number }[], imageBytes: number | undefined, pad: "none" | "zero" | "ff", busy: boolean, protocol: DownloadProtocol = "edl", allowed: readonly string[] = []): FlashAdvice {
  const level = name ? DOWNLOAD_SPECS[protocol].classify(name, allowed).level : "none";
  const part = partitions.find((entry) => entry.name === name);
  const fit = part && imageBytes !== undefined ? (imageBytes > part.bytes ? "tooBig" : imageBytes < part.bytes ? "needsPad" : "exact") : "unknown";
  const canFlash = !busy && name !== "" && imageBytes !== undefined && level !== "refused" && fit !== "tooBig" && !(fit === "needsPad" && pad === "none");
  return { level, fit, canFlash };
}

export type ConnectStage = "idle" | "connecting" | "reading" | "connected";

/**
 * Where the one Connect button is: nothing started, the connect is running, the partition table is being read, or both
 * are done. Connecting is two operations (connect, then printgpt), each its own entry in History; this only reads them.
 */
export function connectStage(operations: readonly DeviceOperationSnapshot[], protocol: DownloadProtocol): ConnectStage {
  const spec = DOWNLOAD_SPECS[protocol];
  const active = (command: string): boolean => operations.some((operation) => commandOf(operation, spec) === command && !isTerminalState(operation.state));
  if (active("connect")) return "connecting";
  if (active("printgpt")) return "reading";
  return readTable(operations, protocol) ? "connected" : "idle";
}

/**
 * What the Connect button does next. It starts `connect`, and when that exact operation has finished well it reads the
 * partition table (a second operation, its own entry in History); a connect that failed or was cancelled ends there.
 */
export function chainStep(chainId: string | null, operations: readonly DeviceOperationSnapshot[]): "none" | "wait" | "read" | "stop" {
  if (chainId === null) return "none";
  const operation = operations.find((candidate) => candidate.id === chainId);
  if (!operation || !isTerminalState(operation.state)) return "wait";
  return operation.state === "succeeded" ? "read" : "stop";
}
