/**
 * "Catch on power-on": a short window in which Cody reacts to a device the instant it appears on USB.
 *
 * Some chips only listen for a handshake for a fraction of a second after power-up (MediaTek's BootROM and
 * Preloader). A person cannot click inside that window and an agent round trip is far too slow, so the person arms
 * the catch on the page for a few minutes; while it is armed, a `navigator.usb` `connect` event for a device that
 * matches the target and that this origin already holds a grant for starts the target's read-only detect at once,
 * from the page, with no network hop.
 *
 * Arming is the person's own page action and authorizes exactly one thing: the target's read-only handshake and
 * detect (the operation is a user-origin `detect`, which never reaches a write). Writes keep needing the device's
 * trust, the declared risk and the countdown. Only MediaTek ships (`CATCH_TARGETS`), but the controller knows
 * nothing about it: another short-window protocol is one more entry.
 *
 * Pure and injectable (event source, clock, timers) so arming, expiry, cancel and the dispatch delay are tested without
 * a browser.
 */

import type { HardwareProtocol } from "./flasher";

export const CATCH_DEFAULT_MS = 3 * 60_000;
export const CATCH_MAX_MS = 10 * 60_000;
/** Events for the same device object closer together than this are one arrival (Chrome can raise `connect` twice). */
const DUPLICATE_EVENT_MS = 250;

export interface CatchTarget {
  /** Stable id, also the protocol id the detect runs under. */
  id: string;
  /** Flasher protocol whose `detect` handles the arrival. */
  protocol: HardwareProtocol;
  /** Picker filters for the first-time grant, and the match rule for an arrival. */
  filters: readonly { vendorId: number; productId: number }[];
  /** Added to the detect request's options; `catch: true` tells the protocol to send its handshake first. */
  options: Readonly<Record<string, unknown>>;
}

/** MediaTek BootROM (0e8d:0003) and Preloader (0e8d:2000). */
export const CATCH_TARGETS: Readonly<Record<string, CatchTarget>> = {
  mtk: {
    id: "mtk",
    protocol: "mtk",
    filters: [{ vendorId: 0x0e8d, productId: 0x0003 }, { vendorId: 0x0e8d, productId: 0x2000 }],
    options: { catch: true },
  },
};

export type CatchTargetId = keyof typeof CATCH_TARGETS & string;

export function catchTarget(id: string): CatchTarget {
  const target = CATCH_TARGETS[id];
  if (!target) throw new Error(`Unknown catch target "${id}".`);
  return target;
}

export function matchesCatchTarget(device: { vendorId: number; productId: number }, target: CatchTarget): boolean {
  return target.filters.some((filter) => filter.vendorId === device.vendorId && filter.productId === device.productId);
}

export interface CatchArrival {
  /** `performance.now()`-style stamp taken as the first thing the event handler did. */
  eventAt: number;
}

export interface CatchRecord {
  targetId: string;
  at: number;
  /** Time from the connect event to the detect being started (not the device round trip). */
  dispatchMs: number;
  /** The caught device's USB ids, for the line under the card. */
  vendorId: number;
  productId: number;
  error?: string;
}

export interface CatchState {
  phase: "idle" | "armed";
  targetId: string | null;
  /** Epoch ms the window closes; null when idle. */
  expiresAt: number | null;
  /** Arrivals caught since the last arm. */
  catches: number;
  last: CatchRecord | null;
  /** Why the last window ended without help from the person, if it did. */
  ended: "expired" | "cancelled" | null;
}

export const IDLE_CATCH_STATE: CatchState = { phase: "idle", targetId: null, expiresAt: null, catches: 0, last: null, ended: null };

export interface UsbConnectSource<D> {
  addEventListener(type: "connect", listener: (event: { device: D }) => void): void;
  removeEventListener(type: "connect", listener: (event: { device: D }) => void): void;
}

export interface CatchDeps<D extends { vendorId: number; productId: number }> {
  usb: UsbConnectSource<D>;
  /** Wall clock for `expiresAt`. */
  now: () => number;
  /** Monotonic clock for `dispatchMs`. */
  tick: () => number;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  /** Starts the target's detect for `device`. Synchronous start, so the delay measured is the page's own. */
  start: (device: D, target: CatchTarget, arrival: CatchArrival) => void;
}

export class CatchController<D extends { vendorId: number; productId: number }> {
  private state: CatchState = IDLE_CATCH_STATE;
  private timer: unknown;
  private target: CatchTarget | null = null;
  private listener: ((event: { device: D }) => void) | null = null;
  private readonly subscribers = new Set<() => void>();
  private lastEvent: { device: D; at: number } | null = null;

  constructor(private readonly deps: CatchDeps<D>) {}

  getState(): CatchState {
    return this.state;
  }

  get armed(): boolean {
    return this.state.phase === "armed";
  }

  subscribe(listener: () => void): () => void {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  }

  /** Opens (or restarts) the window for `targetId`. Must be called from the person's own action. */
  arm(targetId: string, durationMs = CATCH_DEFAULT_MS): CatchState {
    const target = catchTarget(targetId);
    if (!Number.isFinite(durationMs) || durationMs < 1_000 || durationMs > CATCH_MAX_MS) throw new Error(`The catch window must be 1 s to ${CATCH_MAX_MS / 60_000} min.`);
    this.stop();
    this.target = target;
    const listener = (event: { device: D }): void => { this.onConnect(event.device); };
    this.listener = listener;
    this.deps.usb.addEventListener("connect", listener);
    this.timer = this.deps.setTimer(() => this.end("expired"), durationMs);
    this.set({ phase: "armed", targetId, expiresAt: this.deps.now() + durationMs, catches: 0, last: null, ended: null });
    return this.state;
  }

  cancel(): void {
    if (this.armed) this.end("cancelled");
  }

  /** Ends the window silently (page closing). */
  dispose(): void {
    this.stop();
    this.subscribers.clear();
  }

  /**
   * The same path a connect event takes, for a device the person just granted in the chooser while armed:
   * Chrome does not raise `connect` for a device that was already plugged in when it was granted.
   */
  arrived(device: D): boolean {
    return this.onConnect(device);
  }

  private onConnect(device: D): boolean {
    const eventAt = this.deps.tick();
    const target = this.target;
    if (!this.armed || !target || !matchesCatchTarget(device, target)) return false;
    const previous = this.lastEvent;
    const at = this.deps.now();
    if (previous && previous.device === device && at - previous.at < DUPLICATE_EVENT_MS) return false;
    this.lastEvent = { device, at };
    let error: string | undefined;
    try {
      this.deps.start(device, target, { eventAt });
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    const record: CatchRecord = { targetId: target.id, at, dispatchMs: Math.max(0, Math.round(this.deps.tick() - eventAt)), vendorId: device.vendorId, productId: device.productId, ...(error === undefined ? {} : { error }) };
    this.set({ ...this.state, catches: this.state.catches + 1, last: record });
    return true;
  }

  private end(reason: "expired" | "cancelled"): void {
    this.stop();
    this.set({ ...this.state, phase: "idle", targetId: null, expiresAt: null, ended: reason });
  }

  private stop(): void {
    if (this.listener) this.deps.usb.removeEventListener("connect", this.listener);
    this.listener = null;
    this.target = null;
    this.lastEvent = null;
    if (this.timer !== undefined) this.deps.clearTimer(this.timer);
    this.timer = undefined;
  }

  private set(state: CatchState): void {
    this.state = state;
    for (const subscriber of this.subscribers) subscriber();
  }
}
