/** The seats an Owner opened under one round name: their first reports reach the Owner together. Kept in memory only: at the room's start no round is known. */
export class ReviewGate {
  private made = 0;
  private readonly waiting = new Map<string, string>();
  private readonly keyOf = new Map<string, string>();
  private readonly roundOf = new Map<string, string>();
  private readonly awaited = new Map<string, Set<string>>();
  private readonly members = new Map<string, string[]>();

  /** A seat `owner` opens under the round `name` joins that round while it still waits for a member, else starts a new one. */
  joined(owner: string, name: string, seat: string): void {
    const key = `${owner}\n${name}`;
    let round = this.waiting.get(key);
    if (!round) {
      this.made += 1;
      round = `${name}:${this.made}`;
      this.waiting.set(key, round);
      this.keyOf.set(round, key);
    }
    this.roundOf.set(seat, round);
    this.awaited.set(round, (this.awaited.get(round) ?? new Set()).add(seat));
    this.members.set(round, [...(this.members.get(round) ?? []), seat]);
  }

  /** A member that will send no report; returns its round when nobody else of it is awaited. */
  gone(seat: string): string | null {
    const left = this.reported(seat);
    return left && left.awaited === 0 ? left.round : null;
  }

  /** A member's first report is in, or it left: its round, how many of it are still to report, and once none is, who was in it. */
  reported(seat: string): { round: string; awaited: number; members?: string[] } | null {
    const round = this.roundOf.get(seat);
    if (!round) return null;
    this.roundOf.delete(seat);
    const rest = this.awaited.get(round);
    rest?.delete(seat);
    if (rest && rest.size > 0) return { round, awaited: rest.size };
    this.awaited.delete(round);
    this.waiting.delete(this.keyOf.get(round)!);
    this.keyOf.delete(round);
    const members = this.members.get(round) ?? [seat];
    this.members.delete(round);
    return { round, awaited: 0, members };
  }
}
