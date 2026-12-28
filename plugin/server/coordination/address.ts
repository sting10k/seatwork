import config from "../../shared/mail.json";
import { inRoom, note, ROLES, routeOpen, shownAs } from "../../shared/workflow";
import type { NextCall } from "../refusal";
import { seatLabel } from "./envelope";
import type { Brief } from "../orchestration/brief";

/** Whom a seat may write to, and which seat a word in `to` names. */

/** A seat the room registered: its parent (its adopter once adopted), role and agent CLI, the title its creator gave it (the app shows its name and task words instead), the folder it works in, the root of the project the room fixed it in when it recorded it (null for none), the mark of the prompt the room gave it and of that prompt without its decisions block (`base`), of the tools it was offered with it (`tools`) and of it without its decisions block and what the model table fills (`page`), each absent where the room kept none, for a role told decisions the marks of the block of them in the prompt last laid for it, at its start or a reload (`laid`), and last given it by a note or its own call (`told`), each absent where none is known, and the block being told it by notes with how many of them were handed over (`telling`, `handed`, absent where none is), the same two marks of the part of its page the model table fills (`table`), whether it was created with its page given on the session's load alone, so that a page laid again takes that one's place (`replacesPageOnLoad`, absent where it was not), its name (absent for a role that takes none), the spec its create labelled it with (absent for none), the paths its create named it writes, from the project root (absent for none), the prompt its creator asked for, which the room lays after its own (absent for none), the brief the room built for it when it took over a rotated seat's work (absent for none), who wrote the prompt it was opened with while no turn of it has ended: the seat that opened it, or the room for a successor's handoff (absent once a turn of it ended, or where no seat opened it), the names of the MCP servers the app saved with it (`saved`) and of those the room gave it at its last opening (`given`), absent where the room does not know what the app saved, and when the app said it archived or no longer has it (absent while open). */
export interface SeatRecord {
  agentId: string;
  parentAgentId: string | null;
  role: string;
  provider: string;
  title: string | null;
  cwd?: string;
  project: string | null;
  prompt?: string;
  base?: string;
  tools?: string;
  page?: string;
  decisions?: { laid?: string; told?: string; telling?: string; handed?: number };
  table?: { laid?: string; told?: string };
  replacesPageOnLoad?: boolean;
  name?: string;
  spec?: string;
  asked?: string;
  brief?: Brief;
  opener?: string;
  mcp?: { saved: string[]; given: string[] };
  archived?: string;
}

/** The room's seats and who stands above whom, as the mail engine keeps them. */
export interface Directory {
  seat(agentId: string): SeatRecord | undefined;
  allSeats(): SeatRecord[];
  parentOf(agentId: string): string | null;
  isAncestor(ancestor: string, agentId: string): boolean;
}

type MailErrorCode =
  | "NOT_A_SEAT"
  | "NO_RECIPIENT"
  | "NO_OWNER"
  | "UNKNOWN_RECIPIENT"
  | "AMBIGUOUS_RECIPIENT"
  | "ROUTE_REFUSED"
  | "RECIPIENT_GONE"
  | "UNKNOWN_MAIL"
  | "NOT_YOUR_MAIL"
  | "SIGNAL_OFF_ROUTE"
  | "STOP_GOES_DOWN"
  | "NOW_GOES_DOWN"
  | "TEAM_ASKS_NOTHING"
  | "MISSING_FILE"
  | "KEY_REUSED"
  | "UNKNOWN_WAKE"
  | "INVALID_ARGUMENT"
  | "ROUNDS_SPENT"
  | "STORE_UNAVAILABLE";

/** The room itself as a mail's sender: no seat, the role no seat holds. */
export const ROOM_SENDER = { agentId: "room", role: "system" } as const;

/** A refusal a seat can act on: what went wrong, what a right call looks like, and the call to make instead. */
export class MailError extends Error {
  readonly retryable: boolean;
  constructor(
    readonly code: MailErrorCode,
    message: string,
    readonly fix?: unknown,
    readonly next?: NextCall,
  ) {
    super(message);
    this.name = "MailError";
    this.retryable = code === "STORE_UNAVAILABLE";
  }
}

const OWNER = new Set<string>(config.owner);
const TEAM = new Set<string>(config.team);
const ROLE_TAG = new RegExp(`^(?:${ROLES.join("|")})(?::\\s*|\\s+(?=\\S+$))`, "i");
const ID_START_MIN = 4;
/** A title without its role tag, lowercased: what two titles are compared by. */
const bare = (title: string | null) =>
  (title ?? "")
    .replace(/^\[[^\]]*\]\s*/, "")
    .trim()
    .toLowerCase();

/** A word naming a seat with a leading `<role>:` tag removed, or the role before an id as a mail's header shows it. */
const plain = (word: string) => word.trim().replace(ROLE_TAG, "");

/** A seat as a word may name it: its id, name and title. */
export interface Nameable {
  agentId: string;
  name?: string;
  title?: string | null;
}

/** The seats of `seats` a word names, by the first way that names any: the whole id, or `key` of a seat; its name or title in any case; the start of its id, four characters at least. */
export function seatsNamed<T extends Nameable>(word: string, seats: readonly T[], key?: (seat: T) => string): T[] {
  const said = word.trim();
  const id = plain(said);
  if (!id) return [];
  const exact = seats.filter((seat) => seat.agentId === id || key?.(seat) === id);
  if (exact.length > 0) return exact;
  const names = new Set([said, id].map((one) => one.toLowerCase()));
  const titles = new Set([said, id].map(bare));
  const called = seats.filter(
    (seat) =>
      (seat.name && names.has(seat.name.toLowerCase())) ||
      (bare(seat.title ?? null) && titles.has(bare(seat.title ?? null))),
  );
  if (called.length > 0) return called;
  return id.length >= ID_START_MIN ? seats.filter((seat) => seat.agentId.startsWith(id.toLowerCase())) : [];
}

/** Whether a word of `to` names the sender's whole team. */
export const namesTeam = (word: string) => TEAM.has(word.trim().toLowerCase());

/** Whether `from` stands above `to` for mail: down its own chain, or the room's own seat over a seat of a role its route reaches, whoever opened that seat. */
export function over(directory: Directory, from: string, to: string): boolean {
  if (directory.isAncestor(from, to)) return true;
  const sender = directory.seat(from)?.role;
  const recipient = directory.seat(to)?.role;
  return inRoom(sender) && recipient !== undefined && routeOpen(sender!, recipient);
}

/** The seats a seat may start a mail to: its Owner, where its route up is open, then every seat it stands above. */
export function reachable(directory: Directory, from: string): SeatRecord[] {
  const owner = directory.parentOf(from);
  const above = owner ? directory.seat(owner) : undefined;
  const role = directory.seat(from)?.role;
  return [
    ...(above && role && routeOpen(role, above.role) ? [above] : []),
    ...directory.allSeats().filter((seat) => over(directory, from, seat.agentId)),
  ];
}

/** What a refusal shows of the seats one may write to: the Owner as `owner` alone, as the seat knows it. */
export function shown(directory: Directory, from: string, seats: readonly SeatRecord[]): string[] {
  const owner = directory.parentOf(from);
  return seats.map((seat) => (seat.agentId === owner ? "owner" : `${seat.agentId} (${seatLabel(seat)})`));
}

/** The seat a word names without the list of open seats: `owner` or a whole id; null for the start of an id or a title. */
export function exactSeat(directory: Directory, from: string, word: string): string | null {
  const name = plain(word);
  if (OWNER.has(name.toLowerCase())) {
    const owner = directory.parentOf(from);
    if (!owner)
      throw new MailError("NO_OWNER", "you have no Owner seat: the Owner reads your final message, no mail is needed");
    return owner;
  }
  return directory.seat(name) ? name : null;
}

/** The seat a word names for this sender, as `seatsNamed` reads it: `owner`, or one it may write to, an open one first; one the app archived is still named, so the mail is refused as gone. */
export function resolve(directory: Directory, from: string, word: string, open: (agentId: string) => boolean): string {
  const exact = exactSeat(directory, from, word);
  if (exact) return exact;
  const near = reachable(directory, from);
  const live = near.filter((seat) => open(seat.agentId));
  const found = seatsNamed(word, live);
  const matches = found.length > 0 ? found : seatsNamed(word, near);
  if (matches.length === 1) return matches[0].agentId;
  const fix = { to: shown(directory, from, matches.length > 1 ? matches : live) };
  if (matches.length > 1)
    throw new MailError("AMBIGUOUS_RECIPIENT", `\`${word}\` names ${matches.length} seats; give more of the id`, fix);
  throw new MailError("UNKNOWN_RECIPIENT", `\`${word}\` names no seat you can write to`, fix);
}

/** Two gates: the workflow's route table, and the tree read over effective parents, above which the room's own seat stands. */
export function mayWrite(
  directory: Directory,
  from: string,
  to: string,
  viaReply = false,
): { ok: true } | { ok: false; reason: string } {
  const sender = directory.seat(from);
  const recipient = directory.seat(to);
  if (!sender) return { ok: false, reason: `sender ${from} is not a room seat` };
  if (!recipient) return { ok: false, reason: `recipient ${to} is not a room seat (not in the registry log)` };
  if (from === to) return { ok: false, reason: "a seat does not mail itself" };
  // a seat of a role above the sender is named by its id alone: the sender knows only its Owner
  const unnamed = shownAs(recipient.role, sender.role) !== "role";
  if (!routeOpen(sender.role, recipient.role)) {
    if (directory.parentOf(from) === to) return { ok: false, reason: note("upClosed", { role: sender.role }) };
    if (unnamed) return { ok: false, reason: `\`${to}\` names no seat you can write to` };
    return { ok: false, reason: `route ${sender.role}>${recipient.role} is off in the room's workflow` };
  }
  if (directory.parentOf(from) === to || directory.parentOf(to) === from) return { ok: true };
  if (over(directory, from, to)) return { ok: true };
  if (viaReply && directory.isAncestor(to, from)) return { ok: true };
  return {
    ok: false,
    reason: `${sender.role} ${from} may write to its parent, to seats it launched, or down its own chain; ${unnamed ? to : `${recipient.role} ${to}`} is none of these${viaReply ? "" : " (to answer a mail from above, pass reply_to: its id)"}`,
  };
}
