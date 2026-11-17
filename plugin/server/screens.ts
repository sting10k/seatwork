import settings from "../shared/settings.json";
import type { Shown } from "../shared/room";
import type { LiveSeat } from "./host";
import { parseSeat } from "./orchestration/seats";
import { shownStatus } from "./room/status";

/** What the app's open screens are told of the room: a mark naming what changed of what each shows, pushed at most once in `markSeconds` per screen, and no work at all while none is open. */

/** Something a screen shows changed: of the project at root `project` alone, or of every project when null. */
export type Changed = (shown: Shown, project?: string | null) => void;

/** The daemon's own stream of its open agents, background ones too, as the app follows it. */
export interface AgentStream {
  /** Follows the open agents: `listed` with them at the stream's start and again after each reconnect, `updated` with one as it is now, or null once it left the list, `lost` once if the daemon refuses the stream, which then is not followed, never once stopped; the function returned stops it. */
  follow(
    listed: (agents: readonly LiveSeat[]) => void,
    updated: (id: string, agent: LiveSeat | null) => void,
    lost: () => void,
  ): () => void;
}

/** An open screen: what it shows, the folder of its workspace (null for none), what changed since its last mark, the timer of its next mark, and how it is told. */
interface Watcher {
  shows: ReadonlySet<Shown>;
  folder: string | null;
  pending: Set<Shown>;
  timer: ReturnType<typeof setTimeout> | null;
  tell(changed: Shown[]): void;
}

const MARK_MS = settings.markSeconds * 1000;

/** The open screens of the app, each held from its subscription to its release; `rootOf` names a folder's project, null for none; `agents` is followed while a screen shows the room's seats, so a seat's state the app changes with no hook of the room's reaches it, and `seats` keeps each open room seat's state as that screen shows it, so an update that leaves it as it was marks nothing. */
export class Screens {
  private readonly watchers = new Set<Watcher>();
  private readonly seats = new Map<string, string>();
  private unfollow: (() => void) | null = null;

  constructor(
    private readonly rootOf: (folder: string) => string | null,
    private readonly agents: AgentStream,
  ) {}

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
    if (watcher.shows.has("status")) this.follow();
    watcher.tell([...watcher.shows]);
  }

  /** Follows the stream from the first screen that shows the seats; after a reconnect what changed while it was down is unknown, so the screens read afresh, and so they do when the stream is lost, which the next screen that shows the seats follows again. */
  private follow(): void {
    if (this.unfollow) return;
    let started = false;
    this.unfollow = this.agents.follow(
      (agents) => {
        this.seats.clear();
        for (const agent of agents) if (parseSeat(agent.provider)) this.seats.set(agent.id, shownStatus(agent));
        if (started) this.changed("status");
        started = true;
      },
      (id, agent) => {
        const was = this.seats.get(id);
        const now = agent && parseSeat(agent.provider) ? shownStatus(agent) : undefined;
        if (now === undefined) this.seats.delete(id);
        else this.seats.set(id, now);
        if (now !== was) this.changed("status");
      },
      () => {
        this.unfollow = null;
        this.seats.clear();
        this.changed("status");
      },
    );
  }

  private mark(watcher: Watcher): void {
    watcher.timer = null;
    const changed = [...watcher.pending];
    watcher.pending.clear();
    watcher.tell(changed);
  }

  /** A screen left; the stream stops with the last screen that shows the seats. */
  private drop(watcher: Watcher): void {
    if (watcher.timer) clearTimeout(watcher.timer);
    this.watchers.delete(watcher);
    if (!this.unfollow || [...this.watchers].some((one) => one.shows.has("status"))) return;
    this.unfollow();
    this.unfollow = null;
    this.seats.clear();
  }
}
