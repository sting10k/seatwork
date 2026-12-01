/** One round: its Owner, the Owner and name it is taken under, the key its held reports carry, whether its Owner's run still goes on and so takes members, each member's model family once it reported (null before), and when its first held report stops waiting (ms, null before one is held). */
interface Round {
  owner: string;
  slot: string;
  key: string;
  open: boolean;
  members: Map<string, string | null>;
  until: number | null;
}

/** What a member's first report meets: the key of its round, until when it is held (ISO, null where it goes now), how many members are still to report, and once it goes as the last, the model family of each member. */
export interface Held {
  round: string;
  heldUntil: string | null;
  awaited: number;
  families?: string[];
}

/** The Peers an Owner opened under one round name in one run of it: their first reports wait while that run goes on, then for the last of them, or until the first held one's time has passed. Kept in memory only: at the room's start no round is known. */
export class ReviewGate {
  private made = 0;
  private readonly live = new Set<Round>();
  private readonly taking = new Map<string, Round>();
  private readonly roundOf = new Map<string, Round>();

  /** A seat `owner` opens under the round `name`: it joins the round of that name its Owner's run has opened, else starts one. */
  joined(owner: string, name: string, seat: string): void {
    this.lapse();
    const at = `${owner}\n${name}`;
    let round = this.taking.get(at);
    if (!round) {
      this.made += 1;
      round = { owner, slot: at, key: `${name}:${this.made}`, open: true, members: new Map(), until: null };
      this.taking.set(at, round);
      this.live.add(round);
    }
    round.members.set(seat, null);
    this.roundOf.set(seat, round);
  }

  /** Whether the seat is a member still to report. */
  awaits(seat: string): boolean {
    this.lapse();
    return this.roundOf.has(seat);
  }

  /** A member's first report, its model family `family`, is stored now: held while its Owner's run goes on or a member is still to report, for at most `stallMs` from the round's first held report; the last one ends the round; null for a seat in no round. */
  reported(seat: string, family: string, stallMs: number): Held | null {
    this.lapse();
    const round = this.roundOf.get(seat);
    if (!round) return null;
    this.roundOf.delete(seat);
    round.members.set(seat, family);
    const awaited = [...round.members.values()].filter((one) => one === null).length;
    if (!round.open && awaited === 0) {
      this.end(round);
      return { round: round.key, heldUntil: null, awaited, families: [...round.members.values()] as string[] };
    }
    round.until ??= Date.now() + stallMs;
    return { round: round.key, heldUntil: new Date(round.until).toISOString(), awaited };
  }

  /** A member that will not report ends its round: its Owner and key, for what the round holds to be released; null for a seat no live round waits for. */
  gone(seat: string): { owner: string; round: string } | null {
    this.lapse();
    const round = this.roundOf.get(seat);
    if (!round) return null;
    this.end(round);
    return { owner: round.owner, round: round.key };
  }

  /** The Owner's run is over: its rounds take no more members, and those every member has reported to end; returns their keys. */
  runEnded(owner: string): string[] {
    this.lapse();
    const ended: string[] = [];
    for (const round of [...this.live].filter((one) => one.owner === owner && one.open)) {
      round.open = false;
      this.taking.delete(round.slot);
      if ([...round.members.values()].every((one) => one !== null)) {
        this.end(round);
        ended.push(round.key);
      }
    }
    return ended;
  }

  /** The Owner is archived or rotated out: each of its rounds ends; returns their keys. */
  ownerGone(owner: string): string[] {
    const rounds = [...this.live].filter((round) => round.owner === owner);
    for (const round of rounds) this.end(round);
    return rounds.map((round) => round.key);
  }

  /** Ends the rounds whose first held report's time has passed: what they held goes by its own time, and later members are held for nothing. */
  private lapse(): void {
    const now = Date.now();
    for (const round of this.live) if (round.until !== null && round.until <= now) this.end(round);
  }

  /** Forgets a round and its members. */
  private end(round: Round): void {
    this.live.delete(round);
    if (this.taking.get(round.slot) === round) this.taking.delete(round.slot);
    for (const [seat, family] of round.members) if (family === null) this.roundOf.delete(seat);
  }
}
