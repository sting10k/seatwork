import { createHash, randomBytes } from "node:crypto";
import { isAbsolute, join } from "node:path";
import config from "../../shared/work.json";
import { samePath } from "../files";
import { SQL_DIR } from "../paths";
import type { NextCall } from "../refusal";
import { Sqlite, keptOutOfGit, type Param, type Row } from "../sqlite";

/** A project's work store in SQLite: its follow-ups and the worktrees the room made. */

export type FollowupKind = keyof typeof config.kinds;
const KINDS = Object.keys(config.kinds);

/** A follow-up: what outlives a run. `from_task` is the task key of the seat it came from, `from_name` and `from_label` the name and role label the app showed for that seat when it was filed; `card` and `closed_card` the run cards it was filed and closed under; `close_reason` null for a close a person gave no reason for; each null where the room had none. */
export interface Followup {
  id: string;
  title: string;
  text: string;
  kind: FollowupKind;
  from_task: string | null;
  from_name: string | null;
  from_label: string | null;
  card: number | null;
  created_by: string;
  created_at: string;
  closed_at: string | null;
  closed_by: string | null;
  closed_card: number | null;
  close_reason: string | null;
}

/** What makes a follow-up: the seat's words and kind, and the room's facts of where it came from: its task, and the name and role label the app shows for it. */
export interface NewFollowup {
  title: string;
  text: string;
  kind: FollowupKind;
  fromTask: string | null;
  fromName: string | null;
  fromLabel: string | null;
  card: number | null;
  by: string;
}

/** A worktree the room made, keyed by its folder: `branch` null for one made before worktrees had names, `workspace` the app's, null for one made by hand; `made_by` the task key of its maker, null once let go while the app left its folder on disk; `seat` the seat that started in it, null until one does. */
export interface Worktree {
  folder: string;
  name: string;
  branch: string | null;
  workspace: string | null;
  made_by: string | null;
  seat: string | null;
}

/** The work store's rules: how long a write waits on another process's, and what a close needs. */
export interface WorkPolicy {
  busyTimeoutMs: number;
  close: { minReasonChars: number };
}

type WorkErrorCode =
  | "NOT_FOUND"
  | "AMBIGUOUS_ID"
  | "VALIDATION_FAILED"
  | "POLICY_VIOLATION"
  | "LIMIT_REACHED"
  | "DATABASE_LOCKED"
  | "MIGRATION_INVALID"
  | "SCHEMA_TOO_NEW";

/** A refusal of the store; `retryable` says the same call may go through a moment later, `next` is the call to make instead. */
export class WorkError extends Error {
  readonly retryable: boolean;
  constructor(
    readonly code: WorkErrorCode,
    message: string,
    readonly next?: NextCall,
  ) {
    super(message);
    this.retryable = code === "DATABASE_LOCKED";
  }
}

const ID_PREFIX = new RegExp(`^${config.idPrefix}-?`);
const OLDEST_NAMED = 5;
const LIST: NextCall = { tool: "seatwork_followups", args: { do: "list" } };
const EXPIRE_SLICE = 500;

/** The words of a follow-up field, trimmed; refused when empty or longer than the vocabulary allows. */
function words(field: string, value: string, most: number): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) throw new WorkError("VALIDATION_FAILED", `give \`${field}\``);
  if (trimmed.length > most)
    throw new WorkError(
      "VALIDATION_FAILED",
      `${field} is at most ${most} characters (this has ${trimmed.length}): put the rest in a file and name it`,
    );
  return trimmed;
}

/** A project's work store: `dir` holds its database; `changed`, where the room sets it, hears each change of its follow-ups. */
export class WorkStore extends Sqlite {
  changed: (() => void) | null = null;

  constructor(
    dir: string,
    policy: Pick<WorkPolicy, "busyTimeoutMs">,
    private readonly now: () => Date = () => new Date(),
  ) {
    super(join(keptOutOfGit(dir), "work.db"), {
      busyTimeoutMs: policy.busyTimeoutMs,
      scripts: join(SQL_DIR, "work"),
      fail: (code, message) => new WorkError(code, message),
      name: "the work store",
      now,
    });
  }

  /** Rows as plain objects, as a caller compares and spreads them. */
  protected override rows<T = Row>(sql: string, ...params: Param[]): T[] {
    return super.rows<T>(sql, ...params).map((row) => ({ ...row }));
  }

  protected override row<T = Row>(sql: string, ...params: Param[]): T | undefined {
    const found = super.row<T>(sql, ...params);
    return found && { ...found };
  }

  /** The follow-up of exactly this id, open or closed; null where the project holds none. */
  find(id: string): Followup | null {
    return this.row<Followup>("SELECT * FROM followups WHERE id = ?", id) ?? null;
  }

  /** The shortest free id from a hash of the title. */
  private newId(title: string): string {
    const digest = BigInt(
      `0x${createHash("sha256").update(title).update(randomBytes(8)).digest("hex").slice(0, 16)}`,
    ).toString(36);
    for (let length = config.idLeast; length <= config.idMost; length += 1) {
      const id = `${config.idPrefix}-${digest.slice(0, length)}`;
      if (!this.find(id)) return id;
    }
    return `${config.idPrefix}-${digest}`;
  }

  /** Files a follow-up; refused while the project holds openMost open ones, naming the oldest. */
  create(input: NewFollowup): Followup {
    const title = words("title", input.title, config.titleChars);
    const text = words("text", input.text, config.textChars);
    if (!KINDS.includes(input.kind)) throw new WorkError("VALIDATION_FAILED", `\`kind\` is one of ${KINDS.join(", ")}`);
    const result = this.transaction("write", () => {
      const open = this.row<{ n: number }>(
        "SELECT count(*) AS n FROM followups INDEXED BY followups_open WHERE closed_at IS NULL",
      )!.n;
      if (open >= config.openMost) {
        const oldest = this.rows<{ id: string; title: string }>(
          "SELECT id, title FROM followups INDEXED BY followups_open WHERE closed_at IS NULL ORDER BY created_at, id LIMIT ?",
          OLDEST_NAMED,
        );
        throw new WorkError(
          "LIMIT_REACHED",
          `the project holds ${open} open follow-ups, the most it keeps: close one that is done or no longer wanted first; the oldest are ${oldest.map((one) => `${one.id} (${one.title})`).join(", ")}`,
        );
      }
      const id = this.newId(title);
      this.run(
        "INSERT INTO followups (id, title, text, kind, from_task, from_name, from_label, card, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        title,
        text,
        input.kind,
        input.fromTask,
        input.fromName,
        input.fromLabel,
        input.card,
        input.by,
        this.now().toISOString(),
      );
      return this.find(id)!;
    });
    this.changed?.();
    return result;
  }

  /** Closes a follow-up with its reason, none where the rules ask for none and none is given, under the closer's run card. */
  closeFollowup(
    id: string,
    done: { reason: string; by: string; card: number | null },
    rules: WorkPolicy["close"],
  ): Followup {
    const reason = typeof done.reason === "string" ? done.reason.trim() : "";
    if (reason.length < rules.minReasonChars)
      throw new WorkError(
        "POLICY_VIOLATION",
        `a close reason has at least ${rules.minReasonChars} characters: what became of it, and the commit or the evidence`,
      );
    const result = this.transaction("write", () => {
      const followup = this.get(id);
      if (followup.closed_at)
        throw new WorkError(
          "VALIDATION_FAILED",
          `${followup.id} was closed already${followup.close_reason ? `: ${followup.close_reason}` : ""}`,
        );
      this.run(
        "UPDATE followups SET closed_at = ?, closed_by = ?, closed_card = ?, close_reason = ? WHERE id = ?",
        this.now().toISOString(),
        done.by,
        done.card,
        reason || null,
        followup.id,
      );
      return this.find(followup.id)!;
    });
    this.changed?.();
    return result;
  }

  /** The open follow-ups oldest first, or the closed ones newest closed first, of one kind if given: a page of at most listMost, with the count of all that match. */
  list(filter: { open?: boolean; kind?: FollowupKind; limit?: number } = {}): { followups: Followup[]; total: number } {
    const limit = Math.max(1, Math.min(Math.trunc(filter.limit ?? config.listMost), config.listMost));
    const kind = filter.kind ?? null;
    const where =
      filter.open === false
        ? "FROM followups INDEXED BY followups_closed WHERE closed_at IS NOT NULL AND (?1 IS NULL OR kind = ?1)"
        : kind
          ? "FROM followups INDEXED BY followups_open_by_kind WHERE closed_at IS NULL AND kind = ?1"
          : "FROM followups INDEXED BY followups_open WHERE closed_at IS NULL AND ?1 IS NULL";
    const order = filter.open === false ? "closed_at DESC, id" : "created_at, id";
    return this.transaction("read", () => {
      const followups = this.rows<Followup>(`SELECT * ${where} ORDER BY ${order} LIMIT ?2`, kind, limit);
      const total =
        followups.length < limit ? followups.length : this.row<{ n: number }>(`SELECT count(*) AS n ${where}`, kind)!.n;
      return { followups, total };
    });
  }

  /** The follow-up an id names; a unique start of it after the prefix is enough, found as a range on the key. */
  get(id: string): Followup {
    const asked = typeof id === "string" ? id.trim() : "";
    if (asked.replace(ID_PREFIX, "") === "") throw new WorkError("VALIDATION_FAILED", "give a follow-up id");
    const start = asked.startsWith(`${config.idPrefix}-`) ? asked : `${config.idPrefix}-${asked}`;
    const exact = this.find(asked) ?? this.find(start);
    if (exact) return exact;
    const found = this.rows<Followup>(
      "SELECT * FROM followups WHERE id >= ? AND id < ? LIMIT 4",
      start,
      `${start}\u{10ffff}`,
    );
    if (found.length === 1) return found[0];
    if (found.length > 1)
      throw new WorkError("AMBIGUOUS_ID", `"${id}" fits several follow-ups: ${found.map((one) => one.id).join(", ")}`);
    throw new WorkError("NOT_FOUND", `no follow-up ${id}`, LIST);
  }

  /** Gives the follow-ups that hold no name or label of the seat they came from what `shown` says of that seat, by its task key or else their maker; one it knows nothing of stays without. Returns how many it named. */
  nameSeats(shown: (seat: string) => { name: string | null; label: string } | null): number {
    const result = this.transaction("write", () => {
      let named = 0;
      const rows = this.rows<{ id: string; seat: string }>(
        "SELECT id, coalesce(from_task, created_by) AS seat FROM followups WHERE from_name IS NULL AND from_label IS NULL",
      );
      for (const row of rows) {
        const seat = shown(row.seat);
        if (!seat) continue;
        this.run("UPDATE followups SET from_name = ?, from_label = ? WHERE id = ?", seat.name, seat.label, row.id);
        named += 1;
      }
      return named;
    });
    if (result > 0) this.changed?.();
    return result;
  }

  /** Drops the follow-ups closed before `before`, in slices; an open one stays however old. Returns how many. */
  expire(before: Date): number {
    const result = this.deleteInSlices(
      `DELETE FROM followups WHERE id IN (
         SELECT id FROM followups INDEXED BY followups_closed WHERE closed_at IS NOT NULL AND closed_at < ?1 LIMIT ?2)`,
      [before.toISOString()],
      EXPIRE_SLICE,
    );
    if (result > 0) this.changed?.();
    return result;
  }

  /** Notes a worktree the room had the app make; refused when its name or folder is held by one still known. */
  placeWorktree(tree: { folder: string; name: string; branch: string; workspace: string; madeBy: string }): Worktree {
    return this.transaction("write", () => {
      const held = this.row<Worktree>(
        "SELECT * FROM worktrees WHERE name = ?1 UNION ALL SELECT * FROM worktrees WHERE folder = ?2 LIMIT 1",
        tree.name,
        tree.folder,
      );
      if (held)
        throw new WorkError(
          "VALIDATION_FAILED",
          held.made_by === null
            ? `the worktree named ${held.name} was let go and its folder ${held.folder} is still on disk: give another name, or ask again once it is gone`
            : `${held.name} names the worktree ${held.folder} already: give another name`,
        );
      this.run(
        "INSERT INTO worktrees (folder, name, branch, workspace, made_by, seat) VALUES (?, ?, ?, ?, ?, NULL)",
        tree.folder,
        tree.name,
        tree.branch,
        tree.workspace,
        tree.madeBy,
      );
      return this.row<Worktree>("SELECT * FROM worktrees WHERE folder = ?", tree.folder)!;
    });
  }

  /** Binds a worktree to the seat that starts in it, in place of one before; false where no worktree has that folder. */
  bindSeat(folder: string, seat: string): boolean {
    return this.run("UPDATE worktrees SET seat = ? WHERE folder = ?", seat, folder).changes > 0;
  }

  /** The worktree a name, a folder or the seat that started in it names, in that order, the folder at last in any form its platform takes for the same one; null where none does. */
  worktreeOf(key: string): Worktree | null {
    return (
      this.row<Worktree>("SELECT * FROM worktrees WHERE name = ?", key) ??
      this.row<Worktree>("SELECT * FROM worktrees WHERE folder = ?", key) ??
      this.row<Worktree>("SELECT * FROM worktrees INDEXED BY worktrees_by_seat WHERE seat = ? LIMIT 1", key) ??
      (isAbsolute(key)
        ? this.rows<Worktree>("SELECT * FROM worktrees").find((tree) => samePath(tree.folder, key))
        : null) ??
      null
    );
  }

  /** The project's worktrees by name, at most `limit`, with how many it holds. */
  listWorktrees(limit: number): { worktrees: Worktree[]; total: number } {
    return this.transaction("read", () => ({
      worktrees: this.rows<Worktree>("SELECT * FROM worktrees ORDER BY name LIMIT ?", limit),
      total: this.row<{ n: number }>("SELECT count(*) AS n FROM worktrees")!.n,
    }));
  }

  /** Every worktree the project holds. */
  worktreesAll(): Worktree[] {
    return this.rows<Worktree>("SELECT * FROM worktrees");
  }

  /** Forgets a worktree the app removed. */
  releaseWorktree(folder: string): void {
    this.run("DELETE FROM worktrees WHERE folder = ?", folder);
  }

  /** Notes a worktree let go whose folder the app left on disk: kept under no maker, with its workspace, until the folder is gone. */
  leaveWorktree(folder: string): void {
    this.run("UPDATE worktrees SET made_by = NULL WHERE folder = ?", folder);
  }

  /** Forgets a worktree let go whose folder the room no longer waits for. */
  forgetWorktree(folder: string): void {
    this.run("DELETE FROM worktrees WHERE folder = ? AND made_by IS NULL", folder);
  }

  /** The worktrees let go whose folder the app left on disk, with their workspace, by folder past `after`, at most `most`. */
  worktreesOnDisk(after: string, most: number): (Worktree & { workspace: string })[] {
    return this.rows<Worktree & { workspace: string }>(
      `SELECT * FROM worktrees INDEXED BY worktrees_on_disk
       WHERE made_by IS NULL AND workspace IS NOT NULL AND folder > ?1 ORDER BY folder LIMIT ?2`,
      after,
      most,
    );
  }

  /** The worktrees a task made that still stand, at most `most`, looking at no more than `scan` of them; one `stands` finds gone is forgotten. `unchecked` where fewer than `most` stand and some were not looked at. */
  worktreesLeft(
    madeBy: string,
    stands: (folder: string) => boolean,
    most: number,
    scan: number,
  ): { left: Worktree[]; unchecked: boolean } {
    return this.transaction("write", () => {
      // one forgotten leaves the index, so the next batch starts past those that stand
      const made = (limit: number, skip: number) =>
        this.rows<Worktree>(
          `SELECT * FROM worktrees INDEXED BY worktrees_by_maker
           WHERE made_by = ?1 ORDER BY folder LIMIT ?2 OFFSET ?3`,
          madeBy,
          limit,
          skip,
        );
      const left: Worktree[] = [];
      for (let looked = 0; left.length < most && looked < scan;) {
        const batch = made(Math.min(most - left.length, scan - looked), left.length);
        if (!batch.length) return { left, unchecked: false };
        looked += batch.length;
        for (const tree of batch)
          if (stands(tree.folder)) left.push(tree);
          else this.run("DELETE FROM worktrees WHERE folder = ?", tree.folder);
      }
      return { left, unchecked: left.length < most && made(1, left.length).length > 0 };
    });
  }
}
