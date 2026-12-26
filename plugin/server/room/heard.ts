import type { HeardPlace, Host, PastTurn, TurnPlace } from "../host";
import { lastTurnFailed } from "../host";
import { readJson, writeJson } from "../persisted";
import type { RoomContext } from "./context";
import { errorText } from "./context";
import type { Finish, SeatEvent, TurnEnd } from "./turns";

/** What the room heard of each open seat's turns, and at its start the turns that ended while none of it ran, taken as if their end had been heard. */

const EARLIER_KEPT = 8;

/** Where in its history the last turn of each open seat the room heard end is, null for a seat none has ended of, kept in `file` so the next start knows what it missed. */
export class HeardTurns {
  private readonly places = new Map<string, HeardPlace | null>();

  constructor(private readonly file: string) {
    for (const [agentId, kept] of Object.entries(readJson<Record<string, HeardPlace | null>>(file, {})))
      this.places.set(agentId, typeof kept?.seq === "number" ? kept : null);
  }

  /** The seats kept. */
  seats(): string[] {
    return [...this.places.keys()];
  }

  /** Whether the seat is kept, so that a turn of it not taken now is found at the next start. */
  keeps(agentId: string): boolean {
    return this.places.has(agentId);
  }

  /** The last turn of the seat heard to end; null for none. */
  last(agentId: string): HeardPlace | null {
    return this.places.get(agentId) ?? null;
  }

  /** A new seat of the room: every turn of it is still to be heard. */
  opened(agentId: string): void {
    if (this.places.has(agentId)) return;
    this.places.set(agentId, null);
    this.save();
  }

  /** A turn of the seat ended at `place`. */
  ended(agentId: string, place: TurnPlace): void {
    const last = this.places.get(agentId);
    const earlier = last ? [...last.earlier, last.turn].slice(-EARLIER_KEPT) : [];
    this.places.set(agentId, { ...place, earlier });
    this.save();
  }

  /** Whether the end of the turn at `place` was taken already. */
  has(agentId: string, place: TurnPlace): boolean {
    const last = this.places.get(agentId);
    return !!last && last.epoch === place.epoch && place.seq <= last.seq;
  }

  /** The seat is archived or gone. */
  forget(agentId: string): void {
    if (this.places.delete(agentId)) this.save();
  }

  private save(): void {
    writeJson(this.file, Object.fromEntries(this.places));
  }
}

/** What an ended turn and a seat come to rest set going in the room, as when the app reports them; a turn's end says whether it was taken, its place kept with it: false once the room stops. */
interface Ends {
  turnEnded(end: TurnEnd, turn: PastTurn): Promise<boolean>;
  finished(seat: SeatEvent, finish: Finish): Promise<void>;
}

/** The turns each seat kept at the room's start ended while no instance ran, taken once: before the room takes the first event of the seat, or at the pass over the seats no event came of, which also reports one at rest. A seat whose history could not be read stays behind for its next event or the next pass, said once. */
export class CatchUp {
  private readonly behind: Set<string>;
  private readonly reading = new Map<string, Promise<TurnPlace | null>>();
  private readonly said = new Set<string>();
  private stopped = false;

  constructor(
    private readonly room: Pick<RoomContext, "engine" | "finishes" | "owed" | "operations"> & {
      host: Pick<Host, "past">;
    },
    private readonly heard: HeardTurns,
    private readonly ends: Ends,
  ) {
    this.behind = new Set(heard.seats());
  }

  /** What must end before the room takes an event of the seat, of the turn `until` by the app's id where it is one's: where that turn ends in the history, as far as it was read; null when nothing is to be waited for. */
  before(agentId: string, until: string | null): Promise<TurnPlace | null> | null {
    const under = this.reading.get(agentId);
    return under ?? (this.behind.has(agentId) ? this.read(agentId, until, false) : null);
  }

  /** Takes the seats still behind, one after another. */
  async pass(): Promise<void> {
    for (const agentId of [...this.behind]) if (this.behind.has(agentId)) await this.read(agentId, null, true);
  }

  /** The room stops: what is still being read is the next start's to take. */
  stop(): void {
    this.stopped = true;
    this.behind.clear();
  }

  /** One read of a seat at a time: what comes meanwhile waits for it. */
  private read(agentId: string, until: string | null, rests: boolean): Promise<TurnPlace | null> {
    const under = this.reading.get(agentId);
    if (under) return under;
    const read = this.take(agentId, until, rests)
      .catch((error) => {
        if (!this.stopped && !this.said.has(agentId))
          this.tell(`the turns of ${agentId} that ended with no room running could not be read: ${errorText(error)}`);
        this.said.add(agentId);
        return null;
      })
      .finally(() => this.reading.delete(agentId));
    this.reading.set(agentId, read);
    return read;
  }

  /** The seat's ended turns past the last one heard, each taken as heard with a line in the log; an archived seat's are kept on record and nothing more, and with `rests` a seat at rest after them has finished. */
  private async take(agentId: string, until: string | null, rests: boolean): Promise<TurnPlace | null> {
    const { engine, finishes, owed, host } = this.room;
    const record = engine.seat(agentId);
    const past = record ? await host.past(agentId, this.heard.last(agentId), until) : null;
    if (this.stopped) return null;
    this.behind.delete(agentId);
    if (!record || !past?.seat) {
      this.heard.forget(agentId);
      return null;
    }
    if (past.unread)
      this.tell(
        `some of what ${agentId} did with no room running could not be read, so turns of it may be on no record`,
      );
    const { provider, title, cwd } = past.seat;
    const seat = { id: agentId, provider, title, cwd, parentId: engine.parentOf(agentId) ?? null };
    for (const turn of past.turns) {
      owed.turnStarted(agentId);
      const { id: turnId, outcome, text, events, endedAt, latest } = turn;
      const end = { seat, turnId, outcome, text, events, past: { endedAt, latest } };
      if (!(await this.ends.turnEnded(end, turn))) return null;
      this.tell(`turn ${turnId} of ${agentId} ended at ${endedAt} with no room running: taken as heard now`);
    }
    if (!past.open) {
      finishes.drop(agentId);
      this.heard.forget(agentId);
    } else if (rests && past.turns.length > 0 && past.seat.state === "idle")
      await this.ends.finished(
        seat,
        lastTurnFailed(past.seat) ? { kind: "error", error: past.seat.error ?? "" } : { kind: "idle" },
      );
    if (past.open && past.unread && until === null && past.through && past.turns.length === 0)
      this.heard.ended(agentId, past.through);
    return past.through;
  }

  /** A line of the room's log, which wakes no operator. */
  private tell(line: string): void {
    this.room.operations.log(line, false);
  }
}
