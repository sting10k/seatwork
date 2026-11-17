import { createHash } from "node:crypto";
import { readJson, writeJson } from "../persisted";
import { basename } from "node:path";
import type { LiveSeat } from "../host";
import type { MailEngine, SeatRecord } from "../coordination/engine";
import { loadRegistry, realOrSelf, type Registry } from "../orchestration/registry";
import { inRoom, rolesWhere, traits } from "../../shared/workflow";

/** What the app shows of the room: what waits on its Owner, and its seats by project. */

/** What waits on the Owner: a turn that failed for good, kept until its seat works again; or, with `question` its number among the seat's, a question the seat asked, kept until the Owner next writes to that seat or the seat settles it. */
interface Owed {
  key: string;
  agentId: string;
  title: string | null;
  what: string;
  at: string;
  question?: number;
}

export const OWNER_QUESTION_CHARS = 200;
const QUESTIONS_MOST = 3;

/** A question the Owner's list does not take, and why. */
export class OwnerAskRefused extends Error {}

/** What waits on the Owner, kept on disk across reloads and restarts: one turn per seat, and the questions each seat asked; `changed` hears each change. */
export class OwedList {
  private readonly turns = new Map<string, Owed>();
  private readonly questions = new Map<string, Owed>();
  private readonly beforeTurn = new Set<string>();

  constructor(
    private readonly file: string,
    private readonly changed: () => void,
  ) {
    for (const item of readJson<Owed[]>(file, [])) {
      if (item.question === undefined) this.turns.set(item.agentId, item);
      else {
        this.questions.set(item.key, item);
        // asked before the room started again, so before any turn now running
        this.beforeTurn.add(item.key);
      }
    }
  }

  /** A seat's turn left something for the Owner. */
  set(item: Owed): void {
    this.turns.set(item.agentId, item);
    this.save();
  }

  /** A seat works again: its last turn's entry goes, and what it asked so far waits for the Owner's words in this turn. */
  turnStarted(agentId: string): void {
    for (const item of this.asked(agentId)) this.beforeTurn.add(item.key);
    if (this.turns.delete(agentId)) this.save();
  }

  /** The questions a seat has open, oldest first. */
  asked(agentId: string): Owed[] {
    return [...this.questions.values()].filter((item) => item.agentId === agentId);
  }

  /** A seat asks its Owner `question`: its number, the same as before when it is open already. */
  ask(agentId: string, title: string | null, question: string): number {
    const what = question.replace(/\s+/g, " ").trim();
    if (!what) throw new OwnerAskRefused("give `question`: one line your Owner answers");
    if (what.length > OWNER_QUESTION_CHARS)
      throw new OwnerAskRefused(
        `\`question\` is ${what.length} characters, past ${OWNER_QUESTION_CHARS}: ask it in one line, and give the rest in your final message`,
      );
    const open = this.asked(agentId);
    const same = open.find((item) => item.what === what);
    if (same) return same.question!;
    if (open.length >= QUESTIONS_MOST)
      throw new OwnerAskRefused(
        `${open.length} questions of yours wait on your Owner already: \`settle\` one they made moot first`,
      );
    const next = Math.max(0, ...open.map((item) => item.question!)) + 1;
    const at = new Date().toISOString();
    const key = `${agentId}:q${next}:${at}`;
    this.questions.set(key, { key, agentId, title, what, at, question: next });
    this.save();
    return next;
  }

  /** Whether a seat put a question on the list in its turn now ending, still open. */
  askedInTurn(agentId: string): boolean {
    return this.asked(agentId).some((item) => !this.beforeTurn.has(item.key));
  }

  /** A seat settles its question `id`; false when it has none open by that number. */
  settle(agentId: string, id: number): boolean {
    const item = this.asked(agentId).find((one) => one.question === id);
    if (!item) return false;
    this.drop([item.key]);
    return true;
  }

  /** The Owner wrote to a seat in the turn that just ended: what it asked before that turn is answered. */
  ownerWrote(agentId: string): void {
    this.drop(this.asked(agentId).flatMap((item) => (this.beforeTurn.has(item.key) ? [item.key] : [])));
  }

  /** The seat was archived. */
  clear(agentId: string): void {
    const turn = this.turns.delete(agentId);
    const asked = this.asked(agentId).map((item) => item.key);
    if (asked.length > 0) this.drop(asked);
    else if (turn) this.save();
  }

  /** What still waits: an entry whose seat the daemon no longer has is dropped. */
  among(live: ReadonlyMap<string, LiveSeat>): Owed[] {
    const all = [...this.turns.values(), ...this.questions.values()];
    const gone = all.filter((item) => !live.has(item.agentId));
    for (const item of gone) this.turns.delete(item.agentId);
    this.drop(gone.flatMap((item) => (item.question === undefined ? [] : [item.key])));
    if (gone.some((item) => item.question === undefined)) this.save();
    return all
      .filter((item) => live.has(item.agentId))
      .map(({ key, agentId, title, what, at }) => ({ key, agentId, title, what, at }));
  }

  /** What still waits; the app is asked only when something does. */
  async current(live: () => Promise<ReadonlyMap<string, LiveSeat>>): Promise<Owed[]> {
    return this.turns.size + this.questions.size === 0 ? [] : this.among(await live());
  }

  private drop(keys: readonly string[]): void {
    if (keys.length === 0) return;
    for (const key of keys) {
      this.questions.delete(key);
      this.beforeTurn.delete(key);
    }
    this.save();
  }

  private save(): void {
    writeJson(this.file, [...this.turns.values(), ...this.questions.values()]);
    this.changed();
  }
}

interface Place {
  key: string;
  name: string;
}

export const ROOM_GROUP: Place = {
  key: "",
  name:
    rolesWhere((role) => role.home === "room")
      .map((role) => traits(role).label)
      .join(", ") || "Room",
};

const UNPLACED: Place = { key: "(unplaced)", name: "unplaced" };

/** The group a seat is shown in: the room's own (named after the roles at home in it), in open mode its folder, else the project fixed for it by the name it is registered under now, or none. */
function placeOf(seat: SeatRecord, cwd: string | undefined, registry: Registry | null): Place {
  if (inRoom(seat.role)) return ROOM_GROUP;
  if (!registry && cwd) {
    const real = realOrSelf(cwd);
    return { key: real, name: basename(real) };
  }
  const entry = registry?.projects.find((project) => project.cwd === seat.project);
  return entry ? { key: entry.name, name: entry.name } : UNPLACED;
}

interface StatusSeat {
  agentId: string;
  role: string;
  title: string | null;
  status: string;
  held: number;
  depth: number;
}

/** A seat's state as the Room screen shows it. */
const shownStatus = (agent: LiveSeat) => (agent.waiting ? "waiting" : agent.status);

/** What the Room screen shows of the open seats as the room last listed them, kept as a digest: a reading by the room's pass that differs from the last marks the screen (`changed`), and the screen's own reading is taken with no mark. */
export class SeatsSeen {
  private last: string | null = null;

  constructor(
    private readonly engine: MailEngine,
    private readonly changed: () => void,
  ) {}

  /** The room's pass listed the open seats: marks the screen when what it shows of them differs from the last reading. */
  listed(live: ReadonlyMap<string, LiveSeat>): void {
    const now = this.digest(live);
    if (this.last !== null && now !== this.last) this.changed();
    this.last = now;
  }

  /** The screen read the open seats itself: nothing to mark. */
  read(live: ReadonlyMap<string, LiveSeat>): void {
    this.last = this.digest(live);
  }

  private digest(live: ReadonlyMap<string, LiveSeat>): string {
    const shown = [...live]
      .flatMap(([id, agent]) => {
        const record = this.engine.seat(id);
        return record ? [[id, shownStatus(agent), record.title]] : [];
      })
      .sort(([a], [b]) => String(a).localeCompare(String(b)));
    return createHash("sha256").update(JSON.stringify(shown)).digest("hex").slice(0, 32);
  }
}

/** A group's seats as a tree, its top seats first, whoever opened it. */
function treeOf(members: readonly SeatRecord[], live: ReadonlyMap<string, LiveSeat>, engine: MailEngine) {
  const inGroup = new Set(members.map((seat) => seat.agentId));
  const below = new Map<string | null, SeatRecord[]>();
  for (const seat of members) {
    const parent = engine.parentOf(seat.agentId);
    const owner = parent && inGroup.has(parent) ? parent : null;
    below.set(owner, [...(below.get(owner) ?? []), seat]);
  }
  const seats: StatusSeat[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const seat of below.get(parent) ?? []) {
      const agent = live.get(seat.agentId)!;
      seats.push({
        agentId: seat.agentId,
        role: seat.role,
        title: seat.title,
        status: shownStatus(agent),
        held: engine.holding(seat.agentId)?.mails ?? 0,
        depth,
      });
      walk(seat.agentId, depth + 1);
    }
  };
  walk(null, 0);
  return seats;
}

/** The seats the app lists, grouped by project and in trees, with what waits on the Owner and the project each wait belongs to. */
export async function roomStatus(live: ReadonlyMap<string, LiveSeat>, engine: MailEngine, owed: OwedList) {
  const registry = loadRegistry();
  const records = engine.allSeats().filter((seat) => live.has(seat.agentId));
  const place = new Map(
    records.map((seat) => [seat.agentId, placeOf(seat, seat.cwd ?? live.get(seat.agentId)!.cwd, registry)]),
  );
  const groups = new Map<string, { name: string; members: SeatRecord[] }>([
    [ROOM_GROUP.key, { name: ROOM_GROUP.name, members: [] }],
  ]);
  for (const project of registry?.projects ?? []) groups.set(project.name, { name: project.name, members: [] });
  for (const seat of records) {
    const { key, name } = place.get(seat.agentId)!;
    if (!groups.has(key)) groups.set(key, { name, members: [] });
    groups.get(key)!.members.push(seat);
  }
  const projects = [...groups.entries()]
    .filter(
      ([key, group]) =>
        group.members.length > 0 || (registry?.projects.some((project) => project.name === key) ?? false),
    )
    .map(([, group]) => ({ name: group.name, seats: treeOf(group.members, live, engine) }));
  return {
    waiting: owed.among(live).map((item) => ({ ...item, project: place.get(item.agentId)?.name ?? "" })),
    projects,
  };
}
