/** The turns of the room's seats now running, as the app reports them: when each began, and when the room last heard from each. */

/** A running turn: the app's id of it ("" for one found running), when it began (ISO), and when the room last heard from it (ms): when the app last touched the seat, as its list says, else its start, or for one found running, when the room found it. */
export interface RunningTurn {
  id: string;
  startedAt: string;
  heardAt: number;
}

/** The running turns, a seat's own kept until its end. */
export class RunningTurns {
  private readonly turns = new Map<string, RunningTurn>();

  /** A turn of the seat began; false for the turn already running, which Paseo reports begun again under the same id. */
  started(agentId: string, turn: { id: string; startedAt: string }): boolean {
    if (this.turns.get(agentId)?.id === turn.id) return false;
    this.turns.set(agentId, { id: turn.id, startedAt: turn.startedAt, heardAt: Date.parse(turn.startedAt) });
    return true;
  }

  /** The app last touched the seat at `at` (ms): its running turn is heard from then, unless the room heard from it later. */
  heard(agentId: string, at: number): void {
    const turn = this.turns.get(agentId);
    if (turn && at > turn.heardAt) turn.heardAt = at;
  }

  /** A seat found running when the room did not see its turn begin, as the app lists it: kept until its end, heard from now. */
  found(agentId: string, startedAt: string): void {
    if (!this.turns.has(agentId)) this.turns.set(agentId, { id: "", startedAt, heardAt: Date.now() });
  }

  /** The seat's turn ended, or the seat is gone. */
  ended(agentId: string): void {
    this.turns.delete(agentId);
  }

  /** Whether a turn of the seat is running, as far as the room has heard. */
  has(agentId: string): boolean {
    return this.turns.has(agentId);
  }

  /** The seat's running turn; null when none is, as far as the room has heard. */
  of(agentId: string): RunningTurn | null {
    return this.turns.get(agentId) ?? null;
  }

  /** Every running turn, by seat. */
  all(): IterableIterator<[string, RunningTurn]> {
    return this.turns.entries();
  }
}
