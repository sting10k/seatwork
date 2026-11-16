import { redact } from "../redact";

/** A Lead's episode: its turns since they were last given, up to its rest or while it goes on, and the mail it got and sent since the one before, or reports from below as they came, cut to size and numbered for the narrator. */

/** A mail as the timeline reads it; `to` the seats it went to. */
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
}

/** An ask a Lead sent up, with the answer it got. */
export interface Ask {
  id: number;
  at: string;
  signal: string;
  subject: string;
  to: string[];
  answer: { id: number; text: string } | null;
}

/** One entry of a turn as the record keeps it. */
export interface RecordEntry {
  ordinal: number;
  kind: string;
  text: string;
}

/** A seat as an episode names it. */
export interface Named {
  seat: string;
  name: string;
  role: string;
}

/** What happened, before it is cut: where the record keeps it, when, who said it to whom; `turn` the turn a step is of or a mail was sent in, `review` on a review, which the room holds as no objection, `asks` on a mail that may ask: it needs a decision, or goes to a seat not under its sender; `report` on the mail the room sent from a turn's last words as its report; `unread` on such a report sent quiet, which tells its recipients nothing until the room delivers it to them, and as progress the next one may replace it first; `known` the seats besides its sender and recipients that know it: what a seat said in a turn, and mail it sent in it, is known to whom the turn's report went; `reportTo` the seats that report went to quiet, which know it once the report reached them. */
export interface RawItem {
  address: string;
  at: string;
  kind: "said" | "owner" | "brief" | "mail";
  from: Named;
  to: Named[];
  text: string;
  turn?: string;
  review?: boolean;
  asks?: boolean;
  report?: boolean;
  unread?: boolean;
  known?: string[];
  reportTo?: string[];
}

/** An item as the narrator is shown it; `truncated` where its text was cut. */
export interface Item extends RawItem {
  truncated: boolean;
}

/** One unit of narration: a Lead's turns since they were last given, up to its rest or while it goes on, with the mail around them, or reports from below to it as they came, before its turn that takes them; `turn` when the first turn began and the last ended, whether the last sent the report that closed its Lead's work, each turn's ref and span, oldest first, and `goesOn` when the Lead has not come to rest and these are its turns so far, null for reports alone; `course` its Lead's course as recorded when its prompt was built, null for none; `closed` when the newest report that closed its Lead's work since that course was set went up before this episode, null for none, so a course stated after it is new work's. */
export interface Episode {
  lead: Named;
  at: string;
  turn: {
    startedAt: string;
    endedAt: string;
    closes: boolean;
    turns: { ref: string; startedAt: string; endedAt: string }[];
    goesOn?: boolean;
  } | null;
  refs: string[];
  items: Item[];
  course: string | null;
  closed: string | null;
  asks: Ask[];
  flushed: boolean;
}

/** A line a reader flagged, shown as what not to write. */
export interface ShownFlag {
  kind: "wrong" | "missing";
  text: string;
  why: string;
}

const MIN_SHARE = 40;
const ASK_SUBJECT = 160;
const ANSWER_CHARS = 200;

const hhmm = (at: string): string => at.slice(11, 16);
const hhmmss = (at: string): string => at.slice(11, 19);

/** How a turn's report tells what the turn said and sent to the seats it went to, `reportedTo`: at once, or, sent `quiet`, once it reached them. */
export const toldBy = (reportedTo: readonly string[], quiet: boolean): Pick<RawItem, "known" | "reportTo"> =>
  reportedTo.length === 0 ? {} : quiet ? { reportTo: [...reportedTo] } : { known: [...reportedTo] };

/** The record's turn entries a narration reads: what a person typed, the brief and what the seat said; reasoning is not kept and mail comes from the mail store; `known` the seats that know what the seat said by the report its turns went up with; `reported` when the room sent this turn's last words as that report, which are that mail's and left out here. */
export function turnItems(
  lead: Named,
  ref: string,
  entries: readonly RecordEntry[],
  at: string,
  known: Pick<RawItem, "known" | "reportTo"> = {},
  reported = false,
): RawItem[] {
  const owner: Named = { seat: "owner", name: "the owner", role: "owner" };
  const last = entries.findLast((entry) => entry.kind === "say");
  return entries.flatMap((entry): RawItem[] => {
    const address = `turn:${ref}#${entry.ordinal}`;
    const step = { address, at, turn: ref, text: entry.text };
    if (entry.kind === "say")
      return entry === last && reported ? [] : [{ ...step, kind: "said", from: lead, to: [], ...known }];
    if (entry.kind === "owner") return [{ ...step, kind: "owner", from: owner, to: [lead] }];
    if (entry.kind === "prompt") return [{ ...step, kind: "brief", from: lead, to: [] }];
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
          text: `${item.text.slice(0, share)} [truncated: ${item.text.length} chars, see ${item.address}]`,
          truncated: true,
        },
  );
}

/** An item's head: a step of a turn by its place in it, a mail by when it was sent; whose, to whom. */
function itemHead(item: Item): string {
  const to = item.to.map((one) => one.name).join(", ");
  const step = `step ${item.address.slice(item.address.lastIndexOf("#") + 1)}`;
  switch (item.kind) {
    case "said":
      return `${step}: ${item.from.name} said`;
    case "owner":
      return `${step}: the owner typed to ${to}`;
    case "brief":
      return `${step}: ${item.from.name}'s brief`;
    case "mail":
      return `${hhmmss(item.at)} mail m${item.address.slice(5, -2)} from ${item.from.name} (${item.from.role}) to ${to || "nobody"}${item.review ? ", a review the room holds as no objection" : ""}${item.report ? ", the turn's last words, sent as its report" : ""}`;
  }
}

/** An ask as the narrator reads it, with its id to name as `asked`. */
function askLine(ask: Ask, named: (seat: string) => Named): string {
  const to = ask.to.map((seat) => named(seat).name).join(", ");
  const answer = ask.answer
    ? `answered by m${ask.answer.id}: "${ask.answer.text.slice(0, ANSWER_CHARS)}"`
    : "unanswered";
  return `- m${ask.id} (${hhmm(ask.at)}) to ${to}: "${ask.subject.slice(0, ASK_SUBJECT)}"; ${answer}`;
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

/** One prompt to the narrator: the episodes, each with its course and the course it must state when none is recorded, then the flags to learn from. */
export function promptOf(
  episodes: readonly Episode[],
  named: (seat: string) => Named,
  options: { flags: readonly ShownFlag[]; bounds?: { linesMost: number; lineChars: number; courseChars: number } },
): string {
  const out: string[] = ["Narrate the episodes below and answer their questions with one call of seatwork_narrate."];
  const bounds = options.bounds;
  if (bounds)
    out.push(
      `At most ${bounds.linesMost} lines an episode, each under ${bounds.lineChars} characters; a course under ${bounds.courseChars}.`,
    );
  let n = 0;
  episodes.forEach((episode, index) => {
    out.push(
      "",
      `## Episode ${index + 1}: ${episode.lead.name} (${episode.lead.role})${episode.flushed ? ": reports from below as they came; the Lead's answer comes with a later episode" : episode.turn?.goesOn ? ": its turns so far; it has not come to rest, and its turns after come with a later episode" : ""}`,
      `Current course: ${episode.course ?? (episode.closed ? "none: its last work closed with its report; state a course only if this episode starts new work" : statesCourse(episode) ? "none recorded yet: state the Lead's course" : "none recorded yet")}`,
    );
    if (episode.asks.length) out.push("Recent asks it sent up:", ...episode.asks.map((ask) => askLine(ask, named)));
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

/** Whether the narrator must state the Lead's course from this episode: none was ever recorded, and the Lead acted in it. */
export const statesCourse = (episode: Episode): boolean =>
  episode.course === null && !episode.flushed && episode.closed === null;

/** The seats an item reached: its sender, its recipients, unless it is a report sent quiet that has not reached them, and the seats a turn's report told of it; `reached` the seats such a report reached. */
const seatsOf = (item: RawItem, reached: readonly string[]): string[] => [
  item.from.seat,
  ...item.to.map((one) => one.seat).filter((seat) => !item.unread || reached.includes(seat)),
  ...(item.known ?? []),
  ...(item.reportTo ?? []).filter((seat) => reached.includes(seat)),
];

/** The quiet report an episode's turn sent up, which tells its recipients nothing until it reaches them: its mail id and recipients; null for none. */
export function unreadOf(episode: Pick<Episode, "items">): { mail: number; to: string[] } | null {
  const report = episode.items.find((item) => item.unread && item.kind === "mail");
  return report ? { mail: Number(report.address.slice(5, -2)), to: report.to.map((one) => one.seat) } : null;
}

/** The seats that know every one of `items`: its sender, its recipients unless it is a report they may not have read, and the seats a turn's report told of it; `reached` the seats the turn's quiet report reached. */
export function knownTo(items: readonly Item[], reached: readonly string[]): string[] {
  let known: string[] | null = null;
  for (const item of items) {
    const seats = seatsOf(item, reached);
    known = known ? known.filter((seat) => seats.includes(seat)) : [...new Set(seats)];
    if (known.length === 0) return [];
  }
  return known ?? [];
}

/** The seats an episode's mail reached or came from, its report among it, sent quiet, only for the seats it reached, `reached`: a Lead's course in it is theirs, whether their mail began the change or the report told it. */
export function toldOf(items: readonly Item[], reached: readonly string[]): string[] {
  return [
    ...new Set(
      items.flatMap((item) =>
        item.kind !== "mail"
          ? []
          : [
              item.from.seat,
              ...item.to.map((one) => one.seat).filter((seat) => !item.unread || reached.includes(seat)),
            ],
      ),
    ),
  ];
}

/** The seats an episode's mail reached, its report among it, sent quiet, only for the seats it reached, `reached`: a Lead's plan in it is theirs only when a mail told it them, not when their own mail asked for the work. */
export function heardOf(items: readonly Item[], reached: readonly string[]): string[] {
  return [
    ...new Set(
      items.flatMap((item) =>
        item.kind !== "mail"
          ? []
          : item.to.map((one) => one.seat).filter((seat) => !item.unread || reached.includes(seat)),
      ),
    ),
  ];
}

/** The addresses an episode rests on, as a line that says it was not narrated names them. */
export const addressesOf = (episodes: readonly Episode[]): string[] =>
  episodes.flatMap((episode) => episode.items.map((item) => item.address));
