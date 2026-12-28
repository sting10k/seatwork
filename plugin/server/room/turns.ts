import { handsIn, inRoom, narrates, reviews, REVIEW_STALL, routeOpen, traits, unaware } from "../../shared/workflow";
import type { Mail, NewMail, Needs, Priority, SeatRecord } from "../coordination/engine";
import type { LiveSeat, RoomPrompt, SeatUsage, TurnEvent, TurnOutcome } from "../host";
import { contextFell } from "../orchestration/compaction";

import {
  earliestTime,
  PERSON_CLOCKS,
  quotaWord,
  retryNote,
  rowOf,
  type CutCause,
  type Failure,
  type Retry,
} from "../orchestration/recovery";
import { handoffOf, nextTitle, rotate } from "../orchestration/rotation";
import { appTitle } from "../orchestration/names";
import { seatLabel } from "../coordination/envelope";
import { KEEP_LOG_DAYS } from "../gc";
import { familyOf } from "../orchestration/models";
import { raisesTier, SEAT_ROUNDS, TASK_ROUNDS, times } from "../orchestration/rounds";
import { skillsLoaded } from "../orchestration/runtimes";
import { parseSeat } from "../orchestration/seats";
import { CANDIDATE, CLOSES_WORK, DECIDES, DONE, QUIET, REVIEW, STOP } from "../signals";
import { errorText, fromRoom, taskOf, type RoomContext } from "./context";
import { promptMarks, TABLE_IN_FORCE } from "./launch";
import { ROOM_SENDER } from "../coordination/address";
import { worktreesLine } from "./worktrees";
import { notifyDone, notifyFailed, notifyQuota, rowWaits } from "./notify";
import { cleanError, redact } from "../redact";
import type { Finishes, TurnRecord } from "./finishes";
import { entriesOf } from "../knowledge/record";
import { NARRATED_KINDS } from "../timeline/episodes";

/** The end of a seat's turn: its report goes up, a hand-in may be sent back, a review round is held, a rotation is answered. */

/** A seat as an event of the app names it. */
export interface SeatEvent {
  id: string;
  provider: string;
  title: string | null;
  cwd: string;
  parentId: string | null;
}

/** A turn that ended: its seat, how it ended, and the seat's final message; `past` one the room did not hear end, with when it ended (ISO) and whether the seat has run none since. */
export interface TurnEnd {
  seat: SeatEvent;
  turnId: string | null;
  outcome: TurnOutcome;
  text: string;
  events: TurnEvent[];
  past?: { endedAt: string; latest: boolean };
}

/** The seat's usage as `end`'s turn left it: none of a turn the seat ran another after, whose usage the app shows instead. */
const usageAfter = (end: TurnEnd, usage: SeatUsage | null | undefined): SeatUsage | null =>
  (end.past?.latest === false ? null : usage) ?? null;

/** A room seat's turn as the room read it before it decides what goes up: its task key, who reads it by mail, the mail it ended with, a failure being mended, the context it filled, for a writer told nothing of the room whether it changed its work in this turn, beyond what the room last checked, where the record keeps each turn since the seat's last finish or the timeline was last handed them, the final words of each turn since the seat's last finish, when the first of them began (ISO, null where unknown), whether one of them no mail started, whether mail marked for now came inside one and who sent such mail that starts a turn, whether the first of them is the seat's first turn and a seat wrote its opening prompt, and whether the finish before them left work of the seat's going. */
interface Gathered {
  end: TurnEnd;
  role: string;
  task: string;
  reportsTo: string | null;
  wake: readonly Mail[];
  mailed: ReadonlySet<string>;
  kept: NewMail | null;
  failure: Failure | null;
  changed: boolean;
  records: readonly TurnRecord[];
  reviewer: boolean;
  texts: readonly string[];
  since: string | null;
  bare: boolean;
  cutIn: boolean;
  cutInFrom: readonly string[];
  briefed: boolean;
  atWorkBefore: boolean;
}

/** What a turn's end sends: the report the seat kept and the one the room wrote; `handedIn`: the report going up hands work in; `member`: for a seat its round waits for, whether its turn failed and its model family. */
interface Outgoing {
  kept: NewMail | null;
  report: NewMail | null;
  handedIn: boolean;
  closes: boolean;
  member: { failed: boolean; family: string } | null;
}

/** The mail a finish sent up, by id, null for none: the one that carries the seat's word (`up`), and the one the room wrote (`report`). */
interface Sent {
  up: number | null;
  report: number | null;
}

/** A seat's turns as its finish took them. */
type Taken = NonNullable<ReturnType<Finishes["take"]>>;

const NOTHING_SENT: Sent = { up: null, report: null };

/** The kinds of report a turn's end sends up. */
type ReportKind = "failed" | "review" | "again" | "stands" | "progress" | "rests" | "said" | "reply";

/** How each kind of report reads to the seat above: how loud it is, what it asks, and why it came after `tries` of the room's, the turn having ended with `signal`. */
const REPORTS: Record<
  ReportKind,
  {
    priority: Priority;
    needs: Needs;
    quiet?: true;
    why(tries: number, signal?: string): string;
  }
> = {
  failed: {
    priority: "blocking",
    needs: "decision",
    why: (tries) =>
      `the seat's turn failed${tries > 0 ? `, and again after the room's ${tries} tries` : ""}; its work is stopped: a mail to it starts it again, or archive it and brief a new seat`,
  },
  review: { priority: "action", needs: "nothing", why: () => "" },
  again: {
    priority: "fyi",
    needs: "nothing",
    quiet: true,
    why: () => `nothing new: ${DONE} again, after mail that asked nothing`,
  },
  stands: {
    priority: "fyi",
    needs: "nothing",
    quiet: true,
    why: () => "nothing new: the report that closed its work stands, and this turn sent no signal",
  },
  progress: {
    priority: "fyi",
    needs: "nothing",
    quiet: true,
    why: () => "progress only; it asks nothing of you",
  },
  rests: {
    priority: "fyi",
    needs: "nothing",
    why: (_tries, signal) =>
      `the seat is at rest: no seat under it at work, and no mail or wake-up set to start it; it sent you ${signal ?? "no signal"}`,
  },
  said: { priority: "fyi", needs: "nothing", why: () => "" },
  reply: { priority: "action", needs: "reply", why: () => "" },
};

/** The signal of a turn of a seat told nothing of the room: a REVIEW from a seat its creator made a reviewer, else none; what any other turn means is its Owner's to read. */
function readSignal(turn: Pick<Gathered, "end" | "reviewer">): string | undefined {
  return turn.end.outcome.kind === "completed" && turn.reviewer ? REVIEW : undefined;
}

/** The signal a turn ended with: its kept report's, else the last one the seat mailed the seat above in it, or, for a seat told nothing of the room, what it is. */
const signalOfTurn = (turn: Gathered): string | undefined =>
  unaware(turn.role) ? readSignal(turn) : (turn.kept?.signal ?? [...turn.mailed].at(-1));

const WAKES_READ = 200;

/** True when a turn was started by mail and none of it asked the seat for anything: the room's asked for nothing, and a seat's was a word that starts no turn. */
function askedNothing(wake: readonly Mail[]): boolean {
  return (
    wake.length > 0 &&
    wake.every((mail) => (mail.senderRole === ROOM_SENDER.role ? mail.needs === "nothing" : QUIET.has(mail.signal)))
  );
}

/** Whether a mail answers an ask of seat `id`'s own: it replies to a mail of the seat's that asked a reply or a decision. */
function answersAsk(room: RoomContext, id: string, mail: Mail): boolean {
  const ask = mail.replyTo ? room.engine.lookupMail(mail.replyTo, id) : null;
  return ask !== null && ask.from === id && ask.needs !== "nothing";
}

/** Whether only a receipt moved seat `id`: it was at rest, as its last finish told the seat above, no mail marked for now came inside its turns, and every turn since was started by a seat's mail that asked nothing of it, none a stop order, none an answer to its own ask, and none a report from a seat under it, which is work to judge. */
const receiptOnly = (room: RoomContext, id: string, turn: Gathered): boolean =>
  !turn.bare &&
  !turn.cutIn &&
  !turn.atWorkBefore &&
  turn.wake.length > 0 &&
  turn.wake.every(
    (mail) =>
      mail.needs === "nothing" &&
      mail.signal !== STOP &&
      mail.senderRole !== ROOM_SENDER.role &&
      !room.engine.isAncestor(id, mail.sender) &&
      !answersAsk(room, id, mail),
  );

/** The seat above that reads the turns of seat `seatId` by mail, `fallbackParentId` its parent where the room knows none; null where the route up is off. */
export function turnReaderOf(
  room: RoomContext,
  seatId: string,
  role: string,
  fallbackParentId?: string | null,
): string | null {
  const parentId = room.engine.parentOf(seatId) ?? fallbackParentId;
  const parent = parentId ? room.engine.seat(parentId) : undefined;
  return parent && routeOpen(role, parent.role) ? parent.agentId : null;
}

/** The seat above that reads the turns of a seat as an event of the app names it. */
const readerOf = (room: RoomContext, seat: SeatEvent, role: string): string | null =>
  turnReaderOf(room, seat.id, role, seat.parentId);

/** Which kind of report a turn sends up; `retried` and `carried` send none, a report the seat kept or a mailed one that closes its work or asks a decision carrying its turn, any other mailed one carrying it unless the seat comes to rest, and the words of a seat that mailed no signal go up as said, unless its last signal closed its work and `stands`; `newWork`: its last signal closed its work, and the seat above spoke to it since. */
async function kindOf(
  room: RoomContext,
  turn: Gathered,
  signal: string | undefined,
  stands: boolean,
  newWork: boolean,
): Promise<ReportKind | "retried" | "carried"> {
  const { end, role, wake, mailed, kept, failure } = turn;
  if (end.outcome.kind === "failed") return failure && "retry" in failure ? "retried" : "failed";
  if (kept || [...mailed].some((word) => CLOSES_WORK.has(word) || DECIDES.has(word))) return "carried";
  if (unaware(role)) return signal ? "review" : "reply";
  if (stands) return "stands";
  // a seat that will not move again until someone writes to it is the seat above's to look at, whatever it said, unless it was at rest already and only a receipt moved it
  const atRest = await rests(room, end.seat.id);
  room.finishes.left(end.seat.id, !atRest);
  if (atRest && !receiptOnly(room, end.seat.id, turn)) return "rests";
  if (mailed.size > 0) return "carried";
  // the report of a seat's first turn on the brief a seat wrote it, or of new work the seat above gave it once its work closed, carries its plan; any other asks nothing of the seat above where mail started it or the timeline tells it
  if (
    traits(role).progress === true &&
    !turn.briefed &&
    !newWork &&
    (wake.length > 0 || room.timeline.silencesStatus(room.engine.projectOf(end.seat.id)))
  )
    return "progress";
  return "said";
}

/** Whether a seat is at rest for good: no seat under it at work, no wake-up set by it or for it, and no mail waiting that starts its next turn. */
async function rests(room: RoomContext, id: string): Promise<boolean> {
  const eng = room.engine;
  if (eng.wakeUpsOf(id, 1).length > 0 || eng.startsTurn(id)) return false;
  const below = eng.allSeats().filter((seat) => eng.isAncestor(id, seat.agentId));
  if (below.length === 0) return true;
  const live = await room.host.live().catch(() => null);
  if (!live) return false;
  return !below.some((seat) => {
    const now = live.get(seat.agentId);
    return now !== undefined && (now.status === "running" || now.waiting);
  });
}

/** The mail of `reader` that started a turn a seat of `role` told nothing of the room answers in its report: the newest ask, else the newest that starts a turn, as a quiet ACCEPT read beside a REJECT does not, else the newest; none for any other seat. */
function answeredBy(role: string, wake: readonly Mail[], reader: string | null): Mail | undefined {
  const fromReader = unaware(role) ? wake.filter((mail) => mail.sender === reader) : [];
  return (
    fromReader.findLast((mail) => mail.needs !== "nothing") ??
    fromReader.findLast((mail) => !QUIET.has(mail.signal)) ??
    fromReader.at(-1)
  );
}

/** The report a turn's end sends up to `to`, with its kind; null when the room tries the turn again, or the seat's own mail already carried it. A seat told nothing of the room says its words to its reader in every turn, so its reply carries them all since its last. A failure's report gives the seat's final words, then its provider's error whole under a head of its own, its secrets hidden there and in the subject, the error cut, marked, where the two would pass what a mail shows. */
async function reportOf(
  room: RoomContext,
  turn: Gathered,
  to: string,
  signal: string | undefined,
  stands: boolean,
  newWork: boolean,
): Promise<{ mail: NewMail; kind: ReportKind } | null> {
  const { end, role, failure } = turn;
  const { seat, outcome, text } = end;
  const kind = await kindOf(room, turn, signal, stands, newWork);
  if (kind === "retried") return null;
  if (kind === "carried") {
    room.log(
      `turn end of ${seat.id}: the seat mailed ${signal ?? "its report"} to its parent itself, so nothing more goes up`,
    );
    return null;
  }
  const shape = REPORTS[kind];
  const name = `${role} ${seat.title ?? seat.id}`;
  const answered = answeredBy(role, turn.wake, to);
  const chars = room.policy.room.params.mailChars;
  const words = unaware(role) ? wordsSince(turn.texts, chars) : text;
  const error = outcome.kind === "failed" ? redact(outcome.error.trim()) : "";
  let body = words || `(no final message; outcome ${outcome.kind})`;
  if (outcome.kind === "failed") {
    const said = words ? `The seat's final message:\n\n${words}` : "The seat left no final message.";
    const head = `\n\nThe error its provider (${seat.provider}) gave, not the seat's words:\n\n`;
    const told = error || "(no text)";
    const cut = `\n[the error is cut here: ${told.length} characters in all]`;
    const left = chars - said.length - head.length;
    body =
      said + head + (told.length <= left ? told : `${told.slice(0, Math.max(0, left - cut.length)).trimEnd()}${cut}`);
  }
  const mail: NewMail = {
    from: { agentId: seat.id, role },
    to,
    priority: shape.priority,
    signal: outcome.kind === "failed" ? "FAILED" : kind === "review" ? signal! : unaware(role) ? "REPLY" : "TURN ENDED",
    subject:
      outcome.kind === "failed"
        ? `FAILED: ${error.slice(0, 120)}`
        : kind === "review"
          ? `${signal} from ${name}`
          : unaware(role)
            ? `reply: ${name}`
            : `turn ended: ${name}`,
    body,
    needs: shape.needs,
    why: shape.why(failure && "gaveUpAfter" in failure ? failure.gaveUpAfter : 0, signal),
    ...(shape.quiet ? { quiet: true as const } : {}),
    ...(answered ? { replyTo: answered.id, thread: answered.thread } : {}),
  };
  return { mail, kind };
}

/** A seat's words since its last reply, oldest first: as many of the newest as `chars` holds, the last always, and how many were left out. */
function wordsSince(texts: readonly string[], chars: number): string {
  const kept: string[] = [];
  let used = 0;
  for (const text of [...texts].reverse()) {
    if (kept.length > 0 && used + text.length > chars) break;
    kept.unshift(text);
    used += text.length;
  }
  const left = texts.length - kept.length;
  const note = left > 0 ? `(the words of ${left} earlier turn${left === 1 ? "" : "s"} are left out for length)` : null;
  return [note, ...kept].filter(Boolean).join("\n\n");
}

/** The reply to a handoff request: the room starts the successor and says so; false when it did not. */
async function answerRotation(
  room: RoomContext,
  end: TurnEnd,
  record: SeatRecord,
  kept: NewMail | null,
  reportsTo: string | null,
): Promise<boolean> {
  const id = end.seat.id;
  const asked = room.rotations.get(id)!;
  const eng = room.engine;
  const handoff = end.outcome.kind === "completed" ? handoffOf(end.text) : null;
  let problem =
    end.outcome.kind === "completed"
      ? "its reply was empty"
      : `its turn ${end.outcome.kind === "failed" ? "failed" : "was canceled"} before it wrote a handoff`;
  if (handoff) {
    room.rotations.starting(id);
    eng.pause(id);
    let next: Awaited<ReturnType<typeof rotate>> | undefined;
    const given = successorLines(room, record);
    try {
      next = await rotate(
        {
          host: room.host,
          engine: eng,
          mark: (id, seat) =>
            room.reloads.startMarks(id, () =>
              promptMarks(seat, room.policy, (cwd, role) => room.knowledge.promptFor(cwd, role)),
            ),
          stands: (id) => room.reloads.standing(id),
          ...TABLE_IN_FORCE,
          handOver: (from, to) => {
            // the successor starts its task's rounds afresh, and its own count at none; the review rounds the old seat opened end, their held mail moved to the successor
            void endRounds(room, from, true, to).catch((error) =>
              room.log(`the review rounds of ${from} were not released: ${String(error)}`),
            );
            room.rounds.forget(taskOf(room, from));
            room.taskKeys.succeed(from, to);
            room.engine.inheritHandIns(from, to);
            room.operations.cards.moved(from, to);
            room.acceptance.inherit(from, to);
            room.finishes.inherit(from, to);
          },
        },
        record,
        handoff,
        given ?? [],
        raisesTier(room.rounds.rejected(taskOf(room, id)), room.seatRounds.count(id)),
        asked.provider,
      );
    } catch (error) {
      eng.unpause(id);
      await eng.deliver(id);
      problem = `its successor could not be started (${errorText(error)})`;
    }
    if (next) {
      room.rotations.done(id);
      try {
        // mail that came in while the successor started is the successor's
        await eng.move(id, next.id);
      } catch (error) {
        room.log(`rotation: mail held for ${id} did not move to ${next.id}: ${errorText(error)}`);
      } finally {
        eng.unpause(id);
      }
      if (kept && reportsTo) await eng.postReport({ ...kept, to: reportsTo });
      for (const told of new Set([asked.by, ...(reportsTo ? [reportsTo] : [])]))
        await eng.post({
          from: fromRoom,
          to: told,
          priority: "fyi",
          signal: "ROTATED",
          subject: `ROTATED: ${record.role} ${record.title ?? id} continues in a fresh seat`,
          body: `The room started ${nextTitle(record.title)} (${next.id}) on ${next.provider === record.provider ? "" : `${next.provider}/`}${next.model}${next.raised ? ` (a tier up: it was sent back ${times(TASK_ROUNDS)} on its task or ${times(SEAT_ROUNDS)} in all)` : ""}, with the brief in force and the handoff the old seat wrote. The seats the old one launched report to it now. ${next.left.length === 0 ? `The old seat ${id} is archived` : `The old seat ${id} is not archived, because these did not move to the successor: ${next.left.join("; ")}. Move them, then archive it`}: write to ${next.id} from here on.`,
          needs: "nothing",
          quiet: true,
        });
      return true;
    }
  }
  room.rotations.done(id);
  await rotationFailed(room, asked.by, record, problem);
  return false;
}

/** What a seat that takes `seat`'s place is told of the old seat's record; null for none. */
const successorLines = (room: RoomContext, seat: SeatRecord): string[] | null =>
  room.knowledge.forSuccessor(seat.agentId, unaware(seat.role));

/** The end of a mail that tells an asker the room did not replace `seat`: the lines the room's own successor would be given of its record, and who reads them for how long, as the asker reads a seat under it until the room's sweep forgets that seat once archived; empty where a successor would be given none. */
export function recordNote(room: RoomContext, seat: SeatRecord | undefined): string {
  const lines = seat && successorLines(room, seat);
  if (!lines) return "";
  const until = `${seat.archived ? "" : "while it stands and "}for about ${KEEP_LOG_DAYS} days from its archive`;
  return `\n\n${lines.join("\n")}\n\nYou read it from your seat ${until}; a seat you brief yourself does not, so its brief carries what it needs of it.`;
}

/** The asker of a rotation hears that it did not happen, and why, with where the seat's record is read. */
export async function rotationFailed(room: RoomContext, by: string, seat: SeatRecord, problem: string): Promise<void> {
  if (!room.engine.seat(by)) return;
  await room.engine.post({
    from: fromRoom,
    to: by,
    priority: "action",
    signal: "ROTATION FAILED",
    about: seat.agentId,
    subject: `ROTATION FAILED: ${seat.role} ${seat.title ?? seat.agentId} stays as it is`,
    body: `The room did not replace this seat: ${problem}. Ask again with seatwork_rotate, or brief a new seat yourself and archive this one.${recordNote(room, seat)}`,
    needs: "nothing",
  });
}

/** Puts the room's lines under what goes up. */
function addRoomLines(room: RoomContext, up: NewMail, turn: Gathered): void {
  const { task } = turn;
  try {
    if (up.signal === CANDIDATE || turn.changed) room.rounds.handedIn(task);
    const seat = turn.end.seat.id;
    const store = up.signal === DONE ? room.works.existing(room.engine.projectOf(seat)) : null;
    const left = store ? worktreesLine(store, task) : null;
    if (left) up.why = [up.why, left].filter(Boolean).join("; ");
  } catch (error) {
    room.log(`the room's own lines under the report of ${turn.end.seat.id} were not all added: ${errorText(error)}`);
  }
}

/** A round member's report, whatever its signal, as it is stored now, in the same stretch as the round it meets: held while its round waits, the last naming the model families of its round's answers; one of a turn that failed ends its round and takes what the round held with it; a round already ended holds nothing. */
function heldFor(room: RoomContext, up: NewMail, id: string, member: Outgoing["member"]): NewMail {
  if (!member) return up;
  const left = member.failed ? room.gate.gone(id) : null;
  if (left) return { ...up, round: left.round };
  const minutes = Number(room.policy.room.params[REVIEW_STALL]) || 0;
  const held = member.failed ? null : room.gate.reported(id, member.family, minutes * 60_000);
  if (!held) return up;
  const awaited =
    held.awaited > 0
      ? `the ${held.awaited} other${held.awaited === 1 ? "" : "s"} of its round`
      : "the rest of its round";
  const why = [
    up.why,
    held.heldUntil ? `held for ${awaited}` : undefined,
    held.families && held.families.length > 1
      ? `this round's ${held.families.length} answers came from these model families: ${spreadOf(held.families)}`
      : undefined,
  ];
  return { ...up, round: held.round, heldUntil: held.heldUntil, why: why.filter(Boolean).join("; ") };
}

/** A round member that will not report ends its round: what the round holds goes to its Owner. */
export async function leaveRound(room: RoomContext, id: string): Promise<void> {
  const left = room.gate.gone(id);
  if (left) await room.engine.release(left.owner, left.round);
}

/** The seat's run is over, or (`gone`) it is archived or rotated out, its held mail at `holder`: the rounds it opened that end go to it. */
export async function endRounds(room: RoomContext, owner: string, gone = false, holder = owner): Promise<void> {
  const ended = gone ? room.gate.ownerGone(owner) : room.gate.runEnded(owner);
  for (const round of ended) await room.engine.release(holder, round);
}

/** The model family a seat runs on; unknown where the room cannot tell. */
async function familyOfSeat(room: RoomContext, id: string): Promise<string> {
  const provider = room.engine.seat(id)?.provider ?? "";
  const model = await room.host
    .seat(id)
    .then((seat) => seat?.model ?? null)
    .catch(() => null);
  return familyOf(model, provider.split("-")[0]) ?? "unknown";
}

/** How many of `families` are each one, most first. */
function spreadOf(families: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const family of families) counts.set(family, (counts.get(family) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([family, count]) => `${family} ${count}`)
    .join(", ");
}

/** A turn of a seat ended: what each turn owes is done now, the turn counted and, for a seat that is no narrator, its record kept and the skills it loaded counted; the turn, the task its seat holds and the mail of the room's texts the app reports among its `prompts` are kept toward the seat's finish, all with no wait between, so that a room that stops leaves no turn half kept; `live` is the seat as the app shows it. */
export function turnEnded(
  room: RoomContext,
  end: TurnEnd,
  startedAt: string,
  prompts: RoomPrompt[],
  live: LiveSeat | null,
): void {
  const id = end.seat.id;
  const role = parseSeat(end.seat.provider)?.role;
  const wake = room.engine.takeWake(id, prompts);
  let record: TurnRecord | null = null;
  let task = "";
  let opener: string | null = null;
  if (role && narrates(role)) {
    room.operations.spent(id, role, usageAfter(end, live?.usage)?.outputTokens);
  } else if (role) {
    task = taskOf(room, id);
    opener = room.engine.takeOpener(id);
    record = noteTurn(room, end, role, task, startedAt, opener);
    spent(room, end, role, live);
  }
  const cut = room.engine.takeCutIn(id);
  room.finishes.ended(id, {
    turnId: end.turnId,
    text: end.text,
    outcome: end.outcome,
    task,
    record,
    wake,
    cutIn: cut.length > 0,
    cutInFrom: startersOf(room, id, cut),
    briefed: opener !== null && opener !== ROOM_SENDER.agentId,
    unheard: end.past !== undefined,
    events: end.events,
  });
}

/** Who sent the mail of `ids`, handed to seat `id` inside its turn, that starts a turn, each once: a word that starts no turn is not counted. */
export function startersOf(room: RoomContext, id: string, ids: readonly number[]): string[] {
  const from = ids.flatMap((mailId) => {
    const mail = room.engine.lookupMail(mailId, id);
    return mail && !QUIET.has(mail.signal) ? [mail.from] : [];
  });
  return [...new Set(from)];
}

/** How a seat came to rest, in the words of a turn's end: a Stop, a person's or a seat's cancel alike, as a turn canceled, an error as a failed turn, and a rest as its last turn ended. */
export type Finish = { kind: "idle" } | { kind: "stopped" } | { kind: "error"; error: string };

/** A seat finished, as the app reports once its turns and the work they left running are over: the review rounds its run opened take no more members, and what its turns since the last finish owe is set going once, the report up, a hand-in sent back once, a review round, a rotation, built from the mail that started them and the last one's words. What a stop of the room cuts of it is left to the next start, which finds the turns as they were, and what fails before its mail is stored is kept for a later finish. */
export async function seatFinished(room: RoomContext, seat: SeatEvent, finish: Finish): Promise<void> {
  const taken = room.finishes.take(seat.id);
  try {
    await finishOf(room, seat, finish, taken);
  } catch (error) {
    if (taken) room.finishes.failed(taken);
    throw error;
  }
  if (taken) room.finishes.over(taken);
}

/** What a seat's finish owes, `taken` its turns since the last one: null where the room kept none. */
async function finishOf(room: RoomContext, seat: SeatEvent, finish: Finish, taken: Taken | null): Promise<void> {
  const role = parseSeat(seat.provider)?.role;
  const kept = role && taken && !narrates(role) ? room.engine.takeReport(seat.id) : null;
  await endRounds(room, seat.id);
  if (role && finish.kind === "stopped") room.operations.cards.stopped(seat.id);
  // only the room's own seats are read
  if (!role || !taken) return passOn(room, seat.id);
  const { run } = taken;
  const failed = run.outcome.kind === "failed" ? run.outcome : undefined;
  const end: TurnEnd = {
    seat,
    turnId: run.turnId,
    outcome:
      finish.kind === "stopped"
        ? { kind: "canceled" }
        : finish.kind === "error"
          ? {
              kind: "failed",
              error: finish.error || (failed?.error ?? ""),
              ...(failed?.code ? { code: failed.code } : {}),
            }
          : run.outcome,
    text: run.text,
    events: taken.events,
  };
  if (narrates(role)) return narratorEnded(room, end);
  const endedAt = Date.now();
  const turn = await gather(room, end, role, taken, kept);
  if (!turn) return;
  const stored = (out: Outgoing | null, sent: Sent) =>
    room.finishes.stored(taken, () => sentOut(room, turn, out, endedAt, sent));
  if (!turn.reportsTo) await oweOwner(room, turn, () => stored(null, NOTHING_SENT));
  const out = await outgoing(room, turn);
  if (room.finishes.closed || (await rotationAnswered(room, turn, out))) return;
  if (out.closes) closeOwnWakes(room, turn);
  const quota = quotaBegan(turn);
  const sent = await sendOut(room, turn, out, (mail) => quota || stored(out, mail));
  await quotaTold(room, turn, () => stored(out, sent));
  stored(out, sent);
  room.finishes.over(taken);
  await notifyDone(room, end, role);
}

/** Whether a turn's failure began its seat's wait on a quota, which the seat above that reads its reports is owed a word of. */
const quotaBegan = ({ failure, reportsTo }: Gathered): boolean =>
  !!reportsTo && !!failure && "retry" in failure && failure.retry.kind === "limited" && failure.began === true;

/** What a finish leaves once its mail is out, with no wait in it: the hand-in counted, the card of work it closed, and the timeline told. */
function sentOut(room: RoomContext, turn: Gathered, out: Outgoing | null, endedAt: number, sent: Sent): void {
  const id = turn.end.seat.id;
  const { reportsTo } = turn;
  if (reportsTo) room.engine.worked(id, sent.up, out?.handedIn === true && sent.up !== null);
  if (out?.handedIn && sent.up !== null && reportsTo)
    room.acceptance.handedIn(id, { task: turn.task, owner: taskOf(room, reportsTo), report: sent.up });
  if (out?.closes) room.operations.cards.done(id);
  tellTimeline(room, turn, out, endedAt, sent.report);
}

/** A turn that failed on a quota, once the turn's own words are out: where the failure began the seat's wait, the seat above that reads its reports is mailed once, by the seat, its model and the times its failure and the room hold, the word kept with the wait so that its end takes it back unread; each failure leaves a line in the log by case, one the operator reads in its digest where the seat above was mailed of the wait, and one that wakes it where nobody above reads the seat or no word of the wait was sent; `stored` is called as that mail is stored. */
async function quotaTold(room: RoomContext, turn: Gathered, stored: () => void): Promise<void> {
  const { end, failure, reportsTo, role } = turn;
  if (!failure || !("retry" in failure) || failure.retry.kind !== "limited") return;
  const id = end.seat.id;
  const waits = `turn of ${id} failed (limited); the room starts it again when its quota is back`;
  if (!reportsTo)
    return room.operations.log(
      `${waits}; nobody above it reads its reports, the person's list shows it`,
      !inRoom(role),
    );
  if (!failure.began && failure.told)
    return room.operations.log(
      `turn of ${id} failed (limited) again; the room keeps waiting for its quota, and mailed ${reportsTo} when the wait began`,
      false,
    );
  if (!failure.began)
    return room.log(`${waits}; the seat above it, ${reportsTo}, was not told: no word of this wait was sent`);
  try {
    const model = (await room.host.seat(id).catch(() => null))?.model;
    const record = room.engine.seat(id) ?? { role, agentId: id, title: null };
    const { subject, body } = quotaWord(
      failure.retry,
      seatLabel(record),
      model ? `${end.seat.provider}/${model}` : end.seat.provider,
    );
    const { since } = failure.retry;
    await room.engine.post(
      {
        from: fromRoom,
        to: reportsTo,
        priority: "action",
        signal: "QUOTA",
        about: id,
        subject,
        body,
        needs: "nothing",
      },
      (mail) => {
        room.recovery.told(id, since!, { to: reportsTo, mail: mail.id });
        stored();
      },
    );
    room.operations.log(`${waits}, and mailed ${reportsTo} once`, false);
  } catch (error) {
    room.log(`${waits}; the seat above it, ${reportsTo}, was not told: ${errorText(error)}`);
  }
}

/** A seat's report that closes its work goes up: the wake-ups it set for itself before the turns that sent it watched that work, and are canceled, one that fired while its WAKE waits unread with that mail; one set in those turns, a promise the report may name, stays. */
function closeOwnWakes(room: RoomContext, turn: Gathered): void {
  const id = turn.end.seat.id;
  const { since } = turn;
  if (!since) return;
  try {
    const closed = [...room.engine.wakeUpsOf(id, WAKES_READ), ...room.engine.firedFor(id)]
      .filter((wake) => wake.seat === id && wake.by === id && wake.at < since)
      .flatMap((wake) => (room.engine.cancelWakeUp(id, wake.id, id) ? [`#${wake.id}`] : []));
    if (closed.length)
      room.log(`${id} closed its work: the wake-ups it set for itself before, ${closed.join(", ")}, are canceled`);
  } catch (error) {
    room.log(`the wake-ups ${id} set for itself were not canceled with its work: ${errorText(error)}`);
  }
}

/** The timeline is told of a turn once its mail is out: a Lead's turn narrated with `report` the mail the room sent up from its final message, a watching seat's marking the wakes it answered. */
function tellTimeline(
  room: RoomContext,
  turn: Gathered,
  out: Outgoing | null,
  endedAt: number,
  report: number | null,
): void {
  const { end, role, wake } = turn;
  try {
    if (traits(role).briefs === true)
      room.timeline.leadTurnEnded({
        seat: end.seat.id,
        turns: turn.records,
        startedAt: turn.records[0]?.startedAt ?? turn.since ?? new Date(endedAt).toISOString(),
        endedAt: new Date(endedAt).toISOString(),
        report,
        up:
          out && turn.reportsTo && (out.kept ?? out.report)
            ? {
                to: [turn.reportsTo],
                quiet: !out.kept && out.report?.quiet === true,
              }
            : null,
      });
    if (traits(role).watches === true)
      room.timeline.watcherEnded(end.seat.id, wake, room.owed.askedInTurn(end.seat.id));
  } catch (error) {
    room.log(`timeline: the turn of ${end.seat.id} was not told: ${errorText(error)}`);
  }
}

/** A seat began a turn with as many turns kept as the room holds toward its finish: the timeline is given them now, a Lead's as its turns so far, the mail it got until this turn began among them, with no report named, each mail it sent up, a report it kept among them, waiting to reach the seat above as any loud mail up does, and its finish tells the turns after; another seat's turns no narrator reads. */
export function handOver(room: RoomContext, seat: string, records: readonly TurnRecord[], startedAt: string): void {
  try {
    room.timeline.leadTurnEnded({
      seat,
      turns: records,
      startedAt: records[0].startedAt,
      endedAt: startedAt,
      report: null,
      up: null,
      goesOn: true,
    });
  } catch (error) {
    room.log(`timeline: the turns of ${seat} so far were not told: ${errorText(error)}`);
  }
}

/** The narrator finished: the timeline is told, with what the room handed the prompts that opened the turn under, its answer having come through its tool; it reaches no record, check or report. */
async function narratorEnded(room: RoomContext, end: TurnEnd): Promise<void> {
  const id = end.seat.id;
  room.engine.takeReport(id);
  room.mailedUp.delete(id);
  room.recovery.forget(id);
  const usage = (await room.host.seat(id).catch(() => null))?.usage ?? null;
  const { outcome } = end;
  const failure =
    outcome.kind === "failed" ? outcome.error : outcome.kind === "canceled" ? "its turn was canceled" : null;
  try {
    const prompts = end.events.flatMap((event) => (event.kind === "prompt" && event.id ? [event.id] : []));
    await room.timeline.scribeEnded(id, failure, usage?.contextWindowUsedTokens ?? null, prompts);
  } catch (error) {
    room.log(`timeline: the narrator's turn end was not handled: ${errorText(error)}`);
  }
  await room.engine.deliver(id);
}

/** The finish of an agent the room did not set up, or of a seat whose turns the room kept none of, as when the app cut its turn: mail held for it goes on, and a report it kept stays kept, for the finish of the turn the room resumes or for the sweep once nothing holds the seat. */
async function passOn(room: RoomContext, id: string): Promise<void> {
  room.mailedUp.delete(id);
  await room.engine.deliver(id);
}

/** The mail that started a resumed turn's finish: the cut turn's opening mail in place of the RESUME mail that continued it, plus any other mail of the finish, each once. */
function restoredWake(room: RoomContext, id: string, wake: readonly Mail[], cut: CutCause): Mail[] {
  const seen = new Set<number>();
  const out: Mail[] = [];
  for (const mail of [...room.engine.mailFor(id, cut.wakeIds), ...wake.filter((one) => one.id !== cut.resumeMailId)]) {
    if (seen.has(mail.id)) continue;
    seen.add(mail.id);
    out.push(mail);
  }
  return out;
}

/** Reads a room seat's work since its last finish: its task as its last turn ended, read once so every part of the finish speaks of the same one, the mail its turns ended with taken, a failure mended, and its last usage read; a seat that hands work in has the HEAD its turn ended on kept, and its turn changed the work where that HEAD moved in the turn; what is read once of its recovery and its work is kept with the finish as it is read, with no wait between; null where the room stopped meanwhile, the finish left to the next start. */
async function gather(
  room: RoomContext,
  end: TurnEnd,
  role: string,
  taken: Taken,
  kept: NewMail | null,
): Promise<Gathered | null> {
  const { run } = taken;
  const id = end.seat.id;
  const task = run.turns > 0 ? run.task : taskOf(room, id);
  const mailed = room.mailedUp.get(id) ?? new Set<string>();
  room.mailedUp.delete(id);
  const reportsTo = readerOf(room, end.seat, role);
  // the app shows a named seat by its name and task: what it is was kept with its record
  const kind = room.engine.seat(id) ?? { role };
  const reviewer = reviews(kind);
  const completed = end.outcome.kind === "completed";
  const moved = (handsIn(kind) && (await room.acceptance.turnEnded(id, completed).catch(() => false))) || !!run.moved;
  if (room.finishes.closed) return null;
  const cut = room.recovery.cutFor(
    id,
    run.wake.map((mail) => mail.id),
  );
  const wake = cut ? restoredWake(room, id, run.wake, cut) : run.wake;
  const cutInFrom = cut?.cutInFrom?.length
    ? [...new Set([...(run.cutInFrom ?? []), ...cut.cutInFrom])]
    : (run.cutInFrom ?? []);
  const since = cut ? (earliestTime(cut.since, run.startedAt) ?? run.startedAt) : run.startedAt;
  const cutIn = run.cutIn === true || (cut?.cutInFrom?.length ?? 0) > 0;
  const mended = run.failure ? { failure: run.failure } : mend(room, end, role, reportsTo);
  const { failure } = mended;
  const { outcome } = end;
  room.finishes.workedOut(taken, {
    outcome,
    wake,
    startedAt: since,
    moved,
    cutInFrom,
    ...(cutIn ? { cutIn } : {}),
    ...(failure ? { failure } : {}),
  });
  if (mended.news) await notifyQuota(room, mended.news, rowOf(end.seat.provider));
  const changed = completed && moved;
  return {
    end,
    role,
    task,
    reportsTo,
    wake,
    mailed,
    kept,
    failure,
    changed,
    reviewer,
    records: run.records,
    texts: run.texts,
    since,
    bare: run.bare === true,
    cutIn,
    cutInFrom,
    briefed: run.briefed === true,
    atWorkBefore: taken.before.atWork === true,
  };
}

/** Hands a turn to the districts that keep turns: the skills it loaded are counted and its record kept, the first turn of a seat another opened with `opener`, who wrote its opening prompt, as the seat's record held it; where the record keeps it, or for a seat whose turns the timeline narrates where the record is off, the steps of it a narration reads, with that writer; null where neither holds it. */
function noteTurn(
  room: RoomContext,
  end: TurnEnd,
  role: string,
  task: string,
  startedAt: string,
  opener: string | null,
): TurnRecord | null {
  try {
    room.operations.skillsLoaded(role, skillsLoaded(end.events));
  } catch (error) {
    room.log(`the skills ${end.seat.id} loaded were not counted: ${errorText(error)}`);
  }
  let kept: TurnRecord | null = null;
  const by = opener === null ? {} : { opener };
  room.knowledge.turnEnded(
    {
      agent: end.seat.id,
      opener,
      role,
      task,
      turnId: end.turnId,
      outcome: end.outcome.kind,
      events: end.events,
      startedAt,
      ...(end.past ? { endedAt: end.past.endedAt } : {}),
    },
    (ref, at, endedAt) => (kept = { ref, startedAt: at, endedAt, ...by }),
    (ref, at, endedAt) => {
      if (!traits(role).briefs || !room.timeline.activeAt(room.engine.projectOf(end.seat.id))) return;
      const entries = entriesOf(end.events, opener !== null)
        .filter((entry) => NARRATED_KINDS.includes(entry.kind))
        .map(({ ordinal, kind, text }) => ({ ordinal, kind, text }));
      kept = { ref, startedAt: at, endedAt, entries, ...by };
    },
  );
  return kept;
}

/** Counts a turn, on its run card too with the person's words in it and the model it ran on, and reads a compaction the timeline did not show from the seat's context falling; the seat's usage, null when the app has none. */
function spent(room: RoomContext, end: TurnEnd, role: string, live: LiveSeat | null): SeatUsage | null {
  const id = end.seat.id;
  const usage = usageAfter(end, live?.usage);
  const personWrote = end.events.some((event) => event.kind === "prompt" && event.from === "person");
  const card = room.operations.cards.turnEnded(id, personWrote, live);
  room.operations.spent(id, role, usage?.outputTokens, card);
  const shown = end.events.some((event) => event.kind === "compaction");
  const before = room.lastUsage.get(id);
  if (usage) room.lastUsage.set(id, { ...usage });
  const fell = usage !== null && contextFell(before, usage);
  // one the timeline showed is not told twice
  if (fell && !shown) room.knowledge.compacted(id);
  if (fell || shown) room.reloads.tableCompacted(id);
  return usage;
}

/** A failed turn is the room's to mend first: a quota is waited out and shown to the person, a service error tried again; any other end is the Owner's word, and no retry stays planned, its line waking the operator where no seat above reads the seat and the seat is not the operator's own; `news` a quota the person is yet to be notified of. */
function mend(
  room: RoomContext,
  end: TurnEnd,
  role: string,
  reportsTo: string | null,
): { failure: Failure | null; news?: Retry } {
  const id = end.seat.id;
  const { outcome } = end;
  if (outcome.kind !== "failed") {
    if (outcome.kind === "completed") room.recovery.forget(id);
    else room.recovery.canceled(id, Date.now());
    return { failure: null };
  }
  // read before the failure joins them: a seat on a sign-in already out, itself among them, tells the person nothing new
  const rowOut = rowWaits(room, end.seat.provider, id);
  const failure = room.recovery.failed(id, end.seat.provider, outcome.error, Date.now(), outcome.code);
  if ("retry" in failure && failure.retry.kind !== "limited")
    room.operations.log(`turn of ${id} failed (${failure.retry.kind}); the room resumes it, nobody is told`, false);
  if (!("retry" in failure)) {
    const tries = failure.gaveUpAfter > 0 ? ` after ${failure.gaveUpAfter} tries` : "";
    const clean = cleanError(outcome.error);
    const reason = clean ? `: "${clean.replaceAll('"', "'")}"` : "";
    room.operations.log(
      `turn of ${id} (${role}) failed (${failure.kind}${tries})${reason}`,
      reportsTo === null && !inRoom(role),
    );
  }
  if (!("retry" in failure) || failure.retry.kind !== "limited") return { failure };
  quotaShown(room, failure.retry);
  return rowOut ? { failure } : { failure, news: failure.retry };
}

/** A quota is the person's to know of: the app lists the seat waiting, once for each time it ran out, its words following the room's last look. */
export function quotaShown(room: RoomContext, retry: Retry): void {
  room.owed.set({
    key: `${retry.agentId}:quota:${room.recovery.episode(retry.agentId) ?? retry.since ?? 0}`,
    agentId: retry.agentId,
    title: appTitle(room.engine.seat(retry.agentId)),
    what: retryNote(retry, PERSON_CLOCKS),
    at: new Date().toISOString(),
  });
}

/** A seat given up on its quota at a mark of the room's, no turn of its carrying the word: out of its round, FAILED to the seat above that reads its reports, as a turn that failed for good goes, its line on the person's list settled, or that line FAILED where nobody above reads them; the stopped seat keeps its mail until its sign-in serves again. */
export async function quotaGaveUp(room: RoomContext, agentId: string, why: string, taskSince: number): Promise<void> {
  const record = room.engine.seat(agentId);
  if (!record) return;
  const to = readerOf(room, { id: agentId, parentId: record.parentAgentId } as SeatEvent, record.role);
  // a member of a round that will not report ends it, and its FAILED takes what the round held with it
  const left = room.gate.gone(agentId);
  const clean = cleanError(why).replaceAll('"', "'");
  room.operations.log(
    `turn of ${agentId} (${record.role}) failed (limited): "given up on its quota${clean ? `, ${clean}` : ""}"`,
    !to && !inRoom(record.role),
  );
  if (!to) {
    if (left) await room.engine.release(left.owner, left.round);
    const key = `${agentId}:quota:${room.recovery.episode(agentId) ?? Date.now()}`;
    room.owed.set({ key, agentId, title: appTitle(record), what: "FAILED", at: new Date().toISOString() });
    if (inRoom(record.role)) return;
    return notifyFailed(room, agentId, key, `Out of quota (${why}); work is stopped.`);
  }
  room.owed.turnSettled(agentId);
  const key = `quota-failed:${agentId}:${taskSince}`;
  if (room.engine.roomNotice(to, key)) return;
  await room.engine.post({
    key,
    from: fromRoom,
    to,
    priority: "blocking",
    signal: "FAILED",
    about: agentId,
    subject: `FAILED: ${seatLabel(record)}: out of quota, ${why}`,
    body: "The room read its quota at its marks and sent it nothing while it waited. Its work is stopped. New mail waits for its quota, or you can archive it and brief a new seat.",
    needs: "decision",
    ...(left ? { round: left.round } : {}),
  });
}

/** A seat nobody above reads by mail: the Owner reads its final message, and the app lists a turn that failed for good, and notifies them of it; what it asks of them it puts on the list itself, and settles itself; `listed` is called as its line is. */
async function oweOwner(room: RoomContext, turn: Gathered, listed: () => void): Promise<void> {
  const { end, failure } = turn;
  const id = end.seat.id;
  if (end.outcome.kind !== "failed" || (failure && "retry" in failure)) return;
  const quotaEnded = failure && "kind" in failure && failure.kind === "limited" && room.recovery.stopped(id);
  const key = quotaEnded ? `${id}:quota:${room.recovery.episode(id)}` : `${id}:${Date.now()}`;
  room.owed.set({
    key,
    agentId: id,
    title: appTitle(room.engine.seat(id)),
    what: "FAILED",
    at: new Date().toISOString(),
  });
  listed();
  if (quotaEnded && inRoom(turn.role)) return;
  await notifyFailed(room, id, key, end.outcome.error || "Stopped on an unrecovered error.");
}

/** What a turn sends: the reports up with the room's lines under them, or the mail that returns a candidate to its seat in their place; the signal it ended with is kept as the seat's last, read before it changes, a seat told nothing of the room having handed its work over when its work changed, and a first turn on a seat's brief the room tries again leaves its mark to the next finish. */
async function outgoing(room: RoomContext, turn: Gathered): Promise<Outgoing> {
  const { end, reportsTo } = turn;
  const id = end.seat.id;
  const canceled = end.outcome.kind === "canceled";
  const signal = signalOfTurn(turn);
  const ended = signal ?? (turn.changed ? CANDIDATE : undefined);
  const before = room.finishes.lastSignal(id);
  const stands = !ended && standing(turn, before);
  const newWork = before !== undefined && CLOSES_WORK.has(before) && aboveSpoke(turn);
  if (reportsTo && !canceled && ended) room.finishes.signalled(id, ended);
  else if (reportsTo && !canceled && !stands) room.finishes.signalled(id, undefined);
  if (turn.briefed && turn.failure && "retry" in turn.failure) room.finishes.retried(id);
  let kept = turn.kept && again(turn, before) ? quietAgain(turn.kept) : turn.kept;
  const made = reportsTo && !canceled ? await reportOf(room, turn, reportsTo, signal, stands, newWork) : null;
  const report = made?.mail ?? null;
  const handed = handedIn(turn, kept ?? report);
  await keepClosed(room, turn, kept ?? report);
  const up = kept ?? report;
  const closes = !!up && closesUp(turn, up);
  if (up) addRoomLines(room, up, turn);
  const member =
    up && room.gate.awaits(id) ? { failed: end.outcome.kind === "failed", family: await familyOfSeat(room, id) } : null;
  if (!up && canceled) await leaveRound(room, id);
  return { kept, report, handedIn: handed, closes, member };
}

/** Whether a kept DONE says again what the seat above has: the seat's last turn ended with it too, only mail that asked nothing started this one, and the seat above did not speak to it inside its turns. */
const again = (turn: Gathered, before: string | undefined): boolean =>
  turn.kept?.signal === DONE && before === DONE && askedNothing(turn.wake) && !aboveSpoke(turn);

/** Whether a turn that sent no signal leaves the seat's last one standing: that one closed its work, the turn completed, no person wrote to it since, and the seat above did not speak to it. */
const standing = (turn: Gathered, before: string | undefined): boolean =>
  before !== undefined &&
  CLOSES_WORK.has(before) &&
  turn.end.outcome.kind === "completed" &&
  !aboveSpoke(turn) &&
  !turn.end.events.some((event) => event.kind === "prompt" && event.from === "person");

/** Whether the seat above spoke to the seat in its turns: its mail that starts a turn opened one of them or was handed in inside one; a word that starts no turn is not speaking. */
const aboveSpoke = (turn: Gathered): boolean =>
  turn.wake.some((mail) => mail.sender === turn.reportsTo && !QUIET.has(mail.signal)) ||
  (turn.reportsTo !== null && turn.cutInFrom.includes(turn.reportsTo));

/** A kept report that says nothing new, made one that starts no turn. */
function quietAgain(kept: NewMail): NewMail {
  const shape = REPORTS.again;
  return {
    ...kept,
    priority: shape.priority,
    needs: shape.needs,
    quiet: true,
    why: [kept.why, shape.why(0)].filter(Boolean).join("; "),
  };
}

/** Whether a Lead's completed turn sends up a report that closes its work. */
const closesUp = (turn: Gathered, up: NewMail): boolean =>
  turn.end.outcome.kind === "completed" && traits(turn.role).briefs === true && CLOSES_WORK.has(up.signal ?? "");

/** A Lead's report that closes its work keeps on its run card what that work took: the head, base and writers of the ACCEPTs it gave since its last. */
async function keepClosed(room: RoomContext, turn: Gathered, up: NewMail | null): Promise<void> {
  const { end, role } = turn;
  const signal = up?.signal;
  if (end.outcome.kind !== "completed" || traits(role).briefs !== true || !signal || !CLOSES_WORK.has(signal)) return;
  const id = end.seat.id;
  const closed = await room.acceptance.closedWork(id, end.seat.cwd).catch((error) => {
    room.log(`acceptance: what the DONE of ${id} closed was not read: ${errorText(error)}`);
    return null;
  });
  if (closed) room.operations.cards.closed(id, closed);
}

/** Whether a writing seat's completed turn hands work in with its report: one told nothing of the room by what the turn changed, another by the report's signal. */
function handedIn(turn: Gathered, handIn: NewMail | null): boolean {
  const { end, role } = turn;
  return (
    traits(role).writes === true &&
    end.outcome.kind === "completed" &&
    !!handIn &&
    (unaware(role) ? turn.changed : handIn.signal === CANDIDATE)
  );
}

/** Answers the rotation asked of a seat whose handoff this turn is; true when its successor started. */
async function rotationAnswered(room: RoomContext, turn: Gathered, out: Outgoing): Promise<boolean> {
  const { end, wake, reportsTo } = turn;
  const id = end.seat.id;
  const asked = room.rotations.get(id);
  const record = room.engine.seat(id);
  if (!asked || !record || !wake.some((mail) => mail.id === asked.mailId)) return false;
  // the handoff is the old seat's last word: only the report it kept goes up, with the room's lines under it
  return answerRotation(room, end, record, out.kept, reportsTo);
}

/** Sends what a turn's end owes: the mail held for the seat, and the reports up; `stored` is called as the last of them is stored, before the wait for it to reach its reader. */
async function sendOut(room: RoomContext, turn: Gathered, out: Outgoing, stored: (sent: Sent) => void): Promise<Sent> {
  const eng = room.engine;
  const { end, reportsTo } = turn;
  const id = end.seat.id;
  await eng.deliver(id);
  if (!reportsTo) return NOTHING_SENT;
  let sent = NOTHING_SENT;
  // the report the seat mailed before its turn ended goes out now, however the turn ended
  // whether a round holds the report is decided as it is stored, against the round as it is then
  if (out.kept)
    await eng.postReport(heldFor(room, { ...out.kept, to: reportsTo }, id, out.member), (mail) => {
      sent = { up: mail.id, report: null };
      if (!out.report) stored(sent);
    });
  if (out.report)
    await eng.post(out.kept ? out.report : heldFor(room, out.report, id, out.member), (mail) => {
      sent = { up: sent.up ?? mail.id, report: mail.id };
      stored(sent);
    });
  return sent;
}
