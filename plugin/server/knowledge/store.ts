import { join } from "node:path";
import { SQL_DIR } from "../paths";
import { keptOutOfGit, Sqlite, type Param } from "../sqlite";
import { addressOf, type Entry, type EntryKind, type SourceKind } from "./record";

/** One store of the Knowledge district: the record of a project, or the record and the decisions of the room's own seats. */

/** One turn of a seat or one mail, as the record keeps it; `endedAt` when a turn ended, null for a mail. */
export interface Source {
  kind: SourceKind;
  ref: string;
  agent: string;
  role: string;
  task: string;
  startedAt: string;
  endedAt: string | null;
  outcome: string;
  audience: readonly string[];
}

/** An entry found by a search or read by its address, with the source it belongs to. */
export interface Found {
  id: number;
  kind: EntryKind;
  ordinal: number;
  text: string;
  exitCode: number | null;
  source: Pick<Source, "kind" | "ref" | "agent" | "role" | "task" | "startedAt" | "outcome" | "audience">;
}

/** What narrows a search; `seen` is the seats whose sources the reader may read, null for all of them; `roles`, the roles of the seats whose sources it reads. */
export interface Filters {
  seen?: readonly string[] | null;
  task?: string;
  agent?: string;
  roles?: readonly string[];
  kinds?: readonly EntryKind[];
  since?: string;
}

/** A decision's state: an active one ends superseded or withdrawn, the call that withdrew it kept as applied; dropped and expired ones ended before a decision took effect at its call. */
type DecisionState = "active" | "applied" | "dropped" | "superseded" | "expired" | "withdrawn";

/** A decision of a scope and topic, with its version; `createdAt` is when it was recorded. */
export interface Decision {
  id: number;
  action: "decide" | "withdraw";
  scopeKey: string;
  topic: string;
  statement: string;
  version: number;
  state: DecisionState;
  recordedBy: string;
  supersedes: number | null;
  supersededBy: number | null;
  reason: string;
  createdAt: string;
  closedAt: string | null;
}

/** A decision as a seat records it, before the store gives it a version and a time. */
type NewDecision = Pick<Decision, "scopeKey" | "topic" | "statement" | "recordedBy">;

/** A decision's columns under a table alias, named as `Decision` names them. */
const decisionColumns = (alias: string) =>
  [
    "id",
    "action",
    "scope_key AS scopeKey",
    "topic",
    "statement",
    "version",
    "state",
    "recorded_by AS recordedBy",
    "supersedes",
    "superseded_by AS supersededBy",
    "reason",
    "created_at AS createdAt",
    "closed_at AS closedAt",
  ]
    .map((column) => `${alias}.${column}`)
    .join(", ");
const DECISION = decisionColumns("decisions");

/** One search as the measures keep it. */
interface SearchLog {
  seat: string;
  task: string;
  phrases: readonly string[];
  matched: readonly string[];
  hits: readonly string[];
  shown: number;
}

const SLICE = 2000;
const PASS_SLICES = 20;
const MERGE_PAGES = 500;
const RECLAIM_PAGES = 4000;
const SCANNED = 20_000;
const SEEN = `(? IS NULL OR EXISTS (SELECT 1 FROM json_each(?) j WHERE instr(',' || s.audience || ',', ',' || j.value || ',') > 0))`;
const BRIEFED = "('owner', 'prompt', 'mail')";
const FOUND = `e.id, e.kind, e.ordinal, e.text, e.exit_code AS exitCode,
  s.kind AS skind, s.ref, s.agent, s.role, s.task, s.started_at AS startedAt, s.outcome, s.audience`;

/** The two parameters of a reader's filter: whether it sees all, and the seats it sees. */
const seenParams = (seen: readonly string[] | null | undefined): [string | null, string | null] =>
  seen ? ["", JSON.stringify(seen)] : [null, null];

/** A joined row as an entry and its source. */
function toFound(row: Record<string, unknown>): Found {
  return {
    id: Number(row.id),
    kind: row.kind as EntryKind,
    ordinal: Number(row.ordinal),
    text: String(row.text),
    exitCode: row.exitCode === null ? null : Number(row.exitCode),
    source: {
      kind: row.skind as SourceKind,
      ref: String(row.ref),
      agent: String(row.agent),
      role: String(row.role),
      task: String(row.task),
      startedAt: String(row.startedAt),
      outcome: String(row.outcome),
      audience: String(row.audience).split(","),
    },
  };
}

/** The store of a project or of the room: record, decisions and the measures. */
export class KnowledgeStore extends Sqlite {
  constructor(
    dir: string,
    busyTimeoutMs: number,
    private readonly now: () => Date = () => new Date(),
  ) {
    super(join(keptOutOfGit(dir), "knowledge.db"), {
      busyTimeoutMs,
      scripts: join(SQL_DIR, "knowledge"),
      name: "the knowledge store",
      now,
      reclaims: true,
    });
  }

  /** Keeps one source and its entries once; false when the source was kept before, so nothing is written twice. */
  add(source: Source, entries: readonly Entry[]): boolean {
    return this.transaction("write", () => this.insert(source, entries));
  }

  /** Writes a source and its entries unless the source is kept already. */
  private insert(source: Source, entries: readonly Entry[]): boolean {
    const added = this.run(
      `INSERT INTO sources (kind, ref, agent, role, task, started_at, ended_at, outcome, audience)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (kind, ref) DO NOTHING`,
      source.kind,
      source.ref,
      source.agent,
      source.role,
      source.task,
      source.startedAt,
      source.endedAt,
      source.outcome,
      source.audience.join(","),
    );
    if (added.changes === 0) return false;
    for (const entry of entries)
      this.run(
        "INSERT INTO entries (source_id, ordinal, kind, text, exit_code) VALUES (?, ?, ?, ?, ?)",
        added.lastInsertRowid,
        entry.ordinal,
        entry.kind,
        entry.text,
        entry.exitCode,
      );
    return true;
  }

  /** Keeps several sources read from another store and moves that reader's place, all in one write. */
  addRead(name: string, last: number, read: readonly { source: Source; entries: readonly Entry[] }[]): number {
    return this.transaction("write", () => {
      let added = 0;
      for (const { source, entries } of read) if (this.insert(source, entries)) added += 1;
      this.run(
        "INSERT INTO cursors (name, last) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last = max(last, excluded.last)",
        name,
        last,
      );
      return added;
    });
  }

  /** Where the reader `name` stopped; 0 before its first read. */
  cursor(name: string): number {
    return this.row<{ last: number }>("SELECT last FROM cursors WHERE name = ?", name)?.last ?? 0;
  }

  /** Entries matching a full-text query, best first by BM25, within the filters; a query with too many matches ranks only the newest. */
  search(
    match: string,
    filters: Filters,
    limit: number,
  ): { hits: (Found & { snippet: string; rank: number })[]; capped: boolean } {
    // ranking scores every match, so the matches ranked are capped at the newest
    const newest = this.row<{ floor: number | null; n: number }>(
      "SELECT min(rowid) AS floor, count(*) AS n FROM (SELECT rowid FROM entries_fts WHERE entries_fts MATCH ? ORDER BY rowid DESC LIMIT ?)",
      match,
      SCANNED,
    )!;
    const capped = newest.n === SCANNED;
    const kinds = filters.kinds?.length ? filters.kinds.join(",") : "";
    const roles = filters.roles?.length ? filters.roles.join(",") : "";
    const ranked = this.rows<{ id: number; rank: number }>(
      // a score rounded: words asked in another order add the same scores with other float noise
      `SELECT e.id AS id, round(bm25(entries_fts), 6) AS rank
         FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid JOIN sources s ON s.id = e.source_id
         WHERE entries_fts MATCH ? AND entries_fts.rowid >= ?
           AND (? = '' OR s.task = ?) AND (? = '' OR s.agent = ?) AND (? = '' OR instr(',' || ? || ',', ',' || s.role || ','))
           AND (? = '' OR instr(',' || ? || ',', ',' || e.kind || ','))
           AND s.started_at >= ? AND ${SEEN}
         ORDER BY rank, e.id LIMIT ?`,
      match,
      capped ? newest.floor : 0,
      filters.task ?? "",
      filters.task ?? "",
      filters.agent ?? "",
      filters.agent ?? "",
      roles,
      roles,
      kinds,
      kinds,
      filters.since ?? "",
      ...seenParams(filters.seen),
      limit,
    );
    if (ranked.length === 0) return { hits: [], capped };
    const ids = JSON.stringify(ranked.map((one) => one.id));
    // what is shown is read for the hits alone, never for every match
    const found = new Map(
      this.rows<Record<string, unknown>>(
        `SELECT ${FOUND} FROM entries e JOIN sources s ON s.id = e.source_id WHERE e.id IN (SELECT value FROM json_each(?))`,
        ids,
      ).map((row) => [Number(row.id), toFound(row)]),
    );
    const snippets = new Map(
      this.rows<{ id: number; snippet: string }>(
        "SELECT rowid AS id, snippet(entries_fts, 0, '[', ']', '…', 24) AS snippet FROM entries_fts WHERE entries_fts MATCH ? AND rowid IN (SELECT value FROM json_each(?))",
        match,
        ids,
      ).map((row) => [Number(row.id), String(row.snippet)]),
    );
    return {
      hits: ranked.flatMap(({ id, rank }) => {
        const one = found.get(Number(id));
        return one ? [{ ...one, snippet: snippets.get(one.id) ?? one.text.slice(0, 200), rank: Number(rank) }] : [];
      }),
      capped,
    };
  }

  /** The entries of one source from `from` to `to` in its order that the reader may see; empty when none are kept. */
  slice(kind: SourceKind, ref: string, from: number, to: number, seen: readonly string[] | null = null): Found[] {
    return this.rows<Record<string, unknown>>(
      `SELECT ${FOUND} FROM sources s CROSS JOIN entries e ON e.source_id = s.id
         WHERE s.kind = ? AND s.ref = ? AND e.ordinal BETWEEN ? AND ? AND ${SEEN} ORDER BY e.ordinal`,
      kind,
      ref,
      from,
      to,
      ...seenParams(seen),
    ).map(toFound);
  }

  /** The id of the oldest mail kept here; null when none is. */
  oldestMail(): number | null {
    return (
      this.row<{ id: number | null }>("SELECT min(CAST(ref AS INTEGER)) AS id FROM sources WHERE kind = 'mail'")?.id ??
      null
    );
  }

  /** The address of the brief a seat started on, when its first turn kept here holds one. */
  briefOf(agent: string): string | null {
    const row = this.row<{ ref: string; ordinal: number }>(
      `SELECT s.ref AS ref, e.ordinal AS ordinal FROM sources s JOIN entries e ON e.source_id = s.id
         WHERE s.id = (SELECT id FROM sources WHERE agent = ? AND kind = 'turn' ORDER BY started_at LIMIT 1)
           AND e.kind = 'prompt'
         ORDER BY e.ordinal LIMIT 1`,
      agent,
    );
    return row ? addressOf("turn", row.ref, row.ordinal) : null;
  }

  /** Whether a seat has a turn kept here: a seat opened by another seat with none yet is on its brief. */
  hasTurnOf(agent: string): boolean {
    return !!this.row("SELECT 1 AS kept FROM sources WHERE agent = ? AND kind = 'turn' LIMIT 1", agent);
  }

  /** When the kept turn of a seat that holds `at` began and ended; null where no kept turn holds it, as when the room lost the start of the turn that did. */
  turnHolding(agent: string, at: string): { start: string; end: string } | null {
    const turn = this.row<{ start: string; end: string | null }>(
      `SELECT started_at AS start, ended_at AS end FROM sources INDEXED BY sources_by_agent
         WHERE agent = ? AND started_at <= ? AND kind = 'turn' ORDER BY started_at DESC LIMIT 1`,
      agent,
      at,
    );
    return turn?.end && turn.end >= at ? { start: turn.start, end: turn.end } : null;
  }

  /** A task's entries the reader may see, at most `limit`: a person's words, briefs and mail first, then the newest of the rest. */
  ofTask(task: string, limit: number, seen: readonly string[] | null = null): Found[] {
    // on a long task the newest entries alone would leave out the brief and the words it started on
    const read = (kinds: "IN" | "NOT IN", most: number) =>
      this.rows<Record<string, unknown>>(
        `SELECT ${FOUND} FROM sources s CROSS JOIN entries e ON e.source_id = s.id
           WHERE s.task = ? AND e.kind ${kinds} ${BRIEFED} AND ${SEEN} ORDER BY s.started_at DESC, s.id DESC, e.ordinal LIMIT ?`,
        task,
        ...seenParams(seen),
        most,
      ).map(toFound);
    const first = read("IN", limit);
    return first.length < limit ? [...first, ...read("NOT IN", limit - first.length)] : first;
  }

  /** Decision rows as plain objects. */
  private decisions(sql: string, ...params: Param[]): Decision[] {
    return this.rows<Decision>(sql, ...params).map((row) => ({ ...row }));
  }

  decision(id: number): Decision | null {
    return this.decisions(`SELECT ${DECISION} FROM decisions WHERE id = ?`, id)[0] ?? null;
  }

  /** The decision in force on a topic of a scope. */
  inForce(scopeKey: string, topic: string): Decision | null {
    return (
      this.decisions(
        `SELECT ${DECISION} FROM decisions WHERE scope_key = ? AND topic = ? AND state = 'active'`,
        scopeKey,
        topic,
      )[0] ?? null
    );
  }

  /** The decisions in force in any of these scopes, newest first, at most `limit`. */
  activeIn(scopeKeys: readonly string[], limit: number): Decision[] {
    return this.decisions(
      `SELECT ${DECISION} FROM decisions WHERE state = 'active' AND scope_key IN (SELECT value FROM json_each(?))
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      JSON.stringify(scopeKeys),
      limit,
    );
  }

  /** The decisions of these scopes that were in force and ended, newest first. */
  endedIn(scopeKeys: readonly string[], limit: number): Decision[] {
    return this.decisions(
      `SELECT ${DECISION} FROM decisions
         WHERE state IN ('superseded', 'expired', 'withdrawn') AND scope_key IN (SELECT value FROM json_each(?))
         ORDER BY closed_at DESC, id DESC LIMIT ?`,
      JSON.stringify(scopeKeys),
      limit,
    );
  }

  /** How many decisions of these scopes were in force and ended. */
  countEnded(scopeKeys: readonly string[]): number {
    return this.row<{ n: number }>(
      `SELECT count(*) AS n FROM decisions
         WHERE state IN ('superseded', 'expired', 'withdrawn') AND scope_key IN (SELECT value FROM json_each(?))`,
      JSON.stringify(scopeKeys),
    )!.n;
  }

  countActive(scopeKey: string): number {
    return this.row<{ n: number }>(
      "SELECT count(*) AS n FROM decisions WHERE state = 'active' AND scope_key = ?",
      scopeKey,
    )!.n;
  }

  /** Makes a decision the one in force on its topic in one write, the one it replaces, if any, superseded. */
  decide(decision: NewDecision): { decision: Decision; replaced: Decision | null } {
    const at = this.now().toISOString();
    return this.transaction("write", () => {
      const current = this.inForce(decision.scopeKey, decision.topic);
      if (current) this.run("UPDATE decisions SET state = 'superseded', closed_at = ? WHERE id = ?", at, current.id);
      const { lastInsertRowid } = this.run(
        `INSERT INTO decisions (action, scope_key, topic, statement, version, state, recorded_by, supersedes, reason,
           created_at) VALUES ('decide', ?, ?, ?, ?, 'active', ?, ?, '', ?)`,
        decision.scopeKey,
        decision.topic,
        decision.statement,
        (current?.version ?? 0) + 1,
        decision.recordedBy,
        current?.id ?? null,
        at,
      );
      if (current) this.run("UPDATE decisions SET superseded_by = ? WHERE id = ?", lastInsertRowid, current.id);
      return { decision: this.decision(lastInsertRowid)!, replaced: current && this.decision(current.id) };
    });
  }

  /** Ends the decision in force on a topic in one write, keeping the call that ended it; null when none is in force. */
  withdraw(scopeKey: string, topic: string, recordedBy: string, reason: string): Decision | null {
    const at = this.now().toISOString();
    return this.transaction("write", () => {
      const current = this.inForce(scopeKey, topic);
      if (!current) return null;
      const { lastInsertRowid } = this.run(
        `INSERT INTO decisions (action, scope_key, topic, statement, version, state, recorded_by, reason, created_at,
           closed_at) VALUES ('withdraw', ?, ?, ?, ?, 'applied', ?, ?, ?, ?)`,
        scopeKey,
        topic,
        reason,
        current.version,
        recordedBy,
        reason,
        at,
        at,
      );
      this.run(
        "UPDATE decisions SET state = 'withdrawn', superseded_by = ?, closed_at = ? WHERE id = ?",
        lastInsertRowid,
        at,
        current.id,
      );
      return this.decision(current.id);
    });
  }

  /** Counts one more of `name` today. */
  tally(name: string): void {
    this.run(
      "INSERT INTO tallies (day, name, n) VALUES (?, ?, 1) ON CONFLICT (day, name) DO UPDATE SET n = n + 1",
      this.now().toISOString().slice(0, 10),
      name,
    );
  }

  /** The day counts since `since`, summed by name. */
  tallies(since: string): Record<string, number> {
    return Object.fromEntries(
      this.rows<{ name: string; n: number }>(
        "SELECT name, sum(n) AS n FROM tallies WHERE day >= ? GROUP BY name ORDER BY name",
        since.slice(0, 10),
      ).map((row) => [row.name, row.n]),
    );
  }

  /** Keeps one search; its id follows what the seat opens next. */
  logSearch(search: SearchLog): number {
    return this.run(
      "INSERT INTO searches (at, seat, task, phrases, matched, hits, shown) VALUES (?, ?, ?, ?, ?, ?, ?)",
      this.now().toISOString(),
      search.seat,
      search.task,
      JSON.stringify(search.phrases),
      JSON.stringify(search.matched),
      JSON.stringify(search.hits),
      search.shown,
    ).lastInsertRowid;
  }

  /** An address a seat read after a search, with its place among the hits; the first reading counts. */
  opened(searchId: number, address: string, rank: number | null, how: "view" | "expand"): void {
    this.run(
      `INSERT INTO search_opens (search_id, address, rank, how, at) SELECT ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM searches WHERE id = ?) ON CONFLICT DO NOTHING`,
      searchId,
      address,
      rank,
      how,
      this.now().toISOString(),
      searchId,
    );
  }

  /** Drops decisions closed before `before`. */
  expireDecisions(before: Date): number {
    return this.deleteInSlices(
      "DELETE FROM decisions WHERE id IN (SELECT id FROM decisions WHERE closed_at < ? LIMIT ?)",
      [before.toISOString()],
      SLICE,
      PASS_SLICES,
    );
  }

  /** Drops searches, what was opened after them going too, and day counts from before `before`. */
  expireMeasures(before: Date): number {
    const cut = before.toISOString();
    this.run("DELETE FROM tallies WHERE day < ?", cut.slice(0, 10));
    return this.deleteInSlices(
      "DELETE FROM searches WHERE id IN (SELECT id FROM searches WHERE at < ? LIMIT ?)",
      [cut],
      SLICE,
      PASS_SLICES,
    );
  }

  /** Drops entries before `before`, then the oldest past `maxEntries`, then the sources left empty, each step sparing the first turn of each of `openSeats`, which holds its brief; each step is bounded, the rest waits for the next pass. */
  expire(before: Date, maxEntries: number, openSeats: readonly string[]): number {
    const cut = before.toISOString();
    const kept = JSON.stringify(
      openSeats.flatMap(
        (agent) =>
          this.row<{ id: number }>(
            "SELECT id FROM sources INDEXED BY sources_by_agent WHERE agent = ? AND kind = 'turn' ORDER BY started_at LIMIT 1",
            agent,
          )?.id ?? [],
      ),
    );
    let gone = this.deleteInSlices(
      `DELETE FROM entries WHERE id IN (
         SELECT e.id FROM sources s CROSS JOIN entries e ON e.source_id = s.id
           WHERE s.started_at < ? AND s.id NOT IN (SELECT value FROM json_each(?)) LIMIT ?)`,
      [cut, kept],
      SLICE,
      PASS_SLICES,
    );
    const over = this.row<{ n: number }>("SELECT count(*) AS n FROM entries")!.n - maxEntries;
    if (over > 0) gone += this.dropOldest(over, kept);
    this.deleteInSlices(
      `DELETE FROM sources WHERE id IN (
         SELECT s.id FROM sources s WHERE s.started_at < ? AND s.id NOT IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.source_id = s.id) LIMIT ?)`,
      [cut, kept],
      SLICE,
      PASS_SLICES,
    );
    // deleted rows leave marks in the full-text index until its segments merge: a bounded merge
    if (gone > 0) this.run("INSERT INTO entries_fts (entries_fts, rank) VALUES ('merge', ?)", MERGE_PAGES);
    // freed pages go back a bounded run at a time, every pass, until none are left
    this.reclaim(RECLAIM_PAGES);
    return gone;
  }

  /** Gives freed pages back, a bounded run, for a pass that expires no entries. */
  freePages(): void {
    this.reclaim(RECLAIM_PAGES);
  }

  /** Deletes up to `count` entries, those of the oldest sources first but the `kept` sources (a JSON list of ids), a slice at a time. */
  private dropOldest(count: number, kept: string): number {
    let gone = 0;
    for (let slice = 0; slice < PASS_SLICES && gone < count; slice += 1) {
      const done = this.transaction(
        "write",
        () =>
          this.run(
            `DELETE FROM entries WHERE id IN (SELECT e.id FROM sources s CROSS JOIN entries e ON e.source_id = s.id
               WHERE s.id NOT IN (SELECT value FROM json_each(?)) ORDER BY s.started_at, s.id, e.ordinal LIMIT ?)`,
            kept,
            Math.min(SLICE, count - gone),
          ).changes,
      );
      if (done === 0) break;
      gone += done;
    }
    return gone;
  }
}
