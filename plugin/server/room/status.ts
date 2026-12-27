import { isObject, readItems, writeJson } from "../persisted";
import { basename } from "node:path";
import type { LiveSeat } from "../host";
import type { MailEngine, SeatRecord } from "../coordination/engine";
import { loadRegistry, type Registry } from "../orchestration/registry";
import { inRoom, rolesWhere, traits } from "../../shared/workflow";
import { realOrSelf, samePath } from "../files";
import { appTitle } from "../orchestration/names";

/** What the app shows of the room: what waits on its Owner, and its seats by project. */

/** What waits on the Owner: a turn that failed for good, kept until its seat works again; or, with `question` its number among the seat's, a question the seat asked, kept until the seat settles it or goes; `title` the seat as the room's screens show it when it was kept. */
interface Owed {
  key: string;
  agentId: string;
  title: string | null;
  what: string;
  at: string;
  question?: number;
  quotaResetsAt?: number;
}

/** Whether a value read from the file is something that waits on the Owner. */
const isOwed = (value: unknown): value is Owed =>
  isObject(value) &&
  [value.key, value.agentId, value.what, value.at].every((part) => typeof part === "string") &&
  (value.question === undefined || typeof value.question === "number");

export const OWNER_QUESTION_CHARS = 300;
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
    private readonly quotaReset?: (agentId: string) => number | undefined,
    log?: (line: string) => void,
  ) {
    for (const item of readItems(file, isOwed, log)) {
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

  /** A seat works again: its last turn's entry goes, and what it asked so far counts as asked before this turn. */
  turnStarted(agentId: string): void {
    for (const item of this.asked(agentId)) this.beforeTurn.add(item.key);
    if (this.turns.delete(agentId)) this.save();
  }

  /** A seat's last turn's entry was answered elsewhere: it goes, and its questions stay. */
  turnSettled(agentId: string): void {
    if (this.turns.delete(agentId)) this.save();
  }

  /** Whether a seat's last turn failed for good, nothing having started or settled it since. */
  hasFailedTurn(agentId: string): boolean {
    return this.turns.get(agentId)?.what === "FAILED";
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
      .map(({ key, agentId, title, what, at, question }) => {
        const reset = question === undefined && what === "FAILED" ? this.quotaReset?.(agentId) : undefined;
        return { key, agentId, title, what, at, ...(reset === undefined ? {} : { quotaResetsAt: reset }) };
      });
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

/** The group a seat is shown in: the room's own (named after the roles at home in it); else the project fixed for it, by the name it is registered under now (none where it is not), by its folder's name where projects.json cannot be read (`unread`) or is absent, and in open mode the folder it works in. */
function placeOf(seat: SeatRecord, cwd: string | undefined, registry: Registry | null, unread = false): Place {
  if (inRoom(seat.role)) return ROOM_GROUP;
  if (unread) return seat.project ? { key: seat.project, name: basename(seat.project) } : UNPLACED;
  if (!registry) {
    const folder = seat.project ?? (cwd ? realOrSelf(cwd) : null);
    return folder ? { key: folder, name: basename(folder) } : UNPLACED;
  }
  const entry = seat.project ? registry.projects.find((project) => samePath(project.cwd, seat.project!)) : undefined;
  return entry ? { key: entry.name, name: entry.name } : UNPLACED;
}

/** A read of a seat's mail store; none where the store cannot be opened or read, which the engine records as unwell for the room's health. */
export function unlessUnwell<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** A group's seats as a tree, each once, under the seat it reports to where that seat is one of them, top seats first in the given order; `depth` from 0, a seat past `mostDepth` left out with all below it, and seats that report to each other in a ring shown from the first of them. */
export function seatTree(
  members: readonly SeatRecord[],
  parentOf: (agentId: string) => string | null,
  mostDepth = Infinity,
): { seat: SeatRecord; depth: number }[] {
  const inGroup = new Set(members.map((seat) => seat.agentId));
  const below = new Map<string | null, SeatRecord[]>();
  for (const seat of members) {
    const parent = parentOf(seat.agentId);
    const owner = parent && inGroup.has(parent) ? parent : null;
    below.set(owner, [...(below.get(owner) ?? []), seat]);
  }
  const seen = new Set<string>();
  const out: { seat: SeatRecord; depth: number }[] = [];
  const reached = (seat: SeatRecord) => {
    if (seen.has(seat.agentId)) return;
    seen.add(seat.agentId);
    for (const child of below.get(seat.agentId) ?? []) reached(child);
  };
  const walk = (seat: SeatRecord, depth: number) => {
    if (seen.has(seat.agentId)) return;
    if (depth > mostDepth) return reached(seat);
    seen.add(seat.agentId);
    out.push({ seat, depth });
    for (const child of below.get(seat.agentId) ?? []) walk(child, depth + 1);
  };
  for (const seat of below.get(null) ?? []) walk(seat, 0);
  for (const seat of members) walk(seat, 0);
  return out;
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
export const shownStatus = (agent: LiveSeat) => (agent.waiting ? "waiting" : agent.status);

/** The open seats the room registered, by group in the registry's order, each group's as a tree, a registered project with no open seat kept; the room's own group first where `includeRoom`, and `unread` where projects.json could not be read. */
export function projectGroups(
  live: ReadonlyMap<string, LiveSeat>,
  engine: MailEngine,
  options: { registry: Registry | null; unread?: boolean; includeRoom: boolean; mostDepth?: number },
): { name: string; seats: { seat: SeatRecord; depth: number }[] }[] {
  const { registry } = options;
  const groups = new Map<string, { name: string; members: SeatRecord[] }>();
  if (options.includeRoom) groups.set(ROOM_GROUP.key, { name: ROOM_GROUP.name, members: [] });
  for (const project of registry?.projects ?? []) groups.set(project.name, { name: project.name, members: [] });
  for (const seat of engine.allSeats()) {
    if (!live.has(seat.agentId) || (!options.includeRoom && inRoom(seat.role))) continue;
    const { key, name } = placeOf(seat, seat.cwd ?? live.get(seat.agentId)!.cwd, registry, options.unread);
    if (!groups.has(key)) groups.set(key, { name, members: [] });
    groups.get(key)!.members.push(seat);
  }
  return [...groups.entries()]
    .filter(
      ([key, group]) =>
        group.members.length > 0 || (registry?.projects.some((project) => project.name === key) ?? false),
    )
    .map(([, group]) => ({
      name: group.name,
      seats: seatTree(group.members, (id) => engine.parentOf(id), options.mostDepth),
    }));
}

/** The seats the app lists, grouped by project and in trees, with what waits on the Owner and the project each wait belongs to. */
export async function roomStatus(live: ReadonlyMap<string, LiveSeat>, engine: MailEngine, owed: OwedList) {
  const registry = loadRegistry();
  const place = new Map(
    engine
      .allSeats()
      .filter((seat) => live.has(seat.agentId))
      .map((seat) => [seat.agentId, placeOf(seat, seat.cwd ?? live.get(seat.agentId)!.cwd, registry)]),
  );
  const projects = projectGroups(live, engine, { registry, includeRoom: true }).map(({ name, seats }) => ({
    name,
    seats: seats.map(({ seat, depth }): StatusSeat => ({
      agentId: seat.agentId,
      role: seat.role,
      title: appTitle(seat),
      status: shownStatus(live.get(seat.agentId)!),
      held: unlessUnwell(() => engine.holding(seat.agentId))?.mails ?? 0,
      depth,
    })),
  }));
  return {
    waiting: owed.among(live).map((item) => ({ ...item, project: place.get(item.agentId)?.name ?? "" })),
    projects,
  };
}
