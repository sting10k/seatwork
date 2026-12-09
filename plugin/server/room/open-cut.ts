import { createHash } from "node:crypto";
import limits from "../../shared/open.json";
import { errorText, fromRoom, type RoomContext } from "./context";
import { openSeat, type Opened } from "./open";

/** A seatwork_open call its caller's agent CLI gave up on, Paseo aborting the call's signal, while the room's create went on: the same seat's call of the same words gets the seat that create made instead of a second one, and a caller no such call reached is told of the seat once by the room's mail. */

const KEEP_MS = limits.cutKeepMinutes * 60_000;

const AGAIN =
  "It is the seat your earlier call of the same words opened, which was cut off before its answer reached you; no second seat was made.";

/** A cut-off call's open: its caller, the open under way or done, when its create ended (null while it runs), whether a repeat took its seat or the caller's seat closed, and the room's notice of it (null until mailed). */
export interface Cut {
  caller: string;
  opening: Promise<Opened>;
  endedAt: number | null;
  spent: boolean;
  notice: number | null;
}

/** The cut-off opens the room keeps, by caller and words: at most `cutMost`, the oldest let go first, each until `cutKeepMinutes` after its create ended. */
export class CutOpens {
  private readonly cuts = new Map<string, Cut>();

  /** The key of a call of `caller` with `args`, every word as given, a word left out the same as null. */
  static keyOf(caller: string, args: Record<string, unknown>): string {
    const words = Object.entries(args)
      .filter(([, value]) => value !== null && value !== undefined)
      .sort(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0));
    return createHash("sha256")
      .update(JSON.stringify([caller, words]))
      .digest("hex");
  }

  /** Keeps a call of `key` by `caller` cut off while `opening` goes on, in place of one kept before under that key. */
  cut(key: string, caller: string, opening: Promise<Opened>, now: number): Cut {
    this.prune(now);
    const cut: Cut = { caller, opening, endedAt: null, spent: false, notice: null };
    this.cuts.delete(key);
    this.cuts.set(key, cut);
    for (const oldest of this.cuts.keys()) {
      if (this.cuts.size <= limits.cutMost) break;
      this.cuts.delete(oldest);
    }
    return cut;
  }

  /** The cut-off open a call of `key` joins, taken so that no other call joins it and its caller is told of it no more; null for none. */
  take(key: string, now: number): Cut | null {
    this.prune(now);
    const cut = this.cuts.get(key);
    if (!cut) return null;
    this.cuts.delete(key);
    cut.spent = true;
    return cut;
  }

  /** The create of `cut` ended: kept for a repeat while `cutKeepMinutes` run where it made a seat, else let go. */
  ended(cut: Cut, made: boolean, now: number): void {
    cut.endedAt = now;
    if (made) return;
    for (const [key, one] of this.cuts) if (one === cut) this.cuts.delete(key);
  }

  /** Lets go every cut-off open of `caller`, whose seat closed: none is joined or told after. */
  closed(caller: string): void {
    for (const [key, cut] of this.cuts) {
      if (cut.caller !== caller) continue;
      cut.spent = true;
      this.cuts.delete(key);
    }
  }

  private prune(now: number): void {
    for (const [key, cut] of this.cuts) if (cut.endedAt !== null && now - cut.endedAt > KEEP_MS) this.cuts.delete(key);
  }
}

/** A seat opened, and whether an earlier cut-off call's create made it. */
type Answered = Opened & { again: boolean };

/** Opens a seat under `me` for a seatwork_open call whose `signal` Paseo aborts once the caller's agent CLI gives up on it: a call cut off before its answer is kept while its create goes on; the same seat's next call of the same words gets the seat that create made, or opens anew where it made none or that seat is archived; a cut-off call whose seat no repeat took has its caller told of it by the room's mail. */
export async function openOnce(
  room: RoomContext,
  me: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  const key = CutOpens.keyOf(me, args);
  const earlier = room.cutOpens.take(key, Date.now());
  const opening = earlier
    ? joined(room, me, args, earlier)
    : openSeat(room, me, args).then((made): Answered => ({ ...made, again: false }));
  const held: { cut?: Cut } = {};
  const onCut = () => {
    held.cut = room.cutOpens.cut(key, me, opening, Date.now());
    room.log(
      `open: the seatwork_open call of ${me} for "${String(args.title ?? "")}" was cut off before its answer; its create goes on, and the same call again gets its seat`,
    );
  };
  if (signal.aborted) onCut();
  else signal.addEventListener("abort", onCut, { once: true });
  let made: Answered;
  try {
    made = await opening;
  } catch (error) {
    if (held.cut) room.cutOpens.ended(held.cut, false, Date.now());
    throw error;
  } finally {
    signal.removeEventListener("abort", onCut);
  }
  if (held.cut) {
    room.cutOpens.ended(held.cut, true, Date.now());
    if (!held.cut.spent) await told(room, me, held.cut, made);
  }
  return made.again ? `${made.line} ${AGAIN}` : made.line;
}

/** The seat an earlier cut-off call of the same words opened, given to this call: opened anew where that create made none or its seat is archived since. */
async function joined(room: RoomContext, me: string, args: Record<string, unknown>, earlier: Cut): Promise<Answered> {
  const made = await earlier.opening.catch(() => null);
  if (!made || room.engine.seat(made.id)?.archived) return { ...(await openSeat(room, me, args)), again: false };
  if (earlier.notice !== null) room.engine.withdraw(me, earlier.notice, "the same call again was given its seat");
  room.log(`open: the seatwork_open call of ${me} again was given ${made.id}, the seat its cut-off call opened`);
  return { ...made, again: true };
}

/** The caller of a cut-off call is told of the seat it opened, by the room's mail for now that starts no turn: inside its running turn, else with its next turn's mail; the mail is known to `cut` as it is stored, before it is handed to anyone, so a repeat that comes while it goes can take it back. */
async function told(room: RoomContext, me: string, cut: Cut, made: Opened): Promise<void> {
  try {
    await room.engine.post(
      {
        from: fromRoom,
        to: me,
        priority: "fyi",
        signal: "OPENED",
        subject: "OPENED: the seat your cut-off seatwork_open call opened",
        body: `${made.line} The seatwork_open call that opened it was cut off before this answer reached you.`,
        needs: "nothing",
        quiet: true,
        now: true,
        about: made.id,
      },
      (mail) => void (cut.notice = mail.id),
    );
  } catch (error) {
    room.log(
      `open: ${me} was not told of ${made.id}, which its cut-off seatwork_open call opened: ${errorText(error)}`,
    );
  }
}
