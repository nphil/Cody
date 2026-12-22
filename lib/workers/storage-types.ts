/**
 * What `/api/machines/storage` answers and Settings › Storage › Machines draws:
 * the disks of the workers that run Cody's builds, and how much of what they
 * hold is left over from finished jobs. Types only, safe for the browser.
 */
export interface WorkerDisk {
  /** The machine's id in Settings › System › Machines. */
  id: string;
  name: string;
  /** Null when the machine did not answer. */
  totalBytes: number | null;
  availableBytes: number | null;
  /** The machine's own small system disk when the jobs live on another one and it is nearly full. */
  systemAvailableBytes: number | null;
  /** Finished jobs' leftovers and build caches nothing used in the last hour. */
  clearableBytes: number;
  /** Jobs running there right now. */
  jobs: number;
  /** A clear is running on it. */
  clearing: boolean;
  /** Why there are no numbers. */
  error?: string;
}

export interface WorkerDisksPayload {
  machines: WorkerDisk[];
  measuredAt: number;
}
