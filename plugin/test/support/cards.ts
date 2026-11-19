import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROOM_HOME } from "./room";

/** The run cards of the test room, read from its operations store as the Maintainer's measures read them. */

/** A card as the store keeps it, with the seats and counts under it. */
export interface Card {
  id: number;
  lead: string;
  first: string;
  seq: number;
  opened_by: string;
  owner: string;
  closed_by: string | null;
  head: string | null;
  rotations: number;
  seams: string;
  timeline: string;
  person_after_at: string | null;
  writers: number | null;
  base: string | null;
  worktree: number | null;
  seats: { seat: string; role: string; turns: number; rounds: number; rejects: number }[];
  counts: { role: string; key: string; n: number }[];
}

/** Every card a room home holds, the test room's by default, oldest first. */
export function readCards(home = ROOM_HOME): Card[] {
  const db = new DatabaseSync(join(home, "operations", "operations.db"), { readOnly: true });
  try {
    const cards = db
      .prepare(
        `SELECT id, lead, first, seq, opened_by, owner, closed_by, head, rotations, seams, timeline, person_after_at, writers, base, worktree
           FROM run_cards ORDER BY id`,
      )
      .all() as unknown as Omit<Card, "seats" | "counts">[];
    const seats = db.prepare("SELECT seat, role, turns, rounds, rejects FROM run_card_seats WHERE card = ?");
    const counts = db.prepare("SELECT role, key, n FROM run_card_counts WHERE card = ?");
    return cards.map((card) => ({
      ...card,
      seats: seats.all(card.id).map((row) => ({ ...row })) as Card["seats"],
      counts: counts.all(card.id).map((row) => ({ ...row })) as Card["counts"],
    }));
  } finally {
    db.close();
  }
}

/** The cards of a Lead chain, by the first seat of its rotations. */
export const cardsOf = (first: string): Card[] => readCards().filter((card) => card.first === first);
