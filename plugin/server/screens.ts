import settings from "../shared/settings.json";
import type { Shown } from "../shared/room";

/** What the app's open screens are told of the room: a mark naming what changed of what each shows, pushed at most once in `markSeconds` per screen, and no work at all while none is open. */

/** Something a screen shows changed: of the project at root `project` alone, or of every project when null. */
export type Changed = (shown: Shown, project?: string | null) => void;

/** An open screen: what it shows, the folder of its workspace (null for none), what changed since its last mark, the timer of its next mark, and how it is told. */
interface Watcher {
  shows: ReadonlySet<Shown>;
  folder: string | null;
  pending: Set<Shown>;
  timer: ReturnType<typeof setTimeout> | null;
  tell(changed: Shown[]): void;
}

const MARK_MS = settings.markSeconds * 1000;

/** The open screens of the app, each held from its subscription to its release; `rootOf` names a folder's project, null for none. */
export class Screens {
  private readonly watchers = new Set<Watcher>();

  constructor(private readonly rootOf: (folder: string) => string | null) {}

  /** Marks what changed for each open screen that shows it, of a project its folder is in where one is named; the first change after a mark starts the wait for the next. */
  readonly changed: Changed = (shown, project = null) => {
    for (const watcher of this.watchers) {
      if (!watcher.shows.has(shown)) continue;
      if (project !== null && (watcher.folder === null || this.rootOf(watcher.folder) !== project)) continue;
      watcher.pending.add(shown);
      watcher.timer ??= setTimeout(() => this.mark(watcher), MARK_MS);
    }
  };

  /** A screen subscribes, at its opening or again after a reconnect: it is told at once that all it shows changed, so it reads it afresh, then of each change until `signal` aborts. */
  watch(
    shows: readonly Shown[],
    folder: string | null,
    push: (changed: Shown[]) => Promise<void>,
    signal: AbortSignal,
  ): void {
    if (signal.aborted) return;
    const watcher: Watcher = {
      shows: new Set(shows),
      folder,
      pending: new Set(),
      timer: null,
      tell: (changed) => void push(changed).catch(() => undefined),
    };
    this.watchers.add(watcher);
    signal.addEventListener("abort", () => this.drop(watcher), { once: true });
    watcher.tell([...watcher.shows]);
  }

  private mark(watcher: Watcher): void {
    watcher.timer = null;
    const changed = [...watcher.pending];
    watcher.pending.clear();
    watcher.tell(changed);
  }

  private drop(watcher: Watcher): void {
    if (watcher.timer) clearTimeout(watcher.timer);
    this.watchers.delete(watcher);
  }
}
