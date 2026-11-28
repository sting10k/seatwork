import { ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Acceptance } from "../server/acceptance/index";
import { AcceptanceStore, databaseIn } from "../server/acceptance/store";
import { Sqlite } from "../server/sqlite";
import { SQL_DIR } from "../server/paths";
import table from "../shared/acceptance.json";
import { git, repoWith } from "./support/git";
import { plansOf } from "./support/plans";

shipSql();

const DAY = 86_400_000;

/** An Acceptance over a store of its own, with the lines it logs. */
function gated() {
  const logs: string[] = [];
  const acceptance = new Acceptance({
    dir: join(ROOM_HOME, "gate-keep"),
    modeOf: () => "on",
    seat: () => null,
    log: (line) => logs.push(line),
  });
  return { store: acceptance.store(), acceptance, logs };
}

const accepted = (accepter: string, task: string) => ({ accepter, task, writer: "peer", base: "a0", head: "b1" });

/** The heads of every ACCEPT a store keeps, sorted. */
const keptHeads = (store: AcceptanceStore): (string | null)[] =>
  (
    (store as unknown as { db: import("node:sqlite").DatabaseSync }).db.prepare("SELECT head FROM accepts").all() as {
      head: string | null;
    }[]
  )
    .map((row) => row.head)
    .sort();

test("an ACCEPT no DONE covers outlives every keep; covered ones keep days of their own; open ones past the most go oldest first, said in the log", () => {
  const { store, acceptance, logs } = gated();
  store.noteAccept(accepted("lead-a", "kept"));
  acceptance.expireGates(new Date(Date.now() + 10 * DAY), []);
  assert.deepEqual(
    store.openTaken("lead-a", 5).map((row) => row.base),
    ["a0"],
    "an open ACCEPT is not dropped by age",
  );

  store.noteAccept({ ...accepted("lead-b", "covered"), head: "c2" });
  store.closeAccepts("lead-b");
  acceptance.expireGates(new Date(Date.now() + (table.keepDays - 1) * DAY), []);
  assert.deepEqual(keptHeads(store), ["b1", "c2"], "a covered ACCEPT stands within its keep");
  acceptance.expireGates(new Date(Date.now() + (table.keepDays + 1) * DAY), []);
  assert.deepEqual(keptHeads(store), ["b1"], "past it only the open ACCEPT stands");

  for (let i = 0; i < table.openMost; i += 1) store.noteAccept(accepted("lead-c", `t${i}`));
  acceptance.expireGates(new Date(), []);
  assert.deepEqual(store.openTaken("lead-a", 5), [], "the oldest open ACCEPT went first");
  assert.equal(store.openTaken("lead-c", table.openMost + 1).length, table.openMost);
  assert.match(logs.join("\n"), /1 open ACCEPT\(s\) past the \d+ kept were dropped, oldest first/);
});

test("a Lead's successor takes its open ACCEPTs, so the successor's DONE closes the work its predecessor accepted", async () => {
  const { store, acceptance } = gated();
  const repo = repoWith(join(ROOM_HOME, "..", "rotated-lead"), { "a.txt": "a" });
  const head = git(repo, "rev-parse", "HEAD");
  const accept = (task: string) => ({ ...accepted("lead-old", task), base: head, head });
  store.noteAccept(accept("covered"));
  store.closeAccepts("lead-old");
  store.noteAccept(accept("open"));

  acceptance.inherit("lead-old", "lead-new");

  assert.deepEqual(await acceptance.closedWork("lead-new", repo), {
    head,
    base: head,
    writers: [{ seat: "peer", cwd: null }],
  });
  assert.deepEqual(store.openTaken("lead-new", 5), [], "the successor's DONE left its ACCEPT open");
  assert.equal(await acceptance.closedWork("lead-old", repo), null);
});

test("an ACCEPT of a writer no turn of which moved HEAD keeps no head: the DONE closes it and names the writer, on its start as base, a successor's DONE too", async () => {
  const { store, acceptance } = gated();
  const repo = repoWith(join(ROOM_HOME, "..", "headless-writer"), { "a.txt": "a" });
  const start = git(repo, "rev-parse", "HEAD");
  store.noteStart("still", repo, start);
  store.noteStart("other", repo, start);
  store.noteTurnEnd("other", null, true);
  acceptance.accepted({ accepter: "lead-x", writer: "still", task: "first", unread: false });
  acceptance.accepted({ accepter: "lead-x", writer: "still", task: "first", unread: false });
  const db = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db;
  assert.deepEqual(
    db
      .prepare("SELECT head FROM accepts WHERE writer = 'still'")
      .all()
      .map((row) => row.head),
    [null],
    "the ACCEPT was not kept once, with no head",
  );
  assert.deepEqual(await acceptance.closedWork("lead-x", repo), {
    head: start,
    base: start,
    writers: [{ seat: "still", cwd: repo }],
  });
  acceptance.accepted({ accepter: "lead-y", writer: "other", task: "second", unread: false });
  acceptance.inherit("lead-y", "lead-z");
  assert.deepEqual(await acceptance.closedWork("lead-z", repo), {
    head: start,
    base: start,
    writers: [{ seat: "other", cwd: repo }],
  });
  assert.deepEqual(store.openTaken("lead-z", 5), [], "the successor's DONE left the ACCEPT open");
});

test("an archived writer's acceptance copies go with it, an emptied folder too; a writer whose work went to a successor keeps them", () => {
  const { acceptance } = gated();
  const copies = join(ROOM_HOME, "controls");
  rmSync(copies, { recursive: true, force: true });
  for (const [at, name] of [
    ["20261024-044148", "edc641c1-head"],
    ["20261024-044148", "9a8bc77b-head"],
    ["20261024-044810", "edc641c1-head"],
  ])
    mkdirSync(join(copies, at, name), { recursive: true });
  acceptance.forget("edc641c1-6fff-4ace-a915-90f8f7b99457");
  assert.deepEqual(readdirSync(copies), ["20261024-044148"]);
  assert.deepEqual(readdirSync(join(copies, "20261024-044148")), ["9a8bc77b-head"]);
  acceptance.inherit("9a8bc77b-8a12-4dc4-bbe9-9473b13a1340", "0d1e2f3a-0000-4000-8000-000000000000");
  acceptance.forget("9a8bc77b-8a12-4dc4-bbe9-9473b13a1340");
  assert.deepEqual(readdirSync(join(copies, "20261024-044148")), ["9a8bc77b-head"], "its successor works on");
});

test("a seat's start stays while the seat is open and for the sweep's days after it was last seen open or went; one gone that moved no HEAD goes at once", () => {
  let now = Date.parse("2026-11-01T00:00:00Z");
  const store = new AcceptanceStore(join(ROOM_HOME, "acceptance-open"), 1000, () => new Date(now));
  const seats = ["open", "mover", "idle", "left", "never"];
  for (const seat of seats) store.noteStart(seat, "/x", "a0");
  store.noteTurnEnd("mover", "b1", true);
  store.noteTurnEnd("left", "c1", true);
  const sweep = (open: string[]) => store.expire(new Date(now - 3 * DAY), open, []);
  const kept = () => seats.filter((seat) => store.startOf(seat));
  for (let day = 1; day <= 10; day += 1) {
    now += DAY;
    sweep(["open", "mover", "idle", "left"]);
  }
  assert.deepEqual(kept(), ["open", "mover", "idle", "left"], "an open seat's start went, or a closed one's stayed");
  now += DAY;
  sweep(["open", "mover", "idle"]);
  store.forgetSeat("mover");
  store.forgetSeat("idle");
  assert.deepEqual(
    kept(),
    ["open", "mover", "left"],
    "a seat last seen open a day ago lost its start, or one gone with no HEAD moved kept it",
  );
  now += 1.5 * DAY;
  sweep(["open"]);
  assert.deepEqual(
    kept(),
    ["open", "mover", "left"],
    "a seat lost its start within the sweep's days of its last being seen open",
  );
  now += DAY;
  sweep(["open"]);
  assert.deepEqual(
    kept(),
    ["open", "mover"],
    "a seat gone had the sweep's days counted from before it went, or one gone longer kept its start",
  );
  now += DAY;
  sweep(["open"]);
  assert.deepEqual(kept(), ["open"], "a seat gone more than the sweep's days kept its start");
  store.close();
});

test("a hand-in no verdict judged that went up to an open seat's task outlives the keep, and its writer is named among those a verdict may still take; a judged one, or one whose task has no open seat, goes at the keep", () => {
  let now = Date.parse("2026-11-01T00:00:00Z");
  const store = new AcceptanceStore(join(ROOM_HOME, "acceptance-unjudged"), 1000, () => new Date(now));
  const most = table.unjudgedMost;
  store.handedUp({ task: "t-judged", report: 1, writer: "peer-judged", owner: "lead-open" }, most);
  store.handedUp({ task: "t-waits", report: 2, writer: "peer-waits", owner: "lead-open" }, most);
  store.handedUp({ task: "t-left", report: 3, writer: "peer-left", owner: "lead-gone" }, most);
  store.judgeHandIns("t-judged", "accepted", []);
  assert.deepEqual(store.unjudgedWriters(["lead-open"]), ["peer-waits"], "a judged writer, or one of another task");
  assert.deepEqual(store.unjudgedWriters([]), []);
  now += (table.keepDays + 1) * DAY;
  store.expireGates(new Date(now - table.keepDays * DAY), table.openMost, ["lead-open"]);
  const left = (owner: string) => store.unjudgedOf(`peer-${owner}`, owner === "left" ? "lead-gone" : "lead-open", 5);
  assert.deepEqual(left("waits").length, 1, "an open seat's hand-in waiting on a verdict went at the keep");
  assert.deepEqual(left("left"), [], "a hand-in whose task has no open seat stayed past the keep");
  assert.deepEqual(store.unjudgedWriters(["lead-open"]), ["peer-waits"]);
  const judged = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db
    .prepare("SELECT count(*) AS n FROM handins WHERE verdict IS NOT NULL")
    .get() as { n: number };
  assert.equal(judged.n, 0, "a judged hand-in of an open seat's task stayed past the keep");
  store.expireGates(new Date(now - table.keepDays * DAY), table.openMost, []);
  assert.deepEqual(left("waits"), [], "once its task has no open seat it goes");
  store.close();
});

test("the start of a gone writer a verdict may still take stays past the sweep's days, as last seen; once it is no longer so kept it goes at the next sweep", () => {
  let now = Date.parse("2026-11-01T00:00:00Z");
  const store = new AcceptanceStore(join(ROOM_HOME, "acceptance-retained"), 1000, () => new Date(now));
  store.noteStart("writer", "/x", "a0");
  const seen = () =>
    (
      (store as unknown as { db: import("node:sqlite").DatabaseSync }).db
        .prepare("SELECT seen_at FROM seats WHERE agent_id = 'writer'")
        .get() as { seen_at: string } | undefined
    )?.seen_at;
  const first = seen();
  for (let day = 1; day <= 10; day += 1) {
    now += DAY;
    store.expire(new Date(now - 3 * DAY), [], ["writer"]);
  }
  assert.equal(store.startOf("writer")?.start_head, "a0", "a writer a verdict may still take lost its start");
  assert.equal(seen(), first, "a gone writer kept was marked seen, so its days would count again from its verdict");
  store.expire(new Date(now - 3 * DAY), [], []);
  assert.equal(store.startOf("writer"), null);
  store.close();
});

test("the statements the gates and the sweep ask of the acceptance store read by an index, and each index serves one of them", () => {
  const store = new AcceptanceStore(join(ROOM_HOME, "acceptance-plans"), 1000);
  store.noteStart("peer", "/x", "abc");
  store.inherit("peer", "peer9");
  store.seen("peer9");
  store.startOf("peer9");
  store.noteTurnHead("peer", "abc");
  store.noteTurnEnd("peer", "abd", true);
  store.headsOf("peer");
  store.handedUp({ task: "t", report: 7, writer: "peer", owner: "lead" }, 16);
  store.unjudgedOf("peer", "lead", 10);
  store.handInsTo("t", "lead9");
  store.judgeHandIns("t", "accepted", [8]);
  store.noteAccept({ ...accepted("lead", "t"), head: "abc" });
  store.openTaken("lead", 10);
  store.closeAccepts("lead");
  store.forgetSeat("peer9");
  store.unjudgedWriters(["lead9"]);
  store.expireGates(new Date(0), 0, ["lead9"]);
  store.expire(new Date(0), [], []);
  store.expire(new Date(0), ["peer"], ["peer9"]);
  const wholeReads = plansOf(store).filter(({ plan }) => plan.split(" | ").some((step) => /^SCAN \w+$/.test(step)));
  assert.deepEqual(wholeReads, [], "no table is read whole");
  const plans = plansOf(store).map(({ plan }) => plan);
  const indexes = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  assert.deepEqual(
    indexes.map(({ name }) => name).filter((name) => !plans.some((plan) => plan.includes(name))),
    [],
    "an index no statement uses costs a write for nothing",
  );
  store.close();
});

/** A acceptance store laid out by the shipped scripts up to `version` only, as a room of an older plugin left it. */
class OlderStore extends Sqlite {
  constructor(dir: string, version: number) {
    const scripts = join(dir, "sql");
    mkdirSync(scripts, { recursive: true });
    for (const name of readdirSync(join(SQL_DIR, "acceptance")))
      if (Number(/^V(\d+)__/.exec(name)?.[1]) <= version)
        copyFileSync(join(SQL_DIR, "acceptance", name), join(scripts, name));
    super(databaseIn(dir), { busyTimeoutMs: 1000, scripts, name: "an older acceptance store" });
  }
  write(sql: string): void {
    this.db.exec(sql);
  }
}

test("a acceptance store that holds the hand-in record of before opens on this plugin: the head a writer handed in last is the head its own turn last moved HEAD to, and its open hand-ins and ACCEPTs read as before", () => {
  const dir = join(ROOM_HOME, "acceptance-older");
  rmSync(dir, { recursive: true, force: true });
  const at = new Date().toISOString();
  const older = new OlderStore(dir, 23);
  older.write(`
    INSERT INTO seats (agent_id, cwd, start_head, started_at, seen_at, handed_digest, handed_head, handed_at, handed_cwd, handed_base, handed_cut, repo, start_branch)
      VALUES ('peer', '/r', 'a0', '${at}', '${at}', 'd1', 'abc', '${at}', '/r', 'a0', '{"own":["src/"],"theirs":[]}', '/r/.git', 'main');
    INSERT INTO seats (agent_id, cwd, start_head, started_at, seen_at) VALUES ('lead', '/r', 'a0', '${at}', '${at}');
    INSERT INTO findings (seat, fingerprint, rule, severity, path, line, text, first_at, last_at, ack, acked_at, waived, waived_by, waived_at)
      VALUES ('peer', 'abcdef123456', 'debugger', 'block', 'a.ts', 1, 'debugger', '${at}', '${at}', 'on purpose', '${at}', 'scratch', 'lead', '${at}');
    INSERT INTO dones (at, seat, repo, head) VALUES ('${at}', 'lead', '/r', 'abc');
    INSERT INTO pushes (at, seat, repo, remote, ref, sha, uncovered) VALUES ('${at}', 'lead', '/r', 'origin', 'main', 'abc', 1);
    INSERT INTO handins (task, report, writer, owner, at, verdict, told_at) VALUES ('peer', 7, 'peer', 'lead', '${at}', NULL, '${at}');
    INSERT INTO accepts (at, accepter, task, writer, repo, base, head, digest, cut) VALUES ('${at}', 'lead', 'peer', 'peer', '/r/.git', 'a0', 'abc', 'd1', '{"own":["src/"],"theirs":[]}');
    INSERT INTO decisions (at, seat, role, cli, cwd, command, pack, rule, severity, elapsed_us) VALUES ('${at}', 'peer', 'peer', 'claude', '/r', 'ls', 'overwrite', 'seat', 'medium', 12);
    INSERT INTO repo_bases (common_dir, head, seen_at) VALUES ('/r/.git', 'a0', '${at}');
  `);
  older.close();
  const acceptance = new Acceptance({ dir, modeOf: () => "on", seat: () => null, log: () => {} });
  const store = acceptance.store();
  try {
    assert.deepEqual({ ...store.headsOf("peer") }, { turn: null, moved: "abc" });
    assert.deepEqual({ ...store.headsOf("lead") }, { turn: null, moved: null });
    assert.deepEqual({ ...store.startOf("peer") }, { cwd: "/r", start_head: "a0", started_at: at });
    assert.deepEqual(
      store.unjudgedOf("peer", "lead", 10).map((one) => ({ ...one })),
      [{ task: "peer", report: 7, writer: "peer" }],
    );
    assert.deepEqual(
      store.openTaken("lead", 10).map((one) => ({ ...one })),
      [{ writer: "peer", base: "a0" }],
    );
    acceptance.accepted({ accepter: "lead", writer: "peer", task: "peer", unread: false });
    assert.equal(store.openTaken("lead", 10).length, 1, "the same head was accepted twice");
    store.noteTurnEnd("peer", "abd", true);
    acceptance.accepted({ accepter: "lead", writer: "peer", task: "peer", unread: false });
    assert.deepEqual(
      store.openTaken("lead", 10).map((one) => ({ ...one })),
      [
        { writer: "peer", base: "a0" },
        { writer: "peer", base: "a0" },
      ],
    );
    store.closeAccepts("lead");
    assert.deepEqual(keptHeads(store), ["abc", "abd"]);
    store.expireGates(new Date(0), 10, []);
    store.expire(new Date(0), [], []);
  } finally {
    acceptance.close();
  }
});
