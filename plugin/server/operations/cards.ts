import cards from "../../shared/cards.json";
import { rolesWhere, traits } from "../../shared/workflow";
import { isInside } from "../files";
import type { CardTurn, OperationsStore } from "./store";

/** Run cards: the work of each Lead run and how it ended, counted by code from facts the room holds as they happen, for offline run measures. */

/** A seat as the cards read it: its role, the seat above it, its project (the folder it works in where it is in no registered one), and its stamp: provider, spec and the mark of its prompt. */
export interface CardSeatInfo {
  role: string;
  parent: string | null;
  project: string | null;
  provider: string;
  spec: string | null;
  promptMark: string | null;
}

/** A wake the timeline caused: its tier, whether it went as mail, whether the turn it woke acted (null while unread), and the seat it woke. */
export interface CardWake {
  tier: string;
  sent: boolean;
  acted: boolean | null;
  seat: string;
}

/** A mail as the cards count it: its sender, signal, and each delivery with its recipient, kind, whether it starts no turn and whether it goes down; `about` the seat a room notice speaks of. */
export interface CardMail {
  sender: string;
  signal: string;
  about?: string;
  deliveries: readonly { seat: string; kind: string; quiet: boolean; down: boolean }[];
}

/** What a DONE closes: the head its Lead's tree stood at, null for none, the base the oldest of its open ACCEPTs was read from, null for none, and each writer those ACCEPTs took with the folder it started in, null where the room no longer knows it. */
export interface CardDone {
  head: string | null;
  base: string | null;
  writers: readonly { seat: string; cwd: string | null }[];
}

/** What the cards need of the room: the store, a seat by id, the room's mark of a seat's prompt, the plugin version, the seam ids the daemon advertises, the timeline's mode at a project and the first wakes it caused about some Leads since a time, the log and the clock. */
export interface CardDeps {
  seat(id: string): CardSeatInfo | null;
  roomMark(id: string): string | null;
  version: string;
  seams: readonly string[];
  timeline(project: string): string;
  wakes(project: string, leads: readonly string[], since: string, most: number): CardWake[];
  log(line: string): void;
  now(): Date;
}

type Family = { parts: string[] };

const FAMILIES = cards.families as Record<string, Family>;
const { keys, words, bounds, measure } = cards;
const DAY = 86_400_000;
const LEADS = rolesWhere((role) => role.briefs === true);
const WATCHERS = rolesWhere((role) => role.watches === true);
const CHAIN_DEPTH = 16;
const STALE_READ = 200;
const WAKES_READ = 1000;
const TURNS_HELD = 1000;

/** The parts of a key by its family's names, the last taking the rest; null for a key of no family. */
function partsOf(key: string): { family: string; parts: Record<string, string> } | null {
  const [family, ...rest] = key.split(":");
  const spec = FAMILIES[family];
  if (!spec) return null;
  return {
    family,
    parts: Object.fromEntries(
      spec.parts.map((name, i) => [name, i === spec.parts.length - 1 ? rest.slice(i).join(":") : rest[i]]),
    ),
  };
}

/** A key of a family from its parts; undefined parts are left out. */
const keyOf = (family: string, ...parts: string[]): string => [family, ...parts].join(":");

/** A seat's turn as the cards hold it from its start to its end: when it began, the newest card then, so a card opened since is told apart, and the Lead cards opened before it that its mail went down to, each with its Lead. */
interface HeldTurn {
  at: string;
  last: number;
  down: Map<number, string>;
}

/** The room's run cards over the operations store; a step that fails is logged and never reaches the work it counts. */
export class RunCards {
  private readonly dropped = new Set<string>();
  private readonly turns = new Map<string, HeldTurn>();

  constructor(
    private readonly store: OperationsStore,
    private readonly deps: CardDeps,
  ) {}

  /** Runs a step, a failure said once in the log under `what`. */
  private attempt<T>(what: string, work: () => T): T | undefined {
    try {
      return work();
    } catch (error) {
      this.deps.log(`operations: run cards: ${what}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** The Lead a seat works under, itself when it is one; null for a seat under none. */
  private leadOf(seat: string): string | null {
    let at: string | null = seat;
    for (let depth = 0; at && depth < CHAIN_DEPTH; depth += 1) {
      const info = this.deps.seat(at);
      if (!info) return null;
      if (traits(info.role).briefs === true) return at;
      at = info.parent;
    }
    return null;
  }

  /** The open card of the Lead a seat works under, itself when it is one; null for none. */
  cardOf(seat: string): number | null {
    const lead = this.leadOf(seat);
    if (!lead) return null;
    return this.attempt(`the card of ${seat} was not read`, () => this.store.openCardOf(lead)) ?? null;
  }

  /** A Lead's card for an event: its open one, or for an event that starts work, a new one after the chain's last, once its Lead was created under the room's eye and not archived; null for none. */
  private cardFor(lead: string, opens: string | null): number | null {
    const open = this.store.openCardOf(lead);
    if (open !== null || opens === null) return open;
    const last = this.store.lastCardOf(lead);
    if (!last || last.archivedAt !== null) return null;
    return this.open(lead, last.first, last.seq + 1, opens, last.project);
  }

  /** Opens a card of a Lead and joins the Lead to it. */
  private open(lead: string, first: string, seq: number, openedBy: string, project: string): number {
    const info = this.deps.seat(lead);
    const card = this.store.openCard({
      lead,
      first,
      seq,
      openedBy,
      owner: info?.parent ? words.owner.seat : words.owner.person,
      project,
      plugin: this.deps.version,
      seams: JSON.stringify([...this.deps.seams].sort()),
      timeline: this.deps.timeline(project),
    });
    this.join(card, lead);
    return card;
  }

  /** The row a seat's work goes to on a card, joining it with its stamp when new. */
  private join(card: number, seat: string): string {
    if (this.store.onCard(card, seat)) return seat;
    const info = this.deps.seat(seat);
    return this.store.cardSeat(
      card,
      {
        seat,
        role: info?.role ?? words.other,
        spec: info?.spec ?? null,
        provider: info?.provider ?? words.other,
        promptMark: info?.promptMark ?? null,
        roomMark: this.deps.roomMark(seat),
      },
      bounds.seatsMost,
      words.other,
    );
  }

  /** Counts `key` on a card under a seat's role, the seat joining it; a key of no family is dropped and said once. */
  private add(card: number, seat: string, key: string, n = 1): void {
    if (!partsOf(key)) {
      if (!this.dropped.has(key)) this.deps.log(`operations: run cards: ${key} is no key of shared/cards.json`);
      this.dropped.add(key);
      return;
    }
    this.join(card, seat);
    const role = this.deps.seat(seat)?.role ?? words.other;
    this.store.addCount(card, role, key, n, bounds.keysMost);
  }

  /** A seat of the room was created: a Lead opens its first card, or a successor takes its predecessor's; a seat under a Lead joins that Lead's open card. */
  created(seat: string, predecessor: string | null): void {
    this.attempt(`the create of ${seat} was not counted`, () => {
      const info = this.deps.seat(seat);
      if (!info) return;
      if (traits(info.role).briefs === true) {
        if (predecessor) return this.moved(predecessor, seat);
        if (info.project) this.open(seat, seat, 1, words.openedBy.create, info.project);
        return;
      }
      const lead = this.leadOf(seat);
      const card = lead ? this.store.openCardOf(lead) : null;
      if (card !== null) this.join(card, seat);
    });
  }

  /** A seat's run goes on in its successor: its open card follows, one rotation more, and the successor joins it. */
  moved(from: string, to: string): void {
    this.attempt(`the rotation of ${from} was not counted`, () => {
      if (this.store.moveCard(from, to)) this.join(this.store.openCardOf(to)!, to);
    });
  }

  /** A turn of a seat began: it is held to its end, the oldest held let go past the most; under a Lead whose card closed, it opens the next, as its own for the Lead itself, whoever prompted it, since mail that starts its turn opens one first, and from below for a seat under it. */
  turnStarted(seat: string): void {
    this.attempt(`the turn of ${seat} was not counted`, () => {
      this.turns.delete(seat);
      if (this.turns.size >= TURNS_HELD) this.turns.delete(this.turns.keys().next().value!);
      this.turns.set(seat, { at: this.deps.now().toISOString(), last: this.store.lastCard(), down: new Map() });
      const lead = this.leadOf(seat);
      if (lead) this.cardFor(lead, lead === seat ? words.openedBy.own : words.openedBy.below);
    });
  }

  /** A mail was posted: each delivery counts on the card of its sender's Lead, else of the seat a room notice speaks of, else of its recipient's; one that starts a turn of a Lead's seat opens that Lead's next card; one a seat under no Lead sends down to a Lead's card open before its turn is held to that turn's end. */
  posted(mail: CardMail): void {
    this.attempt(`a ${mail.signal} mail was not counted`, () => {
      const from = this.leadOf(mail.sender);
      for (const delivery of mail.deliveries) {
        const seat = from ? mail.sender : mail.about && this.leadOf(mail.about) ? mail.about : delivery.seat;
        const lead = from ?? this.leadOf(seat);
        if (!lead) continue;
        const starts = delivery.kind === "to" && !delivery.quiet && this.leadOf(delivery.seat) === lead;
        const opens = starts ? (from ? words.openedBy.below : words.openedBy.above) : null;
        const card = this.cardFor(lead, opens);
        if (card === null) continue;
        const turn = from ? undefined : this.turns.get(mail.sender);
        if (turn && delivery.down && card <= turn.last) turn.down.set(card, lead);
        const key = keyOf(
          "mail",
          mail.signal || keys.none,
          delivery.kind,
          delivery.quiet ? keys.mailQuiet : keys.mailStartsTurn,
          delivery.down ? keys.mailDown : keys.mailUp,
        );
        this.add(card, seat, key);
      }
    });
  }

  /** Counts `key` on the open card of a seat's Lead, if it has one. */
  count(seat: string, key: string, n = 1): void {
    this.attempt(`${key} of ${seat} was not counted`, () => {
      const lead = this.leadOf(seat);
      const card = lead ? this.store.openCardOf(lead) : null;
      if (card !== null && n > 0) this.add(card, seat, key, n);
    });
  }

  /** A seat was stopped, by a person or by a seat's cancel, which the app does not tell apart. */
  stopped(seat: string): void {
    this.count(seat, keys.stopped);
  }

  /** A Lead's DONE closed its work: its card keeps what that work took, as the ACCEPTs it covered are swept before the card. */
  closed(lead: string, done: CardDone): void {
    this.attempt(`what ${lead}'s DONE read was not kept`, () => {
      const card = this.store.openCardOf(lead);
      if (card === null) return;
      const project = this.deps.seat(lead)?.project ?? null;
      this.store.cardAt(card, {
        head: done.head ?? null,
        writers: done.writers.length,
        base: done.base,
        worktree: done.writers.some(({ cwd }) => cwd !== null && project !== null && !isInside(cwd, project)),
      });
    });
  }

  /** A mail a seat sent again was the one the room already held. */
  replayed(seat: string): void {
    this.count(seat, keys.replay);
  }

  /** The app refused a text for a seat (agent.deliver), by its code. */
  refused(seat: string, code: string): void {
    this.count(seat, keyOf("refusal", code));
  }

  /** A verdict went down to a seat: one round more on its row, one rejection more when it returned the work, and a round's second return counted as such; `rejected` the returns of its task so far, this one included. */
  verdict(seat: string, returned: boolean, rejected: number): void {
    this.attempt(`the verdict on ${seat} was not counted`, () => {
      const lead = this.leadOf(seat);
      const card = lead ? this.store.openCardOf(lead) : null;
      if (card === null) return;
      this.store.addRound(card, this.join(card, seat), returned);
      if (returned && rejected === 2) this.add(card, seat, keys.rejectAgain);
    });
  }

  /** A turn of a seat ended: the person's words in it count once, but on the Lead of a card the person owns, whose Owner they are, once on each Lead card its mail took them down to, and mark the cards of its project closed done within the hours before the turn began; the model it ran on is kept; where its turn goes on its card, null for none. */
  turnEnded(
    seat: string,
    personWrote: boolean,
    ran: { model: string | null; thinking: string | null } | null,
  ): CardTurn | null {
    const turn = this.turns.get(seat);
    this.turns.delete(seat);
    if (personWrote)
      this.attempt(`the person's words to ${seat} were not counted`, () => {
        for (const [card, lead] of turn?.down ?? []) this.add(card, lead, keys.ownerRelayed);
        const project = this.deps.seat(seat)?.project;
        if (project) this.store.personAfter(project, turn?.at ?? this.deps.now().toISOString(), measure.ownerBackHours);
      });
    return (
      this.attempt(`the turn of ${seat} was not counted`, () => {
        const lead = this.leadOf(seat);
        const card = lead ? this.store.openCardOf(lead) : null;
        if (card === null) return null;
        const row = this.join(card, seat);
        if (ran) this.store.cardModel(card, row, ran.model, ran.thinking);
        const owned = lead === seat && !this.deps.seat(seat)?.parent;
        if (personWrote && !owned) this.add(card, seat, keys.ownerPrompt);
        return { card, seat: row };
      }) ?? null
    );
  }

  /** A Lead's DONE went up: its open card closes done. */
  done(lead: string): void {
    this.closeOf(lead, words.closedBy.done);
  }

  /** A Lead was archived, as no successor took its run: a card it held open closes archived, and no event under it opens another, whether its last DONE went up or not. */
  archived(lead: string): void {
    this.closeOf(lead, words.closedBy.archived);
    this.attempt(`the archive of ${lead} was not kept`, () => this.store.archiveCards(lead));
  }

  private closeOf(lead: string, by: string): void {
    this.attempt(`the card of ${lead} was not closed`, () => {
      const card = this.store.openCardOf(lead);
      if (card !== null) this.close(card, by);
    });
  }

  /** Closes a card `by` how, with the timeline's wakes about its Leads counted under the role they woke. */
  private close(card: number, by: string): void {
    const head = this.store.cardHead(card);
    if (!head || head.closedBy !== null) return;
    this.wakes(card, head.project, this.store.cardSeats(card, LEADS), head.openedAt);
    this.store.closeCard(card, by);
  }

  /** Counts the wakes the timeline caused about a card's Leads since it opened, under the role of the seat each woke. */
  private wakes(card: number, project: string, leads: readonly string[], since: string): void {
    for (const wake of this.deps.wakes(project, leads, since, WAKES_READ)) {
      if (!wake.sent) continue;
      const role = this.deps.seat(wake.seat)?.role ?? WATCHERS[0] ?? words.other;
      const states = [
        keys.wakeSent,
        ...(wake.acted === false ? [keys.wakeUnacted] : []),
        ...(wake.acted === null ? [keys.wakeUnread] : []),
      ];
      for (const state of states) this.store.addCount(card, role, keyOf("wake", wake.tier, state), 1, bounds.keysMost);
    }
  }

  /** The GC's pass: cards open past their days with no turn under them since close stale, but a card whose Lead has a seat in a turn, and cards past their keep go; the rows gone. */
  expire(): number {
    const now = this.deps.now().getTime();
    this.attempt("the stale cards were not closed", () => {
      const before = new Date(now - bounds.openDaysMost * DAY).toISOString();
      const activeLeads = [...new Set([...this.turns.keys()].flatMap((seat) => this.leadOf(seat) ?? []))];
      for (const card of this.store.openCardsBefore(before, STALE_READ, activeLeads))
        this.close(card, words.closedBy.stale);
    });
    return (
      this.attempt("cards past their keep were not dropped", () =>
        this.store.expireCards(new Date(now - bounds.keepDays * DAY).toISOString(), bounds.most),
      ) ?? 0
    );
  }
}
