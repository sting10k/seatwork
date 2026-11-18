import table from "../../shared/timeline.json";
import { numbering, statesCourse, type Ask, type Episode, type Item } from "./episodes";

/** The narrator's answer as its tool takes it: held to what its prompt showed, each way it falls short said back to the narrator, so it fixes its call in the same turn. */

/** What a Lead did with an objection: took it, set it aside, or left it open. */
export type Outcome = "taken" | "set aside" | "open";

/** A line that holds: its episode, the addresses it rests on; `reasonVerified` true for a quote found in its sources, null where it quoted none. */
export interface CheckedLine {
  episode: number;
  text: string;
  sources: string[];
  numbers: number[];
  reasonVerified: true | null;
  truncated: boolean;
}

/** A course the narrator stated for a Lead in one episode, with the quote its items hold and the ask it named among those shown; null for none. */
export interface CheckedCourse {
  episode: number;
  now: string;
  quote: string | null;
  asked: Ask | null;
}

/** A mail of an episode the narrator named as an ask for permission or a decision. */
export interface CheckedAsk {
  episode: number;
  item: Item;
}

/** A seat's objection in a mail of an episode, in the narrator's words, and what its Lead did with it. */
export interface CheckedObjection {
  episode: number;
  item: Item;
  what: string;
  outcome: Outcome;
}

/** An answer that holds, with what the room left out of it and why, a clause each. */
export interface Checked {
  lines: CheckedLine[];
  courses: CheckedCourse[];
  asks: CheckedAsk[];
  objections: CheckedObjection[];
  left: string[];
}

/** The limits an answer is held to. */
export interface AnswerLimits {
  linesMost: number;
  lineChars: number;
  quoteChars: number;
  courseChars: number;
}

const OUTCOMES: readonly Outcome[] = ["taken", "set aside", "open"];
const ORDER = new RegExp(`(?<![\\p{L}])(?:${table.orderWords.join("|")})(?![\\p{L}])`, "iu");
const PROBLEMS_MOST = 20;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const whole = (value: unknown): value is number => Number.isInteger(value);
const said = (value: unknown): string => (typeof value === "string" ? value.normalize("NFC").trim() : "");

/** Text as compared for a quote: one space for any run, one case. */
const norm = (text: string): string => text.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

/** A quote given, trimmed; null for none or an empty one; undefined for one that is not a string. */
function quoteOf(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return undefined;
  return value.normalize("NFC").trim() || null;
}

/** A mail id as the narrator names one (`m412`, `412` or 412); null for anything else. */
function mailId(value: unknown): string | null {
  const id = String(value ?? "")
    .trim()
    .replace(/^m/i, "");
  return /^\d+$/.test(id) ? id : null;
}

/** An outcome as the narrator may spell it: any case, a dash or underscore for the space. */
const outcomeOf = (value: unknown): Outcome | undefined =>
  OUTCOMES.find(
    (one) =>
      one ===
      String(value ?? "")
        .trim()
        .toLowerCase()
        .replace(/[_-]/g, " "),
  );

/** Whether a name stands as a whole word of its own in a text, in any case: "Turing" is met in "turing's split", not in "Turingmachine". */
function names(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** Holds a call of the narrator's tool to what its prompt showed, and takes it whole or not at all but for what the room's own facts rule out, which it leaves out and names: a line needs items of one episode it was shown, may name only its Lead, the seats of the items it cites and those their words name, quotes only words they hold and stays within its bounds, and one that orders a step against a mail sent in its turn is marked; a course, ask or objection rests on its episode, a course's reason quotes what its Lead said or mailed in it, a changed course names the words of the course shown that it drops, an ask on a mail that may ask, an objection on another seat's mail that is no review the room holds as no objection, and a Lead with no course recorded is given one; an ask on a mail that asks nothing, an objection on such a review and a course's asked that none of its episode's asks is are left out, the course kept. `seats` names every seat of the project by name. Returns what to fix when anything falls short, the first PROBLEMS_MOST of it. */
export function checkAnswer(
  answer: Record<string, unknown>,
  episodes: readonly Episode[],
  context: { seats: ReadonlyMap<string, readonly string[]>; limits: AnswerLimits },
): { checked: Checked } | { problems: string[] } {
  const { limits } = context;
  const problems: string[] = [];
  // what the room's own facts rule out, and the narrator could only leave out, the room leaves out itself
  const left: string[] = [];
  const numbered = numbering(episodes);
  const at = (n: number) => numbered[n - 1];
  /** The first seat a text names that is none of `allowed` and that the words of none of `cited` name. */
  const stranger = (text: string, allowed: ReadonlySet<string>, cited: readonly Item[]): string | undefined =>
    [...context.seats].find(
      ([name, seats]) =>
        names(text, name) && !seats.some((seat) => allowed.has(seat)) && !cited.some((item) => names(item.text, name)),
    )?.[0];
  /** The entries of a list the answer gives; `optional` lists may be left out. */
  const listOf = (key: string, optional: boolean): unknown[] => {
    const value = answer[key];
    if (Array.isArray(value)) return value;
    if (!(optional && value === undefined))
      problems.push(`\`${key}\` is an array${optional ? ", empty for none" : ""}`);
    return [];
  };
  /** The index of the episode an entry names; null, said, for none of them. */
  const episodeOf = (value: unknown, label: string): number | null => {
    if (whole(value) && value >= 1 && value <= episodes.length) return value - 1;
    problems.push(`${label}: \`episode\` is the number of one of the ${episodes.length} episodes`);
    return null;
  };
  /** The mail `m<id>` among an episode's items, or null. */
  const mailIn = (episode: number, id: string): Item | null =>
    episodes[episode].items.find((item) => item.kind === "mail" && item.address === `mail:${id}#0`) ?? null;

  const lines: CheckedLine[] = [];
  const perEpisode = new Map<number, number>();
  listOf("lines", false).forEach((raw, index) => {
    const label = `lines[${index}]`;
    if (!isObject(raw)) return problems.push(`${label} is an object with \`text\` and \`sources\``);
    const text = said(raw.text);
    if (!text) return problems.push(`${label}: \`text\` is empty`);
    if (text.length > limits.lineChars)
      problems.push(`${label} is ${text.length} characters; at most ${limits.lineChars}: say it shorter`);
    if (!Array.isArray(raw.sources) || raw.sources.length === 0 || !raw.sources.every(whole))
      return problems.push(`${label}: \`sources\` lists the numbers of the items it rests on, as [3, 4]`);
    const numbers = [...new Set(raw.sources as number[])];
    const unshown = numbers.filter((n) => !at(n));
    if (unshown.length)
      return problems.push(
        `${label} cites ${unshown.map((n) => `[${n}]`).join(", ")}, which this prompt does not show; its items are [1] to [${numbered.length}]`,
      );
    const episode = at(numbers[0]).episode;
    if (numbers.some((n) => at(n).episode !== episode))
      return problems.push(`${label} cites items of more than one episode; a line rests on the items of one`);
    const items = numbers.map((n) => at(n).item);
    const allowed = new Set([
      episodes[episode].lead.seat,
      ...items.flatMap((item) => [item.from.seat, ...item.to.map((one) => one.seat)]),
    ]);
    const named = stranger(text, allowed, items);
    if (named)
      problems.push(
        `${label} names ${named}, who is in none of the items it cites: cite the item ${named} is in, or leave ${named} out`,
      );
    const quote = quoteOf(raw.reason_quote);
    if (quote === undefined) problems.push(`${label}: \`reason_quote\` is a string, empty for none`);
    else if (quote !== null && quote.length > limits.quoteChars)
      problems.push(`${label}: its reason_quote is ${quote.length} characters; at most ${limits.quoteChars}`);
    else if (quote !== null && !norm(items.map((item) => item.text).join("\n")).includes(norm(quote)))
      problems.push(
        `${label}: its reason_quote is not in the items it cites word for word: copy the words as a seat wrote them, or leave it empty`,
      );
    const count = (perEpisode.get(episode) ?? 0) + 1;
    perEpisode.set(episode, count);
    if (count === limits.linesMost + 1)
      problems.push(`episode ${episode + 1} has more than ${limits.linesMost} lines: keep the ones that matter most`);
    lines.push({
      episode,
      text: unordered(text, items) ? `${text} (order not verified)` : text,
      sources: items.map((item) => item.address),
      numbers,
      reasonVerified: quote ? true : null,
      truncated: items.some((item) => item.truncated),
    });
  });

  const given = new Map<number, { raw: Record<string, unknown>; label: string }>();
  listOf("courses", false).forEach((raw, index) => {
    const label = `courses[${index}]`;
    if (!isObject(raw) || typeof raw.same !== "boolean")
      return problems.push(`${label} has \`episode\` and \`same\` (true or false)`);
    const episode = episodeOf(raw.episode, label);
    if (episode === null) return;
    if (given.has(episode)) return problems.push(`${label}: episode ${episode + 1} has a course already`);
    given.set(episode, { raw, label });
  });
  const courses: CheckedCourse[] = [];
  const stated = new Map<string, string>();
  const closed = new Map<string, string>();
  episodes.forEach((episode, index) => {
    const entry = given.get(index);
    const lead = episode.lead;
    // a course stated before a report closed its Lead's work is not one new work after it changes
    if (episode.closed && closed.get(lead.seat) !== episode.closed) {
      closed.set(lead.seat, episode.closed);
      stated.delete(lead.seat);
    }
    if (!entry || entry.raw.same) {
      // a same holds only where a course is recorded, or an earlier episode of this answer stated one
      if (statesCourse(episode) && !stated.has(lead.seat))
        problems.push(
          `episode ${index + 1}: no course is recorded for ${lead.name}, so same is no answer: give same false and the course its items show in \`now\``,
        );
      return;
    }
    const { raw, label } = entry;
    const now = said(raw.now);
    if (!now) return problems.push(`${label}: same is false, so \`now\` is the course in one line`);
    if (now.length > limits.courseChars)
      problems.push(`${label}: \`now\` is ${now.length} characters; at most ${limits.courseChars}`);
    // a change names what of the course it leaves, so a step taken on the way is no change
    const before = [episode.course, stated.get(lead.seat)].filter((one): one is string => !!one);
    const dropped = quoteOf(raw.dropped);
    if (before.length && dropped === undefined) problems.push(`${label}: \`dropped\` is a string`);
    else if (before.length && dropped === null)
      problems.push(
        `${label}: same is false, so \`dropped\` is the words of the course episode ${index + 1} shows that ${lead.name} dropped or replaced, copied from it; a part done, a review round, a send-back or a retry drops nothing, so give same true`,
      );
    else if (dropped && !before.some((course) => norm(course).includes(norm(dropped))))
      problems.push(
        `${label}: its dropped is not in the course episode ${index + 1} shows word for word: copy the words ${lead.name} dropped, or give same true`,
      );
    stated.set(lead.seat, now);
    const quote = quoteOf(raw.reason_quote);
    if (quote === undefined) problems.push(`${label}: \`reason_quote\` is a string, empty for none`);
    else if (quote !== null && quote.length > limits.quoteChars)
      problems.push(`${label}: its reason_quote is ${quote.length} characters; at most ${limits.quoteChars}`);
    else if (
      quote !== null &&
      !norm(
        episode.items
          .filter((item) => item.kind === "said" || (item.kind === "mail" && item.from.seat === lead.seat))
          .map((item) => item.text)
          .join("\n"),
      ).includes(norm(quote))
    )
      problems.push(
        `${label}: its reason_quote is not in ${lead.name}'s own items of episode ${index + 1} word for word: copy the Lead's words, or leave it empty`,
      );
    const claim = said(raw.asked);
    const id = claim ? mailId(claim) : null;
    const asked = id ? (episode.asks.find((ask) => String(ask.id) === id) ?? null) : null;
    if (claim && !asked) {
      const shown = episode.asks.map((ask) => `m${ask.id}`).join(", ");
      left.push(
        `${label}: asked ${claim} is none of the recent asks episode ${index + 1} lists (${shown || "it lists none"})`,
      );
    }
    courses.push({ episode: index, now, quote: quote ?? null, asked });
  });

  const asks: CheckedAsk[] = [];
  listOf("asks", true).forEach((raw, index) => {
    const label = `asks[${index}]`;
    const id = isObject(raw) ? mailId(raw.mail) : null;
    if (!isObject(raw) || !id) return problems.push(`${label} has \`episode\` and \`mail\`, a mail id as m412`);
    const episode = episodeOf(raw.episode, label);
    if (episode === null) return;
    const item = mailIn(episode, id);
    if (!item) return problems.push(`${label}: m${id} is no mail of episode ${episode + 1}`);
    if (!item.asks) return left.push(`${label}: m${id} goes down from its sender and asks no decision`);
    if (!asks.some((ask) => ask.item === item)) asks.push({ episode, item });
  });

  const objections: CheckedObjection[] = [];
  listOf("objections", true).forEach((raw, index) => {
    const label = `objections[${index}]`;
    const id = isObject(raw) ? mailId(raw.mail) : null;
    const outcome = isObject(raw) ? outcomeOf(raw.outcome) : undefined;
    if (!isObject(raw) || !id || typeof raw.what !== "string" || !outcome)
      return problems.push(
        `${label} has \`episode\`, \`mail\` (a mail id as m412), \`what\` (one sentence) and \`outcome\` (taken, set aside or open)`,
      );
    const episode = episodeOf(raw.episode, label);
    if (episode === null) return;
    const item = mailIn(episode, id);
    if (!item) return problems.push(`${label}: m${id} is no mail of episode ${episode + 1}`);
    const lead = episodes[episode].lead;
    if (item.from.seat === lead.seat)
      return problems.push(`${label}: m${id} is the Lead's own mail; an objection comes from another seat`);
    if (item.review) return left.push(`${label}: m${id} is a review the room holds as no objection`);
    const what = said(raw.what);
    if (!what) return problems.push(`${label}: \`what\` is empty`);
    if (what.length > limits.lineChars)
      problems.push(`${label}: \`what\` is ${what.length} characters; at most ${limits.lineChars}`);
    const named = stranger(what, new Set([lead.seat, item.from.seat, ...item.to.map((one) => one.seat)]), [item]);
    if (named) problems.push(`${label} names ${named}, who is not in m${id}: leave ${named} out`);
    // a Lead takes or sets aside only what it answered: something it said or sent after the objection
    const items = episodes[episode].items;
    const answered = items
      .slice(items.indexOf(item) + 1)
      .some((one) => one.from.seat === lead.seat && (one.kind === "said" || one.kind === "mail"));
    if (outcome !== "open" && !answered)
      problems.push(`${label}: ${lead.name} says nothing after m${id} in this episode, so its outcome is open`);
    if (!objections.some((objection) => objection.item === item)) objections.push({ episode, item, what, outcome });
  });

  if (problems.length > PROBLEMS_MOST)
    return { problems: [...problems.slice(0, PROBLEMS_MOST), `${problems.length - PROBLEMS_MOST} more like these`] };
  if (problems.length) return { problems };
  return { checked: { lines, courses, asks, objections, left } };
}

/** Whether a line tells one act after another where the record keeps no order: it rests on a step of a turn and on a mail sent in that turn other than its report, which comes after every step. A word match, so the line is marked, not refused. */
function unordered(text: string, items: readonly Item[]): boolean {
  if (!ORDER.test(text)) return false;
  const sentIn = new Set(
    items.flatMap((item) => (item.kind === "mail" && item.turn && !item.report ? [item.turn] : [])),
  );
  return items.some((item) => item.kind !== "mail" && item.turn !== undefined && sentIn.has(item.turn));
}
