import { join } from "node:path";
import { SQL_DIR } from "../paths";
import { keptOutOfGit, Sqlite, type Param } from "../sqlite";

/** The room's decisions store, at the room home: the decisions of the room and of every project, and their day counts. */

/** A decision's state: an active one ends superseded or withdrawn, the call that withdrew it kept as applied; dropped and expired ones ended before a decision took effect at its call. */
type DecisionState = "active" | "applied" | "dropped" | "superseded" | "expired" | "withdrawn";

/** A decision of a scope and topic, with its version; `createdAt` is when it was recorded; `whose` the word that says whose it is, as shared/knowledge.json writes it; `detailSize` its detail's size as a prompt lays it, 0 for none, and `detail` its text, read only where it is laid or shown; `said` the addresses of the person's messages its words come from, none where it names none; `wordsVersion` and `wordsSince`, the version and time its words came with: its own, but where it changed `said` alone. */
export interface Decision {
  id: number;
  action: "decide" | "withdraw";
  scopeKey: string;
  topic: string;
  statement: string;
  whose: string;
  detailSize: number;
  detail?: string;
  said: readonly string[];
  version: number;
  wordsVersion: number;
  wordsSince: string;
  state: DecisionState;
  recordedBy: string;
  supersedes: number | null;
  supersededBy: number | null;
  reason: string;
  createdAt: string;
  closedAt: string | null;
}

/** A decision that ended: who withdrew it and why, null where a new version took its place. */
export type EndedDecision = Decision & { withdrawnBy: string | null; withdrawnFor: string | null };

/** A decision as a seat records it, before the store gives it a version and a time: its detail "" for none; `words` the version in force whose words it keeps, null where its words are its own. */
type NewDecision = Pick<
  Decision,
  "scopeKey" | "topic" | "statement" | "whose" | "recordedBy" | "detailSize" | "said"
> & {
  detail: string;
  words: Pick<Decision, "wordsVersion" | "wordsSince"> | null;
};

/** A row as a plain object, its list of addresses read. */
const asRead = <T extends Decision>(row: T): T => ({ ...row, said: JSON.parse(String(row.said)) as string[] });

/** A decision's columns under a table alias, named as `Decision` names them. */
const decisionColumns = (alias: string) =>
  [
    "id",
    "action",
    "scope_key AS scopeKey",
    "topic",
    "statement",
    "whose",
    "detail_size AS detailSize",
    "said",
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
    .concat(
      `coalesce(${alias}.words_version, ${alias}.version) AS wordsVersion`,
      `coalesce(${alias}.words_since, ${alias}.created_at) AS wordsSince`,
    )
    .join(", ");
const DECISION = decisionColumns("decisions");
const WHOLE = `${DECISION}, decisions.detail`;

const SLICE = 2000;
const PASS_SLICES = 20;
const RECLAIM_PAGES = 4000;

/** The decisions of the room and its projects, each in force from the call that records it until superseded or withdrawn. */
export class DecisionStore extends Sqlite {
  constructor(
    dir: string,
    busyTimeoutMs: number,
    private readonly now: () => Date = () => new Date(),
  ) {
    super(join(keptOutOfGit(dir), "decisions.db"), {
      busyTimeoutMs,
      scripts: join(SQL_DIR, "decisions"),
      name: "the decisions store",
      now,
      reclaims: true,
    });
  }

  /** Decision rows as plain objects. */
  private decisions(sql: string, ...params: Param[]): Decision[] {
    return this.rows<Decision>(sql, ...params).map(asRead);
  }

  decision(id: number): Decision | null {
    return this.decisions(`SELECT ${DECISION} FROM decisions WHERE id = ?`, id)[0] ?? null;
  }

  /** The decision in force on a topic of a scope, with its detail's text where `whole`. */
  inForce(scopeKey: string, topic: string, whole = false): Decision | null {
    return (
      this.decisions(
        `SELECT ${whole ? WHOLE : DECISION} FROM decisions WHERE scope_key = ? AND topic = ? AND state = 'active'`,
        scopeKey,
        topic,
      )[0] ?? null
    );
  }

  /** The decisions in force in any of these scopes, the newest words first, at most `limit`, with their details' text where `whole`. */
  activeIn(scopeKeys: readonly string[], limit: number, whole = false): Decision[] {
    return this.decisions(
      `SELECT ${whole ? WHOLE : DECISION} FROM decisions WHERE state = 'active' AND scope_key IN (SELECT value FROM json_each(?))
         ORDER BY wordsSince DESC, id DESC LIMIT ?`,
      JSON.stringify(scopeKeys),
      limit,
    );
  }

  /** The versions a decision replaced, one after the other, newest first, at most `limit`, no detail's text with them. */
  replacedBy(id: number, limit: number): Decision[] {
    return this.decisions(
      `WITH RECURSIVE chain (id, back) AS (
         SELECT supersedes, 1 FROM decisions WHERE id = ? AND supersedes IS NOT NULL
         UNION ALL SELECT d.supersedes, chain.back + 1 FROM chain JOIN decisions d ON d.id = chain.id
           WHERE d.supersedes IS NOT NULL AND chain.back < ?)
       SELECT ${DECISION} FROM chain CROSS JOIN decisions ON decisions.id = chain.id ORDER BY chain.back`,
      id,
      limit,
    );
  }

  /** The version `version` among those a decision replaced, with its detail's text; null where the store keeps none. */
  versionBefore(id: number, version: number): Decision | null {
    return (
      this.decisions(
        `WITH RECURSIVE chain (id) AS (
           SELECT supersedes FROM decisions WHERE id = ?
           UNION ALL SELECT d.supersedes FROM chain JOIN decisions d ON d.id = chain.id WHERE d.version > ?)
         SELECT ${WHOLE} FROM chain CROSS JOIN decisions ON decisions.id = chain.id WHERE decisions.version = ?`,
        id,
        version,
        version,
      )[0] ?? null
    );
  }

  /** The details' text of these decisions, by id. */
  detailsOf(ids: readonly number[]): Map<number, string> {
    if (ids.length === 0) return new Map();
    return new Map(
      this.rows<{ id: number; detail: string }>(
        "SELECT id, detail FROM decisions WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify(ids),
      ).map((row) => [row.id, row.detail]),
    );
  }

  /** The decisions of these scopes that were in force and ended, newest first, each with who withdrew it and why. */
  endedIn(scopeKeys: readonly string[], limit: number): EndedDecision[] {
    return this.rows<EndedDecision>(
      `SELECT ${DECISION}, act.recorded_by AS withdrawnBy, act.reason AS withdrawnFor
         FROM decisions LEFT JOIN decisions act ON act.id = decisions.superseded_by AND act.action = 'withdraw'
         WHERE decisions.state IN ('superseded', 'expired', 'withdrawn')
           AND decisions.scope_key IN (SELECT value FROM json_each(?))
         ORDER BY decisions.closed_at DESC, decisions.id DESC LIMIT ?`,
      JSON.stringify(scopeKeys),
      limit,
    ).map(asRead);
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
        `INSERT INTO decisions (action, scope_key, topic, statement, whose, detail, detail_size, said, words_version,
           words_since, version, state, recorded_by, supersedes, reason, created_at)
           VALUES ('decide', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, '', ?)`,
        decision.scopeKey,
        decision.topic,
        decision.statement,
        decision.whose,
        decision.detail,
        decision.detailSize,
        JSON.stringify(decision.said),
        decision.words?.wordsVersion ?? null,
        decision.words?.wordsSince ?? null,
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

  /** Drops decisions closed before `before`. */
  expire(before: Date): number {
    return this.deleteInSlices(
      "DELETE FROM decisions WHERE id IN (SELECT id FROM decisions WHERE closed_at < ? LIMIT ?)",
      [before.toISOString()],
      SLICE,
      PASS_SLICES,
    );
  }

  /** Drops the day counts from before `before`. */
  expireTallies(before: Date): number {
    return this.run("DELETE FROM tallies WHERE day < ?", before.toISOString().slice(0, 10)).changes;
  }

  /** Gives freed pages back, a bounded run. */
  freePages(): void {
    this.reclaim(RECLAIM_PAGES);
  }
}
