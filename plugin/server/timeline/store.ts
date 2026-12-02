import { join } from "node:path";
import { SQL_DIR } from "../paths";
import { keptOutOfGit, Sqlite } from "../sqlite";

/** A project's timeline in its own store: lines, courses, paces, wakes, flags and the turns waiting for the narrator. */

/** What a line does: now, it shows the work going other than its Lead said and wakes the watching seat that does not know it, at the pace that seat set; store, it is kept to be read. */
export type Tier = "store" | "now";
export type LineKind = "narrated" | "fact" | "course" | "ask" | "objection" | "missed" | "degraded" | "back";

/** A line as kept; `sources` are record addresses, `knownTo` the seats that sent or were sent every mail it rests on, or were shown it by a read. */
export interface Line {
  id: number;
  at: string;
  seat: string;
  name: string;
  role: string;
  text: string;
  sources: string[];
  byCode: boolean;
  kind: LineKind;
  tier: Tier;
  mergedCount: number;
  truncated: boolean;
  model: string | null;
  knownTo: string[];
}

export type NewLine = Omit<Line, "id" | "mergedCount" | "knownTo"> & { knownTo?: readonly string[] };

/** Lines in the order of their times, then of their ids: a line the room writes after others may tell an earlier moment. */
export const byTime = (lines: readonly Line[]): Line[] =>
  [...lines].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id - b.id));

/** How soon a line about a Lead that wakes the watching seat does so until `until`: close at once, quiet after the policy's quietMinutes. */
export interface Pace {
  seat: string;
  pace: "close" | "quiet";
  until: string;
  by: string;
  at: string;
}

/** A mail the timeline sent the watching seat or, in shadow, would have: tier now, a wake; digest, the new lines it had not seen, alone or carried by a wake. */
export interface Wake {
  id: number;
  at: string;
  tier: "now" | "digest" | "heartbeat";
  reason: string;
  lineIds: number[];
  sent: boolean;
  acted: boolean | null;
  seat: string | null;
  mailId: number | null;
}

/** A flag on a line, or on a source whose story is missing. */
export interface Flag {
  id: number;
  lineId: number | null;
  source: string | null;
  kind: "wrong" | "missing";
  why: string;
  by: string;
  at: string;
  scribeModel: string | null;
  lineText: string | null;
}

/** A turn given to the narrator and not told, as kept: its row, its Lead, its episode as JSON; `sent` the prompt it went in, its `job` that prompt's first row, `narrator` the seat it went to and `key` the start of that seat, null for one that stood; null while it is queued; `gone` its Lead was archived. */
export interface WaitingRow {
  id: number;
  lead: string;
  episode: string;
  sent: { job: number; narrator: string; key: string | null } | null;
  gone: boolean;
}

/** What a read narrows to: lines after `afterId` or from `since`, of one Lead, holding `q`, that no read showed `unshownTo`. */
export interface LineQuery {
  afterId?: number;
  since?: string;
  seat?: string;
  q?: string;
  unshownTo?: string;
  limit: number;
}

const SLICE = 2000;
const PASS_SLICES = 10;
const LINE = `id, at, seat, name, role, text, sources, by_code, kind, tier, merged_count, truncated, model, known_to`;
const WAKE = "id, at, tier, reason, line_ids, sent, acted, seat, mail_id";

const flag01 = (value: unknown): boolean | null => (value === null || value === undefined ? null : value === 1);

const toLine = (row: Record<string, unknown>): Line => ({
  id: Number(row.id),
  at: String(row.at),
  seat: String(row.seat),
  name: String(row.name),
  role: String(row.role),
  text: String(row.text),
  sources: JSON.parse(String(row.sources)) as string[],
  byCode: row.by_code === 1,
  kind: row.kind as LineKind,
  tier: row.tier as Tier,
  mergedCount: Number(row.merged_count),
  truncated: row.truncated === 1,
  model: (row.model as string | null) ?? null,
  knownTo: JSON.parse(String(row.known_to)) as string[],
});

const toWake = (row: Record<string, unknown>): Wake => ({
  id: Number(row.id),
  at: String(row.at),
  tier: row.tier as Wake["tier"],
  reason: String(row.reason),
  lineIds: JSON.parse(String(row.line_ids)) as number[],
  sent: row.sent === 1,
  acted: flag01(row.acted),
  seat: (row.seat as string | null) ?? null,
  mailId: row.mail_id === null ? null : Number(row.mail_id),
});

/** A project's timeline store, in its home's timeline folder. */
export class TimelineStore extends Sqlite {
  constructor(
    dir: string,
    busyTimeoutMs: number,
    private readonly now: () => Date = () => new Date(),
  ) {
    super(join(keptOutOfGit(dir), "timeline.db"), {
      busyTimeoutMs,
      scripts: join(SQL_DIR, "timeline"),
      name: "the timeline store",
      now,
      reclaims: true,
    });
  }

  /** Keeps a line; an identical fact line right after the seat's last line is counted on it instead. Its id, and whether it was merged. */
  addLine(line: NewLine): { id: number; merged: boolean } {
    return this.transaction("write", () => {
      if (line.kind === "fact") {
        const last = this.row<{ id: number; text: string; kind: string }>(
          "SELECT id, text, kind FROM timeline_lines WHERE seat = ? ORDER BY at DESC, id DESC LIMIT 1",
          line.seat,
        );
        if (last && last.kind === "fact" && last.text === line.text) {
          this.run("UPDATE timeline_lines SET merged_count = merged_count + 1 WHERE id = ?", last.id);
          return { id: last.id, merged: true };
        }
      }
      const { lastInsertRowid } = this.run(
        `INSERT INTO timeline_lines (at, seat, name, role, text, sources, by_code, kind, tier, truncated, model, known_to)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        line.at,
        line.seat,
        line.name,
        line.role,
        line.text,
        JSON.stringify(line.sources),
        line.byCode ? 1 : 0,
        line.kind,
        line.tier,
        line.truncated ? 1 : 0,
        line.model,
        JSON.stringify(line.knownTo ?? []),
      );
      return { id: lastInsertRowid, merged: false };
    });
  }

  line(id: number): Line | null {
    const row = this.row<Record<string, unknown>>(`SELECT ${LINE} FROM timeline_lines WHERE id = ?`, id);
    return row ? toLine(row) : null;
  }

  /** Lines by id, in order. */
  linesById(ids: readonly number[]): Line[] {
    if (ids.length === 0) return [];
    return this.rows<Record<string, unknown>>(
      `SELECT ${LINE} FROM timeline_lines WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`,
      JSON.stringify(ids),
    ).map(toLine);
  }

  /** Lines after an id in the order kept, or from a time in the order they happened, of one Lead or holding some words, at most `limit`. */
  lines(query: LineQuery): Line[] {
    const q = query.q?.trim() ? `%${query.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : "";
    const narrow = `(?2 = '' OR seat = ?2) AND (?3 = '' OR text LIKE ?3 ESCAPE '\\')
      AND (?5 = '' OR NOT EXISTS (SELECT 1 FROM json_each(shown_to) WHERE value = ?5))`;
    return (
      query.since
        ? this.rows<Record<string, unknown>>(
            `SELECT ${LINE} FROM timeline_lines INDEXED BY timeline_lines_by_at
               WHERE at >= ?1 AND ${narrow} ORDER BY at, id LIMIT ?4`,
            query.since,
            query.seat ?? "",
            q,
            query.limit,
            query.unshownTo ?? "",
          )
        : this.rows<Record<string, unknown>>(
            `SELECT ${LINE} FROM timeline_lines WHERE id > ?1 AND ${narrow} ORDER BY id LIMIT ?4`,
            query.afterId ?? 0,
            query.seat ?? "",
            q,
            query.limit,
            query.unshownTo ?? "",
          )
    ).map(toLine);
  }

  /** The id of the newest line; 0 for none. */
  lastId(): number {
    return this.row<{ id: number | null }>("SELECT max(id) AS id FROM timeline_lines")?.id ?? 0;
  }

  /** The newest line of these kinds, or null. */
  lastOfKinds(kinds: readonly LineKind[]): Line | null {
    const row = this.row<Record<string, unknown>>(
      `SELECT ${LINE} FROM timeline_lines
         WHERE id = (SELECT max(id) FROM timeline_lines INDEXED BY timeline_lines_by_kind WHERE kind IN (SELECT value FROM json_each(?)))`,
      JSON.stringify(kinds),
    );
    return row ? toLine(row) : null;
  }

  /** Counts these lines as shown to `seat` by a read, and so known to it. */
  show(ids: readonly number[], seat: string): void {
    if (ids.length === 0) return;
    this.know(ids, seat);
    this.run(
      `UPDATE timeline_lines SET shown_to = json_insert(shown_to, '$[#]', ?2)
         WHERE id IN (SELECT value FROM json_each(?1)) AND NOT EXISTS (SELECT 1 FROM json_each(shown_to) WHERE value = ?2)`,
      JSON.stringify(ids),
      seat,
    );
  }

  /** Counts these lines as known to `seat`: it was told them. */
  know(ids: readonly number[], seat: string): void {
    if (ids.length === 0) return;
    this.run(
      `UPDATE timeline_lines SET known_to = json_insert(known_to, '$[#]', ?2)
         WHERE id IN (SELECT value FROM json_each(?1)) AND NOT EXISTS (SELECT 1 FROM json_each(known_to) WHERE value = ?2)`,
      JSON.stringify(ids),
      seat,
    );
  }

  /** These lines wait for the quiet report `mail` to reach `seats`: each seat knows them once it did. */
  awaitReport(mail: number, seats: readonly string[], lines: readonly number[], at: string): void {
    if (seats.length === 0 || lines.length === 0) return;
    this.run(
      `INSERT OR IGNORE INTO timeline_unread (mail, seat, line_id, at)
         SELECT ?, s.value, l.value, ? FROM json_each(?) s, json_each(?) l`,
      mail,
      at,
      JSON.stringify(seats),
      JSON.stringify(lines),
    );
  }

  /** The quiet reports lines wait for, each with the seats it has yet to reach, oldest first, at most `most` seats in all. */
  awaitedReports(most: number): { mail: number; seats: string[] }[] {
    const reports = new Map<number, string[]>();
    for (const row of this.rows<{ mail: number; seat: string }>(
      "SELECT DISTINCT mail, seat FROM timeline_unread INDEXED BY timeline_unread_by_at ORDER BY at LIMIT ?",
      most,
    ))
      reports.set(Number(row.mail), [...(reports.get(Number(row.mail)) ?? []), row.seat]);
    return [...reports].map(([mail, seats]) => ({ mail, seats }));
  }

  /** The lines among `lines` that wait for a quiet report to reach `seat`, each with the reports it waits for; read across the waits still open, which end as their reports are read, bounce or expire. */
  waits(seat: string, lines: readonly number[]): Map<number, number[]> {
    const waiting = new Map<number, number[]>();
    if (lines.length === 0) return waiting;
    for (const row of this.rows<{ line_id: number; mail: number }>(
      `SELECT line_id, mail FROM timeline_unread INDEXED BY timeline_unread_by_at
         WHERE seat = ? AND line_id IN (SELECT value FROM json_each(?)) ORDER BY mail`,
      seat,
      JSON.stringify(lines),
    ))
      waiting.set(Number(row.line_id), [...(waiting.get(Number(row.line_id)) ?? []), Number(row.mail)]);
    return waiting;
  }

  /** The lines that wait for the report `mail` to reach `seat`. */
  waitingOn(mail: number, seat: string): number[] {
    return this.rows<{ line_id: number }>(
      "SELECT line_id FROM timeline_unread WHERE mail = ? AND seat = ? ORDER BY line_id",
      mail,
      seat,
    ).map((row) => Number(row.line_id));
  }

  /** The report `mail` went on from `from` to `to`, the seat that took its place: of the lines that waited for it to reach `from`, `lines` wait for it to reach `to`, and the rest wait no more. */
  passReport(mail: number, from: string, to: string, lines: readonly number[]): void {
    this.transaction("write", () => {
      this.run(
        `INSERT OR IGNORE INTO timeline_unread (mail, seat, line_id, at)
           SELECT mail, ?, line_id, at FROM timeline_unread
             WHERE mail = ? AND seat = ? AND line_id IN (SELECT value FROM json_each(?))`,
        to,
        mail,
        from,
        JSON.stringify(lines),
      );
      this.run("DELETE FROM timeline_unread WHERE mail = ? AND seat = ?", mail, from);
    });
  }

  /** The report `mail` reached `seat`, or never will: the lines that waited for it are known to the seat when it did; those lines. */
  reportReached(mail: number, seat: string, reached: boolean): number[] {
    return this.transaction("write", () => {
      const lines = this.waitingOn(mail, seat);
      this.run("DELETE FROM timeline_unread WHERE mail = ? AND seat = ?", mail, seat);
      if (reached) this.know(lines, seat);
      return lines;
    });
  }

  /** Lines that may wake the watching seat after an id, at most `limit`, oldest first. */
  wakingAfter(id: number, limit: number): Line[] {
    return this.rows<Record<string, unknown>>(
      `SELECT ${LINE} FROM timeline_lines WHERE id > ? AND tier = 'now' ORDER BY id LIMIT ?`,
      id,
      limit,
    ).map(toLine);
  }

  /** A Lead's course, or null. */
  course(seat: string): { now: string; since: string; lineId: number | null } | null {
    const row = this.row<{ now: string; since: string; line_id: number | null }>(
      "SELECT now, since, line_id FROM timeline_courses WHERE seat = ?",
      seat,
    );
    return row ? { now: row.now, since: row.since, lineId: row.line_id } : null;
  }

  /** Sets a Lead's course from `since`: a close before it closes no course any more. */
  setCourse(seat: string, now: string, since: string, lineId: number | null): void {
    this.run(
      `INSERT INTO timeline_courses (seat, now, since, line_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (seat) DO UPDATE SET now = excluded.now, since = excluded.since, line_id = excluded.line_id`,
      seat,
      now,
      since,
      lineId,
    );
    this.run("DELETE FROM timeline_closes WHERE seat = ? AND at <= ?", seat, since);
  }

  /** A report that closed a Lead's work went up `at`; only its newest `most` closes are kept. */
  closeCourse(seat: string, at: string, most: number): void {
    this.run("INSERT OR IGNORE INTO timeline_closes (seat, at) VALUES (?, ?)", seat, at);
    this.run(
      "DELETE FROM timeline_closes WHERE seat = ? AND at NOT IN (SELECT at FROM timeline_closes WHERE seat = ? ORDER BY at DESC LIMIT ?)",
      seat,
      seat,
      most,
    );
  }

  /** When reports that closed a Lead's work went up, oldest first: those at or after `from` and before `until`. */
  closes(seat: string, from: string, until: string): string[] {
    return this.rows<{ at: string }>(
      "SELECT at FROM timeline_closes WHERE seat = ? AND at >= ? AND at < ? ORDER BY at",
      seat,
      from,
      until,
    ).map((row) => row.at);
  }

  /** The Leads' courses, newest first; `closedAt` when the last report that closed its work went up after it was set, null while it is open. */
  courses(
    limit: number,
  ): { seat: string; now: string; since: string; lineId: number | null; closedAt: string | null }[] {
    return this.rows<{ seat: string; now: string; since: string; line_id: number | null; closed_at: string | null }>(
      `SELECT seat, now, since, line_id,
         (SELECT MAX(at) FROM timeline_closes c WHERE c.seat = timeline_courses.seat AND c.at > timeline_courses.since) AS closed_at
         FROM timeline_courses ORDER BY since DESC LIMIT ?`,
      limit,
    ).map((row) => ({ seat: row.seat, now: row.now, since: row.since, lineId: row.line_id, closedAt: row.closed_at }));
  }

  /** The course lines, newest first, of one Lead or all. */
  courseLines(seat: string, limit: number): Line[] {
    return this.rows<Record<string, unknown>>(
      `SELECT ${LINE} FROM timeline_lines INDEXED BY timeline_lines_by_kind
         WHERE kind = 'course' AND (? = '' OR seat = ?) ORDER BY id DESC LIMIT ?`,
      seat,
      seat,
      limit,
    ).map(toLine);
  }

  /** Drops the course of a Lead that is gone, and its closes. */
  dropCourse(seat: string): void {
    this.run("DELETE FROM timeline_courses WHERE seat = ?", seat);
    this.run("DELETE FROM timeline_closes WHERE seat = ?", seat);
  }

  /** Sets a Lead's pace, in place of the one it had. */
  setPace(pace: Pace): void {
    this.run(
      `INSERT INTO timeline_paces (seat, pace, until, by, at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (seat) DO UPDATE SET pace = excluded.pace, until = excluded.until, by = excluded.by, at = excluded.at`,
      pace.seat,
      pace.pace,
      pace.until,
      pace.by,
      pace.at,
    );
  }

  /** The paces not lapsed at `at`. */
  paces(at: string): Pace[] {
    return this.rows<Record<string, unknown>>(
      "SELECT seat, pace, until, by, at FROM timeline_paces WHERE until > ? ORDER BY seat",
      at,
    ).map((row) => ({
      seat: String(row.seat),
      pace: row.pace as Pace["pace"],
      until: String(row.until),
      by: String(row.by),
      at: String(row.at),
    }));
  }

  /** Drops a Lead's pace. */
  dropPace(seat: string): void {
    this.run("DELETE FROM timeline_paces WHERE seat = ?", seat);
  }

  /** Which of these mails to a Lead were given to the narrator as reports from below, before a turn of the Lead took them. */
  flushed(seat: string, mails: readonly number[]): Set<number> {
    return new Set(
      this.rows<{ mail: number }>(
        "SELECT mail FROM timeline_flushed WHERE seat = ? AND mail IN (SELECT value FROM json_each(?))",
        seat,
        JSON.stringify(mails),
      ).map((row) => Number(row.mail)),
    );
  }

  /** These mails to a Lead were given to the narrator before a turn of it took them; only its newest `most` are kept. */
  addFlushed(seat: string, mails: readonly number[], most: number): void {
    this.run(
      "INSERT OR IGNORE INTO timeline_flushed (seat, mail) SELECT ?, value FROM json_each(?)",
      seat,
      JSON.stringify(mails),
    );
    this.run(
      "DELETE FROM timeline_flushed WHERE seat = ? AND mail NOT IN (SELECT mail FROM timeline_flushed WHERE seat = ? ORDER BY mail DESC LIMIT ?)",
      seat,
      seat,
      most,
    );
  }

  /** Forgets these mails to a Lead given to the narrator before a turn of it took them, or all of them when none are named. */
  dropFlushed(seat: string, mails?: readonly number[]): void {
    if (mails === undefined) this.run("DELETE FROM timeline_flushed WHERE seat = ?", seat);
    else
      this.run(
        "DELETE FROM timeline_flushed WHERE seat = ? AND mail IN (SELECT value FROM json_each(?))",
        seat,
        JSON.stringify(mails),
      );
  }

  addWake(wake: Omit<Wake, "id" | "acted">): number {
    return this.run(
      `INSERT INTO timeline_wakes (at, tier, reason, line_ids, sent, seat, mail_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      wake.at,
      wake.tier,
      wake.reason,
      JSON.stringify(wake.lineIds),
      wake.sent ? 1 : 0,
      wake.seat,
      wake.mailId,
    ).lastInsertRowid;
  }

  /** The wake and digest a mail carried. */
  wakesByMail(mailId: number): Wake[] {
    return this.rows<Record<string, unknown>>(`SELECT ${WAKE} FROM timeline_wakes WHERE mail_id = ?`, mailId).map(
      toWake,
    );
  }

  /** The newest wakes the timeline mailed `seat` that carried no digest, at most `most`, newest first. */
  sentWakes(seat: string, most: number): Wake[] {
    return this.rows<Record<string, unknown>>(
      `SELECT ${WAKE} FROM timeline_wakes w INDEXED BY timeline_wakes_by_tier
         WHERE tier = 'now' AND seat = ? AND mail_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM timeline_wakes d WHERE d.mail_id = w.mail_id AND d.tier = 'digest')
         ORDER BY id DESC LIMIT ?`,
      seat,
      most,
    ).map(toWake);
  }

  /** The wakes since `since` caused by lines about any of `leads`, the first `most`: tier, whether they went as mail, whether the woken turn acted (null while unread), and the seat woken. */
  wakesAbout(
    leads: readonly string[],
    since: string,
    most: number,
  ): { tier: string; sent: boolean; acted: boolean | null; seat: string }[] {
    return this.rows<{ tier: string; sent: number; acted: number | null; seat: string }>(
      `SELECT w.tier, w.mail_id IS NOT NULL AS sent, w.acted, w.seat FROM timeline_wakes w WHERE w.at >= ?
         AND EXISTS (SELECT 1 FROM json_each(w.line_ids) j JOIN timeline_lines l ON l.id = j.value
           WHERE l.seat IN (SELECT value FROM json_each(?)))
         ORDER BY w.id LIMIT ?`,
      since,
      JSON.stringify(leads),
      most,
    ).map(({ tier, sent, acted, seat }) => ({
      tier,
      sent: sent === 1,
      acted: acted === null ? null : acted === 1,
      seat,
    }));
  }

  setActed(id: number, acted: boolean): void {
    this.run("UPDATE timeline_wakes SET acted = ? WHERE id = ? AND acted IS NULL", acted ? 1 : 0, id);
  }

  addFlag(flag: Omit<Flag, "id" | "lineText">): number {
    return this.run(
      "INSERT INTO timeline_flags (line_id, source, kind, why, by, at, scribe_model) VALUES (?, ?, ?, ?, ?, ?, ?)",
      flag.lineId,
      flag.source,
      flag.kind,
      flag.why,
      flag.by,
      flag.at,
      flag.scribeModel,
    ).lastInsertRowid;
  }

  /** The newest flags, with the text of the line each names. */
  flags(limit: number): Flag[] {
    return this.rows<Record<string, unknown>>(
      `SELECT f.id, f.line_id, f.source, f.kind, f.why, f.by, f.at, f.scribe_model, l.text AS line_text
         FROM timeline_flags f LEFT JOIN timeline_lines l ON l.id = f.line_id ORDER BY f.id DESC LIMIT ?`,
      limit,
    ).map((row) => ({
      id: Number(row.id),
      lineId: row.line_id === null ? null : Number(row.line_id),
      source: (row.source as string | null) ?? null,
      kind: row.kind as Flag["kind"],
      why: String(row.why),
      by: String(row.by),
      at: String(row.at),
      scribeModel: (row.scribe_model as string | null) ?? null,
      lineText: (row.line_text as string | null) ?? null,
    }));
  }

  /** What the timeline did since `since`: wakes by tier, delivered as mail, set for later by an older room or only recorded, how many were followed by action, flags and lines by the narrator's model. */
  stats(since: string): {
    wakes: {
      tier: string;
      sent: number;
      rode: number;
      scheduled: number;
      shadow: number;
      acted: number;
      read: number;
    }[];
    flags: { model: string | null; kind: string; n: number }[];
    lines: { model: string | null; n: number }[];
  } {
    return {
      wakes: this.rows<{
        tier: string;
        sent: number;
        rode: number;
        scheduled: number;
        shadow: number;
        acted: number;
        read: number;
      }>(
        `SELECT tier, sum(mail_id IS NOT NULL) AS sent, sum(sent = 1 AND mail_id IS NULL AND tier = 'digest') AS rode,
           sum(sent = 1 AND mail_id IS NULL AND tier <> 'digest') AS scheduled,
           sum(1 - sent) AS shadow, sum(coalesce(acted, 0)) AS acted,
           sum(acted IS NOT NULL) AS read FROM timeline_wakes WHERE at >= ? GROUP BY tier ORDER BY tier`,
        since,
      ),
      flags: this.rows<{ model: string | null; kind: string; n: number }>(
        "SELECT scribe_model AS model, kind, count(*) AS n FROM timeline_flags WHERE at >= ? GROUP BY scribe_model, kind",
        since,
      ),
      lines: this.rows<{ model: string | null; n: number }>(
        "SELECT model, count(*) AS n FROM timeline_lines WHERE at >= ? AND kind = 'narrated' GROUP BY model",
        since,
      ),
    };
  }

  /** One unit of work: what it writes is kept whole or not at all. */
  atomically<T>(work: () => T): T {
    return this.transaction("write", work);
  }

  /** Keeps a turn given to the narrator until it is told; its row. */
  wait(turn: { lead: string; at: string; episode: string; sources: readonly string[] }): number {
    return this.run(
      "INSERT INTO timeline_waiting (at, lead, episode, sources, state) VALUES (?, ?, ?, ?, 'queued')",
      turn.at,
      turn.lead,
      turn.episode,
      JSON.stringify(turn.sources),
    ).lastInsertRowid;
  }

  /** The turns given to the narrator that were neither told nor failed, oldest first, at most `most`. */
  waiting(most: number): WaitingRow[] {
    return this.rows<Record<string, unknown>>(
      `SELECT id, lead, episode, state, job, narrator, start_key, gone FROM timeline_waiting
         WHERE state IN ('queued', 'sent') ORDER BY id LIMIT ?`,
      most,
    ).map((row) => ({
      id: Number(row.id),
      lead: String(row.lead),
      episode: String(row.episode),
      sent:
        row.state === "sent"
          ? { job: Number(row.job), narrator: String(row.narrator), key: (row.start_key as string | null) ?? null }
          : null,
      gone: row.gone === 1,
    }));
  }

  /** These turns went in one prompt to `narrator`, started under `key` or standing, each episode as that prompt showed it. */
  sendWaiting(turns: readonly { id: number; episode: string }[], narrator: string, key: string | null): void {
    if (turns.length === 0) return;
    this.transaction("write", () => {
      for (const turn of turns)
        this.run(
          "UPDATE timeline_waiting SET state = 'sent', episode = ?, job = ?, narrator = ?, start_key = ? WHERE id = ?",
          turn.episode,
          turns[0].id,
          narrator,
          key,
          turn.id,
        );
    });
  }

  /** These turns were told, or said not narrated: they wait no more. */
  dropWaiting(ids: readonly number[]): void {
    if (ids.length === 0) return;
    this.run("DELETE FROM timeline_waiting WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
  }

  /** These turns failed to be narrated: only their sources are kept, for the line that says the timeline is back. */
  failWaiting(ids: readonly number[]): void {
    if (ids.length === 0) return;
    this.run(
      `UPDATE timeline_waiting SET state = 'failed', episode = NULL, job = NULL, narrator = NULL, start_key = NULL
         WHERE id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(ids),
    );
  }

  /** The turns that failed to be narrated since the timeline was last back: how many, and the sources of the first, at most `most`. */
  unnarrated(most: number): { turns: number; sources: string[] } {
    const turns = this.row<{ n: number }>("SELECT count(*) AS n FROM timeline_waiting WHERE state = 'failed'")!.n;
    const sources = this.rows<{ sources: string }>(
      "SELECT sources FROM timeline_waiting WHERE state = 'failed' ORDER BY id LIMIT ?",
      most,
    ).flatMap((row) => JSON.parse(row.sources) as string[]);
    return { turns, sources: sources.slice(0, most) };
  }

  /** The timeline is back: the turns that failed are counted no more. */
  dropUnnarrated(): void {
    this.run("DELETE FROM timeline_waiting WHERE state = 'failed'");
  }

  /** A Lead was archived: its turns still waiting keep no course when they are told. */
  waitingGone(lead: string): void {
    this.run("UPDATE timeline_waiting SET gone = 1 WHERE lead = ?", lead);
  }

  /** Where the reader `name` stopped; 0 before its first read. */
  cursor(name: string): number {
    return this.row<{ last: number }>("SELECT last FROM cursors WHERE name = ?", name)?.last ?? 0;
  }

  /** Moves the reader `name` to `last`, forward only. */
  moveCursor(name: string, last: number): void {
    this.run(
      "INSERT INTO cursors (name, last) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last = max(last, excluded.last)",
      name,
      last,
    );
  }

  /** Moves the reader `name` back to `to`. */
  moveBack(name: string, to: number): void {
    this.run("UPDATE cursors SET last = ? WHERE name = ?", to, name);
  }

  /** Drops these readers. */
  dropCursors(names: readonly string[]): number {
    return this.run("DELETE FROM cursors WHERE name IN (SELECT value FROM json_each(?))", JSON.stringify(names))
      .changes;
  }

  /** Drops what is older than `before` and the paces lapsed by now, a bounded part a pass. */
  expire(before: Date): number {
    const cut = before.toISOString();
    const by = (table: string) =>
      this.deleteInSlices(
        `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE at < ? LIMIT ?)`,
        [cut],
        SLICE,
        PASS_SLICES,
      );
    const gone =
      by("timeline_lines") +
      by("timeline_wakes") +
      by("timeline_flags") +
      by("timeline_waiting") +
      this.deleteInSlices(
        `DELETE FROM timeline_unread WHERE (mail, seat, line_id) IN
           (SELECT mail, seat, line_id FROM timeline_unread INDEXED BY timeline_unread_by_at WHERE at < ? LIMIT ?)`,
        [cut],
        SLICE,
        PASS_SLICES,
      ) +
      this.run("DELETE FROM timeline_paces WHERE until <= ?", this.now().toISOString()).changes;
    if (gone > 0) this.reclaim(SLICE);
    return gone;
  }
}
