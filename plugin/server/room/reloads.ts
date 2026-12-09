import type { MailEngine, SeatRecord } from "../coordination/engine";
import type { Host } from "../host";
import { inRoom } from "../../shared/workflow";
import { samePath } from "../files";
import settings from "../../shared/settings.json";
import { errorText } from "./context";

/** An open seat on a prompt the room has since changed is given the one in force through the app's reload, which keeps its session and history and reaches its model at its next request: each open seat is looked at once a start, and one the app refused as running, or failed, is tried again at its finish. What a seat reads of the decisions is the block of the last note given it, which outranks its prompt while it stays in its context, else the block of the prompt last laid for it: one that reads other than those in force is told the block in force where its next turn opens, and its prompt is laid again only where its provider's cache of it is cold or small: at rest past the cache's time, or at a finish that comes with the turn its context was compacted in, no turn of it begun since. */

const COLD_MS = settings.cacheColdMinutes * 60_000;

/** What reloading the open seats needs: the app, the seats' records, the prompt in force for a seat (undefined where it cannot be worked out now): its mark, the mark of the decisions block it carries for a role told decisions, and its text; the block of decisions in force for a seat and its mark (null where decisions are off at its project; undefined for a role told none, or where they cannot be read now); and the room's log. */
export interface ReloadDeps {
  host: Pick<Host, "live" | "reload">;
  engine: Pick<MailEngine, "seat" | "rememberSeat" | "allSeats">;
  prompt(seat: SeatRecord): { mark: string; laid?: string; table?: string; text(): string } | undefined;
  decisions(seat: SeatRecord): { block: string | null; mark: string } | undefined;
  table(seat: SeatRecord): { text: string; mark: string } | undefined;
  takesPage(seat: SeatRecord): boolean;
  log(line: string): void;
}

/** A seat behind on the decisions it reads: `note` while it is owed the block in force, `opened` once a turn of it began after the last change, `reload` while the prompt last laid for it carries another block or is not the one in force, `rest` when its rest began (ms since the epoch; null in a turn, 0 until the app says), `compacted` once a turn of it was compacted while `reload`, until a turn of it begins, `change` the change that last marked it. */
interface Behind {
  note: boolean;
  table: boolean;
  opened: boolean;
  reload: boolean;
  rest: number | null;
  compacted: boolean;
  change: number;
}

/** The block a seat reads as in force: the last note's, which outranks its prompt for the model, else its prompt's; undefined where unknown. */
const readBy = (record: SeatRecord): string | undefined => record.decisions?.told ?? record.decisions?.laid;

/** The part of its page the model table fills that a seat reads as in force: the last note's, else its page's. */
const tableReadBy = (record: SeatRecord): string | undefined => record.table?.told ?? record.table?.laid;

/** The line over the table part in force a seat is told in place of what its page lists. */
const TABLE_NOW =
  "The model table of your project changed. What your page lists of it now reads as follows, in place of what it says:";

/** Whether a seat's tools and prompt follow the switches of the project at `root`: one of that project, or one at home in the room, which is offered a tool where any project's switch turns it on. */
export const followsSwitchesOf =
  (root: string) =>
  (record: SeatRecord): boolean =>
    (record.project != null && samePath(record.project, root)) || inRoom(record.role);

export class PromptReloads {
  private readonly waiting = new Map<string, "running" | "failed">();
  private readonly behind = new Map<string, Behind>();
  private changes = 0;
  private cooling: Promise<void> | null = null;
  private looked = false;

  constructor(private readonly deps: ReloadDeps) {}

  /** Reloads every open seat whose prompt changed, and marks each that reads decisions other than those in force; the seats reloaded now. */
  async look(): Promise<string[]> {
    const reloaded: string[] = [];
    for (const id of (await this.deps.host.live()).keys()) {
      if (await this.reload(id)) reloaded.push(id);
      const record = this.deps.engine.seat(id);
      if (record) this.mark(record, this.changes, false);
    }
    this.looked = true;
    return reloaded;
  }

  /** A seat recorded or withdrew a decision: each open seat that reads other decisions than those in force now is marked behind, the recorder, which read what it recorded in its call's answer, owed no note for it; one already at rest past the cache's time is reloaded now. */
  changed(recorder: string): void {
    const { engine, log } = this.deps;
    const change = (this.changes += 1);
    try {
      for (const record of engine.allSeats()) {
        if (record.archived) continue;
        if (record.agentId === recorder && !this.behind.get(recorder)?.note) {
          const now = this.deps.decisions(record);
          if (now && record.decisions?.told !== now.mark)
            engine.rememberSeat({ ...record, decisions: { ...record.decisions, told: now.mark } });
        }
        this.mark(engine.seat(record.agentId) ?? record, change, true);
      }
    } catch (error) {
      log(`the open seats were not marked behind on the decisions: ${errorText(error)}`);
    }
    void this.cold();
  }

  /** Marks a seat behind where what it reads, or the prompt last laid for it, holds other decisions, or another part of the model table, than those in force, or that prompt is not the one in force, as where its project's decisions were turned on or off, and forgets one that holds them; `fresh`: a change, so a turn under way began before it. */
  private mark(record: SeatRecord, change: number, fresh: boolean): void {
    const id = record.agentId;
    const now = this.deps.decisions(record);
    const part = this.deps.table(record);
    if (!now && !part) return;
    const was = this.behind.get(id);
    const note = now !== undefined && readBy(record) !== now.mark;
    const table = part !== undefined && tableReadBy(record) !== part.mark;
    const laidNow = record.prompt === undefined ? undefined : this.deps.prompt(record)?.mark;
    const moved = laidNow !== undefined && laidNow !== record.prompt;
    const reload = moved && !this.waiting.has(id);
    if (!note && !table && !reload) {
      this.behind.delete(id);
      return;
    }
    this.behind.set(id, {
      note,
      table,
      opened: fresh ? false : (was?.opened ?? false),
      reload,
      rest: was ? was.rest : 0,
      compacted: (was?.compacted ?? false) && reload,
      change,
    });
  }

  /** The block of decisions in force a seat behind is owed where a turn of it opens, with the call that marks it told; null when it is owed none now, or nothing tells it here: a turn under way that began before the change. */
  owed(agentId: string, opening: boolean): { block: string | null; told(): void } | null {
    const { engine } = this.deps;
    const behind = this.behind.get(agentId);
    if (!behind?.note || !(opening || behind.opened)) return null;
    const record = engine.seat(agentId);
    const now = record && this.deps.decisions(record);
    if (!record || !now) return null;
    if (readBy(record) === now.mark) {
      behind.note = false;
      this.drop(agentId);
      return null;
    }
    return {
      block: now.block,
      told: () => {
        const at = engine.seat(agentId);
        if (at) engine.rememberSeat({ ...at, decisions: { ...at.decisions, told: now.mark } });
        // a change made while it was on its way is owed at the next opening
        const still = this.behind.get(agentId);
        if (still?.change !== behind.change) return;
        still.note = false;
        this.drop(agentId);
      },
    };
  }

  /** The model table of a project changed with no restart of the room: each open seat whose page the table fills, and reads another part of it than the one in force, is marked behind, owed that part and its page laid again. */
  tableChanged(): void {
    const { engine, log } = this.deps;
    const change = (this.changes += 1);
    try {
      for (const record of engine.allSeats()) if (!record.archived) this.mark(record, change, false);
    } catch (error) {
      log(`the open seats were not marked behind on the model table: ${errorText(error)}`);
    }
    void this.cold();
  }

  /** The part of its page the model table in force fills, under the line that says it stands in place of what its page lists, owed a seat behind on it, with the call that marks it told; null when it is owed none. */
  tableOwed(agentId: string): { line: string; told(): void } | null {
    const { engine } = this.deps;
    const behind = this.behind.get(agentId);
    if (!behind?.table) return null;
    const record = engine.seat(agentId);
    const part = record && this.deps.table(record);
    if (!record || !part) return null;
    return {
      line: `${TABLE_NOW}\n${part.text}`,
      told: () => {
        const at = engine.seat(agentId);
        if (at) engine.rememberSeat({ ...at, table: { ...at.table, told: part.mark } });
        const still = this.behind.get(agentId);
        if (still?.change !== behind.change) return;
        still.table = false;
        this.drop(agentId);
      },
    };
  }

  /** A turn of a seat began: one behind can be told in it, is not at rest, and one compacted before it is reloaded at no finish for that compaction, which the room's log says. */
  turnStarted(agentId: string): void {
    const behind = this.behind.get(agentId);
    if (behind) {
      behind.opened = true;
      if (behind.compacted)
        this.deps.log(`${agentId} was not reloaded after its compaction: a turn of it began before its finish`);
      behind.compacted = false;
    }
    this.atWork(agentId);
  }

  /** A seat behind is at work, not at rest, until its finish. */
  private atWork(agentId: string): void {
    const behind = this.behind.get(agentId);
    if (behind) behind.rest = null;
  }

  /** A seat's context was compacted: a note of the decisions it was told may be gone with what it held, so it reads its page's block again and is owed the block in force where that is not it, and one whose prompt carries other decisions than those in force is reloaded at a finish that comes with this turn, its context small. */
  compacted(agentId: string): void {
    const { engine } = this.deps;
    const record = engine.seat(agentId);
    if (record?.decisions?.told !== undefined) {
      const { told, ...decisions } = record.decisions;
      engine.rememberSeat({ ...record, decisions });
      this.mark(engine.seat(agentId) ?? record, this.behind.get(agentId)?.change ?? this.changes, false);
    }
    const behind = this.behind.get(agentId);
    if (behind) behind.compacted = behind.reload;
  }

  /** A seat whose page the model table fills had its context compacted: a note of the table it was told may be gone with what it held, so it reads its page's part again, is owed the note where that part is not the one in force, and one whose prompt is not the one in force is reloaded at a finish that comes with this turn. */
  tableCompacted(agentId: string): void {
    const { engine } = this.deps;
    const record = engine.seat(agentId);
    if (!record?.table) return;
    const { told, ...table } = record.table;
    if (told !== undefined) engine.rememberSeat({ ...record, table });
    this.mark(engine.seat(agentId) ?? record, this.behind.get(agentId)?.change ?? this.changes, false);
    const behind = this.behind.get(agentId);
    if (behind) behind.compacted = behind.reload;
  }

  /** A project's knowledge or decisions switch turned: each open seat that `follows` it whose prompt in force moved is laid it and its tools now, at once where it rests and at its turn's end where it runs, the app asked for its open seats only where one moved and the caller holds none (`live`); every open seat is marked again on what it reads. */
  async switchesChanged(follows: (record: SeatRecord) => boolean, live?: ReadonlySet<string>): Promise<void> {
    const { engine, log } = this.deps;
    const change = (this.changes += 1);
    try {
      const moved = engine
        .allSeats()
        .filter(
          (record) =>
            !record.archived &&
            follows(record) &&
            record.prompt !== undefined &&
            this.deps.prompt(record)?.mark !== record.prompt,
        );
      const open = moved.length ? (live ?? new Set((await this.deps.host.live()).keys())) : new Set<string>();
      for (const { agentId } of moved)
        if (open.has(agentId) && (await this.reload(agentId))) log(`reloaded ${agentId} on its project's switches`);
      for (const record of engine.allSeats())
        if (!record.archived) this.mark(engine.seat(record.agentId) ?? record, change, false);
    } catch (error) {
      log(`the open seats were not laid their switched tools: ${errorText(error)}`);
    }
  }

  /** A seat finished, at rest from now: one that waits for its reload since the start's look is reloaded now, else one behind whose turn was compacted with no turn of it begun since; the room's log says so. */
  async finished(agentId: string): Promise<void> {
    const behind = this.behind.get(agentId);
    if (behind) behind.rest = Date.now();
    if (this.waiting.has(agentId)) {
      if (await this.reload(agentId)) this.deps.log(`reloaded ${agentId} on its changed prompt at its turn end`);
    } else if (behind?.compacted && (await this.reload(agentId, false)))
      this.deps.log(`reloaded ${agentId} on the decisions in force after its compaction`);
  }

  /** Reloads each seat behind whose prompt carries other decisions and whose rest has passed its provider's cache time, the app read for when that rest began only where it may have; one in a turn waits. */
  cold(): Promise<void> {
    this.cooling ??= this.cool()
      .catch((error) => this.deps.log(`the seats behind on the decisions were not reloaded: ${errorText(error)}`))
      .finally(() => (this.cooling = null));
    return this.cooling;
  }

  private async cool(): Promise<void> {
    const due = () =>
      [...this.behind].filter(([, one]) => one.reload && one.rest !== null && Date.now() - one.rest >= COLD_MS);
    if (due().length === 0) return;
    const live = await this.deps.host.live();
    for (const [id, behind] of due()) {
      const seat = live.get(id);
      if (!seat) {
        this.behind.delete(id);
        continue;
      }
      if (seat.state !== "idle") {
        behind.rest = null;
        continue;
      }
      // the app touches a seat at each turn's end and more: its time is never before the seat's last call
      const touched = Date.parse(seat.updatedAt);
      behind.rest = Number.isFinite(touched) ? Math.max(behind.rest!, touched) : behind.rest || Date.now();
      if (Date.now() - behind.rest >= COLD_MS && (await this.reload(id, false)))
        this.deps.log(`reloaded ${id} on the decisions in force, at rest past its cache's time`);
    }
  }

  /** Whether the room will give a seat the prompt in force without being asked: the start's look has yet to end, the app refused the seat's reload for a turn under way, or the seat is behind on its decisions. One whose reload failed, or whose prompt changed after the look, may keep the one it has. */
  pending(agentId: string): boolean {
    return !this.looked || this.waiting.get(agentId) === "running" || this.behind.get(agentId)?.reload === true;
  }

  /** Drops what waits for an archived seat. */
  forget(agentId: string): void {
    this.waiting.delete(agentId);
    this.behind.delete(agentId);
  }

  /** Forgets a seat behind once it is owed nothing. */
  private drop(agentId: string): void {
    const behind = this.behind.get(agentId);
    if (behind && !behind.note && !behind.table && !behind.reload) this.behind.delete(agentId);
  }

  /** Gives a seat the prompt in force where it changed, and records its new marks; whether the app reloaded it now. One the app refused or failed is tried again at its finish where `retry`; else one in a turn is no longer at rest. */
  private async reload(agentId: string, retry = true): Promise<boolean> {
    const { engine, log } = this.deps;
    const record = engine.seat(agentId);
    const now = record?.prompt ? this.deps.prompt(record) : undefined;
    if (!record || !now || now.mark === record.prompt) {
      this.waiting.delete(agentId);
      if (record && now) this.laid(record, now.mark, now.laid, now.table);
      return false;
    }
    try {
      if ((await this.deps.host.reload(agentId, now.text())) === "running") {
        if (retry) this.waiting.set(agentId, "running");
        else this.atWork(agentId);
        return false;
      }
    } catch (error) {
      if (retry) this.waiting.set(agentId, "failed");
      log(`the changed prompt of ${agentId} was not reloaded: ${errorText(error)}`);
      return false;
    }
    this.waiting.delete(agentId);
    this.laid(engine.seat(agentId) ?? record, now.mark, now.laid, now.table);
    return true;
  }

  /** The prompt in force is the one last laid for a seat, with the decisions block `laid` and the table's part `part`: its record says so, the block and the part only where its agent CLI takes a page laid again, as another keeps reading the block and the part it began on; a note it was given stays in its context, standing in place of the block its prompt holds, so what it reads, and is still owed, is worked out again. */
  private laid(record: SeatRecord, mark: string, laid: string | undefined, part: string | undefined): void {
    const decisions =
      laid === undefined || laid === record.decisions?.laid || (record.decisions && !this.deps.takesPage(record))
        ? record.decisions
        : { ...record.decisions, laid };
    const table =
      part === undefined || part === record.table?.laid || (record.table && !this.deps.takesPage(record))
        ? record.table
        : { ...record.table, laid: part };
    const now = { ...record, prompt: mark, ...(decisions ? { decisions } : {}), ...(table ? { table } : {}) };
    if (
      mark !== record.prompt ||
      JSON.stringify(decisions) !== JSON.stringify(record.decisions) ||
      JSON.stringify(table) !== JSON.stringify(record.table)
    )
      this.deps.engine.rememberSeat(now);
    const behind = this.behind.get(record.agentId);
    if (behind && (laid !== undefined || part !== undefined)) this.mark(now, behind.change, false);
  }
}
