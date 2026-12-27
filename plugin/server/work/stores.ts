import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_FILES } from "../paths";
import { WorkError, WorkStore, type WorkPolicy } from "./store";
import { parseJson } from "../persisted";

/** The room's work stores, one per project. */

const NAMES_LAID = 12;

/** The room's work policy with the project's own policy.json in its work folder `dir` on top, checked. */
export function projectPolicy(dir: string, room: WorkPolicy): WorkPolicy {
  const file = join(dir, "policy.json");
  if (!existsSync(file)) return room;
  let own: Partial<WorkPolicy>;
  try {
    own = parseJson(readFileSync(file, "utf8")) as Partial<WorkPolicy>;
  } catch {
    throw new WorkError("VALIDATION_FAILED", `${file} is not JSON: fix it or remove it`);
  }
  const merged = { ...room, ...own, close: { ...room.close, ...own.close } };
  if (typeof merged.busyTimeoutMs !== "number" || typeof merged.close.minReasonChars !== "number")
    throw new WorkError(
      "VALIDATION_FAILED",
      `${file} sets a key of the wrong kind: busyTimeoutMs and close.minReasonChars are numbers`,
    );
  return merged;
}

/** One open work store per project, made on first use; `changed` hears each change of a project's follow-ups, by its root. */
export class WorkStores {
  private readonly open = new Map<string, WorkStore>();
  private closed = false;

  constructor(
    private readonly policy: WorkPolicy,
    private readonly homeOf: (root: string) => string | null,
    private readonly log: (message: string) => void,
    private readonly seatShown: (seat: string) => { name: string | null; label: string } | null,
    private readonly changed: (root: string) => void,
  ) {}

  /** The work folder of a project, in its home; null where it has none. */
  private dirOf(root: string): string | null {
    const home = this.homeOf(root);
    return home ? join(home, PROJECT_FILES.work) : null;
  }

  /** A project's store and the rules in force there; throws for a project with no home, and once the stores are closed, so work still under way at a stop holds no file open. */
  of(root: string): { store: WorkStore; rules: WorkPolicy } {
    if (this.closed) throw new Error("work: the stores are closed: the room stopped");
    const dir = this.dirOf(root);
    if (!dir) throw new Error(`${root} is no registered project: a work store lies in a project's home`);
    const rules = projectPolicy(dir, this.policy);
    let store = this.open.get(root);
    if (!store) {
      store = new WorkStore(dir, rules);
      store.changed = () => this.changed(root);
      this.open.set(root, store);
      if (store.startedOver) this.log(`work: the store of ${root} was damaged; it was set aside and starts empty`);
      // the follow-ups from before names were kept get those the room can still tell, once, as the layout that keeps them is laid
      if (store.laid.includes(NAMES_LAID)) {
        const named = store.nameSeats(this.seatShown);
        if (named > 0) this.log(`work: ${named} follow-ups of ${root} were given the name of the seat they came from`);
      }
    }
    return { store, rules };
  }

  /** A project's store when it has one already; null when it has none yet. */
  existing(root: string | null): WorkStore | null {
    if (this.closed) return null;
    const dir = root ? this.dirOf(root) : null;
    if (!root || !dir || !existsSync(join(dir, "work.db"))) return null;
    return this.of(root).store;
  }

  /** Expires the closed follow-ups past their keep in the stores of these projects, those that have one; returns how many left. */
  expire(before: Date, roots: readonly string[]): number {
    let gone = 0;
    for (const root of roots)
      try {
        gone += this.existing(root)?.expire(before) ?? 0;
      } catch (error) {
        this.log(`work: expiring the closed follow-ups of ${root} failed: ${(error as Error).message}`);
      }
    return gone;
  }

  /** Closes every store, for good. */
  close(): void {
    this.closed = true;
    for (const store of this.open.values()) store.close();
    this.open.clear();
  }
}
