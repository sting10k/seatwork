/** How SQLite runs what a store has asked of it, read through the store's own connection. */
import assert from "node:assert/strict";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Sqlite } from "../../server/sqlite";

/** Each statement the store has prepared and still holds, with SQLite's plan for it. */
export function plansOf(store: Sqlite): { sql: string; plan: string }[] {
  const { db, statements } = store as unknown as { db: DatabaseSync; statements: Map<string, StatementSync> };
  return [...statements.keys()].map((sql) => ({
    sql,
    plan: (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join(" | "),
  }));
}

/** The pages `work` wrote to the write-ahead log of the database `file`: one commit writes at least one, so a write per row shows as a page per row. */
export function pagesWritten(file: string, work: () => void): number {
  const other = new DatabaseSync(file);
  try {
    assert.equal((other.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }).busy, 0);
    work();
    return (other.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { log: number }).log;
  } finally {
    other.close();
  }
}

/** How many statements a store ran for `work`, as the store counts them. */
export function statementsRun(store: Sqlite, work: () => unknown): number {
  const before = store.stat().calls;
  work();
  return store.stat().calls - before;
}
