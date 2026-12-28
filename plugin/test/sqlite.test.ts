import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  Sqlite,
  closeStoresUnder,
  readScripts,
  storeStats,
  takeSlowCalls,
  type Row,
  type SqliteFailure,
} from "../server/sqlite";
import settings from "../shared/operations.json";
import { removedAtExit } from "./support/exit";

const base = mkdtempSync(join(tmpdir(), "seatwork-sqlite-"));
removedAtExit(base);

class Failure extends Error {
  constructor(
    readonly code: SqliteFailure,
    message: string,
  ) {
    super(message);
  }
}

/** A store that only shows what its layout came to. */
class Probe extends Sqlite {
  constructor(file: string, scripts: string, busyTimeoutMs = 2000, reclaims = false) {
    super(file, {
      busyTimeoutMs,
      scripts,
      name: "the probe",
      reclaims,
      fail: (code, message) => new Failure(code, message),
    });
  }
  tables(): string[] {
    return this.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(
      (r) => r.name,
    );
  }
  history(): { version: number; script: string }[] {
    return this.rows<{ version: number; script: string }>(
      "SELECT version, script FROM schema_history ORDER BY version",
    ).map((row) => ({ version: row.version, script: row.script }));
  }
  raw(sql: string): void {
    this.db.exec(sql);
  }
  ask(sql: string): Row[] {
    return this.rows(sql);
  }
  /** Gives the store's SQL a function `passes(ms, cpuMs)`, run inside the statement that names it. */
  onPass(passes: (ms: number, cpuMs: number) => void): void {
    this.db.function("passes", (ms, cpuMs) => (passes(Number(ms), Number(cpuMs)), 1));
  }
}

let folders = 0;
function fresh(scripts: Record<string, string>): { file: string; dir: string } {
  const root = join(base, `case-${(folders += 1)}`);
  const dir = join(root, "sql");
  mkdirSync(dir, { recursive: true });
  for (const [name, sql] of Object.entries(scripts)) writeFileSync(join(dir, name), sql);
  return { file: join(root, "probe.db"), dir };
}

const refuses = (code: SqliteFailure, work: () => unknown, message?: RegExp) =>
  assert.throws(
    work,
    (error: unknown) => error instanceof Failure && error.code === code && (!message || message.test(error.message)),
  );

/** A script refused by SQLite itself, told by its result code. */
const breaks = (errcode: number, work: () => unknown) =>
  assert.throws(work, (error: unknown) => (error as { errcode?: number }).errcode === errcode);

/** What a file holds, read past the store: its tables, the versions in its history and its layout number. */
function onDisk(file: string): { tables: string[]; history: number[]; version: number } {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    const names = tables.map((row) => String(row.name));
    const history = names.includes("schema_history")
      ? db.prepare("SELECT version FROM schema_history ORDER BY version").all()
      : [];
    return {
      tables: names,
      history: history.map((row) => Number(row.version)),
      version: Number(db.prepare("PRAGMA user_version").get()!.user_version),
    };
  } finally {
    db.close();
  }
}

test("a new store runs every script in version order and keeps the history of it", () => {
  const { file, dir } = fresh({
    "V2__add_notes.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY);",
    "V1__layout.sql": "CREATE TABLE things (id INTEGER PRIMARY KEY);",
    "README.md": "not a script",
  });
  const store = new Probe(file, dir);
  assert.deepEqual(store.tables(), ["notes", "schema_history", "things"]);
  assert.deepEqual(store.history(), [
    { version: 1, script: "V1__layout.sql" },
    { version: 2, script: "V2__add_notes.sql" },
  ]);
  store.close();
});

test("a script added later is applied at the next open, and only that one", () => {
  const { file, dir } = fresh({ "V1__layout.sql": "CREATE TABLE things (id INTEGER PRIMARY KEY);" });
  new Probe(file, dir).close();
  writeFileSync(join(dir, "V27__add_notes.sql"), "CREATE TABLE notes (id INTEGER PRIMARY KEY);");
  const store = new Probe(file, dir);
  assert.deepEqual(store.tables(), ["notes", "schema_history", "things"]);
  assert.deepEqual(
    store.history().map((row) => row.version),
    [1, 27],
  );
  store.close();
  new Probe(file, dir).close();
});

test("a script that changed after it was applied is refused: a change to the layout is a new script", () => {
  const { file, dir } = fresh({ "V1__layout.sql": "CREATE TABLE things (id INTEGER PRIMARY KEY);" });
  new Probe(file, dir).close();
  writeFileSync(join(dir, "V1__layout.sql"), "CREATE TABLE things (id INTEGER PRIMARY KEY, name TEXT);");
  refuses("MIGRATION_INVALID", () => new Probe(file, dir), /V1__layout\.sql changed after it was applied/);
});

test("a script older than what is applied, two scripts for one version, and an empty folder are refused", () => {
  const late = fresh({ "V2__layout.sql": "CREATE TABLE things (id INTEGER PRIMARY KEY);" });
  new Probe(late.file, late.dir).close();
  writeFileSync(join(late.dir, "V1__forgotten.sql"), "CREATE TABLE old (id INTEGER PRIMARY KEY);");
  refuses("MIGRATION_INVALID", () => new Probe(late.file, late.dir), /V1__forgotten\.sql is older than layout 2/);
  const twice = fresh({ "V1__a.sql": "CREATE TABLE a (id INTEGER);", "V01__b.sql": "CREATE TABLE b (id INTEGER);" });
  refuses("MIGRATION_INVALID", () => new Probe(twice.file, twice.dir), /two scripts for version 1/);
  const none = fresh({});
  refuses("MIGRATION_INVALID", () => new Probe(none.file, none.dir), /no layout script/);
});

const THINGS = "CREATE TABLE things (id INTEGER PRIMARY KEY);";
const HALF = "CREATE TABLE half (id INTEGER PRIMARY KEY);";
const NOTES = "CREATE TABLE notes (id INTEGER PRIMARY KEY);";
const TAKEN = "CREATE TABLE things (id INTEGER);";
const SQL_ERROR = 1;
const PRIMARY_KEY_TAKEN = 1555;

test("a new store whose first script fails is left with no layout and no history", () => {
  const { file, dir } = fresh({ "V1__layout.sql": `${THINGS} ${TAKEN}` });
  breaks(SQL_ERROR, () => new Probe(file, dir));
  assert.deepEqual(onDisk(file), { tables: [], history: [], version: 0 });
});

test("a new store whose later script fails is left with no layout at all, and lays every script once it is mended", () => {
  const { file, dir } = fresh({ "V1__layout.sql": THINGS, "V2__broken.sql": `${HALF} ${TAKEN}` });
  breaks(SQL_ERROR, () => new Probe(file, dir));
  assert.deepEqual(onDisk(file), { tables: [], history: [], version: 0 });
  writeFileSync(join(dir, "V2__broken.sql"), HALF);
  const store = new Probe(file, dir);
  assert.deepEqual(store.laid, [1, 2]);
  store.close();
  assert.deepEqual(onDisk(file), { tables: ["half", "schema_history", "things"], history: [1, 2], version: 2 });
});

test("an upgrade that fails leaves the store at the layout it had, and lays every new script once it is mended", () => {
  const { file, dir } = fresh({ "V1__layout.sql": THINGS });
  new Probe(file, dir).close();
  writeFileSync(join(dir, "V2__add_half.sql"), HALF);
  writeFileSync(join(dir, "V3__broken.sql"), `${NOTES} ${TAKEN}`);
  breaks(SQL_ERROR, () => new Probe(file, dir));
  assert.deepEqual(onDisk(file), { tables: ["schema_history", "things"], history: [1], version: 1 });
  writeFileSync(join(dir, "V3__broken.sql"), NOTES);
  const store = new Probe(file, dir);
  assert.deepEqual(store.laid, [2, 3]);
  store.close();
  assert.deepEqual(onDisk(file), {
    tables: ["half", "notes", "schema_history", "things"],
    history: [1, 2, 3],
    version: 3,
  });
});

test("a failure that ended the transaction by itself is told as it was, not as a rollback with nothing to undo", () => {
  const { file, dir } = fresh({
    "V1__layout.sql": `${THINGS} INSERT INTO things VALUES (1); INSERT OR ROLLBACK INTO things VALUES (1);`,
  });
  breaks(PRIMARY_KEY_TAKEN, () => new Probe(file, dir));
  assert.deepEqual(onDisk(file), { tables: [], history: [], version: 0 });
});

for (const [version, code] of [
  [1, "MIGRATION_INVALID"],
  [99, "SCHEMA_TOO_NEW"],
] as const)
  test(`a file at layout ${version} with no history of it is refused as ${code} and left as it was`, () => {
    const { file, dir } = fresh({ "V1__layout.sql": THINGS });
    const made = new DatabaseSync(file);
    made.exec(`${THINGS} PRAGMA user_version = ${version}`);
    made.close();
    refuses(code, () => new Probe(file, dir));
    assert.deepEqual(onDisk(file), { tables: ["things"], history: [], version });
  });

for (const reclaims of [false, true])
  test(`a store with nothing to apply opens while another connection holds the write lock, ${reclaims ? "" : "not "}made to reclaim pages`, () => {
    const { file, dir } = fresh({ "V1__layout.sql": THINGS, "V2__add_notes.sql": NOTES });
    new Probe(file, dir, 2000, reclaims).close();
    const other = new DatabaseSync(file);
    other.exec("BEGIN IMMEDIATE");
    try {
      const store = new Probe(file, dir, 50, reclaims);
      assert.deepEqual(store.laid, []);
      assert.deepEqual(store.tables(), ["notes", "schema_history", "things"]);
      assert.equal(store.ask("PRAGMA auto_vacuum")[0].auto_vacuum, reclaims ? 2 : 0);
      store.close();
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
  });

const ROWS = 200;
const FILLED = `CREATE TABLE things (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL);
  CREATE INDEX things_kind ON things (kind);
  WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${ROWS})
  INSERT INTO things SELECT x, 'kind ' || x || printf('%.100c', 'k'), printf('%.400c', 'b') FROM n;`;
const CORRUPT = 11;

/** The size of a closed store's pages, and the page its table or index `name` starts on. */
function rootOf(file: string, name: string): { size: number; root: number } {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      size: Number(db.prepare("PRAGMA page_size").get()!.page_size),
      root: Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE name = ?").get(name)!.rootpage),
    };
  } finally {
    db.close();
  }
}

/** Fills one page of a closed store's file, counted from 1, with zeros. */
function zeroed(file: string, page: number, size: number): void {
  const bytes = readFileSync(file);
  assert.ok(page * size <= bytes.length, `page ${page} is not in the file`);
  writeFileSync(file, bytes.fill(0, (page - 1) * size, page * size));
}

/** The files set aside as a damaged store's own, their write-ahead logs left out. */
const setAside = (file: string) =>
  readdirSync(dirname(file)).filter(
    (name) => name.startsWith(`${basename(file)}.damaged-`) && !/-(wal|shm)$/.test(name),
  );

/** A store opened again after damage has set the damaged file aside as it was, and works from an empty one, its next opening finding nothing amiss. */
function startsOver(file: string, dir: string): void {
  const damaged = readFileSync(file);
  const store = new Probe(file, dir);
  assert.equal(store.startedOver, true, "the damaged file was kept in use");
  const aside = setAside(file);
  assert.equal(aside.length, 1);
  assert.ok(readFileSync(join(dirname(file), aside[0])).equals(damaged), "the damaged file was not kept as it was");
  store.raw("CREATE TABLE after (id INTEGER PRIMARY KEY); INSERT INTO after VALUES (1);");
  store.close();
  const next = new Probe(file, dir);
  assert.equal(next.startedOver, false);
  assert.deepEqual(
    next.ask("SELECT id FROM after").map((row) => row.id),
    [1],
  );
  next.close();
  assert.equal(setAside(file).length, 1);
}

for (const [what, damage] of [
  ["that is no database", (file: string) => writeFileSync(file, "not a database at all")],
  ["cut short", (file: string) => truncateSync(file, rootOf(file, "things").size)],
  [
    "whose layout history is lost",
    (file: string) => {
      const { root, size } = rootOf(file, "schema_history");
      zeroed(file, root, size);
    },
  ],
] as const)
  test(`a file ${what} is set aside as its store opens, and the store starts on an empty one`, () => {
    const { file, dir } = fresh({ "V1__layout.sql": FILLED });
    new Probe(file, dir).close();
    damage(file);
    startsOver(file, dir);
  });

/** The ways a store comes on a page its opening does not read: the page damaged, and the work that finds it so. */
const FOUND_BY: [string, (file: string) => number, (file: string, dir: string) => unknown][] = [
  [
    "a statement",
    (file) => rootOf(file, "things").root,
    (file, dir) => {
      const store = new Probe(file, dir);
      try {
        store.ask("SELECT body FROM things");
      } finally {
        store.close();
      }
    },
  ],
  [
    "a layout script",
    (file) => rootOf(file, "things").root,
    (file, dir) => {
      writeFileSync(join(dir, "V2__index.sql"), "CREATE INDEX things_body ON things (body);");
      new Probe(file, dir);
    },
  ],
  [
    "a reclaim of its freed pages",
    // the second page of a file that reclaims its pages maps each page to what holds it
    () => 2,
    (file, dir) => {
      const store = new Probe(file, dir, 2000, true);
      try {
        store.reclaim();
      } finally {
        store.close();
      }
    },
  ],
  [
    "its close, as it refreshes its statistics",
    (file) => {
      // a close gathers statistics only where the file holds none yet
      const db = new DatabaseSync(file);
      db.exec("DROP TABLE IF EXISTS sqlite_stat1");
      db.close();
      return rootOf(file, "things_kind").root;
    },
    (file, dir) => {
      const store = new Probe(file, dir);
      // a query planned on the index, its rows not read
      store.ask("EXPLAIN QUERY PLAN SELECT id FROM things WHERE kind = 'kind 1'");
      store.close();
    },
  ],
];

for (const [finder, page, finds] of FOUND_BY)
  test(`a damaged page found by ${finder} is told as SQLite tells it, and the store's next opening sets the file aside and starts on an empty one`, () => {
    const { file, dir } = fresh({ "V1__layout.sql": FILLED });
    const made = new Probe(file, dir, 2000, true);
    made.raw(`DELETE FROM things WHERE id > ${ROWS / 2}`);
    made.close();
    zeroed(file, page(file), rootOf(file, "things").size);
    breaks(CORRUPT, () => finds(file, dir));
    startsOver(file, dir);
  });

test("a sound store asked for a whole check at its next opening keeps its rows, and is asked for it once", () => {
  const { file, dir } = fresh({ "V1__layout.sql": FILLED });
  new Probe(file, dir).close();
  writeFileSync(`${file}.check`, "");
  const store = new Probe(file, dir);
  assert.equal(store.startedOver, false);
  assert.equal(store.ask("SELECT count(*) AS n FROM things")[0].n, ROWS);
  store.close();
  assert.deepEqual(setAside(file), []);
  assert.equal(existsSync(`${file}.check`), false);
});

/** A process of its own that opens a store when told to: `ready` once its code is loaded, `opened` the versions it laid. */
function opener(file: string, scripts: string): { ready: Promise<unknown>; opened: () => Promise<number[]> } {
  const script = `
    const { Sqlite } = require(${JSON.stringify(join(__dirname, "..", "server", "sqlite.ts"))});
    process.once("message", () => {
      const store = new Sqlite(${JSON.stringify(file)}, { busyTimeoutMs: 20000, scripts: ${JSON.stringify(scripts)}, name: "the probe" });
      process.stdout.write(JSON.stringify(store.laid));
      store.close();
      process.disconnect();
    });
    process.send("ready");`;
  const child = spawn(process.execPath, ["--require", join(__dirname, "register.cjs"), "-e", script], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    timeout: 60_000,
  });
  let printed = "";
  let failed = "";
  child.stdout!.on("data", (part) => (printed += part));
  child.stderr!.on("data", (part) => (failed += part));
  const ended = once(child, "close").then(([code]) => {
    assert.equal(code, 0, failed);
    return JSON.parse(printed) as number[];
  });
  return {
    ready: Promise.race([once(child, "message"), ended]),
    opened: () => {
      child.send("open");
      return ended;
    },
  };
}

test("two processes that open the same new store at once both get it whole, each script applied by one of them", async () => {
  // a first script long enough that the second process comes while the first still lays the layout
  const slow = `${THINGS} WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 400000)
    INSERT INTO things SELECT x FROM n;`;
  const { file, dir } = fresh({ "V1__layout.sql": slow, "V2__add_notes.sql": NOTES, "V3__add_half.sql": HALF });
  const both = [opener(file, dir), opener(file, dir)];
  await Promise.all(both.map((one) => one.ready));
  const laid = await Promise.all(both.map((one) => one.opened()));
  assert.deepEqual(
    laid.sort((a, b) => a.length - b.length),
    [[], [1, 2, 3]],
  );
  assert.deepEqual(onDisk(file), {
    tables: ["half", "notes", "schema_history", "things"],
    history: [1, 2, 3],
    version: 3,
  });
});

test("a store at a newer layout than this plugin writes is refused", () => {
  const { file, dir } = fresh({ "V1__layout.sql": "CREATE TABLE things (id INTEGER PRIMARY KEY);" });
  const store = new Probe(file, dir);
  store.raw("PRAGMA user_version = 99");
  store.close();
  refuses("SCHEMA_TOO_NEW", () => new Probe(file, dir), /at layout 99 and this plugin writes 1/);
});

test("the scripts that ship run from version 1, one per version, with no gap", () => {
  const sql = join(__dirname, "..", "room", "sql");
  for (const store of readdirSync(sql)) {
    const scripts = readScripts(join(sql, store));
    assert.ok(scripts.length > 0, store);
    assert.deepEqual(
      scripts.map((script) => script.version),
      scripts.map((_, index) => index + 1),
      `${store}: versions run from 1 with no gap`,
    );
  }
});

test("a store keeps a bounded number of prepared statements, however many different ones it is asked for", () => {
  const { file, dir } = fresh({ "V1__layout.sql": "CREATE TABLE things (id INTEGER PRIMARY KEY);" });
  const store = new Probe(file, dir);
  for (let i = 0; i < 1000; i += 1) assert.equal(store.ask(`SELECT ${i} AS n`)[0].n, i);
  const kept = (store as unknown as { statements: Map<string, unknown> }).statements.size;
  assert.ok(kept <= 512, `${kept} statements kept`);
  assert.equal(store.ask("SELECT 999 AS n")[0].n, 999, "the newest statement still runs");
  store.close();
});

test("a store limits its write-ahead log, so a large write does not keep its size on disk", () => {
  const { file, dir } = fresh({ "V1__layout.sql": "CREATE TABLE things (id INTEGER PRIMARY KEY);" });
  const store = new Probe(file, dir);
  const limit = Number(
    (store.ask("PRAGMA journal_size_limit")[0] as { journal_size_limit: number }).journal_size_limit,
  );
  assert.ok(limit > 0 && limit <= 64 * 1024 * 1024, `journal_size_limit is ${limit}`);
  store.close();
});

test("an open store is counted call by call with its slowest and its write-ahead log, and leaves the count when closed", () => {
  const { file, dir } = fresh({ "V1__t.sql": "CREATE TABLE t (x INTEGER);" });
  const store = new Probe(file, dir);
  // a recursive count long enough to outlast the layout commit, even on a slow disk
  const floorMs = store.stat().slowestMs + 10;
  let limit = 200_000;
  for (let ms = 0; ms <= floorMs && limit <= 16_000_000; limit *= 2) {
    const started = performance.now();
    store.ask(
      `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${limit}) SELECT count(*) FROM n`,
    );
    ms = performance.now() - started;
  }
  store.ask("SELECT 1");
  const stat = storeStats().find((one) => one.file === file)!;
  assert.equal(stat.name, "the probe");
  assert.ok(stat.calls >= 2);
  assert.match(stat.slowest, /^WITH RECURSIVE n\(x\)/);
  assert.ok(stat.walBytes > 0, "the layout's writes sit in the write-ahead log");
  store.close();
  assert.equal(
    storeStats().some((one) => one.file === file),
    false,
  );
});

/** A store whose SQL moves a clock of the test's own by `passes(ms, cpuMs)`, the CPU the process spends with it; restored by the test. */
function clocked(): Probe {
  const { file, dir } = fresh({ "V1__t.sql": "CREATE TABLE t (x INTEGER PRIMARY KEY);" });
  const store = new Probe(file, dir);
  let now = 0;
  let cpuUs = 0;
  mock.method(performance, "now", () => now);
  mock.method(process, "cpuUsage", (since?: NodeJS.CpuUsage) => ({
    user: cpuUs - (since?.user ?? 0),
    system: 0 - (since?.system ?? 0),
  }));
  store.onPass((ms, cpuMs) => {
    now += ms;
    cpuUs += cpuMs * 1000;
  });
  return store;
}

for (const [what, ms, cpuMs, slow] of [
  ["just under the slow bound", 99.6, 0, 0],
  ["one ms short of a sleep, the process idle", settings.vitals.suspendMs - 1, 0, 1],
  ["as long as a sleep, the process near idle", settings.vitals.suspendMs, settings.vitals.ownHeldMs - 1, 0],
  ["as long as a sleep, the process busy", settings.vitals.suspendMs, settings.vitals.ownHeldMs, 1],
] as const)
  test(`a statement ${what} is counted, and ${slow ? "" : "not "}kept as slow`, () => {
    const store = clocked();
    try {
      const { file, slowestMs: before, calls, slow: slowBefore } = store.stat();
      takeSlowCalls();
      store.ask(`SELECT passes(${ms}, ${cpuMs})`);
      const stat = store.stat();
      assert.equal(stat.calls, calls + 1);
      assert.equal(stat.slow, slowBefore + slow);
      const taken = takeSlowCalls().filter((one) => one.file === file);
      assert.deepEqual(
        taken.map(({ count, slowestMs }) => [count, slowestMs]),
        slow ? [[1, ms]] : [],
      );
      const slept = ms >= settings.vitals.suspendMs && !slow;
      assert.equal(stat.slowestMs, slept ? before : Math.max(before, Math.round(ms)));
    } finally {
      mock.restoreAll();
      store.close();
    }
  });

test("a statement that fails while the host sleeps throws its own error", () => {
  const store = clocked();
  try {
    store.raw("INSERT INTO t VALUES (1)");
    breaks(PRIMARY_KEY_TAKEN, () => store.ask(`INSERT INTO t VALUES (passes(${settings.vitals.suspendMs}, 0))`));
  } finally {
    mock.restoreAll();
    store.close();
  }
});

test("the stores a district left open under a folder are closed, those elsewhere stay open", () => {
  const inside = fresh({ "V1__t.sql": "CREATE TABLE t (x INTEGER);" });
  const outside = fresh({ "V1__t.sql": "CREATE TABLE t (x INTEGER);" });
  const left = new Probe(inside.file, inside.dir);
  const other = new Probe(outside.file, outside.dir);
  assert.deepEqual(closeStoresUnder(join(inside.file, "..")), [inside.file]);
  assert.deepEqual(
    storeStats()
      .map((one) => one.file)
      .filter((file) => file === inside.file || file === outside.file),
    [outside.file],
  );
  assert.throws(() => left.tables(), "a closed store answers nothing");
  other.close();
});

test("a store closes even when another connection holds the write lock while it refreshes its statistics", () => {
  const { file, dir } = fresh({
    "V1__t.sql": "CREATE TABLE t (id INTEGER PRIMARY KEY, k TEXT); CREATE INDEX t_k ON t (k);",
  });
  const store = new Probe(file, dir, 50);
  store.raw("BEGIN");
  for (let i = 0; i < 500; i += 1) store.raw(`INSERT INTO t (k) VALUES ('k${i % 7}')`);
  store.raw("COMMIT");
  store.ask("SELECT id FROM t WHERE k = 'k1'");
  const other = new DatabaseSync(file);
  other.exec("PRAGMA busy_timeout = 50; BEGIN IMMEDIATE");
  try {
    store.close();
  } finally {
    other.exec("ROLLBACK");
    other.close();
  }
  assert.equal(
    storeStats().some((one) => one.file === file),
    false,
  );
  assert.throws(() => store.ask("SELECT 1"), /not open/i, "the connection is shut");
});
