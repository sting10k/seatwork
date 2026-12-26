import operations from "../shared/operations.json";

/** The time a liveness wait has run while the room's process ran: a gap in the wall clock, as when the computer sleeps, or a clock set back past the last wake, starts each wait again there; the room's minute keeps it asked. */
export class Awake {
  private seen = Date.now();
  private back = this.seen;

  /** How long (ms) a wait begun at `at` (ms) has run, counted from the last wake where that came after it. */
  waited(at: number): number {
    const now = Date.now();
    if (now - this.seen >= operations.vitals.suspendMs || now < this.back) this.back = now;
    this.seen = now;
    return now - Math.max(at, this.back);
  }
}
