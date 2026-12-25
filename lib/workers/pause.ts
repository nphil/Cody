/**
 * A machine on call can stand still (its owner plays a game on it). While it
 * does, no time limit and no silence limit may run out: a frozen machine is not
 * a slow one.
 */
export interface Pause {
  /** The machine stands still right now. */
  paused(): boolean;
  /** Called whenever that may have changed; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

/** `setTimeout` that stands still while `pause` says so. Returns the cancel. Without a `pause` it is a plain timeout. */
export function pausableTimeout(ms: number, run: () => void, pause?: Pause): () => void {
  if (!pause) {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  }
  let remaining = ms;
  let startedAt = 0;
  let timer: NodeJS.Timeout | undefined;
  let off = () => {};
  const done = () => {
    clearTimeout(timer);
    timer = undefined;
    off();
  };
  const sync = () => {
    if (pause.paused()) {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      remaining = Math.max(0, remaining - (Date.now() - startedAt));
    } else if (timer === undefined) {
      startedAt = Date.now();
      timer = setTimeout(() => {
        done();
        run();
      }, remaining);
    }
  };
  off = pause.subscribe(sync);
  sync();
  return done;
}
