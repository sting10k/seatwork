import { mkdirSync } from "node:fs";
import { join } from "node:path";
import cards from "../../shared/cards.json";
import { SQL_DIR } from "../paths";
import { Sqlite } from "../sqlite";

/** The operations store in the room home: the room's log, its incidents, the traces of their causes, the changes made to its policy, and what each project spends with the holds on it and the skills seats load. */

/** Where an incident stands with the operator. */
export type IncidentState = "open" | "acknowledged" | "snoozed" | "resolved";

/** One kind of trouble the room met, `lastHour` of its `count` in the last hour; `toldAt` null until its operator is told. */
export interface Incident {
  id: number;
  district: string;
  lastAt: string;
  count: number;
  lastHour: number;
  line: string;
  state: IncidentState;
  note: string;
  back: boolean;
  toldAt: string | null;
}

/** What one project's seats spent in a UTC day: dollars and turns that ended. */
export interface Sums {
  usd: number;
  turns: number;
}

/** A project the breaker holds for a UTC day, why, and whether it was told. */
export interface HoldRow {
  project: string;
  day: string;
  since: string;
  reason: string;
  told: boolean;
}

/** One change to the policy as the store keeps it; `before`, `after` and `baseline` are JSON, before and after null when the key was absent. */
export interface Tune {
  id: number;
  at: string;
  seat: string;
  path: string;
  before: string | null;
  after: string | null;
  reason: string;
  evidence: string;
  baseline: string;
  trace: number | null;
  reverts: number | null;
}

/** A search for a cause, with what it learned in order and how many changes made for it were undone. */
export interface Trace {
  id: number;
  incident: number | null;
  hypothesis: string;
  closedAt: string | null;
  conclusion: string | null;
  notes: { at: string; kind: TraceNoteKind; text: string }[];
  undone: number;
}

/** What a note of a trace holds: evidence found, a hypothesis set aside, a hypothesis taken up. */
export type TraceNoteKind = "evidence" | "eliminated" | "hypothesis";

/** A Lead run's card as the room opens it: its Lead, the first seat of its rotation chain and its place in that chain, what opened it and whose run it is, its project, and the plugin version, seams (JSON) and timeline mode it ran on. */
export interface NewCard {
  lead: string;
  first: string;
  seq: number;
  openedBy: string;
  owner: string;
  project: string;
  plugin: string;
  seams: string;
  timeline: string;
}

/** A card as the room reads it back: its chain and place in it, its project, when it opened and how it closed, null while open, and when its Lead was archived, null while it stands. */
export interface CardHead {
  id: number;
  first: string;
  seq: number;
  project: string;
  openedAt: string;
  closedBy: string | null;
  archivedAt: string | null;
}

/** A seat as it joins a card: its role, spec, provider and the marks of its prompt and of the room's part of it. */
export interface CardSeat {
  seat: string;
  role: string;
  spec: string | null;
  provider: string;
  promptMark: string | null;
  roomMark: string | null;
}

/** A turn filed on a card: the card and the row it goes to. */
export interface CardTurn {
  card: number;
  seat: string;
}

const SLICE = 2000;
const NOTES_SHOWN = 12;
const SPEND_ROWS = 2000;
const CARD_SLICE = 100;
const DIGEST_ONLY = "digest|";
const DONE_FLOOR = "notify:floor";
const DONE_SEAT = "notify:seat:";
const INCIDENT = `i.id, i.district, i.last_at AS lastAt, i.count, i.line, i.state, i.note,
  i.back, i.told_at AS toldAt, (SELECT count(*) FROM log WHERE log.incident = i.id AND log.at >= ?) AS lastHour`;
const TUNE = "id, at, seat, path, before, after, reason, evidence, baseline, trace, reverts";
const TRACE = `t.id, t.incident, t.hypothesis, t.closed_at AS closedAt, t.conclusion,
  (SELECT count(*) FROM tunes u WHERE u.trace = t.id AND EXISTS (SELECT 1 FROM tunes r WHERE r.reverts = u.id)) AS undone`;

/** An incident row as the district reads it. */
const toIncident = (row: Record<string, unknown>): Incident => ({
  ...(row as unknown as Incident),
  back: row.back === 1,
});

/** The operations store; its deletes run in slices, each its own write, so none holds the write lock long. */
export class OperationsStore extends Sqlite {
  constructor(
    dir: string,
    busyTimeoutMs: number,
    private readonly now: () => Date = () => new Date(),
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    super(join(dir, "operations.db"), {
      busyTimeoutMs,
      scripts: join(SQL_DIR, "operations"),
      name: "the operations store",
      now,
      reclaims: true,
    });
  }

  private hourAgo(): string {
    return new Date(this.now().getTime() - 3_600_000).toISOString();
  }

  /** Keeps a log line, counted under its incident `key` when it has one, an incident that does not `wake` its operator under a key of its own that only the digest and readings show; a resolved incident seen again opens as back. */
  record(district: string, line: string, given: string | null, wakes = true): void {
    const at = this.now().toISOString();
    const key = given !== null && !wakes ? DIGEST_ONLY + given : given;
    this.transaction("write", () => {
      const incident = key
        ? this.row<{ id: number }>(
            `INSERT INTO incidents (key, district, first_at, last_at, count, line) VALUES (?, ?, ?, ?, 1, ?)
               ON CONFLICT (key) DO UPDATE SET last_at = excluded.last_at, count = count + 1, line = excluded.line,
                 back = CASE WHEN state = 'resolved' THEN 1 ELSE back END,
                 told_at = CASE WHEN state = 'resolved' THEN NULL ELSE told_at END,
                 state = CASE WHEN state = 'resolved' THEN 'open' ELSE state END
               RETURNING id`,
            key,
            district,
            at,
            at,
            line,
          )!.id
        : null;
      this.run("INSERT INTO log (at, district, line, incident) VALUES (?, ?, ?, ?)", at, district, line, incident);
    });
  }

  /** The newest log lines, newest first, of one district or all, since a time, holding some words. */
  lines(
    filters: { district?: string; since?: string; words?: string },
    limit: number,
  ): { at: string; district: string; line: string }[] {
    const words = filters.words ?? "";
    const where = filters.district ? "district = ? AND" : "";
    return this.rows<{ at: string; district: string; line: string }>(
      `SELECT at, district, line FROM log
         WHERE ${where} at >= ? AND (? = '' OR instr(lower(line), lower(?)) > 0) ORDER BY id DESC LIMIT ?`,
      ...(filters.district ? [filters.district] : []),
      filters.since ?? "",
      words,
      words,
      limit,
    ).map(({ at, district, line }) => ({ at, district, line }));
  }

  incident(id: number): Incident | null {
    const row = this.row<Record<string, unknown>>(
      `SELECT ${INCIDENT} FROM incidents i WHERE i.id = ?`,
      this.hourAgo(),
      id,
    );
    return row ? toIncident(row) : null;
  }

  /** Incidents seen since `since`, the most recent first. */
  incidents(since: string, limit: number): Incident[] {
    return this.rows<Record<string, unknown>>(
      `SELECT ${INCIDENT} FROM incidents i WHERE i.last_at >= ? ORDER BY i.last_at DESC LIMIT ?`,
      this.hourAgo(),
      since,
      limit,
    ).map(toIncident);
  }

  /** Incidents to tell now, of those that wake their operator: open ones untold or seen more since an older telling, snoozed ones whose time is up, acknowledged ones twice as frequent. */
  untold(retoldBefore: string, limit: number): Incident[] {
    const at = this.now().toISOString();
    const hourAgo = this.hourAgo();
    return this.rows<Record<string, unknown>>(
      `SELECT ${INCIDENT} FROM incidents i
         WHERE i.key NOT LIKE ? AND ((i.state = 'open' AND (i.told_at IS NULL OR (i.count > i.told_count AND i.told_at < ? AND i.last_at > i.told_at)))
           OR (i.state = 'snoozed' AND i.snoozed_until <= ? AND i.last_at > coalesce(i.told_at, ''))
           OR (i.state = 'acknowledged' AND coalesce(i.told_at, '') < ?
             AND (SELECT count(*) FROM log WHERE log.incident = i.id AND log.at >= ?) >= 2 * max(i.acked_rate, 1)))
         ORDER BY i.last_at DESC LIMIT ?`,
      hourAgo,
      `${DIGEST_ONLY}%`,
      retoldBefore,
      at,
      retoldBefore,
      hourAgo,
      limit,
    ).map(toIncident);
  }

  /** The operator was told of these incidents at their present counts; one snoozed or acknowledged that was told again is open. */
  told(ids: readonly number[]): void {
    this.run(
      `UPDATE incidents SET told_at = ?, told_count = count,
         state = CASE WHEN state IN ('snoozed', 'acknowledged') THEN 'open' ELSE state END
         WHERE id IN (SELECT value FROM json_each(?))`,
      this.now().toISOString(),
      JSON.stringify(ids),
    );
  }

  /** Sets where an incident stands: acknowledged at its present rate, snoozed until a time, resolved with its cause, or open. */
  setState(id: number, state: IncidentState, note: string, snoozedUntil: string | null = null): boolean {
    return (
      this.run(
        `UPDATE incidents SET state = ?, note = ?, snoozed_until = ?, back = 0,
           acked_rate = (SELECT count(*) FROM log WHERE log.incident = incidents.id AND log.at >= ?)
           WHERE id = ?`,
        state,
        note,
        snoozedUntil,
        this.hourAgo(),
        id,
      ).changes > 0
    );
  }

  /** Keeps a change to the policy; its id is what a revert names. */
  addTune(tune: Omit<Tune, "id" | "at">): Tune {
    const { lastInsertRowid } = this.run(
      `INSERT INTO tunes (at, seat, path, before, after, reason, evidence, baseline, trace, reverts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      this.now().toISOString(),
      tune.seat,
      tune.path,
      tune.before,
      tune.after,
      tune.reason,
      tune.evidence,
      tune.baseline,
      tune.trace,
      tune.reverts,
    );
    return this.tune(lastInsertRowid)!;
  }

  tune(id: number): Tune | null {
    return this.row<Tune>(`SELECT ${TUNE} FROM tunes WHERE id = ?`, id) ?? null;
  }

  /** The newest changes to the policy, newest first. */
  tunes(limit: number): Tune[] {
    return this.rows<Tune>(`SELECT ${TUNE} FROM tunes ORDER BY id DESC LIMIT ?`, limit);
  }

  /** How many incidents seen since `since` that wake their operator are still open: told, and settled by no ack, snooze or resolve. */
  unsettled(since: string): number {
    return (
      this.row<{ n: number }>(
        "SELECT count(*) AS n FROM incidents WHERE last_at >= ? AND state = 'open' AND key NOT LIKE ?",
        since,
        `${DIGEST_ONLY}%`,
      )?.n ?? 0
    );
  }

  /** When the district last did `name`; null before it ever did. */
  markOf(name: string): string | null {
    return this.row<{ at: string }>("SELECT at FROM marks WHERE name = ?", name)?.at ?? null;
  }

  /** Keeps when the district did `name`. */
  mark(name: string, at: string): void {
    this.run("INSERT INTO marks (name, at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET at = excluded.at", name, at);
  }

  /** Changes made since `since` that nothing undid yet, and that undo nothing: what the digest weighs against now. */
  standing(since: string): Tune[] {
    return this.rows<Tune>(
      `SELECT ${TUNE} FROM tunes t INDEXED BY tunes_by_at WHERE at >= ? AND reverts IS NULL
         AND NOT EXISTS (SELECT 1 FROM tunes r WHERE r.reverts = t.id) ORDER BY id`,
      since,
    );
  }

  /** The reverts of a key since `since`, newest first: what a change of it must answer. */
  revertsOf(path: string, since: string): Tune[] {
    return this.rows<Tune>(
      `SELECT ${TUNE} FROM tunes WHERE path = ? AND reverts IS NOT NULL AND at >= ? ORDER BY id DESC`,
      path,
      since,
    );
  }

  /** Opens a trace on an incident, or on none, with its first hypothesis. */
  openTrace(seat: string, incident: number | null, hypothesis: string): Trace {
    const { lastInsertRowid } = this.run(
      "INSERT INTO traces (incident, opened_at, seat, hypothesis) VALUES (?, ?, ?, ?)",
      incident,
      this.now().toISOString(),
      seat,
      hypothesis,
    );
    return this.trace(lastInsertRowid)!;
  }

  /** Adds what a trace learned; a hypothesis taken up becomes the trace's own. */
  addNote(trace: number, kind: TraceNoteKind, text: string): void {
    this.transaction("write", () => {
      this.run(
        "INSERT INTO trace_notes (trace, at, kind, text) VALUES (?, ?, ?, ?)",
        trace,
        this.now().toISOString(),
        kind,
        text,
      );
      if (kind === "hypothesis") this.run("UPDATE traces SET hypothesis = ? WHERE id = ?", text, trace);
    });
  }

  /** Ends a trace with what it found. */
  closeTrace(trace: number, conclusion: string): boolean {
    return (
      this.run(
        "UPDATE traces SET closed_at = ?, conclusion = ? WHERE id = ? AND closed_at IS NULL",
        this.now().toISOString(),
        conclusion,
        trace,
      ).changes > 0
    );
  }

  /** Closes, with `conclusion`, the open traces that no note and no change touched since `before`; how many were closed. */
  closeIdleTraces(before: Date, conclusion: string): number {
    const cut = before.toISOString();
    return this.deleteInSlices(
      `UPDATE traces SET closed_at = ?, conclusion = ? WHERE id IN (
         SELECT t.id FROM traces t WHERE t.closed_at IS NULL AND t.opened_at < ?
           AND coalesce((SELECT at FROM trace_notes WHERE trace = t.id ORDER BY id DESC LIMIT 1), '') < ?
           AND coalesce((SELECT at FROM tunes WHERE trace = t.id ORDER BY id DESC LIMIT 1), '') < ? LIMIT ?)`,
      [this.now().toISOString(), conclusion, cut, cut, cut],
    );
  }

  /** One trace with its newest notes, in order. */
  trace(id: number): Trace | null {
    const row = this.row<Omit<Trace, "notes">>(`SELECT ${TRACE} FROM traces t WHERE t.id = ?`, id);
    return row ? { ...row, notes: this.notesOf(id) } : null;
  }

  /** The traces still open, oldest first, each with its newest notes from one read of them all; the CROSS JOIN keeps the traces the outer loop, so each one's newest notes are found by the index. */
  openTraces(): Trace[] {
    const traces = this.rows<Omit<Trace, "notes">>(
      `SELECT ${TRACE} FROM traces t WHERE t.closed_at IS NULL ORDER BY t.opened_at`,
    );
    const notes = this.rows<Trace["notes"][number] & { trace: number }>(
      `SELECT n.trace, n.at, n.kind, n.text FROM traces t CROSS JOIN trace_notes n ON n.trace = t.id
         AND n.id >= coalesce((SELECT id FROM trace_notes WHERE trace = t.id ORDER BY id DESC LIMIT 1 OFFSET ?), 0)
         WHERE t.closed_at IS NULL ORDER BY n.trace, n.id`,
      NOTES_SHOWN - 1,
    );
    const byTrace = new Map<number, Trace["notes"]>();
    for (const { trace, at, kind, text } of notes) {
      const kept = byTrace.get(trace) ?? [];
      kept.push({ at, kind, text });
      byTrace.set(trace, kept);
    }
    return traces.map((row) => ({ ...row, notes: byTrace.get(row.id) ?? [] }));
  }

  private notesOf(trace: number): Trace["notes"] {
    return this.rows<Trace["notes"][number]>(
      `SELECT at, kind, text FROM (SELECT id, at, kind, text FROM trace_notes WHERE trace = ? ORDER BY id DESC LIMIT ?)
         ORDER BY id`,
      trace,
      NOTES_SHOWN,
    ).map(({ at, kind, text }) => ({ at, kind, text }));
  }

  /** A seat is new: its next reading counts whole. */
  baseline(seat: string): void {
    this.run("INSERT OR IGNORE INTO spend_seats (seat, total, at) VALUES (?, 0, ?)", seat, this.now().toISOString());
  }

  /** A seat is gone: its last total is not kept, but while a card it worked under is open, whose last turn it dates. */
  dropSeat(seat: string): void {
    this.run(
      `DELETE FROM spend_seats WHERE seat = ?1 AND NOT EXISTS (
         SELECT 1 FROM run_card_seats rcs INDEXED BY run_card_seats_by_seat JOIN run_cards rc ON rc.id = rcs.card
           WHERE rcs.seat = ?1 AND rc.closed_at IS NULL)`,
      seat,
    );
  }

  /** Counts a turn for a project's day and a `role`, costing the change in the seat's `total` since it was last read (nothing at a first reading; a fallen total is a seat resumed), and on the seat's run card once per turn; a turn with no total still dates the seat's last turn; returns the day's sums. */
  spend(
    project: string,
    day: string,
    seat: string,
    total: number | null,
    role?: string,
    outTokens?: number,
    card?: CardTurn,
  ): Sums {
    return this.transaction("write", () => {
      let added = 0;
      if (total !== null) {
        const last = this.row<{ total: number }>("SELECT total FROM spend_seats WHERE seat = ?", seat)?.total;
        added = last === undefined ? 0 : total >= last ? total - last : total;
        this.run(
          `INSERT INTO spend_seats (seat, total, at) VALUES (?, ?, ?)
             ON CONFLICT (seat) DO UPDATE SET total = excluded.total, at = excluded.at`,
          seat,
          total,
          this.now().toISOString(),
        );
      } else
        this.run(
          "INSERT INTO spend_seats (seat, total, at) VALUES (?, 0, ?) ON CONFLICT (seat) DO UPDATE SET at = excluded.at",
          seat,
          this.now().toISOString(),
        );
      if (role)
        this.run(
          `INSERT INTO spend_roles (project, day, role, usd, turns, out_tokens) VALUES (?, ?, ?, ?, 1, ?)
             ON CONFLICT (project, day, role) DO UPDATE SET usd = usd + excluded.usd, turns = turns + 1,
               out_tokens = out_tokens + excluded.out_tokens`,
          project,
          day,
          role,
          added,
          Math.max(0, Math.round(outTokens ?? 0)),
        );
      if (card)
        this.run(
          "UPDATE run_card_seats SET turns = turns + 1, usd = usd + ?, out_tokens = out_tokens + ? WHERE card = ? AND seat = ?",
          added,
          Math.max(0, Math.round(outTokens ?? 0)),
          card.card,
          card.seat,
        );
      return this.row<Sums>(
        `INSERT INTO spend (project, day, usd, turns) VALUES (?, ?, ?, 1)
           ON CONFLICT (project, day) DO UPDATE SET usd = usd + excluded.usd, turns = turns + 1
           RETURNING usd, turns`,
        project,
        day,
        added,
      )!;
    });
  }

  /** What each project spent on a UTC day. */
  spendOn(day: string): (Sums & { project: string })[] {
    return this.rows<Sums & { project: string }>("SELECT project, usd, turns FROM spend WHERE day = ?", day);
  }

  /** What each project spent on each UTC day from `since` on, the newest days first and `SPEND_ROWS` rows at most; `leftOut` counts the older rows past them. */
  spendFrom(since: string): { rows: (Sums & { project: string; day: string })[]; leftOut: number } {
    const rows = this.rows<Sums & { project: string; day: string }>(
      "SELECT project, day, usd, turns FROM spend WHERE day >= ? ORDER BY day DESC, project DESC LIMIT ?",
      since,
      SPEND_ROWS + 1,
    );
    if (rows.length <= SPEND_ROWS) return { rows, leftOut: 0 };
    const total = this.row<{ n: number }>("SELECT count(*) AS n FROM spend WHERE day >= ?", since)!.n;
    return { rows: rows.slice(0, SPEND_ROWS), leftOut: total - SPEND_ROWS };
  }

  /** What each role's seats spent in each project on one UTC day. */
  spendByRole(
    day: string,
    projects: readonly string[],
  ): (Sums & { project: string; role: string; outTokens: number })[] {
    if (projects.length === 0) return [];
    return this.rows<Sums & { project: string; role: string; outTokens: number }>(
      `SELECT project, role, usd, turns, out_tokens AS outTokens FROM spend_roles WHERE day = ? AND project IN (${projects.map(() => "?").join(", ")})`,
      day,
      ...projects,
    );
  }

  /** Whether any day of a project's spend is kept. */
  knowsProject(project: string): boolean {
    return this.row("SELECT 1 FROM spend WHERE project = ? LIMIT 1", project) !== undefined;
  }

  /** The projects held now, one row each. */
  holdRows(): HoldRow[] {
    return this.rows<Omit<HoldRow, "told"> & { told: number }>(
      "SELECT project, day, since, reason, told FROM holds",
    ).map(({ project, day, since, reason, told }) => ({ project, day, since, reason, told: told === 1 }));
  }

  /** Holds a project, not yet told. */
  addHold(hold: Omit<HoldRow, "told">): void {
    this.run(
      "INSERT OR REPLACE INTO holds (project, day, since, reason, told) VALUES (?, ?, ?, ?, 0)",
      hold.project,
      hold.day,
      hold.since,
      hold.reason,
    );
  }

  /** The hold of a project was told. */
  toldHold(project: string): void {
    this.run("UPDATE holds SET told = 1 WHERE project = ?", project);
  }

  /** A project is held no more. */
  dropHold(project: string): void {
    this.run("DELETE FROM holds WHERE project = ?", project);
  }

  /** Drops days of spend, holds and skill loads before the UTC day `before`, and totals of seats not read since `seatsBefore` but the `openSeats`, whose next turn is costed from theirs; how many rows went. */
  expireSpend(before: string, seatsBefore: string, openSeats: readonly string[]): number {
    return this.transaction(
      "write",
      () =>
        this.run("DELETE FROM spend WHERE day < ?", before).changes +
        this.run("DELETE FROM spend_roles WHERE day < ?", before).changes +
        this.run("DELETE FROM holds WHERE day < ?", before).changes +
        this.run(
          "DELETE FROM spend_seats INDEXED BY spend_seats_by_at WHERE at < ? AND seat NOT IN (SELECT value FROM json_each(?))",
          seatsBefore,
          JSON.stringify(openSeats),
        ).changes +
        this.run("DELETE FROM skill_loads WHERE day < ?", before).changes,
    );
  }

  /** Counts one load of each skill by a seat of `role` on the UTC day `day`. */
  skillsLoaded(day: string, role: string, skills: readonly string[]): void {
    if (skills.length === 0) return;
    this.transaction("write", () => {
      for (const skill of skills)
        this.run(
          `INSERT INTO skill_loads (day, role, skill, loads) VALUES (?, ?, ?, 1)
             ON CONFLICT (day, role, skill) DO UPDATE SET loads = loads + 1`,
          day,
          role,
          skill,
        );
    });
  }

  /** Each role's loads of each skill since the UTC day `since`. */
  skillLoads(since: string): { role: string; skill: string; loads: number }[] {
    return this.rows<{ role: string; skill: string; loads: number }>(
      "SELECT role, skill, SUM(loads) AS loads FROM skill_loads WHERE day >= ? GROUP BY role, skill ORDER BY role, skill",
      since,
    ).map(({ role, skill, loads }) => ({ role, skill, loads }));
  }

  /** The card a seat's run is open on, null for none. */
  openCardOf(lead: string): number | null {
    return (
      this.row<{ id: number }>(
        "SELECT id FROM run_cards WHERE lead = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1",
        lead,
      )?.id ?? null
    );
  }

  /** The newest card a seat led, open or closed; null for a seat that led none. */
  lastCardOf(lead: string): CardHead | null {
    return (
      this.row<CardHead>(
        `SELECT id, first, seq, project, opened_at AS openedAt, closed_by AS closedBy, archived_at AS archivedAt
           FROM run_cards WHERE lead = ? ORDER BY id DESC LIMIT 1`,
        lead,
      ) ?? null
    );
  }

  /** A card's chain, place, project, opening and how it closed. */
  cardHead(id: number): CardHead | null {
    return (
      this.row<CardHead>(
        `SELECT id, first, seq, project, opened_at AS openedAt, closed_by AS closedBy, archived_at AS archivedAt
           FROM run_cards WHERE id = ?`,
        id,
      ) ?? null
    );
  }

  /** Opens a card; its id. */
  openCard(card: NewCard): number {
    return this.run(
      `INSERT INTO run_cards (lead, first, seq, opened_by, owner, project, opened_at, plugin, seams, timeline)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      card.lead,
      card.first,
      card.seq,
      card.openedBy,
      card.owner,
      card.project,
      this.now().toISOString(),
      card.plugin,
      card.seams,
      card.timeline,
    ).lastInsertRowid;
  }

  /** A seat's open card goes to its successor, one rotation more; whether one went. */
  moveCard(from: string, to: string): boolean {
    return (
      this.run(
        "UPDATE run_cards SET lead = ?, rotations = rotations + 1 WHERE lead = ? AND closed_at IS NULL",
        to,
        from,
      ).changes > 0
    );
  }

  /** A seat's Lead run was archived: its newest card keeps when, and no event opens another of its chain. */
  archiveCards(lead: string): void {
    this.run(
      `UPDATE run_cards SET archived_at = ?
         WHERE id = (SELECT id FROM run_cards WHERE lead = ? ORDER BY id DESC LIMIT 1) AND archived_at IS NULL`,
      this.now().toISOString(),
      lead,
    );
  }

  /** Keeps what a card's DONE read, while it is open: its head, null for none, and of the ACCEPTs it covered, how many writers they took, the base the oldest was read from and whether a writer started outside the project root. */
  cardAt(id: number, done: { head: string | null; writers: number; base: string | null; worktree: boolean }): void {
    this.run(
      "UPDATE run_cards SET head = ?, writers = ?, base = ?, worktree = ? WHERE id = ? AND closed_at IS NULL",
      done.head,
      done.writers,
      done.base,
      done.worktree ? 1 : 0,
      id,
    );
  }

  /** Closes an open card, `by` how; one closed already stays as it was. */
  closeCard(id: number, by: string): void {
    this.run(
      "UPDATE run_cards SET closed_at = ?, closed_by = ? WHERE id = ? AND closed_at IS NULL",
      this.now().toISOString(),
      by,
      id,
    );
  }

  /** Whether a seat has a row of its own on a card. */
  onCard(card: number, seat: string): boolean {
    return this.row("SELECT 1 FROM run_card_seats WHERE card = ? AND seat = ?", card, seat) !== undefined;
  }

  /** The row a seat's counts go to on a card: its own, joined with its stamp when it is new, or once `most` seats are on the card the one they share as `other`. */
  cardSeat(card: number, stamp: CardSeat, most: number, other: string): string {
    return this.transaction("write", () => {
      if (this.row("SELECT 1 FROM run_card_seats WHERE card = ? AND seat = ?", card, stamp.seat)) return stamp.seat;
      const seats = this.row<{ n: number }>("SELECT count(*) AS n FROM run_card_seats WHERE card = ?", card)!.n;
      const [seat, role, provider] = seats < most ? [stamp.seat, stamp.role, stamp.provider] : [other, other, other];
      this.run(
        `INSERT OR IGNORE INTO run_card_seats (card, seat, role, spec, provider, prompt_mark, room_mark)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        card,
        seat,
        role,
        seats < most ? stamp.spec : null,
        provider,
        seats < most ? stamp.promptMark : null,
        seats < most ? stamp.roomMark : null,
      );
      return seat;
    });
  }

  /** The model and thinking a seat ran on, kept from the first turn that names them. */
  cardModel(card: number, seat: string, model: string | null, thinking: string | null): void {
    this.run(
      "UPDATE run_card_seats SET model = coalesce(model, ?), thinking = coalesce(thinking, ?) WHERE card = ? AND seat = ?",
      model,
      thinking,
      card,
      seat,
    );
  }

  /** Adds `n` to a card's count of `key` for a role; a new key once the card holds `most` is dropped. */
  addCount(card: number, role: string, key: string, n: number, most: number): void {
    this.transaction("write", () => {
      const added = this.run(
        "UPDATE run_card_counts SET n = n + ? WHERE card = ? AND role = ? AND key = ?",
        n,
        card,
        role,
        key,
      ).changes;
      if (added > 0) return;
      if (this.row<{ n: number }>("SELECT count(*) AS n FROM run_card_counts WHERE card = ?", card)!.n >= most) return;
      this.run("INSERT INTO run_card_counts (card, role, key, n) VALUES (?, ?, ?, ?)", card, role, key, n);
    });
  }

  /** A seat's round on a card ended in a verdict, one rejection more when it returned the work. */
  addRound(card: number, seat: string, rejected: boolean): void {
    this.run(
      "UPDATE run_card_seats SET rounds = rounds + 1, rejects = rejects + ? WHERE card = ? AND seat = ?",
      rejected ? 1 : 0,
      card,
      seat,
    );
  }

  /** The newest card's id, 0 for none: a card opened later has a greater one. */
  lastCard(): number {
    return this.row<{ id: number | null }>("SELECT max(id) AS id FROM run_cards")!.id ?? 0;
  }

  /** Across the cards led by any of `seats`, how many are still open, and the one closed last (by its close, then its id); null where none closed. */
  leadCardsSummary(seats: readonly string[]): {
    openCount: number;
    latestClosed: { id: number; closedAt: string; closedBy: string } | null;
  } {
    const json = JSON.stringify(seats);
    const openCount = this.row<{ n: number }>(
      "SELECT count(*) AS n FROM run_cards WHERE lead IN (SELECT value FROM json_each(?)) AND closed_at IS NULL",
      json,
    )!.n;
    const latestClosed =
      this.row<{ id: number; closedAt: string; closedBy: string }>(
        `SELECT id, closed_at AS closedAt, closed_by AS closedBy FROM run_cards
           WHERE lead IN (SELECT value FROM json_each(?)) AND closed_at IS NOT NULL
           ORDER BY closed_at DESC, id DESC LIMIT 1`,
        json,
      ) ?? null;
    return { openCount, latestClosed };
  }

  /** Keeps, once, the close of the card closed last before the person was first notified of a run done: a card closed by then is not news. */
  keepDoneFloor(): void {
    if (this.markOf(DONE_FLOOR) !== null) return;
    const last = this.row<{ at: string | null }>(
      "SELECT max(closed_at) AS at FROM run_cards WHERE closed_at IS NOT NULL",
    )!.at;
    this.mark(DONE_FLOOR, last ?? "");
  }

  /** The close of the last card the person was notified done under `seat`, else the floor: a card closed at or before it is not news. */
  doneWatermark(seat: string): string {
    return this.markOf(`${DONE_SEAT}${seat}`) ?? this.markOf(DONE_FLOOR) ?? "";
  }

  /** The person was notified of the run under `seat` done, by the close of its card closed last. */
  markDoneNotified(seat: string, closedAt: string): void {
    this.mark(`${DONE_SEAT}${seat}`, closedAt);
  }

  /** The person wrote to a seat of `project` at `at`: each card of it closed done within `hours` before, and not marked yet, keeps it as their return; how many. */
  personAfter(project: string, at: string, hours: number): number {
    return this.run(
      `UPDATE run_cards SET person_after_at = ?1
         WHERE project = ?2 AND closed_by = '${cards.words.closedBy.done}' AND closed_at >= ?3 AND closed_at < ?1
           AND person_after_at IS NULL`,
      at,
      project,
      new Date(Date.parse(at) - hours * 3_600_000).toISOString(),
    ).changes;
  }

  /** The seats of a card whose role is one of `roles`. */
  cardSeats(card: number, roles: readonly string[]): string[] {
    return this.rows<{ seat: string }>(
      "SELECT seat FROM run_card_seats WHERE card = ? AND role IN (SELECT value FROM json_each(?))",
      card,
      JSON.stringify(roles),
    ).map((row) => row.seat);
  }

  /** The open cards opened before `before`, oldest first, `most` at most, but those of the `activeLeads` and those a seat of which ended a turn since `before`. */
  openCardsBefore(before: string, most: number, activeLeads: readonly string[]): number[] {
    return this.rows<{ id: number }>(
      `SELECT id FROM run_cards INDEXED BY run_cards_by_opened
         WHERE opened_at < ?1 AND closed_at IS NULL AND lead NOT IN (SELECT value FROM json_each(?2))
           AND NOT EXISTS (SELECT 1 FROM run_card_seats rcs JOIN spend_seats ss ON ss.seat = rcs.seat
             WHERE rcs.card = run_cards.id AND ss.at >= ?1)
         ORDER BY opened_at LIMIT ?3`,
      before,
      JSON.stringify(activeLeads),
      most,
    ).map((row) => row.id);
  }

  /** Drops, in slices, the cards closed before `before` with all they hold, and past `most` the oldest, and the marks of runs notified done by a card closed before `before`; how many rows went. */
  expireCards(before: string, most: number): number {
    // a run's mark goes with its card: one that outlived it would let the card's close be news again
    let gone = this.run(`DELETE FROM marks WHERE name LIKE '${DONE_SEAT}%' AND at < ?`, before).changes;
    gone += this.deleteInSlices(
      "DELETE FROM run_cards WHERE id IN (SELECT id FROM run_cards WHERE closed_at < ? LIMIT ?)",
      [before],
      CARD_SLICE,
    );
    const newest = this.row<{ id: number | null }>("SELECT max(id) AS id FROM run_cards")!.id ?? 0;
    gone += this.deleteInSlices(
      "DELETE FROM run_cards WHERE id IN (SELECT id FROM run_cards WHERE id <= ? LIMIT ?)",
      [newest - most],
      CARD_SLICE,
    );
    return gone;
  }

  /** Drops, in slices, log lines older than `log` or past the store's size `most` (ids only grow, so the size is cut by id), incidents not seen since `incidents` and traces closed before `traces`; the record of changes stays. */
  expire(before: { log: Date; most: number; incidents: Date; traces: Date }): number {
    let gone = this.deleteInSlices("DELETE FROM log WHERE id IN (SELECT id FROM log WHERE at < ? LIMIT ?)", [
      before.log.toISOString(),
    ]);
    const newest = this.row<{ id: number | null }>("SELECT max(id) AS id FROM log")!.id ?? 0;
    gone += this.deleteInSlices("DELETE FROM log WHERE id IN (SELECT id FROM log WHERE id <= ? LIMIT ?)", [
      newest - before.most,
    ]);
    gone += this.dropIncidents(before.incidents.toISOString());
    gone += this.deleteInSlices("DELETE FROM traces WHERE id IN (SELECT id FROM traces WHERE closed_at < ? LIMIT ?)", [
      before.traces.toISOString(),
    ]);
    this.reclaim(SLICE);
    return gone;
  }

  /** Drops the incidents not seen since `cut`, a slice at a time, and unties the log lines that named them, which stay: an incident that later takes a freed id is not tied to them. */
  private dropIncidents(cut: string): number {
    const slice = "SELECT id FROM incidents WHERE last_at < ? LIMIT ?";
    let gone = 0;
    for (;;) {
      const done = this.transaction("write", () => {
        this.run(`UPDATE log SET incident = NULL WHERE incident IN (${slice})`, cut, SLICE);
        return this.run(`DELETE FROM incidents WHERE id IN (${slice})`, cut, SLICE).changes;
      });
      gone += done;
      if (done < SLICE) return gone;
    }
  }
}
