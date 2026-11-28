import { readJson, writeJson } from "../persisted";
import { verdictOf } from "../signals";

/** The rounds of a task: its candidates and the rejections they met. */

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
