import table from "../shared/signals.json";
import { traits, unaware } from "../shared/workflow";

/** The words a report or a mail subject opens with, from shared/signals.json. */

interface SignalRow {
  name: string;
  goes?: string;
  to?: string;
  by?: string;
  own?: boolean;
  report?: boolean;
  closesWork?: boolean;
  counted?: boolean;
  verdict?: string;
  stops?: boolean;
  candidate?: boolean;
  asks?: string;
  priority?: string;
  toWorker?: string;
  quiet?: boolean;
  review?: boolean;
  answeredWith?: string;
  timed?: boolean;
  readWhole?: boolean;
}

/** Where a mail goes from its sender: down to a seat under it, up to its Owner, or across. */
export type Direction = "down" | "up" | "across";

const OFFERED: readonly SignalRow[] = table.signals;
const ROOM: readonly SignalRow[] = table.room;
const NOTICES: readonly SignalRow[] = table.notices;
const ALL: readonly SignalRow[] = [...OFFERED, ...ROOM, ...NOTICES];
const named = (pick: (row: SignalRow) => unknown, rows = ALL) => rows.filter(pick).map((row) => row.name);
const row = (word: string) => ALL.find((one) => one.name === word);
const naming = (words: readonly string[]) => new RegExp(`\\b(?:${words.join("|")})\\b`);
const only = (pick: (row: SignalRow) => unknown, rows: readonly SignalRow[]): string => {
  const found = named(pick, rows);
  if (found.length !== 1)
    throw new Error(`seatwork: shared/signals.json gives ${found.length} rows where it needs one`);
  return found[0];
};

/** The words a seat may give as the `signal` of its mail, in the order it is shown them. */
export const SEAT_SIGNALS: readonly string[] = OFFERED.map((row) => row.name);
/** The signals a turn's end reads as a seat's report up, so it sends no other, unless none of the turn's closes the work or asks a decision and the seat comes to rest. */
export const REPORTED: ReadonlySet<string> = new Set(named((row) => row.report, [...OFFERED, ...ROOM]));
export const COUNTED: readonly string[] = [
  ...named((row) => row.counted, [...OFFERED, ...ROOM]),
  ...NOTICES.map((row) => row.name),
];
export const DECIDES: ReadonlySet<string> = new Set(named((row) => row.asks === "decision"));
export const CLOSES_WORK: ReadonlySet<string> = new Set(named((row) => row.closesWork));
export const ACCEPTING: readonly string[] = named((row) => row.verdict === "accepted");
export const RETURNING: readonly string[] = named((row) => row.verdict === "returned");
/** The signals that, asking nothing, change nothing their reader does next. */
export const QUIET: ReadonlySet<string> = new Set(named((row) => row.quiet));
/** The signals of a seat's report up, shown to the seat it is addressed to as far as mail that starts a turn even when sent quiet. */
export const READ_WHOLE: ReadonlySet<string> = new Set(named((row) => row.readWhole));
/** The verdict that takes a seat's work. */
export const ACCEPT: string = only((row) => row.verdict === "accepted", OFFERED);
/** The stop order, a seat's and the room's. */
export const STOP: string = only((row) => row.stops, OFFERED);
/** The report up that says the seat's work is finished. */
export const DONE: string = only((row) => row.closesWork && row.goes === "up", OFFERED);
/** The room's word for a turn that handed in changed work. */
export const CANDIDATE: string = only((row) => row.candidate, ROOM);
/** The room's word for the turn of a seat that reviews. */
export const REVIEW: string = only((row) => row.review, ROOM);
/** The room's notice a wake-up is mailed as. */
export const WAKE: string = only((row) => row.timed, NOTICES);

/** Whether a word goes only to a seat its sender created itself. */
export const ownOnly = (word: string): boolean => row(word)?.own === true;

/** What a signal says of the work it answers: accepted, returned, or nothing. */
export const verdictOf = (word: string | undefined): string | undefined => (word ? row(word)?.verdict : undefined);

/** The tool that answers an ask with this signal, where no mail does; undefined for an ask a mail answers. */
export const answeredWith = (word: string | undefined): string | undefined =>
  word ? row(word)?.answeredWith : undefined;

/** The signals of asks no mail answers. */
export const NOT_BY_MAIL: readonly string[] = named((row) => row.answeredWith);

/** Whether a seat of role `role` meets a row's trait: `aware` for any seat not told nothing of the room. */
const meets = (role: string | undefined, trait: string | undefined): boolean =>
  trait === undefined ||
  (trait === "aware" ? !unaware(role) : (traits(role) as unknown as Record<string, unknown>)[trait] === true);

/** The words a seat of `sender` may give on a mail to a seat of `reader` that goes `direction`, in the order a seat is shown them. */
export function offered(sender: string | undefined, reader: string | undefined, direction: Direction): string[] {
  return OFFERED.filter(
    (row) => (row.goes === undefined || row.goes === direction) && meets(sender, row.by) && meets(reader, row.to),
  ).map((row) => row.name);
}

const BY_PRIORITY = {
  toWorkerBlocking: naming(named((row) => row.toWorker === "blocking", OFFERED)),
  toWorkerAction: naming(named((row) => row.toWorker === "action", OFFERED)),
  blocking: naming(named((row) => row.priority === "blocking", [...OFFERED, ...ROOM, ...NOTICES])),
  action: naming(named((row) => row.priority === "action", [...OFFERED, ...ROOM, ...NOTICES])),
};

/** How urgent a mail is by its subject: an answer to a seat that owns none reaches it at once. */
export function priorityOf(subject: string, needs: string, toWorker: boolean): "blocking" | "action" | "fyi" {
  const s = subject.toUpperCase();
  if (toWorker && BY_PRIORITY.toWorkerBlocking.test(s)) return "blocking";
  if (toWorker && BY_PRIORITY.toWorkerAction.test(s)) return "action";
  if (BY_PRIORITY.blocking.test(s)) return "blocking";
  if (needs === "decision") return "action";
  if (BY_PRIORITY.action.test(s)) return "action";
  return needs === "reply" ? "action" : "fyi";
}
