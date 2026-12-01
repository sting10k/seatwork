import { readJson, writeJson } from "../persisted";
import { verdictOf } from "../signals";

/** The rounds of a task, its candidates and the rejections they met, and the rejections each seat met. */

interface Task {
  rejected: number;
  at: number;
}

/** Whether a value read from the file has the shape of a task's rounds. */
const isTask = (value: unknown): value is Task =>
  typeof (value as Partial<Task> | null)?.rejected === "number" && typeof (value as Partial<Task>).at === "number";

/** Where each task stands since its last ACCEPT, kept on disk, by the task key a seat works under (TaskKeys). */
export class Rounds {
  private readonly tasks = new Map<string, Task>();

  constructor(private readonly file: string) {
    for (const [key, task] of Object.entries(readJson<Record<string, unknown>>(file, {})))
      if (isTask(task)) this.tasks.set(key, task);
  }

  private save(): void {
    writeJson(this.file, Object.fromEntries(this.tasks));
  }

  private stateOf(key: string): Task {
    return this.tasks.get(key) ?? { rejected: 0, at: Date.now() };
  }

  private keep(key: string, task: Task): void {
    this.tasks.set(key, { ...task, at: Date.now() });
    this.save();
  }

  /** A candidate of this task went up: its round opens, or is kept. */
  handedIn(key: string): void {
    this.keep(key, this.stateOf(key));
  }

  /** The Owner's mail on this task: the rejections so far, counting this mail when it returns the work. */
  answered(key: string, opening: string): number {
    const verdict = verdictOf(opening);
    if (verdict === "accepted") {
      if (this.tasks.delete(key)) this.save();
      return 0;
    }
    const task = this.stateOf(key);
    if (verdict === "returned") {
      this.keep(key, { ...task, rejected: task.rejected + 1 });
      return task.rejected + 1;
    }
    return task.rejected;
  }

  /** Whether a task has a round no ACCEPT ended: a candidate handed in or a rejection. */
  open(key: string): boolean {
    return this.tasks.has(key);
  }

  /** The rejections a task has met since its last ACCEPT. */
  rejected(key: string): number {
    return this.tasks.get(key)?.rejected ?? 0;
  }

  /** Drops the task's rounds. */
  forget(key: string): void {
    if (this.tasks.delete(key)) this.save();
  }

  /** Puts the task's rounds back as they stand now, by the call it returns. */
  saved(key: string): () => void {
    const task = this.tasks.get(key);
    return () => {
      if (task) this.tasks.set(key, task);
      else this.tasks.delete(key);
      this.save();
    };
  }

  /** Drops the tasks untouched since `before` but the `activeTasks`, those of open seats: a task nobody finished leaves its rounds behind. */
  expire(before: Date, activeTasks: ReadonlySet<string>): number {
    const stale = [...this.tasks]
      .filter(([key, task]) => task.at < before.getTime() && !activeTasks.has(key))
      .map(([key]) => key);
    for (const key of stale) this.tasks.delete(key);
    if (stale.length > 0) this.save();
    return stale.length;
  }
}

/** A count of times in words: once, twice, then the number. */
export const times = (count: number): string => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`);

export const TASK_ROUNDS = 2;
export const SEAT_ROUNDS = 3;

/** Whether the seat a rejected seat's work goes to next starts a tier up: its task was sent back `TASK_ROUNDS` times since its last ACCEPT, or the seat itself `SEAT_ROUNDS` times. */
export const raisesTier = (task: number, seat: number): boolean => task >= TASK_ROUNDS || seat >= SEAT_ROUNDS;

/** The rejections a seat has met, whatever its task: how many, and when the last came (ms). */
interface Seat {
  rejected: number;
  at: number;
}

/** Whether a value read from the file has the shape of a seat's rejections. */
const isSeat = (value: unknown): value is Seat =>
  typeof (value as Partial<Seat> | null)?.rejected === "number" && typeof (value as Partial<Seat>).at === "number";

/** The rejections each seat has met, kept on disk by its id: an ACCEPT or a hand-in changes nothing, and the count ends with the seat. */
export class SeatRounds {
  private readonly seats = new Map<string, Seat>();

  constructor(private readonly file: string) {
    for (const [id, seat] of Object.entries(readJson<Record<string, unknown>>(file, {})))
      if (isSeat(seat)) this.seats.set(id, seat);
  }

  private save(): void {
    writeJson(this.file, Object.fromEntries(this.seats));
  }

  /** A REJECT goes to the seat: one more, stamped now; returns its count. */
  rejected(id: string): number {
    const rejected = (this.seats.get(id)?.rejected ?? 0) + 1;
    this.seats.set(id, { rejected, at: Date.now() });
    this.save();
    return rejected;
  }

  /** How many rejections the seat has met. */
  count(id: string): number {
    return this.seats.get(id)?.rejected ?? 0;
  }

  /** When the seat's last rejection came (ms); null where it met none. */
  lastAt(id: string): number | null {
    return this.seats.get(id)?.at ?? null;
  }

  /** Drops the seat's count. */
  forget(id: string): void {
    if (this.seats.delete(id)) this.save();
  }

  /** Puts the seat's count and stamp back as they stand now, by the call it returns. */
  saved(id: string): () => void {
    const seat = this.seats.get(id);
    return () => {
      if (seat) this.seats.set(id, seat);
      else this.seats.delete(id);
      this.save();
    };
  }

  /** Drops the seats rejected last before `before` but the `open` ones. */
  expire(before: Date, open: ReadonlySet<string>): number {
    const stale = [...this.seats].filter(([id, seat]) => seat.at < before.getTime() && !open.has(id)).map(([id]) => id);
    for (const id of stale) this.seats.delete(id);
    if (stale.length > 0) this.save();
    return stale.length;
  }
}
