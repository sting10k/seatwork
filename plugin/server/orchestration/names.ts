import pool from "../../shared/names.json";

/** Seat names: drawn from the pool in shared/names.json, and the title the app shows for a seat that has one. */

const SHOWN_WORDS = 6;
const SHOWN_CHARS = 120;
const LEADING_TAG = /^\s*\[[^\]]*\]/;

/** A name of the pool that `taken` lacks, at random; once all are taken, a name with the lowest number that frees one, as `Curie 2`. */
export function drawName(taken: ReadonlySet<string>): string {
  for (let round = 1; ; round += 1) {
    const free = pool.names.map((name) => (round === 1 ? name : `${name} ${round}`)).filter((name) => !taken.has(name));
    if (free.length > 0) return free[Math.min(free.length - 1, Math.floor(Math.random() * free.length))];
  }
}

/** The words of a creator's title the app shows after a named seat's name: at most six, without the leading `[role:spec]` tag, on one line; empty for none. */
export function shownWords(title: string | null): string {
  return (title ?? "").replace(LEADING_TAG, "").trim().split(/\s+/).filter(Boolean).slice(0, SHOWN_WORDS).join(" ");
}

/** What the app shows for a named seat: its name, then the shown words of its creator's title. */
export function shownTitle(name: string, title: string | null): string {
  const words = shownWords(title);
  return (words ? `${name} - ${words}` : name).slice(0, SHOWN_CHARS);
}

/** What the room's screens show for a seat: its shown title where it drew a name, else its creator's title; null for a seat the room does not hold or one with no title. */
export const appTitle = (seat: { name?: string; title: string | null } | undefined): string | null =>
  seat?.name ? shownTitle(seat.name, seat.title) : (seat?.title ?? null);

/** Runs draws one after another, so seats created at once never draw the same name. */
export class Draws {
  private last: Promise<unknown> = Promise.resolve();

  /** Runs `draw` once the draws before it have ended, whether they worked or not. */
  run<T>(draw: () => Promise<T>): Promise<T> {
    const next = this.last.then(draw);
    this.last = next.catch(() => undefined);
    return next;
  }
}
