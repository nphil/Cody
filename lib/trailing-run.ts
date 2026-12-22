/**
 * At most one run per key at a time. Whatever is asked for while one is out runs once more after it (the answer
 * on its way may predate the change that asked), so a burst of events costs two reads, never a storm.
 */
export function createTrailingRunner(run: (key: string) => Promise<void>): (key: string) => Promise<void> {
  const slots = new Map<string, { again: boolean; done: Promise<void> }>();
  return (key) => {
    const current = slots.get(key);
    if (current) {
      current.again = true;
      return current.done;
    }
    const slot = { again: false, done: Promise.resolve() };
    slots.set(key, slot);
    slot.done = (async () => {
      try {
        do {
          slot.again = false;
          await run(key);
        } while (slot.again);
      } finally {
        slots.delete(key);
      }
    })();
    return slot.done;
  };
}
