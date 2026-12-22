/**
 * Orders the answers of one value that several reads can be out for at once (a turn end, a compaction, a model
 * switch, a page wake): an older answer must never overwrite a newer one. Unlike waiting for one read before the
 * next, a read that never answers (the device slept with it out) holds nothing up.
 */
export class ReadOrder {
  private asked = 0;
  private held = 0;

  /** Call before sending a read; pass the ticket to `accept` with the answer. */
  ask(): number {
    return ++this.asked;
  }

  /** Whether the answer to `ticket` is still news. */
  accept(ticket: number): boolean {
    if (ticket <= this.held) return false;
    this.held = ticket;
    return true;
  }

  /** The value was rewritten: every question already asked is about the old one. */
  supersede(): void {
    this.held = ++this.asked;
  }
}
