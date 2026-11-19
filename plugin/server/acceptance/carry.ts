import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { ROOM_HOME } from "../paths";

/** Carries a store kept under the district's earlier name, safety, to its own: once, at the first opening on this release, and taken out in the next. */

export const EARLIER_STORE = join(ROOM_HOME, "safety", "safety.db");

/** Copies the store at `from` to `to` where `to` is not there and `from` is: its file, and its write-ahead log where one was left, into a folder beside `to`, where SQLite makes the whole copy (`VACUUM INTO`), so that nothing is opened, written or removed beside `from`; whether it carried one. Throws where the copy fails, leaving no file at `to`. */
export function carryEarlierStore(from: string, to: string): boolean {
  if (existsSync(to) || !existsSync(from)) return false;
  const dir = dirname(to);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staged = join(dir, "carrying");
  const partial = `${to}.partial`;
  for (const left of [staged, partial]) rmSync(left, { recursive: true, force: true });
  mkdirSync(staged, { mode: 0o700 });
  try {
    const copy = join(staged, basename(from));
    copyFileSync(from, copy);
    if (existsSync(`${from}-wal`)) copyFileSync(`${from}-wal`, `${copy}-wal`);
    const db = new DatabaseSync(copy);
    try {
      const check = db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
      if (check?.quick_check !== "ok") throw new Error(`quick_check: ${check?.quick_check ?? "no answer"}`);
      db.exec(`VACUUM INTO '${partial.replaceAll("'", "''")}'`);
    } finally {
      db.close();
    }
    renameSync(partial, to);
    return true;
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
