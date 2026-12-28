import { existsSync } from "node:fs";
import { capabilitiesOf, hookNoteChars, readsNowWhen, STEERED_WHEN } from "../../shared/harness";
import { cliOf, parseSeat } from "../orchestration/seats";
import mailConfig from "../../shared/mail.json";
import { isAbsolute, join } from "node:path";
import { note, owns, shownAs, traits, unaware } from "../../shared/workflow";
import { exactSeat, MailError, namesTeam, over, reachable, resolve, shown } from "../coordination/address";
import { refusal, type NextCall } from "../refusal";
import type { Mail, MailEngine, NewMail, Needs, SeatRecord } from "../coordination/engine";
import { digest, seatLabel, subjectOf } from "../coordination/envelope";
import { inbox } from "../coordination/reader";
import { STEERED } from "../coordination/store";
import { noteText, repeats, wakeMail } from "../coordination/wakeup";
import { StoreError } from "../sqlite";
import type { LiveSeat } from "../host";
import {
  CLOSES_WORK,
  DECIDES,
  offered,
  ownOnly,
  priorityOf,
  QUIET,
  REPORTED,
  SEAT_SIGNALS,
  STOP,
  verdictOf,
  WAKE,
  type Direction,
} from "../signals";
import { errorText, fromRoom, taskOf, type RoomContext } from "./context";
import { tierAbove, tierUpNote } from "./launch";
import { turnReaderOf } from "./turns";
import { SEAT_ROUNDS, TASK_ROUNDS, times } from "../orchestration/rounds";

/** The room's two mail tools: what a seat sends is checked, routed and posted; its inbox is read. */

const MOST_THREAD_CHARS = 255;
const WAKEUPS_SHOWN = 50;

const INBOX: NextCall = { tool: "seatwork_inbox", args: { view: "all" } };
const WAKES: NextCall = { tool: "seatwork_mail", args: { action: "wakes" } };

/** A mail tool's refusal as JSON a seat can act on. */
export function refused(room: RoomContext, seat: string | null, error: unknown): Error {
  const mail =
    error instanceof MailError
      ? error
      : error instanceof StoreError
        ? new MailError("STORE_UNAVAILABLE", error.message)
        : null;
  if (!mail) return error as Error;
  if (seat) room.engine.noteRefusal(seat, mail.code);
  return new Error(refusal(mail));
}

/** The words of a tool argument given as a string or a list, at most `namedMost` of them. */
function words(name: string, value: unknown): string[] {
  const list = Array.isArray(value) ? value.map(String) : typeof value === "string" && value.trim() ? [value] : [];
  if (list.length > mailConfig.namedMost)
    throw new MailError(
      "INVALID_ARGUMENT",
      `\`${name}\` names ${list.length} entries; ${mailConfig.namedMost} at most`,
    );
  return list;
}

/** The id of the mail an answer names, 0 for none; `#12` and `12` name the same one. */
const replyOf = (args: Record<string, unknown>): number =>
  Number(
    String(args.reply_to ?? "")
      .trim()
      .replace(/^#/, ""),
  ) || 0;

/** The app's list of open seats, fetched on first use: the list itself, a test of one seat against it, and the seats a refusal names. */
interface OpenSeats {
  live(): Promise<Map<string, LiveSeat>>;
  open(): Promise<(agentId: string) => boolean>;
  whom(): Promise<{ to: string[] }>;
}

/** The open seats for one mail from `from`, listed at most once; an app that lists none, or fails, leaves every seat open. */
function openSeats(room: RoomContext, from: string): OpenSeats {
  const eng = room.engine;
  let listed: Promise<Map<string, LiveSeat>> | undefined;
  const live = () => (listed ??= room.host.live().catch(() => new Map<string, LiveSeat>()));
  const open = async () => {
    const seats = await live();
    return (agentId: string) => seats.size === 0 || seats.has(agentId);
  };
  const whom = async () => {
    const isOpen = await open();
    return {
      to: shown(
        eng,
        from,
        reachable(eng, from).filter((seat) => isOpen(seat.agentId)),
      ),
    };
  };
  return { live, open, whom };
}

/** The seats a list of words names, each once; an exact id or `owner` needs no list of open seats. */
async function resolved(room: RoomContext, from: string, list: string[], seats: OpenSeats): Promise<string[]> {
  const found: string[] = [];
  for (const word of list)
    found.push(exactSeat(room.engine, from, word) ?? resolve(room.engine, from, word, await seats.open()));
  return [...new Set(found)];
}

/** Who a mail goes to, and the thread it joins: the sender of the mail answered, the team, or the seats named. */
async function addressed(
  room: RoomContext,
  from: string,
  args: Record<string, unknown>,
  seats: OpenSeats,
): Promise<{ to: string[]; viaReply: boolean; team: boolean; thread: string | undefined }> {
  const eng = room.engine;
  const replyTo = replyOf(args);
  let thread = typeof args.thread === "string" && args.thread.trim() ? args.thread.trim() : undefined;
  if (thread && thread.length > MOST_THREAD_CHARS)
    throw new MailError("INVALID_ARGUMENT", `\`thread\` is ${thread.length} characters; ${MOST_THREAD_CHARS} at most`);
  if (replyTo) {
    const ref = eng.lookupMail(replyTo, from);
    if (!ref)
      throw new MailError(
        "UNKNOWN_MAIL",
        `no mail #${replyTo} is known; copy the id from the mail you answer`,
        undefined,
        INBOX,
      );
    if (!ref.to.includes(from))
      throw new MailError(
        "NOT_YOUR_MAIL",
        `mail #${replyTo} was not addressed to you; you can only answer your own mail`,
        undefined,
        INBOX,
      );
    if (ref.from === "room")
      throw new MailError("NOT_YOUR_MAIL", `#${replyTo} is a notice from the room; nobody waits for an answer`);
    thread ??= ref.thread;
    // a mail that reads from `owner` is answered to the Owner the seat has now where its writer, replaced, takes no answer
    const owner = eng.ownerOf(from);
    const moved = owner && eng.label(ref.from, from) === "owner" && !eng.canWrite(from, ref.from, true).ok;
    const to = moved ? owner : ref.from;
    const given = words("to", args.to);
    if (given.length === 0) return { to: [to], viaReply: true, team: false, thread };
    // a `to` beside it names the seat of the replied mail's chain: its successor takes it
    const [seat] = await resolved(room, from, given, seats);
    if (given.length === 1 && (seat === to || room.taskKeys.before(seat).includes(to)))
      return { to: [seat], viaReply: true, team: false, thread };
    const owed = eng.owedHandIns(from, seat).map((id) => `#${id}`);
    const name = (id: string) => (eng.label(id, from) === "owner" ? "your Owner" : eng.label(id, from));
    throw new MailError(
      "INVALID_ARGUMENT",
      `\`reply_to\` #${replyTo} is a mail of ${name(to)}, not of ${name(seat)}: ${owed.length ? `the hand-ins ${name(seat)} owes you are ${owed.join(", ")}: give \`reply_to\` one of them` : `leave \`to\` out to answer it`}, or leave \`reply_to\` out to write to ${name(seat)}. Nothing was sent`,
    );
  }
  const named = words("to", args.to);
  // a sender with no seat under it needs no list of open seats to know that none is open
  const below = async () => {
    const under = reachable(eng, from).filter((seat) => eng.isAncestor(from, seat.agentId));
    if (under.length === 0) return under;
    const open = await seats.open();
    return under.filter((seat) => open(seat.agentId));
  };
  if (named.some(namesTeam)) {
    const to = (await below()).filter((seat) => eng.canWrite(from, seat.agentId).ok).map((seat) => seat.agentId);
    if (to.length === 0)
      throw new MailError("NO_RECIPIENT", "no open seat under you takes your mail", await seats.whom());
    return { to, viaReply: false, team: true, thread };
  }
  if (named.length === 0) {
    // a seat with no seat under it has one place to write to
    const owner = eng.parentOf(from);
    if ((await below()).length > 0 || !owner)
      throw new MailError("NO_RECIPIENT", "give `to`, or `reply_to` to answer a mail", await seats.whom());
    return { to: [owner], viaReply: false, team: false, thread };
  }
  return { to: await resolved(room, from, named, seats), viaReply: false, team: false, thread };
}

/** The files a mail points at, each by its whole path; a file that does not exist is refused. */
function filesOf(sender: SeatRecord, args: Record<string, unknown>): string[] {
  const files = words("files", args.files).map((file) =>
    isAbsolute(file) || !sender.cwd ? file : join(sender.cwd, file),
  );
  if (files.some((file) => !isAbsolute(file)))
    throw new MailError("MISSING_FILE", "your seat has no folder the room knows: name files by their whole path");
  const missing = files.filter((file) => !existsSync(file));
  if (missing.length > 0) throw new MailError("MISSING_FILE", "the mail names files that do not exist", { missing });
  return files;
}

/** A seat as the caller reads it in a wake-up: `you`, `owner` for its Owner or one of its Owner's role, its id alone above that role, or its role and id. */
function seenAs(eng: MailEngine, me: string, seat: string): string {
  if (seat === me) return "you";
  if (seat === eng.ownerOf(me)) return "owner";
  const role = eng.seat(seat)?.role;
  const as = role ? shownAs(role, eng.seat(me)?.role ?? "") : "role";
  return as === "owner" ? "owner" : as === "unnamed" ? seat : `${role ?? "seat"} ${seat}`;
}

/** Refuses a text a mail carries as its body, `what` being the body or a wake-up's note, that is longer than a body may be: the rest goes in a file it names. */
function holdBody(what: "body" | "note", text: string): void {
  const where = what === "body" ? "files" : "the note";
  // a body is kept four times over, in the store, its search, its file and its thread: a long one goes in a file
  if (text.length > mailConfig.bodyChars)
    throw new MailError(
      "INVALID_ARGUMENT",
      `the ${what} is ${text.length} characters; ${mailConfig.bodyChars} at most: put the rest in a file and name it in ${where}`,
    );
}

/** Refuses a mail that one delivery could not hand alone to a seat among `readers`, `what` being its body or a wake-up's note: a seat told nothing of the room reads a mail only whole, so its body is held to what the engine says such a reader takes, and to any seat what is written of the mail besides its body, the files it names among it, must fit. */
function holdWhole(
  eng: MailEngine,
  sender: string,
  what: "body" | "note",
  mail: NewMail,
  readers: readonly string[],
): void {
  const where = what === "body" ? "files" : "the note";
  for (const seat of readers) {
    const most = eng.bodyMost(mail, seat);
    if (most < 0)
      throw new MailError(
        "INVALID_ARGUMENT",
        `this mail does not fit one delivery to ${eng.label(seat, sender)}: what it is written besides the ${what}, the files named among it, is ${-most} characters too long: name fewer files, or list them in one file and name that`,
      );
    if (mail.body.length > most)
      throw new MailError(
        "INVALID_ARGUMENT",
        `the ${what} is ${mail.body.length} characters; ${eng.label(seat, sender)} reads a mail only whole, ${most} characters at most: put the rest in a file and name it in ${where}`,
      );
  }
}

/** seatwork_mail `wake`, `wakes` and `unwake`: a timed wake-up set for the caller or a seat it may mail, listed, or canceled. */
async function wakeUps(room: RoomContext, me: string, action: string, args: Record<string, unknown>): Promise<string> {
  const eng = room.engine;
  if (action === "wakes") {
    const waiting = eng.wakeUpsOf(me, WAKEUPS_SHOWN + 1);
    return JSON.stringify({
      wakes: waiting.slice(0, WAKEUPS_SHOWN).map(({ id, seat, by, due, note, repeat }) => ({
        id,
        seat: seenAs(eng, me, seat),
        by: seenAs(eng, me, by),
        at: due,
        note,
        ...(repeat ? { every_minutes: repeat.every, left: repeat.times - repeat.fired } : {}),
      })),
      ...(waiting.length > WAKEUPS_SHOWN ? { more: true } : {}),
    });
  }
  const seats = openSeats(room, me);
  const named = words("to", args.to);
  if (named.length > 1)
    throw new MailError("INVALID_ARGUMENT", "a wake-up wakes one seat: give one `to`, or none to wake yourself");
  const seat = named.length === 0 ? me : (await resolved(room, me, named, seats))[0];
  if (action === "unwake") {
    const id = Number(String(args.id ?? "").replace(/^\s*#/, ""));
    if (!Number.isInteger(id) || id < 1)
      throw new MailError(
        "INVALID_ARGUMENT",
        "give `id`, the wake-up's id from the answer that set it or from `wakes`",
      );
    const wake = eng.cancelWakeUp(me, id, named.length === 0 ? undefined : seat);
    if (!wake)
      throw new MailError(
        "UNKNOWN_WAKE",
        `no wake-up #${id} of yours is waiting; \`wakes\` lists them, and one that fired its last or was canceled is gone`,
        undefined,
        WAKES,
      );
    return JSON.stringify({
      canceled: wake.id,
      seat: seenAs(eng, me, wake.seat),
      was_due: wake.due,
      ...(wake.withdrawn ? { note: `it had fired: its ${WAKE} #${wake.withdrawn} was withdrawn unread` } : {}),
    });
  }
  const ask = {
    at: args.at,
    inMinutes: args.in_minutes,
    everyMinutes: args.every_minutes,
    times: args.times,
    note: args.note,
  };
  if (repeats(ask) && seat !== me)
    throw new MailError(
      "INVALID_ARGUMENT",
      "a repeating wake-up is one's own: it wakes only the seat that sets it; leave out `to`",
    );
  if (seat !== me) {
    const check = eng.canWrite(me, seat);
    if (!check.ok) throw new MailError("ROUTE_REFUSED", check.reason, await seats.whom());
    if ((await eng.recipientStatus(seat)) === "gone")
      throw new MailError("RECIPIENT_GONE", `${seat} is archived or gone; no wake-up was set`, await seats.whom());
  }
  const note = noteText(args.note);
  holdBody("note", note);
  // a seat told nothing of the room reads the note alone as the body of the room's mail that wakes it
  holdWhole(eng, me, "note", wakeMail(seat, note, note), [seat]);
  const added = eng.setWakeUp(me, seat, ask);
  const { repeat } = added.wake;
  return JSON.stringify({
    wake: added.wake.id,
    seat: seenAs(eng, me, seat),
    at: added.wake.due,
    ...(repeat ? { every_minutes: repeat.every, times: repeat.times } : {}),
    ...(added.repeat ? { replayed: true } : {}),
    note: added.repeat
      ? "this wake-up was already waiting, so none was added"
      : repeat
        ? `you are mailed a ${WAKE} every ${repeat.every} minutes, the first at that time, ${repeat.times} times at most; each starts your turn, or waits for its end as mail does; a time while one waits unread is passed over; it ends after the last, at \`unwake\`, or ${mailConfig.wake.maxDays} days after it was set`
        : `the seat is mailed a ${WAKE} at that time, which starts its turn`,
  });
}

/** The receipt for a mail the room already holds: the same text again, or the same key. */
const replay = (eng: MailEngine, mail: Mail, to: NewMail["to"], where: Recipients, note?: string) =>
  JSON.stringify({
    sent: mail.id,
    thread: mail.thread,
    replayed: true,
    state: stateOf(eng, mail, [to].flat(), where),
    ...(note ? { note } : {}),
  });

/** A verdict on hand-ins of a seat gone, which is recorded and delivered to no one: that seat, the task its hand-ins went up under and the mails they went up in. */
interface Judging {
  seat: string;
  task: string;
  reports: number[];
}

/** Who a mail goes to and is copied to, each a seat the routes let the sender write to and still there, with the state the app gives each, or the seat gone whose hand-ins a verdict judges (`judging`); the thread it joins, and whether it goes to the team. */
interface Recipients {
  to: string[];
  cc: string[];
  team: boolean;
  thread: string | undefined;
  states: Map<string, string>;
  judging: Judging | null;
}

/** A mail as a seat's arguments make it, checked. */
interface Drafted {
  draft: NewMail;
  deaf: string[];
}

/** What a stop order finds, read once in its call for its note, the room's stop mail and the receipt: its reader's state as the call read it (`turn`, `held` where it is held between turns by work it left running, `rest`, or `unread` where the read gave none), each seat at work under it, which the room stops with it, of those the ones held so (`held`), and each seat not at work under it that knows the room and has some of those under it (`resting`), which the room tells without starting its turn. */
interface Stopping {
  read: "turn" | "held" | "rest" | "unread";
  busy: SeatRecord[];
  held: Set<string>;
  resting: SeatRecord[];
}

/** seatwork_mail: checks a seat's mail against the routes, posts it, returns a receipt; with `action` wake, wakes or unwake, a timed wake-up instead. */
export async function sendMail(room: RoomContext, from: string, args: Record<string, unknown>): Promise<string> {
  const eng = room.engine;
  const sender = eng.seat(from);
  if (!sender) throw new MailError("NOT_A_SEAT", "this session is not a registered room seat");
  const action = String(args.action ?? "send");
  const now = args.now === true;
  if (action !== "send") {
    if (!["wake", "wakes", "unwake"].includes(action))
      throw new MailError("INVALID_ARGUMENT", "`action` is send (the default), wake, wakes or unwake");
    if (now) throw new MailError("NOW_GOES_DOWN", NOW_ROUTE);
    return wakeUps(room, from, action, args);
  }
  if (typeof args.body !== "string") throw new MailError("INVALID_ARGUMENT", "a mail gives a `body`: what it says");
  const seats = openSeats(room, from);
  const where = await recipients(room, from, args, seats);
  // a word for now reaches a seat inside its running turn: it travels down, to one seat
  if (
    now &&
    (where.to.length !== 1 || where.cc.length > 0 || where.team || directionOf(eng, from, where.to[0]) !== "down")
  )
    throw new MailError("NOW_GOES_DOWN", NOW_ROUTE);
  const signal = signalOf(eng, sender, args, where);
  const stopping = signal === STOP ? await stopFinds(room, where, seats) : null;
  const stops = stopping !== null;
  const { draft, deaf } = drafted(eng, sender, args, signal, where, stopping);
  // the report that closes the work is its turn's one report, kept until the turn ends: the same words in a later turn are a new report, never a repeat
  const again = stops || closesUp(eng, from, draft, reportSignal(signal)) ? null : eng.repeatOf(draft);
  if (again) room.operations.cards.replayed(from);
  if (again)
    return replay(eng, again, draft.to, where, plainUpNote(room, sender, signal || again.signal, where, again.id));
  // the round allowance is checked, counted and stamped in one stretch with the post, so that one word from above admits one rejection; a seat gone repairs nothing: its verdict ends no round
  const taken = where.judging ? null : takeRounds(room, from, where.to, signal);
  if (taken && "refused" in taken) throw await furtherRound(room, taken.refused, taken.count);
  const judged = judgedBy(room, from, draft, signal, taskIn(room, where));
  const kept = keptUp(room, from, draft, reportSignal(signal));
  if (kept) return kept;
  const waits = startsNoTurn(eng, from, draft, signal, where);
  const posted: NewMail = {
    ...draft,
    priority: stops ? "blocking" : waits ? "fyi" : draft.priority,
    ...(where.team ? { kind: "team" as const } : {}),
    quiet: waits,
    urgent: stops,
    ...(now && !stops ? { now: true } : {}),
  };
  const mail = await (where.judging ? eng.record(posted) : eng.post(posted)).catch((error: unknown) => {
    // a mail stored before its post failed counts, as its retry is answered as a repeat
    if (!eng.repeatOf(draft)) taken?.giveBack();
    throw error;
  });
  const sentTo = [draft.to]
    .flat()
    .map((seat) => (seat === eng.ownerOf(from) ? "owner" : `${eng.seat(seat)?.role ?? "seat"} ${seat}`));
  if (stopping) return stopBelow(room, mail, sentTo, stopping);
  for (const { seat, task } of judged) {
    const unread = eng.handInsWaiting(from, seat);
    if (verdictOf(signal) === "accepted" && traits(sender.role).judges === true && eng.parentOf(seat) === from)
      try {
        room.acceptance.accepted({ accepter: from, writer: seat, task, unread: unread.length > 0 });
      } catch (error) {
        room.log(`acceptance: the ACCEPT of ${seat}'s work was not kept: ${errorText(error)}`);
      }
    room.acceptance.judged(task, verdictOf(signal)!, unread);
  }
  // what the judged seat said since, which the verdict answers, is read now, while the judge can still act on it
  const read = judged.flatMap(({ seat }) => eng.takeAnswered(from, seat, mail.id));
  const round = await roundNotes(room, from, signal, taken);
  const unasked = deaf.length
    ? `sent as needing nothing: ${deaf.map((seat) => `${eng.seat(seat)?.role ?? "seat"} ${seat}`).join(", ")} cannot write back to you, so no answer can come by mail`
    : undefined;
  const plainUp = plainUpNote(room, sender, signal, where, mail.id);
  const notes = [unasked, round, read.length ? repliesRead(read.length) : undefined, plainUp].filter(Boolean);
  return JSON.stringify({
    sent: mail.id,
    to: sentTo,
    thread: mail.thread,
    state: where.judging
      ? recordedOn(eng, from, where.judging)
      : stateOf(eng, mail, [draft.to].flat(), where, now ? { hooked: room.policy.hook.mode !== "off" } : undefined),
    ...(notes.length ? { note: notes.join("; ") } : {}),
    ...(read.length ? { replies_read: digest(read.map((one) => eng.shown(one, from))) } : {}),
  });
}

/** What the receipt of a plain mail `id` that reached the reader of its sender's turns says of the turn's final message, which goes to that reader too; none where a report the seat mailed or kept may carry the turn. */
function plainUpNote(
  room: RoomContext,
  sender: SeatRecord,
  signal: string,
  where: Recipients,
  id: number,
): string | undefined {
  if (signal || unaware(sender.role)) return undefined;
  const from = sender.agentId;
  const reader = turnReaderOf(room, from, sender.role);
  if (reader === null || !(where.to.includes(reader) || where.cc.includes(reader))) return undefined;
  if ((room.mailedUp.get(from)?.size ?? 0) > 0 || room.engine.hasKeptReport(from)) return undefined;
  return `when this turn completes without a report carrying it, its final message is also sent to your Owner: point to #${id} and include only what it does not hold`;
}

/** What a verdict's receipt says of the replies it hands its judge. */
const repliesRead = (count: number) =>
  `${count === 1 ? "a reply" : `${count} replies`} of the seat you judged waited for you unread, and this verdict answers ${count === 1 ? "it" : "them"}: in replies_read, now read, not delivered again`;

/** What became of a verdict on hand-ins of a seat gone, as its sender is told. */
const recordedOn = (eng: MailEngine, from: string, judging: Judging) =>
  `not delivered: ${eng.label(judging.seat, from)} is archived; the verdict is recorded on its hand-in${judging.reports.length > 1 ? "s" : ""} ${judging.reports.map((id) => `#${id}`).join(", ")}`;

/** The seats a verdict judges, each it goes to under the sender, with its task (its rotation chain's key, as `taskFor` reads it); none for any other mail. */
function judgedBy(
  room: RoomContext,
  from: string,
  draft: NewMail,
  signal: string,
  taskFor: (seat: string) => string,
): { seat: string; task: string }[] {
  if (!verdictOf(signal)) return [];
  return [draft.to]
    .flat()
    .filter((seat) => room.engine.isAncestor(from, seat))
    .map((seat) => ({ seat, task: taskFor(seat) }));
}

/** The seats a mail goes to and is copied to, each one the routes let the sender write to and the app still has. */
async function recipients(
  room: RoomContext,
  from: string,
  args: Record<string, unknown>,
  seats: OpenSeats,
): Promise<Recipients> {
  const eng = room.engine;
  const { to, viaReply, team, thread } = await addressed(room, from, args, seats);
  const cc = (await resolved(room, from, words("cc", args.cc), seats)).filter((seat) => !to.includes(seat));
  const everyone = [...to, ...cc];
  for (const seat of everyone) {
    const check = eng.canWrite(from, seat, viaReply);
    if (!check.ok) throw new MailError("ROUTE_REFUSED", check.reason, await seats.whom());
  }
  const states = await Promise.all(everyone.map((seat) => eng.recipientStatus(seat)));
  const gone = everyone.filter((_, index) => states[index] === "gone");
  const judging = gone.length > 0 ? judgedGone(room, from, to, gone, args) : null;
  if (gone.length > 0 && !judging)
    throw new MailError("RECIPIENT_GONE", `${gone[0]} is archived or gone; nothing was sent`, await seats.whom());
  return { to, cc, team, thread, states: new Map(everyone.map((seat, index) => [seat, states[index]])), judging };
}

/** A verdict that goes to one seat alone, under its sender and gone, on hand-ins of that seat that went up to the sender and no verdict judged: it is recorded on them; null for any other mail, which a seat gone refuses. */
function judgedGone(
  room: RoomContext,
  from: string,
  to: readonly string[],
  gone: readonly string[],
  args: Record<string, unknown>,
): Judging | null {
  const [seat] = to;
  if (to.length !== 1 || gone.length !== 1 || gone[0] !== seat || !verdictOf(String(args.signal ?? ""))) return null;
  if (!room.engine.isAncestor(from, seat)) return null;
  const handed = room.acceptance.unjudgedOf(seat, taskOf(room, from));
  return handed.length > 0 ? { seat, task: handed[0].task, reports: handed.map((one) => one.report) } : null;
}

/** The task a mail's seat works on: for a seat gone whose hand-ins a verdict judges, the task they went up under, as the room lets an archived seat's task go. */
const taskIn = (room: RoomContext, where: Recipients) => (seat: string) =>
  where.judging?.seat === seat ? where.judging.task : taskOf(room, seat);

/** Where a mail goes from `from` to `to`: down to a seat it stands above, up to its Owner, else across. */
const directionOf = (eng: MailEngine, from: string, to: string): Direction =>
  over(eng, from, to) ? "down" : eng.parentOf(from) === to ? "up" : "across";

/** The signal a mail gives, one its route offers the sender toward each seat it goes to, else refused with the route's words; none for words the reader acts on. */
function signalOf(eng: MailEngine, sender: SeatRecord, args: Record<string, unknown>, where: Recipients): string {
  const signal = args.signal;
  if (signal === undefined || signal === null || signal === "") return "";
  const word = String(signal);
  for (const seat of where.to) {
    const reader = eng.seat(seat)?.role;
    const mine = eng.parentOf(seat) === sender.agentId;
    const allowed = offered(sender.role, reader, directionOf(eng, sender.agentId, seat)).filter(
      (one) => mine || !ownOnly(one),
    );
    if (SEAT_SIGNALS.includes(word) && allowed.includes(word)) continue;
    const named = eng.label(seat, sender.agentId);
    const quietToUnaware = QUIET.has(word) && unaware(reader);
    throw new MailError(
      "SIGNAL_OFF_ROUTE",
      `${word} is not one of yours toward ${named}: leave \`signal\` out${allowed.length ? `, or ${allowed.join(" · ")}` : ""}${quietToUnaware ? `. A ${traits(reader).label || reader} reads every mail as words to act on: when you have nothing for it yet, send nothing, and your next mail starts its turn` : ""}`,
      { signal: allowed },
    );
  }
  return word;
}

/** The signal as a turn's end reads a report: one a seat reports with; none for the rest. */
const reportSignal = (signal: string): string | undefined => (REPORTED.has(signal) ? signal : undefined);

/** The mail a seat's arguments make: its subject the signal once and the seat's words, a body within its size, a team mail that asks nothing, an ask only of seats that can write back (`deaf`: those that cannot, for which it asks nothing), and files that exist. */
function drafted(
  eng: MailEngine,
  sender: SeatRecord,
  args: Record<string, unknown>,
  signal: string,
  where: Recipients,
  stopping: Stopping | null,
): Drafted {
  const { to, cc, team, thread } = where;
  const words = unsigned(
    signal,
    String(args.subject ?? "")
      .replace(/\s+/g, " ")
      .trim(),
  );
  const body = String(args.body ?? "");
  const subject = !signal ? words || subjectOf(body) : words ? `${signal}: ${words}` : signal;
  holdBody("body", body);
  const said = (["reply", "nothing"].includes(String(args.needs)) ? args.needs : "nothing") as Needs;
  // a decision is asked by its signal, and a word that starts no turn, or reaches no one, asks nothing
  const asked: Needs = DECIDES.has(signal) ? "decision" : QUIET.has(signal) || where.judging ? "nothing" : said;
  if (team && said !== "nothing")
    throw new MailError(
      "TEAM_ASKS_NOTHING",
      "a mail to your team informs; ask a seat by name when you need its answer",
    );
  const deaf = asked === "nothing" ? [] : to.filter((seat) => !eng.canWrite(seat, sender.agentId, true).ok);
  const needs = deaf.length > 0 ? "nothing" : asked;
  const files = filesOf(sender, args);
  // a seat that owns none is the one doing the work: what comes down to it is its next step
  const toWorker = to.length === 1 && eng.isAncestor(sender.agentId, to[0]) && !owns(eng.seat(to[0])?.role);
  const replyTo = replyOf(args);
  const draft: NewMail = {
    from: { agentId: sender.agentId, role: sender.role },
    to,
    cc,
    priority: priorityOf(signal, needs, toWorker),
    signal,
    subject,
    body,
    needs,
    thread,
    ...(replyTo ? { replyTo } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(typeof args.key === "string" && args.key.trim() ? { key: args.key.trim().slice(0, 255) } : {}),
  };
  const why = roomNote(eng, sender.agentId, draft, stopping);
  if (why) draft.why = why;
  holdWhole(eng, sender.agentId, "body", draft, [...to, ...cc]);
  return { draft, deaf };
}

/** A seat's words for a subject without the mail's own signal at their head, alone or before a colon, however often it is there: the room writes it once before them. */
function unsigned(signal: string, words: string): string {
  if (!signal) return words;
  // a signal is a word of the room's table: nothing in it a pattern reads
  return words.replace(new RegExp(`^(?:${signal}(?:\\s*:\\s*|$))+`), "");
}

/** The room's note on a mail it posts as sent, set before the call holds it: that the seat above stopped its reader's work, that this ended its turn where the call read it in one, and the seats at work under it the room stops with it; or that a report closing the work waited for its turn's end. */
function roomNote(eng: MailEngine, from: string, draft: NewMail, stopping: Stopping | null): string | null {
  if (stopping) {
    const reader = [draft.to].flat()[0];
    return [
      "the seat above you stopped this work",
      stopping.read === "turn" ? "the turn you were in was ended to bring you this" : "",
      stopping.read === "held" ? "you were between turns, held by work you left running" : "",
      stoppedUnder(eng, reader, stopping.busy),
    ]
      .filter(Boolean)
      .join("; ");
  }
  const signal = reportSignal(draft.signal ?? "");
  return closesUp(eng, from, draft, signal) ? `the seat ended its turn with ${signal}` : null;
}

/** The seats at work under `reader` the room stops in this call, each as `reader` knows it; empty where none is. A reader told nothing of the room is shown no note. */
function stoppedUnder(eng: MailEngine, reader: string, busy: readonly SeatRecord[]): string {
  const under = busy.filter((seat) => eng.isAncestor(reader, seat.agentId));
  return under.length
    ? `the room stopped with it the seats at work under you: ${under.map((seat) => eng.label(seat.agentId, reader)).join("; ")}`
    : "";
}

/** Whether a report goes to the seat's own parent. */
function toParent(eng: MailEngine, from: string, draft: NewMail): boolean {
  const to = [draft.to].flat();
  return to.length === 1 && eng.parentOf(from) === to[0];
}

/** Whether a mail is the report that says the seat's work is finished, to its own parent. */
const closesUp = (eng: MailEngine, from: string, draft: NewMail, signal: string | undefined): boolean =>
  signal !== undefined && CLOSES_WORK.has(signal) && toParent(eng, from, draft);

/** A report to the seat's own parent is noted for its turn's end; one that says the work is finished is kept until then, asking only what its sender asked, and its receipt is the answer. */
function keptUp(room: RoomContext, from: string, draft: NewMail, signal: string | undefined): string | null {
  const eng = room.engine;
  if (!signal || !toParent(eng, from, draft)) return null;
  room.mailedUp.set(from, (room.mailedUp.get(from) ?? new Set()).add(signal));
  // "my work is finished" is true only once the turn has ended
  if (!closesUp(eng, from, draft, signal)) return null;
  const kept = eng.keepReport({ ...draft, cc: [] });
  return JSON.stringify({
    kept: kept.id,
    thread: kept.thread,
    note: `your report to owner: it is delivered once, when your turn ends; do not send it again.`,
  });
}

/** Whether a mail starts no turn: a team mail, a verdict recorded for a seat gone, or a word that changes nothing its reader does next, unless it answers a decision its reader asked for, which always starts the asker's turn. */
function startsNoTurn(eng: MailEngine, from: string, draft: NewMail, signal: string, where: Recipients): boolean {
  if (where.team || where.judging) return true;
  if (!QUIET.has(signal)) return false;
  const ask = draft.replyTo ? eng.lookupMail(draft.replyTo, from) : null;
  return !ask || (!DECIDES.has(ask.signal) && ask.needs !== "decision");
}

/** What the room did with a mail, as its sender is told, from each delivery and the rule that delivers it: delivered, held until a reader can take it, or read with its next mail (a seat at rest a word left so is named as not started); readers told apart where they differ. A mail for now (`now`, given whether the room's hook is laid, which carries the room's lines) says whether it started a seat at rest or waits, for a seat in its turn, for the next call its CLI carries such mail on (shared/harnesses.json), passing over the hook's where its note takes less than this mail as its reader reads it, else for its turn's end. */
function stateOf(
  eng: MailEngine,
  mail: Mail,
  to: readonly string[],
  where: Recipients,
  now?: { hooked: boolean },
): string {
  const deliveries = eng.storeOf(to[0], false)?.deliveries(mail.id) ?? [];
  const named = (seat: string) => eng.label(seat, mail.sender);
  const said = to.map((seat) => {
    const one = deliveries.find((delivery) => delivery.seat === seat) ?? mail;
    if (now && one.how === STEERED && (one.state === "delivered" || one.state === "read"))
      return `the recipient is in a turn: this was handed into it, and it reads this ${STEERED_WHEN}`;
    if (now && (one.state === "delivered" || one.state === "read"))
      return "delivered: the recipient was at rest, and this mail started its turn";
    if (
      now &&
      (one.state === "queued" || one.state === "sending") &&
      eng.takesNow(seat) &&
      IN_A_TURN.includes(where.states.get(seat) ?? "")
    ) {
      const reader = parseSeat(eng.seat(seat)?.provider);
      const capabilities = reader && capabilitiesOf(cliOf(reader));
      // a mail the hook's note cannot carry, as its CLI takes less there than one delivery, is not carried by it
      const hooked = now.hooked && eng.fitsInTurn(seat, { ...mail, ...one }, hookNoteChars(capabilities));
      const when = readsNowWhen(capabilities, hooked);
      return when
        ? `the recipient is in a turn: it reads this ${when}, or when that turn ends if it makes none`
        : "the recipient is in a turn: it reads this when that turn ends";
    }
    if (one.state === "read") return "delivered";
    if (one.state !== "queued" && one.state !== "sending") return one.state;
    if (eng.opensTurn(seat, { quiet: one.quiet, signal: mail.signal })) return "held until the recipient can take it";
    if (where.team || where.states.get(seat) !== "idle") return "read with the recipient's next mail";
    return `not started: ${named(seat)} is at rest and reads this with your next mail that starts its turn; work for it goes in a mail without a signal`;
  });
  if (new Set(said).size === 1) return said[0];
  return to.map((seat, at) => `${named(seat)}: ${said[at]}`).join("; ");
}

/** The open seat above a sender that briefs, which a round past those a task allows is asked of; null for a sender that does not brief, or has no seat above it open. */
function askedAbove(room: RoomContext, from: string): string | null {
  const eng = room.engine;
  const above = eng.parentOf(from);
  return traits(eng.seat(from)?.role).briefs === true && above && eng.isOpen(above) ? above : null;
}

/** What a mail did to one seat its sender launched and that seat's task: the task's rejections before it and since its last ACCEPT with it, the seat's own where it sends the work back, and whether it ends a round. */
interface Taken {
  seat: string;
  before: number;
  count: number;
  bySeat: number;
  ends: boolean;
}

/** What a mail did to the seats its sender launched among its recipients, and how to give it all back where the mail does not go. */
interface Takings {
  seats: Taken[];
  giveBack: () => void;
}

/** A mail to seats its sender launched, taken in one stretch with no wait before it is posted: a REJECT the round allowance refuses for any of them gives the first such seat, and nothing is counted for any; else each seat's task's rejections are counted and the seat stamped, as a mail to it alone would; null for a mail to none of them. */
function takeRounds(
  room: RoomContext,
  from: string,
  to: readonly string[],
  signal: string,
): Takings | { refused: string; count: number } | null {
  const seats = to.filter((seat) => room.engine.parentOf(seat) === from);
  if (seats.length === 0) return null;
  const verdict = verdictOf(signal);
  if (verdict === "returned")
    for (const seat of seats) {
      const before = room.rounds.rejected(taskOf(room, seat));
      if (spent(room, from, seat, before)) return { refused: seat, count: before };
    }
  const back: (() => void)[] = [];
  const taken = seats.map((seat): Taken => {
    const task = taskOf(room, seat);
    const before = room.rounds.rejected(task);
    // an ACCEPT of a task with no round open ends no round of its own
    const ends = verdict === "returned" || (verdict === "accepted" && room.rounds.open(task));
    back.unshift(room.rounds.saved(task), room.seatRounds.saved(seat));
    const count = room.rounds.answered(task, signal);
    const bySeat = verdict === "returned" ? room.seatRounds.rejected(seat) : 0;
    return { seat, before, count, bySeat, ends };
  });
  return { seats: taken, giveBack: () => back.forEach((put) => put()) };
}

/** Whether a REJECT of `seat`, whose task was sent back `count` times since its last ACCEPT, waits on the word of the seat above its sender: a sender that briefs under an open seat above, the task at `TASK_ROUNDS`, and no mail from that seat, or one it replaced, that opens a turn reached the sender, or one it replaced, since the seat's last rejection; a seat with no rejection stamped is not held to it. */
function spent(room: RoomContext, from: string, seat: string, count: number): boolean {
  const above = askedAbove(room, from);
  const last = room.seatRounds.lastAt(seat);
  if (!above || count < TASK_ROUNDS || last === null) return false;
  const store = room.engine.storeOf(from, false);
  return !store?.reached(
    [above, ...store.replaced(above)],
    [from, ...store.replaced(from)],
    new Date(last).toISOString(),
  );
}

/** The refusal of a REJECT of `id`, its task sent back `count` times: the seat above's call, or a fresh seat a tier up. */
async function furtherRound(room: RoomContext, id: string, count: number): Promise<MailError> {
  const seat = room.engine.seat(id)!;
  const up = await tierAbove(room.host, seat);
  return new MailError(
    "ROUNDS_SPENT",
    note("furtherRound", {
      seat: seatLabel(seat),
      times: times(count),
      seat_role: traits(seat.role).label || seat.role,
      tier_up: up ? `, at tier ${up.tier} on ${up.provider}` : "",
    }),
  );
}

/** The rounds of repair a task allows, of each seat the sender launched that a mail `taken` went to: to a sender that briefs, the task's second offers a tier up, as the seat's third does while its task is short of that, and the one past the last is said where no seat above is asked for it, each naming its seat where the mail went to more than one; a verdict that ends a round is put on each seat's run card. */
async function roundNotes(
  room: RoomContext,
  from: string,
  signal: string,
  taken: Takings | null,
): Promise<string | undefined> {
  const notes: string[] = [];
  for (const one of taken?.seats ?? []) {
    const said = await roundNote(room, from, signal, one);
    if (said) notes.push(taken!.seats.length > 1 ? `${seatLabel(room.engine.seat(one.seat)!)}: ${said}` : said);
  }
  return notes.length > 0 ? notes.join("; ") : undefined;
}

/** The note of one seat a mail `taken` went to, and the verdict on its run card. */
async function roundNote(room: RoomContext, from: string, signal: string, taken: Taken): Promise<string | undefined> {
  const { seat: to, before, count, bySeat } = taken;
  const verdict = verdictOf(signal);
  if (taken.ends) room.operations.cards.verdict(to, verdict === "returned", count);
  // the lines on a task's rounds are for a seat that runs the work, which a seat that only judges does not
  if (count <= before || traits(room.engine.seat(from)?.role).briefs !== true) return undefined;
  // past the rounds a task allows, a sender under an open seat above sends back only on that seat's word
  if (count > TASK_ROUNDS) return askedAbove(room, from) ? undefined : note("pastLastRound", { rejected: count });
  const seat = room.engine.seat(to)!;
  if (count === TASK_ROUNDS) return (await tierUpNote(room.host, seat, `${times(count)} on this task`)) ?? undefined;
  if (bySeat === SEAT_ROUNDS) return (await tierUpNote(room.host, seat, `${times(bySeat)} on this seat`)) ?? undefined;
  return undefined;
}

const IN_A_TURN = ["running", "permission"];
const NOW_ROUTE =
  "`now` goes with a mail to one seat you launched or one below it, with no cc: any other mail waits for its reader's turn to end";

/** What a stop order finds, refused unless it goes to one seat: its reader's state as the call read it, every seat at work under it in the app's list, and every seat not at work under it that knows the room and has one of those under it. */
async function stopFinds(room: RoomContext, where: Recipients, seats: OpenSeats): Promise<Stopping> {
  const eng = room.engine;
  // a stop order ends running turns: it travels down, to one seat
  if (where.to.length !== 1 || where.team)
    throw new MailError("STOP_GOES_DOWN", `${STOP} goes to one seat you launched or one below it`);
  const stopped = where.to[0];
  const live = await seats.live();
  const under = eng.allSeats().filter((seat) => eng.isAncestor(stopped, seat.agentId));
  const busy = under.filter((seat) => {
    const now = live.get(seat.agentId);
    return now !== undefined && (now.status === "running" || now.waiting);
  });
  const resting = under.filter(
    (seat) =>
      !busy.includes(seat) && !unaware(seat.role) && busy.some((below) => eng.isAncestor(seat.agentId, below.agentId)),
  );
  const held = new Set(
    busy.filter((seat) => heldBetweenTurns(room, seat.agentId, live.get(seat.agentId))).map((seat) => seat.agentId),
  );
  const state = where.states.get(stopped) ?? "";
  const read = IN_A_TURN.includes(state)
    ? heldBetweenTurns(room, stopped, live.get(stopped))
      ? "held"
      : "turn"
    : state === "idle"
      ? "rest"
      : "unread";
  return { read, busy, held, resting };
}

/** Whether a seat is held between turns by work it left running: the room holds it at work by its record of finishes with no turn of it running, and the app's list, read in the same call, gives it running with no turn open; between a cut turn's end and the acceptance of the turn that replaces it the daemon reads so too, with no hold, and a seat stopped there reads held. */
const heldBetweenTurns = (room: RoomContext, seat: string, row: LiveSeat | undefined): boolean =>
  row?.status === "running" && !row.turnStartedAt && room.finishes.atWork(seat) && !room.running.has(seat);

const STOP_STATE = {
  turn: "its running turn was ended",
  held: "it was between turns, held by work it left running",
  rest: "it was at rest",
  unread: "its state was not read",
} as const;

/** Every seat at work under a stopped one is stopped with it, one that knows the room told which seats under it were stopped too; a seat not at work above some of them is told first, in a word that starts no turn and is read with its next mail, which may be their report. */
async function stopBelow(room: RoomContext, mail: Mail, sentTo: string[], stopping: Stopping): Promise<string> {
  const eng = room.engine;
  const { busy, held, resting, read } = stopping;
  for (const above of resting)
    await eng.post({
      from: fromRoom,
      to: above.agentId,
      priority: "fyi",
      signal: STOP,
      subject: `${STOP}: the work above you was stopped`,
      body: "This work was stopped. Start nothing new on it, and take up nothing your seats report as half-done. Your Owner writes next.",
      needs: "nothing",
      thread: mail.thread,
      quiet: true,
      why: stoppedUnder(eng, above.agentId, busy),
    });
  for (const under of busy)
    await eng.post({
      from: fromRoom,
      to: under.agentId,
      priority: "blocking",
      signal: STOP,
      subject: `${STOP}: the work above you was stopped`,
      body: unaware(under.role)
        ? "Stop where you are: leave the tree as it is, start nothing new, and tell me what is finished, what is half-done and where it lies."
        : `${held.has(under.agentId) ? "This work was stopped while you were between turns, held by work you left running." : "This work was stopped, and your running turn was ended for it."} Stop where you are: leave the tree as it is, start nothing new, and end your turn with what is finished, what is half-done and where it lies. Your Owner writes next.`,
      needs: "nothing",
      thread: mail.thread,
      urgent: true,
      plain: true,
      why: stoppedUnder(eng, under.agentId, busy),
    });
  return JSON.stringify({
    sent: mail.id,
    to: sentTo,
    thread: mail.thread,
    state: STOP_STATE[read],
    note: "a stop order: your text opens its next turn",
    ...(busy.length > 0
      ? { stopped_with_it: busy.map((under) => `${under.role} ${under.title ?? under.agentId}`) }
      : {}),
  });
}

/** seatwork_inbox: a seat's own mail, by view. */
export function readInbox(room: RoomContext, me: string, args: Record<string, unknown>): string {
  if (!room.engine.seat(me)) throw new MailError("NOT_A_SEAT", "this session is not a registered room seat");
  return inbox(room.engine, me, args, Date.now());
}
