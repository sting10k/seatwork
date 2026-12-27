import mailConfig from "../../shared/mail.json";
import type { Mail } from "../coordination/engine";
import type { TurnEvent, TurnOutcome } from "../host";
import type { Failure } from "../orchestration/recovery";
import { claimed, isObject, readEntries, readItems, writeJson } from "../persisted";
import type { RecordEntry } from "../timeline/episodes";

/** The turns each room seat ended since the app last reported it finished: a seat whose turn ends with work still running in the background stays at work, and what its finish sends is built once, from all of them. Kept on disk but their steps until what the finish sends is stored, so a restart neither loses a finish, one under way among them, nor reports one twice. */

const STEPS_MOST = 4000;
const RECORDS_KEPT = 20;

/** Where the room's record keeps one ended turn, and when it began and ended (ISO); `entries`: where the record is off, the steps of it a narration reads, carried here in its place; `opener` who wrote the prompt the seat was opened with, on its first turn to end. */
export interface TurnRecord {
  ref: string;
  startedAt: string;
  endedAt: string;
  entries?: readonly RecordEntry[];
  opener?: string;
}

/** A seat's turns since its last finish: when the first began (ISO, null where the room saw no start of it), the last one's id, words, outcome and the task its seat held then, the final words of each, oldest first and no more than one delivery holds, where the record keeps each, oldest first, since they were last handed to the timeline, the mail that started them, how many ended, whether one of them no mail started (`bare`: its brief, a person's words, its own background work), whether mail its sender marked for now came inside one (`cutIn`) and who sent such mail that starts a turn (`cutInFrom`), whether the first of them is the seat's first turn and a seat wrote the prompt it was opened with (`briefed`), and whether the room did not hear one of them end, nor so a finish of its own (`unheard`); of a finish that a stop of the room cut, also what it had worked out, which is worked out once: whether the turns changed the work (`moved`) and what the room does after the last one's failure (`failure`). */
export interface Run {
  startedAt: string | null;
  turnId: string | null;
  text: string;
  texts: string[];
  outcome: TurnOutcome;
  records: TurnRecord[];
  task: string;
  wake: Mail[];
  turns: number;
  bare?: boolean;
  cutIn?: boolean;
  cutInFrom?: string[];
  briefed?: boolean;
  unheard?: boolean;
  moved?: boolean;
  failure?: Failure;
}

/** A finish under way: the seat's run, with what the finish worked out of it, what the seat's last finish had left it (`before`), and, once its mail is stored, what it does when that mail is out (`rest`). */
export interface Finishing {
  agentId: string;
  run: Run;
  before: Left & { atWork?: true };
  rest?: () => void;
}

/** One ended turn as the room keeps it toward the finish; `cutIn`: mail its sender marked for now came inside it; `cutInFrom`: who sent such mail that starts a turn; `briefed`: it is the seat's first turn, and a seat wrote the prompt it was opened with; `unheard`: it ended while no instance of the room ran. */
export interface EndedTurn {
  turnId: string | null;
  text: string;
  outcome: TurnOutcome;
  record: TurnRecord | null;
  task: string;
  wake: readonly Mail[];
  cutIn: boolean;
  cutInFrom: readonly string[];
  briefed: boolean;
  unheard: boolean;
  events: readonly TurnEvent[];
}

/** What a seat's last finish leaves to its next: the signal it ended with, as the seat above read it (`signal`), and the mark of a first turn on a seat's brief whose finish sent nothing, the room trying that turn again (`briefed`). */
interface Left {
  signal?: string;
  briefed?: true;
}

/** A seat's run as the file keeps it, with what its finish had left before where a stop cut that finish. */
type KeptRun = Run & Pick<Partial<Finishing>, "before">;

/** Whether a value read from the file is a run whose parts a later turn can be joined to. */
const isKeptRun = (value: unknown): value is KeptRun =>
  isObject(value) &&
  Array.isArray(value.texts) &&
  value.texts.every((text) => typeof text === "string") &&
  [value.records, value.wake].every((list) => Array.isArray(list) && list.every(isObject)) &&
  isObject(value.outcome) &&
  typeof value.outcome.kind === "string" &&
  (value.before === undefined || isObject(value.before));

/** The turns of `run` with those of `later` after them, as one run: what was worked out of the earlier ones' failure goes with it. */
function joined<T extends Run>({ failure: _, ...run }: T, later: Run): Omit<T, "failure"> {
  const cutInFrom = [...new Set([...(run.cutInFrom ?? []), ...(later.cutInFrom ?? [])])];
  return {
    ...run,
    ...later,
    startedAt: run.startedAt ?? later.startedAt,
    texts: kept([...run.texts, ...later.texts]),
    records: [...run.records, ...later.records],
    wake: [...run.wake, ...later.wake],
    turns: run.turns + later.turns,
    ...(cutInFrom.length > 0 ? { cutInFrom } : {}),
  };
}

/** The final words of turns worth keeping, the newest that one delivery holds. */
function kept(texts: readonly string[]): string[] {
  const said = texts.filter((text) => text.trim());
  let chars = 0;
  let from = said.length;
  while (from > 0 && chars + said[from - 1].length <= mailConfig.deliveryChars) chars += said[--from].length;
  return said.slice(Math.min(from, Math.max(said.length - 1, 0)));
}

/** The turns of each seat toward its finish, kept in `file`, the seats whose last finish left work of theirs going (a seat under them at work, a wake-up set, mail waiting to start them), kept in `atWorkFile`, and what each seat's last finish leaves to its next, kept in `leftFile`, an entry a seat until it is forgotten; a finish the room's stop cut is read back as it began, to be begun again. */
export class Finishes {
  private readonly runs = new Map<string, Run>();
  private readonly leftAtWork: Set<string>;
  private readonly steps = new Map<string, TurnEvent[]>();
  private readonly working = new Set<string>();
  private readonly opened = new Map<string, string>();
  private readonly lefts = new Map<string, Left>();
  private readonly finishing = new Set<Finishing>();
  private shut = false;
  private readonly owned: () => boolean;

  constructor(
    private readonly file: string,
    private readonly atWorkFile: string,
    private readonly leftFile: string,
    log?: (line: string) => void,
  ) {
    this.owned = claimed(file);
    this.leftAtWork = new Set(readItems(atWorkFile, (id) => typeof id === "string", log));
    for (const [agentId, { signal, briefed }] of readEntries(leftFile, isObject, log)) {
      const read: Left = {
        ...(typeof signal === "string" ? { signal } : {}),
        ...(briefed === true ? { briefed } : {}),
      };
      if (Object.keys(read).length > 0) this.lefts.set(agentId, read);
    }
    const runs = readEntries(file, isKeptRun, log);
    for (const [agentId, { before, ...run }] of runs) {
      this.runs.set(agentId, before ? { ...run, unheard: true } : run);
      this.working.add(agentId);
      if (before) this.leftBefore(agentId, before);
    }
    if (runs.some(([, { before }]) => before)) this.save();
  }

  /** A turn of the seat began; true when it opens the seat's work, no turn having ended since its last finish. */
  began(agentId: string): boolean {
    const goesOn = this.working.has(agentId) && this.runs.has(agentId);
    this.working.add(agentId);
    if (goesOn) return false;
    if (!this.opened.has(agentId)) this.opened.set(agentId, new Date().toISOString());
    return true;
  }

  /** A turn of the seat ended: kept toward its finish, the seat still at work until the app says it finished; the first turn of a finish after one the room tries again for a first turn on a seat's brief takes that brief's mark. */
  ended(agentId: string, turn: EndedTurn): void {
    const run = this.runs.get(agentId);
    const owed = this.lefts.get(agentId)?.briefed === true;
    if (owed) this.keepLeft(agentId, { signal: this.lastSignal(agentId) });
    const ended: Run = {
      startedAt: turn.record?.startedAt ?? this.opened.get(agentId) ?? null,
      turnId: turn.turnId,
      text: turn.text,
      texts: kept([turn.text]),
      outcome: turn.outcome,
      records: turn.record ? [turn.record] : [],
      task: turn.task,
      wake: [...turn.wake],
      turns: 1,
      ...(turn.wake.length === 0 ? { bare: true } : {}),
      ...(turn.cutIn ? { cutIn: true } : {}),
      ...(turn.cutInFrom.length > 0 ? { cutInFrom: [...new Set(turn.cutInFrom)] } : {}),
      ...(turn.briefed || owed ? { briefed: true } : {}),
      ...(turn.unheard ? { unheard: true } : {}),
    };
    this.runs.set(agentId, run ? joined(run, ended) : ended);
    const steps = [...(this.steps.get(agentId) ?? []), ...turn.events];
    this.steps.set(agentId, steps.length > STEPS_MOST ? steps.slice(-STEPS_MOST) : steps);
    this.working.add(agentId);
    this.opened.delete(agentId);
    this.save();
  }

  /** A turn of the seat began while its kept turn records are at the bound: `tell` is handed them, and they are let go, so the seat goes on with none; nothing is handed below the bound. */
  handOver(agentId: string, tell: (records: readonly TurnRecord[]) => void): void {
    const run = this.runs.get(agentId);
    if (!run || run.records.length < RECORDS_KEPT) return;
    tell(run.records);
    this.runs.set(agentId, { ...run, records: [] });
    this.save();
  }

  /** Whether the seat is at work: in a turn, or between turns its background work holds. */
  atWork(agentId: string): boolean {
    return this.working.has(agentId);
  }

  /** The seats with turns kept toward a finish. */
  open(): string[] {
    return [...this.runs.keys()];
  }

  /** The seat's turns kept toward a finish so far, without taking them; undefined where none is kept. */
  peek(agentId: string): Run | undefined {
    return this.runs.get(agentId);
  }

  /** The seat finished: its turns since the last finish and their steps, taken once, and what that finish left it; the disk lets go of them once they are `stored` or `over`. Null where no turn was kept. */
  take(agentId: string): (Finishing & { events: TurnEvent[] }) | null {
    const run = this.runs.get(agentId);
    const events = this.steps.get(agentId) ?? [];
    const before = { ...this.lefts.get(agentId), ...(this.leftAtWork.has(agentId) ? { atWork: true as const } : {}) };
    const taken = run && { agentId, run, before, events };
    if (taken) this.finishing.add(taken);
    this.left(agentId, false);
    this.drop(agentId);
    return taken ?? null;
  }

  /** What a finish under way worked out of its run, kept with it. */
  workedOut(finish: Finishing, part: Partial<Run>): void {
    if (this.shut) return;
    finish.run = { ...finish.run, ...part };
    this.save();
  }

  /** What a finish sends is stored, `rest` being all that is left of it: a stop does that first. */
  stored(finish: Finishing, rest: () => void): void {
    if (this.shut) return;
    finish.rest = rest;
    this.save();
  }

  /** A finish is over, however it went: what is left of one whose mail is stored is done, once. */
  over(finish: Finishing): void {
    if (this.shut || !this.finishing.delete(finish)) return;
    this.save();
    finish.rest?.();
  }

  /** A finish failed on its way: one whose mail is stored is over, and any other's turns are kept again toward the seat's next finish, or a later try of this one, as no finish told them, the seat at work no more for it. */
  failed(finish: Finishing): void {
    if (finish.rest) return this.over(finish);
    if (this.shut || !this.finishing.delete(finish)) return;
    const { agentId, run, before } = finish;
    const later = this.runs.get(agentId);
    const again = { ...run, unheard: true };
    this.runs.set(agentId, later ? joined(again, later) : again);
    this.leftBefore(agentId, before);
    this.save();
  }

  /** The room's stores close: what is left of each finish whose mail is stored is done, and the others stay on disk for the next start, which begins them again. */
  close(): void {
    for (const finish of [...this.finishing]) if (finish.rest) this.over(finish);
    this.shut = true;
  }

  /** Whether the room has closed its stores, so that nothing a finish sends would be kept. */
  get closed(): boolean {
    return this.shut;
  }

  /** What the seat's finish left: work of its still going, or the seat at rest for good. */
  left(agentId: string, atWork: boolean): void {
    if (atWork === this.leftAtWork.has(agentId)) return;
    if (atWork) this.leftAtWork.add(agentId);
    else this.leftAtWork.delete(agentId);
    if (this.owned()) writeJson(this.atWorkFile, [...this.leftAtWork]);
  }

  /** The signal the seat's last finish ended with, as the seat above read it; undefined for none. */
  lastSignal(agentId: string): string | undefined {
    return this.lefts.get(agentId)?.signal;
  }

  /** The seat's last finish ended with `signal`, or with none (undefined). */
  signalled(agentId: string, signal: string | undefined): void {
    this.keepLeft(agentId, { ...this.lefts.get(agentId), signal });
  }

  /** A successor goes on from the signal its old seat's last finish ended with. */
  inherit(from: string, to: string): void {
    const signal = this.lastSignal(from);
    if (signal !== undefined) this.signalled(to, signal);
  }

  /** The seat's first turn on a seat's brief failed and its finish sent nothing, the room trying the turn again: the next finish carries the brief's mark. */
  retried(agentId: string): void {
    this.keepLeft(agentId, { ...this.lefts.get(agentId), briefed: true });
  }

  /** The seat was archived, or the app has it no more: nothing of it is kept. */
  forget(agentId: string): void {
    this.drop(agentId);
    this.left(agentId, false);
    this.keepLeft(agentId, {});
  }

  /** The seat is gone, or the app cut its work under it: nothing is kept for it. */
  drop(agentId: string): void {
    this.working.delete(agentId);
    this.opened.delete(agentId);
    this.steps.delete(agentId);
    if (this.runs.delete(agentId)) this.save();
  }

  /** Puts back what the seat's last finish had left it before the one begun now. */
  private leftBefore(agentId: string, { atWork, ...left }: Finishing["before"]): void {
    this.left(agentId, atWork === true);
    this.keepLeft(agentId, left);
  }

  /** Keeps what the seat's last finish left, its unset fields dropped and the seat's entry with them where none is left; the file is written only when it changes. */
  private keepLeft(agentId: string, left: Left): void {
    const kept: Left = {
      ...(left.signal !== undefined ? { signal: left.signal } : {}),
      ...(left.briefed ? { briefed: true as const } : {}),
    };
    const had = this.lefts.get(agentId);
    if (JSON.stringify(had ?? {}) === JSON.stringify(kept)) return;
    if (Object.keys(kept).length > 0) this.lefts.set(agentId, kept);
    else this.lefts.delete(agentId);
    if (this.owned()) writeJson(this.leftFile, Object.fromEntries(this.lefts));
  }

  /** Writes the runs, each finish under way whose mail is not stored among them, a seat's later turns joined to it. */
  private save(): void {
    const kept = new Map<string, KeptRun>();
    for (const { agentId, run, before, rest } of this.finishing)
      if (!rest) kept.set(agentId, kept.has(agentId) ? joined(kept.get(agentId)!, run) : { ...run, before });
    for (const [agentId, run] of this.runs)
      kept.set(agentId, kept.has(agentId) ? joined(kept.get(agentId)!, run) : run);
    if (this.owned()) writeJson(this.file, Object.fromEntries(kept));
  }
}
