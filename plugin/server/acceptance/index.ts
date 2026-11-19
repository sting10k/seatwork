import { runGit } from "../git";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildCopy, releaseCopies } from "./copy";
import { ACCEPTS_READ, KEEP_DAYS, OPEN_MOST, UNJUDGED_MOST } from "./bounds";
import { stamp } from "../gc";
import { CONTROLS_DIR } from "../paths";
import { carryEarlierStore } from "./carry";
import { AcceptanceStore, databaseIn } from "./store";
import { handsIn, type SeatKind } from "../../shared/workflow";

/** The acceptance district: the room's record of work handed in, from a seat's turns and git, never its hook: hand-ins, ACCEPTs, what a DONE closes, and copies of a head handed in. */

/** The policy's acceptance section: `off` keeps no record of work handed in. */
export interface AcceptancePolicy {
  mode?: "on" | "off";
}

/** What the district needs of the room: a folder for its store, the mode in force for a seat (`modeOf`: its project's own where it gives one, else the room's; the room's for null), and the role and spec of a seat (`seat`). */
interface AcceptanceDeps {
  dir: string;
  modeOf(agentId: string | null): "on" | "off";
  seat(agentId: string): SeatKind | null;
  log(message: string): void;
}

const BUSY_MS = 2000;
const GIT_TRIES_MS = [3000, 10_000];
const SUCCEEDED_KEPT = 256;

/** The work a DONE closed: see `Acceptance.closedWork`. */
export interface Closed {
  head: string | null;
  base: string;
  writers: { seat: string; cwd: string | null }[];
}

/** The acceptance district: the hand-in and ACCEPT records, and what a DONE closes. */
export class Acceptance {
  private storeHandle: AcceptanceStore | null = null;
  private closed = false;
  private shut: string | null = null;
  private readonly succeeded = new Set<string>();
  private readonly opening = new Map<string, Promise<void>>();

  constructor(private readonly deps: AcceptanceDeps) {}

  /** Whether the district keeps a seat's record: the mode in force for it, while its store is open to it. */
  onFor(agentId: string | null): boolean {
    return this.shut === null && this.deps.modeOf(agentId) !== "off";
  }

  /** Carries the store kept at `earlier` under the district's earlier name, where there is none of its own yet; one that cannot be carried keeps the district shut, as if off, rather than started on an empty store that would lose its open hand-ins: what to say of it, which names both files; null where nothing failed. */
  carry(earlier: string): string | null {
    const own = databaseIn(this.deps.dir);
    try {
      if (carryEarlierStore(earlier, own))
        this.deps.log(`acceptance: the record kept at ${earlier} was carried to ${own}; ${earlier} is left as it was`);
      return null;
    } catch (error) {
      this.shut = `the record kept at ${earlier} was not carried to ${own} (${errorText(error)})`;
      return `${this.shut}: the room keeps no record of work handed in until it is; ${earlier} is left as it was`;
    }
  }

  /** The district's store, opened on first use; refused once the district is closed, so work still under way at a stop holds no file open. */
  store(): AcceptanceStore {
    if (this.closed) throw new Error("acceptance: the district is closed: the room stopped");
    if (this.shut) throw new Error(`acceptance: the district is shut: ${this.shut}`);
    if (!this.storeHandle) this.storeHandle = new AcceptanceStore(this.deps.dir, BUSY_MS);
    return this.storeHandle;
  }

  /** A turn of a seat opens: the seat is noted as seen, and for a seat that hands work in, the HEAD its tree stands at, which its turn's end is read against, unless its last turn did not complete and its work's first HEAD stands. */
  turnStarted(agentId: string): void {
    try {
      const store = this.existing();
      store?.seen(agentId);
      const seat = this.deps.seat(agentId);
      const start = store?.startOf(agentId);
      if (!this.onFor(agentId) || !store || !start || !seat || !handsIn(seat) || store.headsOf(agentId)?.turn) return;
      const read = gitOut(start.cwd, ["rev-parse", "HEAD"], 1 << 16)
        .then((head) => {
          if (head.out) this.store().noteTurnHead(agentId, head.out);
        })
        .catch((error) => this.deps.log(`acceptance: the turn head of ${agentId} was not read: ${errorText(error)}`))
        .finally(() => {
          if (this.opening.get(agentId) === read) this.opening.delete(agentId);
        });
      this.opening.set(agentId, read);
    } catch (error) {
      this.deps.log(`acceptance: seat ${agentId} was not noted as seen: ${errorText(error)}`);
    }
  }

  /** A turn of a seat that hands work in ended, `completed` or not: whether HEAD moved since the work since its last completed turn began, the head it moved to kept as the seat's own; false where the room saw no opening or keeps no record. */
  async turnEnded(agentId: string, completed: boolean): Promise<boolean> {
    if (!this.onFor(agentId)) return false;
    await this.opening.get(agentId);
    const store = this.store();
    const start = store.startOf(agentId);
    if (!start) return false;
    const from = store.headsOf(agentId)?.turn ?? null;
    const head = (await gitOut(start.cwd, ["rev-parse", "HEAD"], 1 << 16)).out;
    if (!head) return false;
    const moved = from !== null && from !== head;
    store.noteTurnEnd(agentId, moved ? head : null, completed);
    return moved;
  }

  /** A new seat: where it starts, noted at once, and the commit it starts on, filled in when git gives it; a seat git gave none for is said in the log, as an ACCEPT of it is kept with no base. */
  async started(agentId: string, cwd: string): Promise<void> {
    if (this.shut) return;
    this.store().noteStart(agentId, cwd, null);
    const head = await gitOut(cwd, ["rev-parse", "HEAD"], 1 << 20);
    if (!head.answered)
      this.deps.log(
        `acceptance: git gave no start commit for ${agentId} in ${cwd} in two tries; an ACCEPT of it keeps no record`,
      );
    if (!head.out) return;
    this.store().noteStart(agentId, cwd, head.out);
  }

  /** Where a seat began, as the room keeps it; null when the room kept none. */
  startOf(agentId: string): { cwd: string; start_head: string | null } | null {
    return this.existing()?.startOf(agentId) ?? null;
  }

  /** A successor takes its predecessor's start and last head, so an ACCEPT of it takes the work it took over, and its open ACCEPTs, so its DONE closes them; the predecessor's copies stay for it. */
  inherit(from: string, to: string): void {
    if (this.shut) return;
    this.store().inherit(from, to);
    if (this.succeeded.size >= SUCCEEDED_KEPT) this.succeeded.delete(this.succeeded.values().next().value!);
    this.succeeded.add(from);
  }

  /** A copy of the commit a turn of a writer's own last moved HEAD to, for an acceptance run apart; a writer none of whose turns did has none to copy. */
  async copy(writer: string): Promise<string> {
    if (this.shut) return `No copy of ${writer}'s work: ${this.shut}. Check its work in its tree.`;
    if (!this.onFor(writer))
      return `No copy of ${writer}'s work: acceptance is off where it works, so the room keeps no record of the commits its turns made. Check its work in its tree.`;
    const start = this.store().startOf(writer);
    const head = this.store().headsOf(writer)?.moved;
    if (!start || !head || head === start.start_head)
      return `${writer} has no commit past its start yet: there is nothing to copy. Have it commit its work, or check its work in its tree${start ? `, ${start.cwd}` : ""}.`;
    const made = await buildCopy(start.cwd, head, join(CONTROLS_DIR, stamp(), `${writer.slice(0, 8)}-head`));
    if (typeof made === "string") return `No copy of ${writer}'s work: ${made}.`;
    return [
      `A copy of ${writer}'s work at ${made.path}: the commit ${head.slice(0, 8)} a turn of its own last moved HEAD to, with the project's installed dependency folders linked.`,
      "Run the brief's acceptance evidence there: what other seats leave in the shared tree is not in it. The copy is cleared in a few days.",
    ].join("\n");
  }

  /** Keeps `accepter`'s ACCEPT of a writer, its task `task` (its rotation chain's key), at the head a turn of the writer's own last moved HEAD to (none where no turn of it did) with its start as base, which a DONE closes; none while a newer hand-in waits for the accepter `unread`. */
  accepted(a: { accepter: string; writer: string; task: string; unread: boolean }): void {
    if (!this.onFor(a.writer) || a.unread) return;
    const store = this.store();
    const head = store.headsOf(a.writer)?.moved ?? null;
    const base = store.startOf(a.writer)?.start_head;
    if (!base) return;
    store.noteAccept({ accepter: a.accepter, task: a.task, writer: a.writer, base, head });
  }

  /** A writer's hand-in went up in the mail `report`: a row of its task `task` that the DONE of the seat whose task is `owner` names while no verdict judged it. */
  handedIn(writer: string, handed: { task: string; owner: string; report: number }): void {
    this.existing()?.handedUp({ ...handed, writer }, UNJUDGED_MOST);
  }

  /** A verdict (`accepted`, `returned`) to a seat of the task `task` judges each of its hand-ins that has none, but those that went up in the mails `unread`, which its judge has not read. */
  judged(task: string, verdict: string, unread: readonly number[] = []): void {
    this.existing()?.judgeHandIns(task, verdict, unread);
  }

  /** The hand-ins `writer` wrote that went up to the task `owner` and no verdict judged, oldest first: the task each is of and the mail it went up in. */
  unjudgedOf(writer: string, owner: string): { task: string; report: number }[] {
    return (this.existing()?.unjudgedOf(writer, owner, UNJUDGED_MOST) ?? []).map(({ task, report }) => ({
      task,
      report,
    }));
  }

  /** The seat of the task `task` was adopted by a seat of the task `owner`: its hand-ins with no verdict go up to that one's DONE. */
  adopted(task: string, owner: string): void {
    this.existing()?.handInsTo(task, owner);
  }

  /** What a Lead's DONE closes, for its run card: the head its tree stands at (null when git gives none), and the base of the oldest ACCEPT it gave since its last DONE and each writer those ACCEPTs took, with the folder it started in; those ACCEPTs are closed with it. Null when it gave none or the record is off. */
  async closedWork(seat: string, cwd: string): Promise<Closed | null> {
    if (!this.onFor(seat)) return null;
    const store = this.store();
    const taken = store.openTaken(seat, ACCEPTS_READ);
    if (taken.length === 0) return null;
    const head = await gitOut(cwd, ["rev-parse", "HEAD"], 1 << 16);
    store.closeAccepts(seat);
    return {
      head: head.out,
      base: taken[0].base,
      writers: [...new Set(taken.map((row) => row.writer))].map((writer) => ({
        seat: writer,
        cwd: store.startOf(writer)?.cwd ?? null,
      })),
    };
  }

  /** Drops gate records past their keep; dropped open ACCEPTs are logged. */
  expireGates(now: Date): number {
    const store = this.existing();
    if (!store) return 0;
    const { gone, dropped } = store.expireGates(new Date(now.getTime() - KEEP_DAYS * 86_400_000), OPEN_MOST);
    if (dropped)
      this.deps.log(`acceptance: ${dropped} open ACCEPT(s) past the ${OPEN_MOST} kept were dropped, oldest first`);
    return gone + dropped;
  }

  /** An archived seat: what the district held for it goes, its acceptance copies too unless a successor took its work. */
  forget(agentId: string): void {
    this.existing()?.forgetSeat(agentId);
    if (this.succeeded.delete(agentId)) return;
    try {
      const gone = releaseCopies(CONTROLS_DIR, agentId.slice(0, 8));
      if (gone.length) this.deps.log(`acceptance: ${gone.length} copies of ${agentId} went with it`);
    } catch (error) {
      this.deps.log(
        `acceptance: the copies of ${agentId} were left for GC: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Drops the seats not seen since `before`. */
  expire(before: Date): number {
    return this.existing()?.expire(before) ?? 0;
  }

  close(): void {
    this.closed = true;
    this.storeHandle?.close();
    this.storeHandle = null;
  }

  /** The store when the room has one; a look or a sweep never makes an empty one. */
  private existing(): AcceptanceStore | null {
    if (this.closed || this.shut) return null;
    return this.storeHandle ?? (existsSync(databaseIn(this.deps.dir)) ? this.store() : null);
  }
}

/** What a git command printed in a work tree, trimmed, null where it failed; one that could not run or ran out of time, as on a slow machine, is tried once more for longer, and `answered` is false when neither try came back. */
async function gitOut(
  cwd: string,
  args: string[],
  maxBytes: number,
): Promise<{ out: string | null; answered: boolean }> {
  let ran = { code: -1, out: "" };
  for (const timeoutMs of GIT_TRIES_MS) {
    ran = await runGit(cwd, args, { timeoutMs, maxBytes });
    if (ran.code !== -1) break;
  }
  return { out: ran.code === 0 ? ran.out.trim() || null : null, answered: ran.code !== -1 };
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
