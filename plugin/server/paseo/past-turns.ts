import { lastTurnFailed, type LiveSeat, type PastTurn, type TurnOutcome } from "../host";
import { appErrorOf, eventsOf, roomPrompts, toldAtRest, wordsOf, type TurnEntry } from "./timeline";

/** The turns of a seat that ended unheard, built from the rows its history keeps of them: by the app's turn id on each row, their end by the metrics the app stamps on a turn that completed. */

const FIRST_ROWS = 400;
const LAST_ROWS = 100;

/** A history row as the app pages it: `turnId` the app's id of the turn that wrote it, none on a row of the app's own, `turnMetrics` on the row that ends a completed turn. */
export interface HistoryRow extends TurnEntry {
  turnId?: string;
  turnMetrics?: readonly unknown[];
}

/** What bounds a read of ended turns: the turns `heard` last, the turn the reader was told of (`until`, it and what follows are left out), the turn `active` now, and the seq after which rows were left `unread`; null for none. */
export interface PastBounds {
  epoch: string;
  heard: readonly string[];
  until: string | null;
  active: string | null;
  unread: number | null;
}

const typeOf = (row: HistoryRow): unknown => (row.item as { type?: unknown } | null)?.type;
const seqOf = (row: HistoryRow): number => row.seqStart ?? 0;

/** Whether a turn ran under the id its `rows` bear: it did something, was given words or completed, or background work that ended woke it and it `failed` before it did anything. */
const ran = (rows: readonly HistoryRow[], failed: boolean): boolean =>
  rows.some((row) => {
    const told = toldAtRest(row.item);
    return told === null || !!row.turnMetrics?.length || (told === "card" && failed);
  });

/** The rows less those of an id that bears compactions alone and no completion: Codex tells one it made under its own id of the turn, which is none of Paseo's, whether a turn of Paseo's runs or the seat rests. */
function ofTurns(rows: readonly HistoryRow[]): readonly HistoryRow[] {
  const more = (row: HistoryRow) => typeOf(row) !== "compaction" || !!row.turnMetrics?.length;
  const ids = new Set(rows.filter(more).map((row) => row.turnId));
  return rows.filter((row) => row.turnId === undefined || ids.has(row.turnId));
}

/** The rows of a turn within a heard turn's bounds: its first and its last. */
const within = (rows: readonly HistoryRow[]): readonly HistoryRow[] =>
  rows.length <= FIRST_ROWS + LAST_ROWS ? rows : [...rows.slice(0, FIRST_ROWS), ...rows.slice(-LAST_ROWS)];

/** The turns among the rows `read` that ended, oldest first: one with the app's stamp completed; one without it failed where the app wrote its error after it, or shows it on the seat, else was canceled; the last of a seat the app shows at work with no turn has an end the app has yet to tell, and is left to it; a late row of a turn already heard is none, nor is one whose rows go on where they were left unread, as no one knows how it ended. */
export function pastTurns(read: readonly HistoryRow[], seat: LiveSeat, bounds: PastBounds): PastTurn[] {
  const rows = ofTurns(read);
  const turns = new Map<string, HistoryRow[]>();
  const errors = new Map<string, string>();
  let writing: string | null = null;
  for (const row of rows) {
    if (row.turnId === undefined) {
      const error = appErrorOf(row.item);
      if (writing !== null && error !== null) errors.set(writing, error);
      continue;
    }
    if (row.turnId === bounds.until) break;
    writing = row.turnId;
    if (bounds.heard.includes(row.turnId)) continue;
    const own = turns.get(row.turnId);
    if (own) own.push(row);
    else turns.set(row.turnId, [row]);
  }
  const { unread } = bounds;
  const cut = unread === null ? undefined : rows.findLast((row) => row.turnId !== undefined && seqOf(row) <= unread);
  if (unread !== null && cut?.turnId && seqOf(turns.get(cut.turnId)?.at(-1) ?? cut) <= unread) turns.delete(cut.turnId);
  for (const [id, own] of turns) if (!ran(own, errors.has(id))) turns.delete(id);
  const last = [...turns.keys()].at(-1);
  return [...turns].flatMap(([id, own]): PastTurn[] => {
    if (id === bounds.active) return [];
    const latest = id === last && bounds.active === null && bounds.until === null;
    let outcome: TurnOutcome = { kind: "canceled" };
    if (own.some((row) => row.turnMetrics?.length)) outcome = { kind: "completed" };
    else if (latest && lastTurnFailed(seat)) outcome = { kind: "failed", error: seat.error ?? "" };
    else if (latest && seat.state !== "idle") return [];
    else if (!latest && errors.has(id)) outcome = { kind: "failed", error: errors.get(id)! };
    const startedAt = own[0].timestamp ?? "";
    const next = rows.find((row) => row.turnId !== undefined && row.turnId !== id && seqOf(row) > seqOf(own[0]));
    const end = own.at(-1)!;
    const seq = Math.min(end.seqEnd ?? seqOf(end), next ? seqOf(next) - 1 : Infinity);
    const events = eventsOf(within(own), false);
    const said = own.findLast((row) => typeOf(row) === "assistant_message");
    const prompts = own.flatMap(({ item }) => {
      const { type, clientMessageId, text } = item as { type?: unknown; clientMessageId?: string; text?: string };
      return type === "user_message" ? [{ messageId: clientMessageId ?? null, text: text ?? "" }] : [];
    });
    return [
      {
        id: `${id}@${startedAt}`,
        startedAt,
        endedAt: end.timestamp ?? startedAt,
        outcome,
        text: said ? wordsOf(said.item) : "",
        events,
        prompts: roomPrompts(events, prompts),
        latest,
        place: { epoch: bounds.epoch, seq, turn: id },
      },
    ];
  });
}
