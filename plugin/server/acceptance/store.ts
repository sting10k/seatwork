import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { SQL_DIR } from "../paths";
import { Sqlite } from "../sqlite";

/** The acceptance store: seats' starts and heads, hand-ins, ACCEPTs. */

/** A hand-in that went up and no verdict judged: the writer's task (its rotation chain's key), the mail it went up in, and the seat that wrote it. */
export interface UnjudgedHandIn {
  task: string;
  report: number;
  writer: string;
}

/** An ACCEPT as kept: who gave it, of which task, whose work, the writer's start commit as `base` and the head a turn of its own last moved HEAD to as `head`, null for a writer none of whose turns moved it. */
export interface AcceptRow {
  id: number;
  accepter: string;
  task: string;
  writer: string;
  base: string;
  head: string | null;
}

export const databaseIn = (dir: string): string => join(dir, "acceptance.db");

function madeDatabaseIn(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return databaseIn(dir);
}

const SEEN_EVERY_MS = 86_400_000;

/** The acceptance district's SQLite store; every statement it runs has an index. */
export class AcceptanceStore extends Sqlite {
  constructor(
    dir: string,
    busyTimeoutMs: number,
    private readonly now: () => Date = () => new Date(),
  ) {
    super(madeDatabaseIn(dir), {
      busyTimeoutMs,
      scripts: join(SQL_DIR, "acceptance"),
      name: "the acceptance store",
      now,
    });
  }

  /** The time on the store's clock, moved by `offsetMs`. */
  private stamp(offsetMs = 0): string {
    return new Date(this.now().getTime() + offsetMs).toISOString();
  }

  /** Where a seat began and on which commit; the first start of a seat stands, and a commit given later fills one noted with none. */
  noteStart(agentId: string, cwd: string, head: string | null): void {
    this.transaction("write", () =>
      this.run(
        `INSERT INTO seats (agent_id, cwd, start_head, started_at, seen_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET start_head = excluded.start_head WHERE seats.start_head IS NULL`,
        agentId,
        cwd,
        head,
        this.stamp(),
        this.stamp(),
      ),
    );
  }

  /** Notes that a seat is still there, at most once a day; false when it was noted lately or is unknown. */
  seen(agentId: string): boolean {
    return this.transaction(
      "write",
      () =>
        this.run(
          "UPDATE seats SET seen_at = ? WHERE agent_id = ? AND seen_at < ?",
          this.stamp(),
          agentId,
          this.stamp(-SEEN_EVERY_MS),
        ).changes > 0,
    );
  }

  /** A successor takes its predecessor's start and the head a turn of it last moved HEAD to, so an ACCEPT of it takes the work it took over, and its open ACCEPTs, so its DONE answers for them. */
  inherit(from: string, to: string): void {
    this.transaction("write", () => {
      this.run("UPDATE accepts SET accepter = ? WHERE accepter = ? AND done_at IS NULL", to, from);
      this.run(
        `INSERT OR REPLACE INTO seats (agent_id, cwd, start_head, started_at, seen_at, moved_head)
         SELECT ?2, cwd, start_head, started_at, ?3, moved_head FROM seats WHERE agent_id = ?1`,
        from,
        to,
        this.stamp(),
      );
    });
  }

  /** Where a seat began, if the room saw it: its folder, commit (null when git gave none) and time. */
  startOf(agentId: string): { cwd: string; start_head: string | null; started_at: string } | null {
    return this.row("SELECT cwd, start_head, started_at FROM seats WHERE agent_id = ?", agentId) ?? null;
  }

  /** A turn of a seat opens on the HEAD `head`: kept where none is held, as one whose turn did not complete holds the head its work began on. */
  noteTurnHead(agentId: string, head: string): void {
    this.transaction("write", () =>
      this.run("UPDATE seats SET turn_head = ? WHERE agent_id = ? AND turn_head IS NULL", head, agentId),
    );
  }

  /** A turn of a seat ended, having moved HEAD to `moved` (null where it did not); a completed one (`spent`) spends the head its work began on. */
  noteTurnEnd(agentId: string, moved: string | null, spent: boolean): void {
    this.transaction("write", () =>
      this.run(
        `UPDATE seats SET moved_head = COALESCE(?, moved_head), turn_head = CASE WHEN ? THEN NULL ELSE turn_head END WHERE agent_id = ?`,
        moved,
        spent ? 1 : 0,
        agentId,
      ),
    );
  }

  /** The HEADs of a seat's tree the room holds: where its work since its last completed turn began (`turn`) and the head a turn of its own last moved HEAD to (`moved`), null for one not read or none; null for a seat it holds no start of. */
  headsOf(agentId: string): { turn: string | null; moved: string | null } | null {
    return (
      this.row<{ turn: string | null; moved: string | null }>(
        "SELECT turn_head AS turn, moved_head AS moved FROM seats WHERE agent_id = ?",
        agentId,
      ) ?? null
    );
  }

  /** A hand-in that went up: the writer's task and the mail it went up in, the seat that wrote it, and the task of the seat it went up to; past `most` with no verdict, the oldest of that seat's go. */
  handedUp(row: UnjudgedHandIn & { owner: string }, most: number): void {
    this.transaction("write", () => {
      this.run(
        "INSERT OR IGNORE INTO handins (task, report, writer, owner, at) VALUES (?, ?, ?, ?, ?)",
        row.task,
        row.report,
        row.writer,
        row.owner,
        this.stamp(),
      );
      this.run(
        `DELETE FROM handins WHERE owner = ?1 AND verdict IS NULL AND rowid NOT IN
           (SELECT rowid FROM handins WHERE owner = ?1 AND verdict IS NULL ORDER BY at DESC, report DESC LIMIT ?2)`,
        row.owner,
        most,
      );
    });
  }

  /** A verdict (`accepted`, `returned`) on each hand-in of a task that has none, but those that went up in the mails `unread`. */
  judgeHandIns(task: string, verdict: string, unread: readonly number[]): void {
    this.transaction("write", () =>
      this.run(
        `UPDATE handins SET verdict = ? WHERE task = ? AND verdict IS NULL
           AND report NOT IN (SELECT value FROM json_each(?))`,
        verdict,
        task,
        JSON.stringify(unread),
      ),
    );
  }

  /** The hand-ins of a task with no verdict go up to the task `owner` from now on, as when an adopter took its seat. */
  handInsTo(task: string, owner: string): void {
    this.transaction("write", () =>
      this.run("UPDATE handins SET owner = ? WHERE task = ? AND verdict IS NULL", owner, task),
    );
  }

  /** The hand-ins `writer` wrote that went up to the task `owner` with no verdict, oldest first, at most `most`. */
  unjudgedOf(writer: string, owner: string, most: number): UnjudgedHandIn[] {
    return this.rows<UnjudgedHandIn>(
      `SELECT task, report, writer FROM handins INDEXED BY handins_open
         WHERE owner = ? AND verdict IS NULL AND writer = ? ORDER BY at, report LIMIT ?`,
      owner,
      writer,
      most,
    );
  }

  /** The seats that wrote a hand-in that went up to one of the tasks `owners` and no verdict judged. */
  unjudgedWriters(owners: readonly string[]): string[] {
    return this.rows<{ writer: string }>(
      `SELECT DISTINCT writer FROM handins INDEXED BY handins_open
         WHERE owner IN (SELECT value FROM json_each(?)) AND verdict IS NULL`,
      JSON.stringify(owners),
    ).map((row) => row.writer);
  }

  /** Whether a hand-in `writer` wrote has no verdict while one of `openTasks`, the tasks of open seats, is the one it went up to or its own, whose seat an adopter may take. */
  awaitsVerdict(writer: string, openTasks: readonly string[]): boolean {
    if (openTasks.length === 0) return false;
    return (
      this.row(
        `SELECT 1 FROM handins INDEXED BY handins_open
           WHERE owner IN (SELECT value FROM json_each(?1)) AND verdict IS NULL AND writer = ?2
         UNION ALL SELECT 1 FROM handins
           WHERE task IN (SELECT value FROM json_each(?1)) AND verdict IS NULL AND writer = ?2 LIMIT 1`,
        JSON.stringify(openTasks),
        writer,
      ) !== undefined
    );
  }

  /** Keeps an ACCEPT, once while an open one by the same accepter took the same head of the same writer. */
  noteAccept(a: Omit<AcceptRow, "id">): void {
    this.transaction("write", () =>
      this.run(
        `INSERT INTO accepts (at, accepter, task, writer, base, head) SELECT ?1, ?2, ?3, ?4, ?5, ?6
           WHERE NOT EXISTS (SELECT 1 FROM accepts WHERE accepter = ?2 AND task = ?3 AND done_at IS NULL AND writer = ?4 AND head IS ?6)`,
        this.stamp(),
        a.accepter,
        a.task.slice(0, 255),
        a.writer,
        a.base,
        a.head,
      ),
    );
  }

  /** The writer and base of each open ACCEPT `accepter` gave, oldest first, `most` at most. */
  openTaken(accepter: string, most: number): { writer: string; base: string }[] {
    return this.rows<{ writer: string; base: string }>(
      "SELECT writer, base FROM accepts WHERE accepter = ? AND done_at IS NULL ORDER BY id LIMIT ?",
      accepter,
      most,
    ).map(({ writer, base }) => ({ writer, base }));
  }

  /** Marks the ACCEPTs a seat gave since its last DONE covered by the DONE it sends now. */
  closeAccepts(seat: string): void {
    this.transaction("write", () =>
      this.run("UPDATE accepts SET done_at = ? WHERE accepter = ? AND done_at IS NULL", this.stamp(), seat),
    );
  }

  /** Drops covered records before `before`, and hand-ins before it that a verdict judged or that went up to a task none of `openOwners`, the tasks of open seats; and open ACCEPTs past `openMost`. */
  expireGates(before: Date, openMost: number, openOwners: readonly string[]): { gone: number; dropped: number } {
    const at = [before.toISOString()];
    const gone =
      this.deleteInSlices(
        "DELETE FROM accepts WHERE id IN (SELECT id FROM accepts WHERE done_at IS NOT NULL AND done_at < ? LIMIT ?)",
        at,
      ) +
      this.deleteInSlices(
        `DELETE FROM handins WHERE rowid IN (SELECT rowid FROM handins INDEXED BY handins_by_at
           WHERE at < ? AND (verdict IS NOT NULL OR owner NOT IN (SELECT value FROM json_each(?))) LIMIT ?)`,
        [...at, JSON.stringify(openOwners)],
      );
    const open = this.row<{ n: number }>("SELECT count(*) AS n FROM accepts WHERE done_at IS NULL")?.n ?? 0;
    const over = Math.max(0, open - openMost);
    const dropped = over
      ? this.transaction(
          "write",
          () =>
            this.run(
              "DELETE FROM accepts WHERE id IN (SELECT id FROM accepts WHERE done_at IS NULL ORDER BY id LIMIT ?)",
              over,
            ).changes,
        )
      : 0;
    return { gone, dropped };
  }

  /** Marks the open seats seen, at most once a day, then drops the seats not seen since `before` but the `retained`, gone seats a verdict may still take, which stay as last seen. */
  expire(before: Date, open: readonly string[], retained: readonly string[]): number {
    return this.transaction("write", () => {
      if (open.length > 0)
        this.run(
          "UPDATE seats SET seen_at = ? WHERE seen_at < ? AND agent_id IN (SELECT value FROM json_each(?))",
          this.stamp(),
          this.stamp(-SEEN_EVERY_MS),
          JSON.stringify(open),
        );
      return this.run(
        "DELETE FROM seats WHERE seen_at < ? AND agent_id NOT IN (SELECT value FROM json_each(?))",
        before.toISOString(),
        JSON.stringify(retained),
      ).changes;
    });
  }

  /** A seat that is gone: the commit it began on is no longer needed; one a turn of which moved HEAD keeps that head, seen as it went, until `expire`, as an ACCEPT given after it went takes it. */
  forgetSeat(agentId: string): void {
    this.transaction("write", () => {
      this.run("DELETE FROM seats WHERE agent_id = ? AND moved_head IS NULL", agentId);
      this.run("UPDATE seats SET seen_at = ? WHERE agent_id = ?", this.stamp(), agentId);
    });
  }
}
