import { readEntries, writeJson } from "../persisted";

/** The key of the task a seat works on: the first seat of its rotation chain, steady across its rotations, kept on disk. */

const CHAIN_MOST = 20;

/** A seat's key, the first seat of its rotation chain, and `before`, the seats it replaced. */
interface Held {
  key: string;
  before: string[];
}

/** Whether a value read from the file has the shape of a seat's key. */
const isHeld = (value: unknown): value is Held => {
  const held = value as Partial<Held> | null;
  return (
    typeof held?.key === "string" &&
    held.key !== "" &&
    Array.isArray(held.before) &&
    held.before.every((seat) => typeof seat === "string")
  );
};

/** The task of each seat that took another's place, which task-scoped decisions, rounds and hand-ins are filed under; any other seat's task is its own id; `incomplete` where the file was not read whole, so a seat may stand under its own id for want of its key. */
export class TaskKeys {
  private readonly seats = new Map<string, Held>();
  readonly incomplete: boolean;

  constructor(
    private readonly file: string,
    private readonly log: (message: string) => void = () => {},
  ) {
    let incomplete = false;
    // the read speaks only of what it could not read
    const heard = (line: string) => {
      incomplete = true;
      log(line);
    };
    for (const [seat, { key, before }] of readEntries(file, isHeld, heard)) this.seats.set(seat, { key, before });
    this.incomplete = incomplete;
  }

  /** The seat's task: the first seat of its rotation chain. */
  of(seat: string): string {
    return this.seats.get(seat)?.key ?? seat;
  }

  /** The seat that follows `from` takes its key, and may read the seats before it. */
  succeed(from: string, to: string): void {
    const was = this.seats.get(from) ?? { key: from, before: [] };
    this.seats.set(to, { key: was.key, before: [...was.before, from].slice(-CHAIN_MOST) });
    this.save();
  }

  /** The seats a seat replaced, oldest first. */
  before(seat: string): readonly string[] {
    return this.seats.get(seat)?.before ?? [];
  }

  /** A seat is gone; the key whose rounds go with it, or null while another seat still holds the key. */
  forget(seat: string): string | null {
    const key = this.of(seat);
    if (this.seats.delete(seat)) this.save();
    return [...this.seats.values()].some((other) => other.key === key) ? null : key;
  }

  /** Drops the keys of seats `known` no longer names; returns how many. */
  expire(known: (seat: string) => boolean): number {
    const lost = [...this.seats.keys()].filter((seat) => !known(seat));
    for (const seat of lost) this.seats.delete(seat);
    if (lost.length > 0) this.save();
    return lost.length;
  }

  private save(): void {
    try {
      writeJson(this.file, Object.fromEntries(this.seats));
    } catch (error) {
      this.log(`task keys: not written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
