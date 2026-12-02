import mailConfig from "../../shared/mail.json";
import type { Mail } from "../coordination/engine";
import type { TurnEvent, TurnOutcome } from "../host";
import { readJson, writeJson } from "../persisted";
import type { RecordEntry } from "../timeline/episodes";

/** The turns each room seat ended since the app last reported it finished: a seat whose turn ends with work still running in the background stays at work, and what its finish sends is built once, from all of them. Kept on disk but their steps, so a restart neither loses a finish nor reports one twice. */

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

/** A seat's turns since its last finish: when the first began (ISO, null where the room saw no start of it), the last one's id, words, outcome and the task its seat held then, the final words of each, oldest first and no more than one delivery holds, where the record keeps each, oldest first, since they were last handed to the timeline, the mail that started them, how many ended, whether one of them no mail started (`bare`: its brief, a person's words, its own background work), whether mail its sender marked for now came inside one (`cutIn`), and whether the first of them is the seat's first turn and a seat wrote the prompt it was opened with (`briefed`). */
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
  briefed?: boolean;
}

/** One ended turn as the room keeps it toward the finish; `cutIn`: mail its sender marked for now came inside it; `briefed`: it is the seat's first turn, and a seat wrote the prompt it was opened with. */
export interface EndedTurn {
  turnId: string | null;
  text: string;
  outcome: TurnOutcome;
  record: TurnRecord | null;
  task: string;
  wake: readonly Mail[];
  cutIn: boolean;
  briefed: boolean;
  events: readonly TurnEvent[];
}

/** The final words of turns worth keeping, the newest that one delivery holds. */
function kept(texts: readonly string[]): string[] {
  const said = texts.filter((text) => text.trim());
  let chars = 0;
  let from = said.length;
  while (from > 0 && chars + said[from - 1].length <= mailConfig.deliveryChars) chars += said[--from].length;
  return said.slice(Math.min(from, Math.max(said.length - 1, 0)));
}

/** The turns of each seat toward its finish, kept in `file`, and the seats whose last finish left work of theirs going (a seat under them at work, a wake-up set, mail waiting to start them), kept in `atWorkFile`. */
export class Finishes {
  private readonly runs = new Map<string, Run>();
  private readonly leftAtWork: Set<string>;
  private readonly steps = new Map<string, TurnEvent[]>();
  private readonly working = new Set<string>();
  private readonly opened = new Map<string, string>();

  constructor(
    private readonly file: string,
    private readonly atWorkFile: string,
  ) {
    for (const [agentId, run] of Object.entries(readJson<Record<string, Run>>(file, {}))) {
      this.runs.set(agentId, run);
      this.working.add(agentId);
    }
    const kept = readJson<unknown>(atWorkFile, []);
    this.leftAtWork = new Set(Array.isArray(kept) ? kept.filter((id): id is string => typeof id === "string") : []);
  }

  /** A turn of the seat began; true when it opens the seat's work, no turn having ended since its last finish. */
  began(agentId: string): boolean {
    this.working.add(agentId);
    if (this.runs.has(agentId)) return false;
    if (!this.opened.has(agentId)) this.opened.set(agentId, new Date().toISOString());
    return true;
  }

  /** A turn of the seat ended: kept toward its finish, the seat still at work until the app says it finished. */
  ended(agentId: string, turn: EndedTurn): void {
    const run = this.runs.get(agentId) ?? this.empty();
    this.runs.set(agentId, {
      startedAt: run.startedAt ?? turn.record?.startedAt ?? this.opened.get(agentId) ?? null,
      turnId: turn.turnId,
      text: turn.text,
      texts: kept([...run.texts, turn.text]),
      outcome: turn.outcome,
      records: turn.record ? [...run.records, turn.record] : run.records,
      task: turn.task,
      wake: [...run.wake, ...turn.wake],
      turns: run.turns + 1,
      ...(run.bare || turn.wake.length === 0 ? { bare: true } : {}),
      ...(run.cutIn || turn.cutIn ? { cutIn: true } : {}),
      ...(run.briefed || turn.briefed ? { briefed: true } : {}),
    });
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

  /** The seat finished: its turns since the last finish and their steps, and whether its finish before them left work of its going, taken once; null where no turn was kept. */
  take(agentId: string): (Run & { events: TurnEvent[]; atWorkBefore: boolean }) | null {
    const run = this.runs.get(agentId);
    const events = this.steps.get(agentId) ?? [];
    const atWorkBefore = this.leftAtWork.has(agentId);
    this.left(agentId, false);
    this.drop(agentId);
    return run ? { ...run, events, atWorkBefore } : null;
  }

  /** What the seat's finish left: work of its still going, or the seat at rest for good. */
  left(agentId: string, atWork: boolean): void {
    if (atWork === this.leftAtWork.has(agentId)) return;
    if (atWork) this.leftAtWork.add(agentId);
    else this.leftAtWork.delete(agentId);
    writeJson(this.atWorkFile, [...this.leftAtWork]);
  }

  /** The seat was archived: nothing of it is kept. */
  forget(agentId: string): void {
    this.drop(agentId);
    this.left(agentId, false);
  }

  /** The seat is gone, or the app cut its work under it: nothing is kept for it. */
  drop(agentId: string): void {
    this.working.delete(agentId);
    this.opened.delete(agentId);
    this.steps.delete(agentId);
    if (this.runs.delete(agentId)) this.save();
  }

  /** A seat's work with no turn kept yet. */
  private empty(): Run {
    return {
      startedAt: null,
      turnId: null,
      text: "",
      texts: [],
      outcome: { kind: "completed" },
      records: [],
      task: "",
      wake: [],
      turns: 0,
    };
  }

  private save(): void {
    writeJson(this.file, Object.fromEntries(this.runs));
  }
}
