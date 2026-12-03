import { redact } from "../redact";

/** A Lead's episode: its turns since they were last given, up to its rest or while it goes on, and the mail it got and sent since the one before, or reports from below as they came, cut to size and numbered for the narrator. */

/** A mail as the timeline reads it; `to` the seats it went to; `ownWake` on the room's WAKE of a wake-up its reader set for itself, once, which holds only that reader's own note. */
export interface MailItem {
  id: number;
  at: string;
  sender: string;
  senderRole: string;
  signal: string;
  subject: string;
  body: string;
  needs: string;
  to: string[];
  ownWake?: boolean;
}

/** The kinds of a turn's entries a narration reads: what the seat said, what a person typed, and its brief. */
export const NARRATED_KINDS: readonly string[] = ["say", "owner", "prompt"];

/** One entry of a turn as the record keeps it. */
export interface RecordEntry {
  ordinal: number;
  kind: string;
  text: string;
}

/** A seat as an episode names it; `role` is ROOM_LABEL for the room itself. */
export interface Named {
  seat: string;
  name: string;
  role: string;
}

export const ROOM_LABEL = "room";

/** What happened, before it is cut: where the record keeps it, when, who said it to whom; `turn` the turn a step is of or a mail was sent in; `report` on the mail the room sent from a turn's last words as its report; `unread` on a mail the Lead sent up, its report among them, which tells its recipients nothing until the room delivers it to them, and `loud` on such a mail but a report that went quiet, which they count as told while it is on its way; `unkept` on a step of a turn the record did not keep, whose address opens nothing; `ownWake` on the room's WAKE of a wake-up the Lead set for itself, once, which tells no seat anything. */
export interface RawItem {
  address: string;
  at: string;
  kind: "said" | "owner" | "brief" | "mail";
  from: Named;
  to: Named[];
  text: string;
  turn?: string;
  report?: boolean;
  unread?: boolean;
  loud?: boolean;
  ownWake?: true;
  unkept?: true;
}

/** An item as the narrator is shown it; `truncated` where its text was cut. */
export interface Item extends RawItem {
  truncated: boolean;
}

/** One unit of narration: a Lead's turns since they were last given, up to its rest or while it goes on, with the mail around them, or reports from below to it as they came, before its turn that takes them; `turn` when the first turn began and the last ended, each turn's ref and span, oldest first, and `goesOn` when the Lead has not come to rest and these are its turns so far, null for reports alone. */
export interface Episode {
  lead: Named;
  at: string;
  turn: {
    startedAt: string;
    endedAt: string;
    turns: { ref: string; startedAt: string; endedAt: string }[];
    goesOn?: boolean;
  } | null;
  refs: string[];
  items: Item[];
  flushed: boolean;
}

/** A line a reader flagged, shown as what not to write. */
export interface ShownFlag {
  kind: "wrong" | "missing";
  text: string;
  why: string;
}

const MIN_SHARE = 40;

const hhmmss = (at: string): string => at.slice(11, 19);

/** The record's turn entries a narration reads: what a person typed, the brief and what the seat said; reasoning is not kept and mail comes from the mail store, and what the seat said is known to it alone; `reported` when the room sent this turn's last words as that report, which are that mail's and left out here; `unkept` when the record did not keep the turn; `opener` who wrote the brief to the Lead, null where the turn does not say. */
export function turnItems(
  lead: Named,
  ref: string,
  entries: readonly RecordEntry[],
  at: string,
  reported = false,
  unkept = false,
  opener: Named | null = null,
): RawItem[] {
  const owner: Named = { seat: "owner", name: "the owner", role: "owner" };
  const last = entries.findLast((entry) => entry.kind === "say");
  return entries.flatMap((entry): RawItem[] => {
    const address = `turn:${ref}#${entry.ordinal}`;
    const step = { address, at, turn: ref, text: entry.text, ...(unkept ? { unkept: true as const } : {}) };
    if (entry.kind === "say") return entry === last && reported ? [] : [{ ...step, kind: "said", from: lead, to: [] }];
    if (entry.kind === "owner") return [{ ...step, kind: "owner", from: owner, to: [lead] }];
    if (entry.kind === "prompt")
      return [
        opener ? { ...step, kind: "brief", from: opener, to: [lead] } : { ...step, kind: "brief", from: lead, to: [] },
      ];
    return [];
  });
}

/** A mail as an item: subject and body, secrets hidden; `turn` the turn it was sent in, `report` set when it carries that turn's last words. */
export function mailItem(mail: MailItem, named: (seat: string) => Named, turn?: string, report = false): RawItem {
  return {
    address: `mail:${mail.id}#0`,
    at: mail.at,
    kind: "mail",
    from: named(mail.sender),
    to: mail.to.map(named),
    text: redact(`${mail.subject}\n\n${mail.body}`.normalize("NFC").trim()),
    ...(turn ? { turn } : {}),
    ...(report ? { report: true } : {}),
    ...(mail.ownWake ? { ownWake: true } : {}),
  };
}

/** The share each item may take so all fit `budget`: items under it keep their length, the rest are cut to it. */
function shareOf(lengths: readonly number[], budget: number): number {
  const sorted = [...lengths].sort((a, b) => a - b);
  let left = budget;
  for (let i = 0; i < sorted.length; i += 1) {
    const even = Math.floor(left / (sorted.length - i));
    if (sorted[i] > even) return Math.max(MIN_SHARE, even);
    left -= sorted[i];
  }
  return Infinity;
}

/** The words that end an item cut short: its whole length and where the rest is, where it is kept. */
export const cutMark = (item: Pick<RawItem, "text" | "address" | "unkept">): string =>
  item.unkept
    ? ` [truncated: ${item.text.length} chars]`
    : ` [truncated: ${item.text.length} chars, see ${item.address}]`;

/** Items within `budget` characters: each over its share is cut straight at its length and says so, with where the rest is. */
export function fitItems(raw: readonly RawItem[], budget: number): Item[] {
  const share = shareOf(
    raw.map((item) => item.text.length),
    budget,
  );
  return raw.map((item) =>
    item.text.length <= share
      ? { ...item, truncated: false }
      : {
          ...item,
          text: `${item.text.slice(0, share)}${cutMark(item)}`,
          truncated: true,
        },
  );
}

/** An item's head: a step of a turn by its place in it, a mail by when it was sent; whose, to whom; a brief whose writer is not known names none, and the room's is its handoff. */
function itemHead(item: Item): string {
  const to = item.to.map((one) => one.name).join(", ");
  const step = `step ${item.address.slice(item.address.lastIndexOf("#") + 1)}`;
  switch (item.kind) {
    case "said":
      return `${step}: ${item.from.name} said`;
    case "owner":
      return `${step}: the owner typed to ${to}`;
    case "brief":
      if (!to) return `${step}: the brief ${item.from.name} was started on`;
      return `${step}: ${item.from.name}'s ${item.from.role === ROOM_LABEL ? "handoff" : "brief"} to ${to}`;
    case "mail":
      return `${hhmmss(item.at)} mail m${item.address.slice(5, -2)} from ${item.from.name} (${item.from.role}) to ${to || "nobody"}${item.report ? ", the turn's last words, sent as its report" : ""}`;
  }
}

/** The numbers items are shown under across one prompt: the first item of the first episode is 1. */
export function numbering(episodes: readonly Episode[]): { episode: number; item: Item }[] {
  return episodes.flatMap((episode, index) => episode.items.map((item) => ({ episode: index, item })));
}

/** The head of a turn's steps, of the mail sent in it, or of the mail its Lead got after it began, in an episode's items: what orders them; `ref` the turn's, `same` when the steps of that turn come just before. */
function partHead(episode: Episode, part: string, ref: string | undefined, same: boolean): string {
  const turns = episode.turn!.turns;
  const index = turns.findIndex((one) => one.ref === ref);
  const turn = turns[index];
  const span = `from ${hhmmss(turn.startedAt)} to ${hhmmss(turn.endedAt)}`;
  const lead = episode.lead.name;
  const nth = turns.length > 1 ? `turn ${index + 1} of ${turns.length}` : null;
  if (part === "turn")
    return `${nth ? `T${nth.slice(1)} of ${lead}` : `The turn of ${lead}`}, ${span}, step by step in the order taken:`;
  if (part === "sent")
    return `Mail ${lead} sent in ${same ? "that turn" : nth ? `${nth}, ${span}` : `its turn ${span}`}, by time; the record does not show at which step each went out:`;
  return `Mail to ${lead} that came after that turn began, by time; one that came before it ended came at a step the record does not show:`;
}

export const MORE_LINES = "much to tell takes more lines, each resting on its own items, not a longer one";

/** One prompt to the narrator: the episodes, then the flags to learn from. */
export function promptOf(
  episodes: readonly Episode[],
  options: { flags: readonly ShownFlag[]; bounds?: { linesMost: number; lineChars: number } },
): string {
  const out: string[] = ["Narrate the episodes below and answer their questions with one call of seatwork_narrate."];
  const bounds = options.bounds;
  if (bounds)
    out.push(
      `At most ${bounds.linesMost} lines an episode, each at most ${bounds.lineChars} characters: ${MORE_LINES}.`,
    );
  let n = 0;
  episodes.forEach((episode, index) => {
    out.push(
      "",
      `## Episode ${index + 1}: ${episode.lead.name} (${episode.lead.role})${episode.flushed ? ": reports from below as they came; the Lead's answer comes with a later episode" : episode.turn?.goesOn ? ": its turns so far; it has not come to rest, and its turns after come with a later episode" : ""}`,
    );
    out.push("Items:");
    let part = "got";
    let shown: string | undefined;
    for (const item of episode.items) {
      const now = item.kind !== "mail" ? "turn" : item.turn ? "sent" : "got";
      const ref = now === "got" ? shown : item.turn;
      if ((now !== part || ref !== shown) && episode.turn && ref !== undefined)
        out.push(partHead(episode, now, ref, part === "turn" && ref === shown));
      part = now;
      shown = ref;
      n += 1;
      out.push(`[${n}] ${itemHead(item)}: ${item.text}`);
    }
  });
  if (options.flags.length) {
    out.push("", "## Lines a reader found wrong or missing: do not narrate like this");
    for (const flag of options.flags) out.push(`- ${flag.kind}: ${flag.text}; why: ${flag.why}`);
  }
  return out.join("\n");
}

/** The seats an item reached: its sender, and its recipients unless it is a mail up that has not reached them; `reached` the seats each such mail reached or, sent loud, is on its way to, by its address. */
const seatsOf = (item: RawItem, reached: Reached): string[] => [
  item.from.seat,
  ...item.to.map((one) => one.seat).filter((seat) => !item.unread || reached.get(item.address)?.includes(seat)),
];

/** The seats each mail up of an episode reached or, sent loud, is on its way to, by its address; a mail not in it reached none. */
export type Reached = ReadonlyMap<string, readonly string[]>;

/** The mails an episode's Lead sent up, which tell their recipients nothing until they reach them: each one's mail id, address and recipients, and whether it went loud. */
export function upsOf(
  episode: Pick<Episode, "items">,
): { mail: number; address: string; to: string[]; loud: boolean }[] {
  return episode.items
    .filter((item) => item.unread && item.kind === "mail")
    .map((item) => ({
      mail: Number(item.address.slice(5, -2)),
      address: item.address,
      to: item.to.map((one) => one.seat),
      loud: item.loud === true,
    }));
}

/** The seats that know every one of `items`: its sender, and its recipients unless it is a mail up they may not have read; `reached` the seats each of the episode's mails up reached or, sent loud, is on its way to. A seat's own WAKE tells no seat anything, so it narrows none, and a line on it alone tells the seats above a note none of them has. */
export function knownTo(items: readonly Item[], reached: Reached): string[] {
  let known: string[] | null = null;
  for (const item of items.filter((one) => !one.ownWake)) {
    const seats = seatsOf(item, reached);
    known = known ? known.filter((seat) => seats.includes(seat)) : [...new Set(seats)];
    if (known.length === 0) return [];
  }
  return known ?? [];
}

/** The addresses an episode rests on that open what they name, as a line that says it was not narrated names them. */
export const addressesOf = (episodes: readonly Episode[]): string[] =>
  episodes.flatMap((episode) => episode.items.filter((item) => !item.unkept).map((item) => item.address));
