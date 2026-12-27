import { ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import childProcess, { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, mock, test, type TestContext } from "node:test";
import { Acceptance } from "../server/acceptance/index";
import { CONTROLS_BESIDE, readControls } from "../server/acceptance/copy";
import { AcceptanceStore, databaseIn } from "../server/acceptance/store";
import { checkPlacement } from "../server/orchestration/registry";
import { closeStoresUnder, Sqlite } from "../server/sqlite";
import { CONTROLS_DIR, SQL_DIR } from "../server/paths";
import settings from "../shared/settings.json";
import table from "../shared/acceptance.json";
import { git, repoWith, writeFiles } from "./support/git";
import { plansOf } from "./support/plans";

shipSql();
after(() => closeStoresUnder(ROOM_HOME));

const DAY = 86_400_000;

/** The text of a checked-out file with CRLF folded to LF, where a host's git checks text out with CRLF. */
const textAt = (...at: string[]): string => readFileSync(join(...at), "utf8").replace(/\r\n/g, "\n");

/** An Acceptance over a store of its own, with the lines it logs. */
function gated() {
  const logs: string[] = [];
  const acceptance = new Acceptance({
    dir: join(ROOM_HOME, "gate-keep"),
    modeOf: () => "on",
    seat: () => null,
    log: (line) => logs.push(line),
    projectOf: () => null,
    ownWorktree: async () => null,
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

  const raw = new DatabaseSync(databaseIn(join(ROOM_HOME, "gate-keep")));
  const insert = raw.prepare("INSERT INTO accepts (at, accepter, task, writer, base, head) VALUES (?, ?, ?, ?, ?, ?)");
  raw.exec("BEGIN");
  for (let i = 0; i < table.openMost; i += 1) {
    const { accepter, task, writer, base, head } = accepted("lead-c", `t${i}`);
    insert.run(new Date().toISOString(), accepter, task, writer, base, head);
  }
  raw.exec("COMMIT");
  raw.close();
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

test("a writer awaits a verdict while a hand-in of its own without one went up to an open seat's task or is of one, and no longer once it is judged or has left the record", () => {
  let now = Date.parse("2026-11-01T00:00:00Z");
  const store = new AcceptanceStore(join(ROOM_HOME, "acceptance-awaits"), 1000, () => new Date(now));
  const most = table.unjudgedMost;
  const awaiting = (...open: string[]) =>
    ["peer-a", "peer-b", "peer-none"].filter((writer) => store.awaitsVerdict(writer, open));
  assert.deepEqual(awaiting("lead-1"), [], "a store with no hand-in");
  store.handedUp({ task: "t-other", report: 1, writer: "peer-other", owner: "lead-1" }, most);
  store.handedUp({ task: "t-a", report: 2, writer: "peer-a", owner: "lead-3" }, most);
  store.handedUp({ task: "t-b", report: 3, writer: "peer-b", owner: "lead-2" }, most);
  assert.deepEqual(awaiting("lead-0", "lead-3"), ["peer-a"], "the task it went up to has an open seat");
  assert.deepEqual(awaiting("t-b", "t-z"), ["peer-b"], "its own task has an open seat");
  assert.deepEqual(awaiting("lead-1", "t-other", "peer-a", "peer-b"), [], "the open seats are of other tasks");
  assert.deepEqual(awaiting(), [], "no seat is open");
  store.judgeHandIns("t-a", "returned", []);
  assert.deepEqual(awaiting("lead-3", "t-a"), [], "a judged hand-in still waits");
  store.handedUp({ task: "t-a", report: 4, writer: "peer-a", owner: "lead-1" }, most);
  assert.deepEqual(awaiting("lead-1"), ["peer-a"], "a later hand-in beside a judged one");
  now += (table.keepDays + 1) * DAY;
  store.expireGates(new Date(now - table.keepDays * DAY), table.openMost, []);
  assert.deepEqual(awaiting("lead-1", "lead-2", "t-a", "t-b"), [], "a hand-in that left the record");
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
  store.awaitsVerdict("peer", ["lead9", "t"]);
  store.expireGates(new Date(0), 0, ["lead9"]);
  store.expire(new Date(0), [], []);
  store.expire(new Date(0), ["peer"], ["peer9"]);
  const tables = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[];
  const whole = tables.map(({ name }) => `SCAN ${name}`);
  const wholeReads = plansOf(store).filter(({ plan }) => plan.split(" | ").some((step) => whole.includes(step)));
  assert.deepEqual(wholeReads, [], "no table is read whole");
  const overHandIns = plansOf(store).filter(({ plan }) =>
    plan.split(" | ").some((step) => /^SCAN handins\b/.test(step)),
  );
  assert.deepEqual(overHandIns, [], "the hand-ins are searched, never read through an index whole");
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
  const acceptance = new Acceptance({
    dir,
    modeOf: () => "on",
    seat: () => null,
    log: () => {},
    projectOf: () => null,
    ownWorktree: async () => null,
  });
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

/** An Acceptance with a folder of its own, whose writers' project is `project` and own worktree what `own` reads, and the lines it logs and the control worktrees it records. */
function controlled(
  name: string,
  project: string | null = null,
  own?: (writer: string, cwd: string) => Promise<{ folder: string; busy: boolean } | null>,
) {
  const logs: string[] = [];
  const dir = join(ROOM_HOME, name);
  const acceptance = new Acceptance({
    dir,
    modeOf: () => "on",
    seat: () => null,
    log: (line) => logs.push(line),
    projectOf: () => project,
    ownWorktree: own ?? (async () => null),
  });
  return { acceptance, store: acceptance.store(), logs, slots: () => readControls(dir) };
}

/** A turn of `writer`, which started in `cwd` at the HEAD it stood at before its first such turn, that commits `files` there: the commit it moved HEAD to. */
function committed(store: AcceptanceStore, writer: string, cwd: string, files: Record<string, string>): string {
  if (!store.startOf(writer)) store.noteStart(writer, cwd, git(cwd, "rev-parse", "HEAD"));
  writeFiles(cwd, files);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", `work of ${writer}`);
  const head = git(cwd, "rev-parse", "HEAD");
  store.noteTurnEnd(writer, head, true);
  return head;
}

/** The folder an acceptance answer names to check the work in. */
const placeIn = (said: string): string => /at (.+?): the commit/.exec(said)?.[1] ?? assert.fail(said);

/** The folders of the repository's worktree list, its main checkout first. */
const worktreeList = (repo: string): string[] =>
  git(repo, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));

/** A folder on a volume other than the test home's, made for one test and gone after it; null where the machine has none a test may write. */
function otherVolume(t: TestContext, name: string): string | null {
  const shm = "/dev/shm";
  try {
    if (process.getuid?.() === 0 || statSync(shm).dev === statSync(ROOM_HOME).dev) return null;
  } catch {
    return null;
  }
  const dir = mkdtempSync(join(shm, `seatwork-test-${name}-`));
  t.after(() => {
    chmodSync(dir, 0o755);
    for (const entry of readdirSync(dir)) chmodSync(join(dir, entry), 0o755);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Holds the first `count` git commands whose words include all of `words` until `release`; `reached` resolves once all are held. */
function holdGit(t: TestContext, words: string[], count = 1): { reached: () => Promise<void>; release(): void } {
  const execFile = childProcess.execFile;
  const held: (() => void)[] = [];
  let arrived = () => {};
  const all = new Promise<void>((done) => (arrived = done));
  t.mock.method(childProcess, "execFile", (...args: Parameters<typeof execFile>) => {
    const argv = args[1] as readonly string[] | undefined;
    if (count > 0 && words.every((word) => argv?.includes(word))) {
      count -= 1;
      held.push(() => void (execFile as (...all: unknown[]) => unknown)(...args));
      if (count === 0) arrived();
      return undefined;
    }
    return (execFile as (...all: unknown[]) => unknown)(...args);
  });
  return {
    reached: () => all,
    release: () => {
      for (const go of held.splice(0)) go();
    },
  };
}

/** Whether a promise is still pending after the other work of a moment. */
async function pending(promise: Promise<unknown>): Promise<boolean> {
  const marker = Symbol("pending");
  const settled = await Promise.race([promise, new Promise((done) => setTimeout(() => done(marker), 200))]);
  return settled === marker;
}

const SECOND_VOLUME = {
  skip:
    (process.platform === "win32" || !existsSync("/dev/shm") || process.getuid?.() === 0) &&
    "needs a second volume a test may write, /dev/shm on Linux",
};

test("a writer's acceptance checks reuse one control worktree, moved to each new head: what git ignores stays warm in it, a tracked file a check changed is put back, and what is untracked, a nested repository too, is cleaned out", async () => {
  const { acceptance, store, slots } = controlled("controls-reuse");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-reuse"), {
    "a.txt": "0\n",
    "b.txt": "b\n",
    ".gitignore": "Library/\n",
  });
  const places: string[] = [];
  for (const round of [1, 2, 3]) {
    const head = committed(store, "writer", repo, { "a.txt": `${round}\n` });
    const said = await acceptance.copy("writer");
    const place = placeIn(said);
    assert.match(said, new RegExp(`the commit ${head.slice(0, 8)} `));
    assert.equal(textAt(place, "a.txt"), `${round}\n`);
    if (round > 1) {
      assert.equal(readFileSync(join(place, "Library", "cache.bin"), "utf8"), "warm", "the ignored cache went");
      assert.equal(textAt(place, "b.txt"), "b\n", "a tracked file the last check changed stayed changed");
      assert.equal(existsSync(join(place, "scratch.txt")), false, "an untracked file stayed");
      assert.equal(existsSync(join(place, "nested")), false, "a nested repository stayed");
    }
    writeFiles(place, {
      "Library/cache.bin": "warm",
      "b.txt": "changed by a check\n",
      "scratch.txt": "left",
      "nested/n.txt": "n",
    });
    git(join(place, "nested"), "init", "-q");
    places.push(place);
  }
  assert.deepEqual(new Set(places).size, 1, "a round made a control worktree of its own");
  assert.equal(slots().length, 1);
  assert.equal(git(places[0], "rev-parse", "HEAD"), git(repo, "rev-parse", "HEAD"));
});

test("two writers' checks asked at once each get a control worktree of their own, each at its writer's head; a third writer reuses the one least recently used, the repository never holding more than two", async () => {
  const { acceptance, store, slots } = controlled("controls-two");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-two"), { "a.txt": "0\n" });
  const trees = ["a", "b", "c"].map((name) => {
    const tree = join(ROOM_HOME, "..", `controls-two-${name}`);
    rmSync(tree, { recursive: true, force: true });
    git(repo, "worktree", "add", "-q", "-b", name, tree);
    return tree;
  });
  const heads = ["a", "b", "c"].map((name, i) => committed(store, name, trees[i], { "a.txt": `${name}\n` }));
  const [ofA, ofB] = (await Promise.all([acceptance.copy("a"), acceptance.copy("b")])).map(placeIn);
  assert.notEqual(ofA, ofB);
  assert.deepEqual(
    [ofA, ofB].map((place) => textAt(place, "a.txt")),
    ["a\n", "b\n"],
  );
  assert.deepEqual([git(ofA, "rev-parse", "HEAD"), git(ofB, "rev-parse", "HEAD")], heads.slice(0, 2));
  assert.equal(placeIn(await acceptance.copy("a")), ofA, "a writer's own control worktree was not its own again");
  assert.equal(placeIn(await acceptance.copy("c")), ofB, "the third writer did not take the one least recently used");
  assert.equal(textAt(ofB, "a.txt"), "c\n");
  assert.equal(textAt(ofA, "a.txt"), "a\n", "the third writer moved the other's control worktree");
  assert.equal(slots().length, 2);
});

test("a check that finds every control worktree of its repository in use waits for one, and never takes one in use, however long ago it was used", async (t) => {
  const { acceptance, store, slots } = controlled("controls-wait");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-wait"), { "a.txt": "0\n" });
  const trees = ["a", "b", "c"].map((name) => {
    const tree = join(ROOM_HOME, "..", `controls-wait-${name}`);
    rmSync(tree, { recursive: true, force: true });
    git(repo, "worktree", "add", "-q", "-b", name, tree);
    return tree;
  });
  const heads = ["a", "b", "c"].map((name, i) => committed(store, name, trees[i], { "a.txt": `${name}\n` }));
  const [ofA, ofB] = [placeIn(await acceptance.copy("a")), placeIn(await acceptance.copy("b"))];
  // a's control worktree, the one least recently used, is in use while git moves it
  let hold = holdGit(t, ["checkout"]);
  committed(store, "a", trees[0], { "a.txt": "a2\n" });
  const again = acceptance.copy("a");
  await hold.reached();
  assert.equal(placeIn(await acceptance.copy("c")), ofB, "the third writer took the control worktree in use");
  hold.release();
  assert.equal(placeIn(await again), ofA);
  assert.equal(textAt(ofA, "a.txt"), "a2\n");
  // both in use: the third waits until one is let go
  hold = holdGit(t, ["checkout"], 2);
  committed(store, "a", trees[0], { "a.txt": "a3\n" });
  committed(store, "b", trees[1], { "a.txt": "b3\n" });
  const both = [acceptance.copy("a"), acceptance.copy("b")];
  await hold.reached();
  const third = acceptance.copy("c");
  assert.ok(await pending(third), "the third check did not wait");
  hold.release();
  const places = (await Promise.all([...both, third])).map(placeIn);
  assert.equal(new Set(places).size, 2);
  assert.equal(git(places[2], "rev-parse", "HEAD"), heads[2]);
  assert.equal(slots().length, 2);
});

test("a control worktree taken by another writer links that writer's installed dependencies, not the last one's, which git keeps as ignored, in whatever folder the last one worked; one whose link to them cannot go is not taken", async (t) => {
  const { acceptance, store } = controlled("controls-links");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-links"), { "a.txt": "0\n", ".gitignore": "node_modules\n" });
  // the second writer works in a folder below the top
  const trees = ["one", "two", "three"].map((name) => {
    const tree = join(ROOM_HOME, "..", `controls-links-${name}`);
    rmSync(tree, { recursive: true, force: true });
    git(repo, "worktree", "add", "-q", "-b", name, tree);
    const cwd = name === "two" ? join(tree, "sub") : tree;
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    committed(store, name, cwd, { "a.txt": `${name}\n` });
    return cwd;
  });
  const first = placeIn(await acceptance.copy("one"));
  assert.equal(readlinkSync(join(first, "node_modules")), join(trees[0], "node_modules"));
  const second = placeIn(await acceptance.copy("two"));
  assert.equal(readlinkSync(join(second, "node_modules")), join(trees[1], "node_modules"));
  const third = placeIn(await acceptance.copy("three"));
  assert.equal(third, first, "the third writer did not take the first one's control worktree");
  assert.equal(readlinkSync(join(third, "node_modules")), join(trees[2], "node_modules"));
  // the first writer, at the top, takes the second's
  committed(store, "one", trees[0], { "a.txt": "one again\n" });
  assert.equal(placeIn(await acceptance.copy("one")), dirname(second));
  assert.equal(
    lstatSync(join(second, "node_modules"), { throwIfNoEntry: false }),
    undefined,
    "the second's link stayed",
  );
  assert.equal(readlinkSync(join(dirname(second), "node_modules")), join(trees[0], "node_modules"));
  // a link gone by other hands leaves the control worktree to be taken
  rmSync(join(third, "node_modules"));
  committed(store, "two", trees[1], { "a.txt": "two again\n" });
  assert.equal(placeIn(await acceptance.copy("two")), join(third, "sub"));
  // a link held where it is leaves it to the sweep, and the check gets a new one
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", (at: fs.PathLike) => {
    if (String(at) === join(third, "sub", "node_modules"))
      throw Object.assign(new Error("EPERM: held"), { code: "EPERM" });
    return unlink(at);
  });
  committed(store, "two", trees[1], { "a.txt": "two once more\n" });
  const fresh = placeIn(await acceptance.copy("two"));
  assert.notEqual(fresh, join(third, "sub"), "a control worktree whose link could not go was taken");
  assert.equal(readlinkSync(join(fresh, "node_modules")), join(trees[1], "node_modules"));
});

test("a control worktree links the main checkout's installed dependencies where the writer's folder has none, and leaves a folder the commit holds by such a name as it is", async () => {
  const { acceptance, store } = controlled("controls-main-links");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-main-links"), {
    "a.txt": "0\n",
    ".gitignore": "node_modules\n",
    "venv/kept.txt": "tracked\n",
  });
  mkdirSync(join(repo, "node_modules"));
  const tree = join(ROOM_HOME, "..", "controls-main-links-tree");
  rmSync(tree, { recursive: true, force: true });
  git(repo, "worktree", "add", "-q", "-b", "bare-deps", tree);
  committed(store, "writer", tree, { "a.txt": "1\n" });
  const place = placeIn(await acceptance.copy("writer"));
  assert.equal(readlinkSync(join(place, "node_modules")), join(repo, "node_modules"));
  assert.equal(lstatSync(join(place, "venv")).isSymbolicLink(), false);
  assert.equal(textAt(place, "venv", "kept.txt"), "tracked\n");
  // a writer with its own installed dependencies gets those
  const own = join(ROOM_HOME, "..", "controls-main-links-own");
  rmSync(own, { recursive: true, force: true });
  git(repo, "worktree", "add", "-q", "-b", "own-deps", own);
  mkdirSync(join(own, "node_modules"));
  committed(store, "own", own, { "a.txt": "2\n" });
  assert.equal(readlinkSync(join(placeIn(await acceptance.copy("own")), "node_modules")), join(own, "node_modules"));
});

test("a writer in a worktree of a bare repository gets no links from the folder the repository lies in", async () => {
  const { acceptance, store } = controlled("controls-bare");
  const top = join(ROOM_HOME, "..", "controls-bare");
  const source = repoWith(join(top, "source"), { "a.txt": "0\n", ".gitignore": "node_modules\n" });
  const bare = join(top, "project.git");
  rmSync(bare, { recursive: true, force: true });
  git(top, "clone", "-q", "--bare", source, bare);
  mkdirSync(join(top, "node_modules"), { recursive: true });
  const tree = join(top, "work");
  rmSync(tree, { recursive: true, force: true });
  git(bare, "worktree", "add", "-q", "-b", "work", tree);
  committed(store, "writer", tree, { "a.txt": "1\n" });
  const place = placeIn(await acceptance.copy("writer"));
  assert.equal(textAt(place, "a.txt"), "1\n");
  assert.equal(lstatSync(join(place, "node_modules"), { throwIfNoEntry: false }), undefined);
});

test("a check of a commit the repository does not hold, or of a writer whose folder and project are both gone, makes no control worktree and says why; one git cannot make is let go", async (t) => {
  const repo = repoWith(join(ROOM_HOME, "..", "controls-refused"), { "a.txt": "0\n" });
  const { acceptance, store, slots } = controlled("controls-refused");
  store.noteStart("unknown", repo, git(repo, "rev-parse", "HEAD"));
  store.noteTurnEnd("unknown", "0123456789abcdef0123456789abcdef01234567", true);
  assert.match(
    await acceptance.copy("unknown"),
    /^No copy of unknown's work: the repository holds no commit 01234567\./,
  );
  const tree = join(ROOM_HOME, "..", "controls-refused-tree");
  rmSync(tree, { recursive: true, force: true });
  git(repo, "worktree", "add", "-q", "-b", "refused", tree);
  committed(store, "lone", tree, { "a.txt": "1\n" });
  git(repo, "worktree", "remove", "--force", tree);
  assert.match(await acceptance.copy("lone"), /^No copy of lone's work: the writer's folder is gone\./);
  const loose = join(ROOM_HOME, "..", "controls-refused-loose");
  mkdirSync(loose, { recursive: true });
  store.noteStart("loose", loose, "a0");
  store.noteTurnEnd("loose", git(repo, "rev-parse", "HEAD"), true);
  assert.match(await acceptance.copy("loose"), /^No copy of loose's work: git rev-parse failed\./);
  assert.deepEqual(slots(), []);
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  committed(store, "writer", repo, { "a.txt": "2\n" });
  const admin = join(repo, ".git", "worktrees");
  mkdirSync(admin, { recursive: true });
  chmodSync(admin, 0o555);
  // the prune after the failed copy may take the emptied folder
  t.after(() => existsSync(admin) && chmodSync(admin, 0o755));
  await assert.rejects(acceptance.copy("writer"), /the copy of [0-9a-f]{8} failed/);
  await acceptance.drain(10_000);
  assert.deepEqual(slots(), [], "a control worktree git could not make was kept");
});

test("a writer's own worktree is read clean by the repository's own attributes, a file git writes with CRLF there; a writer whose own worktree cannot be read is checked in a control worktree, said in the log, and one in none is too, with nothing said", async () => {
  const repo = repoWith(join(ROOM_HOME, "..", "own-attrs"), {
    ".gitattributes": "*.txt text eol=crlf\n",
    "a.txt": "x\n",
  });
  let own: { folder: string; busy: boolean } | null | Error = { folder: repo, busy: false };
  const { acceptance, store, logs } = controlled("own-attrs", null, async () => {
    if (own instanceof Error) throw own;
    return own;
  });
  committed(store, "writer", repo, { "a.txt": "x\ny\n" });
  rmSync(join(repo, "a.txt"));
  git(repo, "checkout", "--", "a.txt");
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "x\r\ny\r\n");
  // a file whose time changed is read whole by git, not taken as unchanged by its time and size
  utimesSync(join(repo, "a.txt"), new Date(2026, 0, 1), new Date(2026, 0, 1));
  assert.match(await acceptance.copy("writer"), /in its own worktree/);
  own = new Error("the app did not answer");
  assert.match(await acceptance.copy("writer"), /^A copy of writer's work at /);
  assert.match(logs.join("\n"), /acceptance: writer's own worktree was not read: the app did not answer/);
  logs.length = 0;
  own = null;
  assert.match(await acceptance.copy("writer"), /^A copy of writer's work at /);
  assert.deepEqual(logs, []);
});

test("a control worktree is checked out by the repository's own attributes, made or moved: text stays LF under core.autocrlf where they say eol=lf, and a file they call binary is not converted", async () => {
  const { acceptance, store } = controlled("controls-eol");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-eol"), {
    ".gitattributes": "* text=auto eol=lf\n*.dat binary\n",
    "a.txt": "x\ny\n",
    "d.dat": "p\nq\n",
  });
  git(repo, "config", "core.autocrlf", "true");
  for (const round of ["1", "2"]) {
    committed(store, "writer", repo, { "a.txt": `x\ny\n${round}\n`, "d.dat": `p\nq\n${round}\n` });
    const place = placeIn(await acceptance.copy("writer"));
    assert.equal(readFileSync(join(place, "a.txt"), "utf8"), `x\ny\n${round}\n`, `text in round ${round}`);
    assert.equal(readFileSync(join(place, "d.dat"), "utf8"), `p\nq\n${round}\n`, `binary in round ${round}`);
  }
});

test(
  "a control worktree git cannot move to the head, or cannot clean, is let go, and the check gets a new one at the head, clean",
  {
    skip:
      (process.platform === "win32" || process.getuid?.() === 0) &&
      "Windows keeps no POSIX mode bits, and root writes in any folder",
  },
  async (t) => {
    const { acceptance, store, slots } = controlled("controls-stuck");
    const repo = repoWith(join(ROOM_HOME, "..", "controls-stuck"), { "a.txt": "0\n", "d/f.txt": "0\n" });
    const writable = () => execFileSync("chmod", ["-R", "u+w", CONTROLS_DIR]);
    t.after(writable);
    committed(store, "writer", repo, { "d/f.txt": "1\n" });
    const first = placeIn(await acceptance.copy("writer"));
    // a folder of the commit git cannot write in
    chmodSync(join(first, "d"), 0o555);
    committed(store, "writer", repo, { "d/f.txt": "2\n" });
    const second = placeIn(await acceptance.copy("writer"));
    assert.notEqual(second, first);
    assert.equal(readFileSync(join(second, "d", "f.txt"), "utf8"), "2\n");
    // a file left by a check in a folder git cannot clean
    mkdirSync(join(second, "u"));
    writeFileSync(join(second, "u", "left.txt"), "left\n");
    chmodSync(join(second, "u"), 0o555);
    committed(store, "writer", repo, { "a.txt": "3\n" });
    const third = placeIn(await acceptance.copy("writer"));
    assert.notEqual(third, second);
    assert.equal(existsSync(join(third, "u")), false);
    assert.equal(readFileSync(join(third, "a.txt"), "utf8"), "3\n");
    // what the room could not delete goes at a sweep once it can
    await acceptance.drain(10_000);
    writable();
    await acceptance.expireControls(new Date(0));
    assert.deepEqual(
      slots().map((slot) => slot.slotDir),
      [dirname(third)],
    );
  },
);

test("a control worktree a program holds, which cannot be moved to the head nor moved aside, is marked stale and another takes its place, which the next check reuses; once the repository's are all held, a check says so and makes none", async (t) => {
  const { acceptance, store, slots, logs } = controlled("controls-held");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-held"), { "a.txt": "0\n" });
  const rename = fs.renameSync;
  const held = new Set<string>();
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (held.has(String(from)))
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: "EBUSY" });
    return rename(from, to);
  });
  /** The control worktree at `place` held by a program: git can no longer use it, nor can it be renamed. */
  const hold = (place: string) => {
    rmSync(join(place, ".git"));
    held.add(dirname(place));
  };
  committed(store, "writer", repo, { "a.txt": "1\n" });
  const first = placeIn(await acceptance.copy("writer"));
  hold(first);
  committed(store, "writer", repo, { "a.txt": "2\n" });
  const second = placeIn(await acceptance.copy("writer"));
  assert.notEqual(second, first);
  assert.equal(textAt(second, "a.txt"), "2\n");
  committed(store, "writer", repo, { "a.txt": "3\n" });
  assert.equal(placeIn(await acceptance.copy("writer")), second, "the check after did not reuse the new one");
  assert.equal(existsSync(first), true, "a control worktree a program holds went");
  assert.match(logs.join("\n"), /is held and stays for a later sweep/);
  hold(second);
  committed(store, "writer", repo, { "a.txt": "4\n" });
  const refused = await acceptance.copy("writer");
  assert.match(refused, /held by programs still running in them/);
  // another writer is refused too, until the programs let go and GC takes them
  committed(store, "other", repo, { "a.txt": "5\n" });
  assert.match(await acceptance.copy("other"), /held by programs still running in them/);
  assert.equal(slots().length, 2, "a third control worktree was made while two were held");
  held.clear();
  await acceptance.expireControls(new Date(0));
  assert.deepEqual(slots(), []);
  assert.deepEqual([existsSync(first), existsSync(second)], [false, false], "a control worktree let go stayed");
  const fresh = placeIn(await acceptance.copy("other"));
  assert.equal(textAt(fresh, "a.txt"), "5\n");
});

test(
  "a repository on another volume than the room home gets its control worktrees beside it, above any git worktree that holds it; where no folder there can take them they go in the room's, said in the log",
  SECOND_VOLUME,
  async (t) => {
    const top = otherVolume(t, "beside");
    if (!top) return t.skip("no second volume a test may write");
    rmSync(CONTROLS_DIR, { recursive: true, force: true });
    const { acceptance, store, logs, slots } = controlled("controls-beside");
    const outer = repoWith(join(top, "outer"), { "o.txt": "o\n" });
    const repo = repoWith(join(outer, "inner"), { "a.txt": "0\n" });
    committed(store, "writer", repo, { "a.txt": "1\n" });
    const place = placeIn(await acceptance.copy("writer"));
    assert.equal(dirname(dirname(place)), join(top, CONTROLS_BESIDE), place);
    assert.equal(statSync(place).dev, statSync(repo).dev);
    assert.deepEqual(logs, []);

    const locked = mkdtempSync(join(top, "locked-"));
    const shut = repoWith(join(locked, "p"), { "a.txt": "0\n" });
    committed(store, "shut", shut, { "a.txt": "1\n" });
    chmodSync(locked, 0o555);
    const inRoom = placeIn(await acceptance.copy("shut"));
    assert.ok(inRoom.startsWith(CONTROLS_DIR), inRoom);
    assert.match(logs.join("\n"), new RegExp(`could not place a control worktree on the volume of ${shut}`));
    chmodSync(locked, 0o755);

    // what lies beside the repository that no control worktree is goes at a sweep
    const stray = join(top, CONTROLS_BESIDE, "loose");
    mkdirSync(stray);
    await acceptance.expireControls(new Date(0));
    assert.equal(existsSync(stray), false, "a folder beside the repository that no slot names stayed");
    assert.equal(existsSync(place), true);
    // retired, the folder beside the repository goes with its last control worktree
    await acceptance.expireControls(new Date(Date.now() + 86_400_000));
    assert.deepEqual(slots(), []);
    assert.equal(existsSync(join(top, CONTROLS_BESIDE)), false, "the folder beside the repository stayed");
  },
);

test(
  "a control worktree being made when the room went down is known to the next room, which retires it once idle, beside the repository too",
  SECOND_VOLUME,
  async (t) => {
    const top = otherVolume(t, "cut");
    if (!top) return t.skip("no second volume a test may write");
    const first = controlled("controls-cut");
    const repo = repoWith(join(top, "repo"), { "a.txt": "0\n" });
    committed(first.store, "writer", repo, { "a.txt": "1\n" });
    // the room goes down while git makes the worktree, and never hears back
    const hold = holdGit(t, ["worktree", "add"]);
    void first.acceptance.copy("writer");
    await hold.reached();
    const beside = join(top, CONTROLS_BESIDE);
    assert.equal(readdirSync(beside).length, 1);
    const next = controlled("controls-cut");
    await next.acceptance.expireControls(new Date(Date.now() + DAY));
    assert.equal(
      existsSync(beside),
      false,
      "a control worktree being made when the room went down stayed beside the repository",
    );
  },
);

test("a writer whose folder is gone, its worktree let go, is checked from its project's repository at the commit its turn made", async () => {
  const repo = repoWith(join(ROOM_HOME, "..", "controls-gone"), { "a.txt": "0\n" });
  const { acceptance, store } = controlled("controls-gone", repo);
  const tree = join(ROOM_HOME, "..", "controls-gone-tree");
  rmSync(tree, { recursive: true, force: true });
  git(repo, "worktree", "add", "-q", "-b", "gone", join(tree));
  mkdirSync(join(tree, "sub"));
  writeFileSync(join(tree, "sub", "s.txt"), "s\n");
  git(tree, "add", "-A");
  git(tree, "commit", "-qm", "sub");
  store.noteStart("writer", join(tree, "sub"), git(tree, "rev-parse", "HEAD"));
  writeFileSync(join(tree, "sub", "s.txt"), "t\n");
  git(tree, "commit", "-qam", "work");
  const head = git(tree, "rev-parse", "HEAD");
  store.noteTurnEnd("writer", head, true);
  git(repo, "worktree", "remove", "--force", tree);
  const place = placeIn(await acceptance.copy("writer"));
  assert.equal(git(place, "rev-parse", "HEAD"), head);
  assert.equal(textAt(place, "sub", "s.txt"), "t\n");
});

test("the control worktrees in use stay at most the most the room keeps across repositories, the least recently used going first, but one in use", async (t) => {
  const { acceptance, store, slots } = controlled("controls-most");
  const repos = Array.from({ length: Math.ceil(settings.controlsMost / 2) + 1 }, (_, i) =>
    repoWith(join(ROOM_HOME, "..", `controls-most-${i}`), { "a.txt": "0\n" }),
  );
  const made: string[] = [];
  for (const [i, repo] of repos.entries())
    for (const writer of [`w${i}a`, `w${i}b`]) {
      const tree = join(ROOM_HOME, "..", `controls-most-${writer}`);
      rmSync(tree, { recursive: true, force: true });
      git(repo, "worktree", "add", "-q", "-b", writer, tree);
      committed(store, writer, tree, { "a.txt": `${writer}\n` });
      made.push(placeIn(await acceptance.copy(writer)));
    }
  await acceptance.drain(10_000);
  const kept = slots().filter((slot) => slot.state === "active");
  assert.equal(kept.length, settings.controlsMost);
  const gone = made.slice(0, made.length - settings.controlsMost);
  assert.deepEqual(
    gone.map((place) => existsSync(place)),
    gone.map(() => false),
    "the least recently used stayed",
  );
  assert.ok(made.slice(-settings.controlsMost).every((place) => existsSync(place)));
  assert.ok(!worktreeList(repos[0]).some((tree) => gone.includes(tree)), "a retired one stayed in git's worktree list");

  // the least recently used is in use when a new one is made: the next one goes in its place
  const oldest = made[made.length - settings.controlsMost];
  const owner = `w${Math.floor((made.length - settings.controlsMost) / 2)}${(made.length - settings.controlsMost) % 2 ? "b" : "a"}`;
  const ownerTree = join(ROOM_HOME, "..", `controls-most-${owner}`);
  const hold = holdGit(t, ["checkout"]);
  const ownerHead = committed(store, owner, ownerTree, { "a.txt": `${owner} again\n` });
  const reused = acceptance.copy(owner);
  await hold.reached();
  const extra = repoWith(join(ROOM_HOME, "..", "controls-most-extra"), { "a.txt": "0\n" });
  committed(store, "extra", extra, { "a.txt": "1\n" });
  await acceptance.copy("extra");
  hold.release();
  assert.equal(placeIn(await reused), oldest);
  assert.equal(git(oldest, "rev-parse", "HEAD"), ownerHead);
  await acceptance.drain(10_000);
  assert.equal(existsSync(made[made.length - settings.controlsMost + 1]), false, "the next least recently used stayed");
  assert.equal(slots().filter((slot) => slot.state === "active").length, settings.controlsMost);
});

test("GC retires the control worktrees idle past the keep, held ones once let go, those half deleted, those whose folder or repository went, and folders no slot names, deleting each off the event loop and pruning git's worktree list; once the room stopped it starts none", async (t) => {
  rmSync(CONTROLS_DIR, { recursive: true, force: true });
  const { acceptance, store, slots } = controlled("controls-sweep");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-sweep"), {
    "a.txt": "0\n",
    ".gitignore": "node_modules\nLibrary/\n",
  });
  const tree = join(ROOM_HOME, "..", "controls-sweep-tree");
  rmSync(tree, { recursive: true, force: true });
  git(repo, "worktree", "add", "-q", "-b", "sweep", tree);
  const deps = join(tree, "node_modules");
  mkdirSync(deps);
  writeFileSync(join(deps, "kept.js"), "kept\n");
  committed(store, "writer", tree, { "a.txt": "1\n" });
  const idle = placeIn(await acceptance.copy("writer"));
  const folders = Array.from({ length: 100 }, (_, i) => join("Library", `c${i}`));
  writeFiles(
    idle,
    Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [join(folders[i % 100], `${i}.bin`), "x"])),
  );
  // a folder no slot names, with a link to the installed dependencies
  const loose = join(CONTROLS_DIR, "loose");
  mkdirSync(join(loose, "tree"), { recursive: true });
  symlinkSync(deps, join(loose, "tree", "node_modules"));

  assert.equal(await acceptance.expireControls(new Date(Date.now() - 86_400_000)), 1, "only the loose folder goes");
  assert.equal(existsSync(loose), false);
  assert.equal(readFileSync(join(deps, "kept.js"), "utf8"), "kept\n", "a deletion followed the link");
  assert.equal(existsSync(idle), true, "a control worktree in its keep went");

  // held by a program, it stays, stale
  const rename = fs.renameSync;
  const renaming = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from) === dirname(idle)) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
    return rename(from, to);
  });
  assert.equal(await acceptance.expireControls(new Date(Date.now() + 86_400_000)), 0);
  assert.equal(existsSync(idle), true);
  renaming.mock.restore();

  // let go, it is moved aside and git's list pruned at once; a deletion cut short is finished by the next sweep
  const rm = fs.promises.rm;
  let cut = true;
  let aside = "";
  const samples = () => folders.map((folder, i) => join(aside, "tree", folder, `${i}.bin`));
  let [turns, partly] = [0, 0];
  t.mock.method(fs.promises, "rm", async (...args: Parameters<typeof rm>) => {
    if (cut) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
    if (args[0] !== aside) return rm(...args);
    // only while this folder is deleted: each turn of the loop looks for files gone from a tree still there
    let turn = setImmediate(function look() {
      turns += 1;
      if (existsSync(join(aside, "tree")) && samples().some((file) => !existsSync(file))) partly += 1;
      turn = setImmediate(look);
    });
    try {
      return await rm(...args);
    } finally {
      clearImmediate(turn);
    }
  });
  assert.equal(await acceptance.expireControls(new Date(0)), 0);
  assert.equal(existsSync(idle), false, "the control worktree was not moved aside");
  assert.ok(!worktreeList(repo).includes(idle), "git still lists it");
  aside = slots()[0].slotDir;
  assert.ok(samples().every((file) => existsSync(file)));
  assert.equal(await acceptance.expireControls(new Date(0)), 0);
  assert.equal(slots()[0].slotDir, aside, "a folder set aside was moved again");
  cut = false;
  assert.equal(await acceptance.expireControls(new Date(0)), 1);
  t.diagnostic(`${partly} of ${turns} turns during the deletion saw the folder partly gone`);
  assert.ok(partly > 0, "the deletion held the event loop from its start to its end");
  assert.deepEqual(slots(), []);
  assert.equal(existsSync(CONTROLS_DIR), false, "the emptied control folder stayed");
  assert.equal(readFileSync(join(deps, "kept.js"), "utf8"), "kept\n");

  // a control worktree whose folder went, or whose repository went, is forgotten however recent
  committed(store, "writer", tree, { "a.txt": "2\n" });
  rmSync(dirname(placeIn(await acceptance.copy("writer"))), { recursive: true, force: true });
  assert.equal(await acceptance.expireControls(new Date(0)), 1);
  assert.deepEqual(slots(), []);
  committed(store, "writer", tree, { "a.txt": "3\n" });
  const orphan = placeIn(await acceptance.copy("writer"));
  rmSync(join(repo, ".git"), { recursive: true, force: true });
  assert.equal(await acceptance.expireControls(new Date(0)), 1);
  assert.equal(existsSync(dirname(orphan)), false);
  assert.deepEqual(slots(), []);

  acceptance.close();
  const after = join(CONTROLS_DIR, "loose-after-stop");
  mkdirSync(after, { recursive: true });
  assert.equal(await acceptance.expireControls(new Date()), 0);
  assert.equal(existsSync(after), true, "a sweep ran after the stop");
  rmSync(after, { recursive: true });
});

test("GC with no control folder retires nothing; a loose folder it cannot delete is said once in the log and leaves the others to go", async (t) => {
  rmSync(CONTROLS_DIR, { recursive: true, force: true });
  const { acceptance, store, logs } = controlled("controls-loose");
  assert.equal(await acceptance.expireControls(new Date()), 0);
  for (const name of ["a", "b"]) {
    const repo = repoWith(join(ROOM_HOME, "..", `controls-loose-${name}`), { "a.txt": "0\n" });
    committed(store, name, repo, { "a.txt": "1\n" });
    await acceptance.copy(name);
  }
  const [held, free] = ["loose-held", "loose-free"].map((name) => join(CONTROLS_DIR, name));
  for (const dir of [held, free]) mkdirSync(dir);
  const rm = fs.promises.rm;
  t.mock.method(fs.promises, "rm", async (...args: Parameters<typeof rm>) => {
    if (args[0] === held) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
    return rm(...args);
  });
  assert.equal(await acceptance.expireControls(new Date(0)), 1);
  assert.equal(existsSync(free), false);
  assert.equal(existsSync(held), true);
  assert.deepEqual(
    logs.filter((line) => line.includes(held)),
    [`acceptance: ${held} is left for a later sweep: EBUSY`],
  );
});

test("GC leaves a control worktree in use, however long ago it was last used", async (t) => {
  const { acceptance, store } = controlled("controls-sweep-use");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-sweep-use"), { "a.txt": "0\n" });
  committed(store, "writer", repo, { "a.txt": "1\n" });
  const first = placeIn(await acceptance.copy("writer"));
  const hold = holdGit(t, ["checkout"]);
  committed(store, "writer", repo, { "a.txt": "2\n" });
  const inUse = acceptance.copy("writer");
  await hold.reached();
  await acceptance.expireControls(new Date(Date.now() + DAY));
  hold.release();
  assert.equal(placeIn(await inUse), first, "the check did not get the control worktree it took");
  assert.equal(textAt(first, "a.txt"), "2\n");
});

test("GC retires no control worktree a check takes while the sweep deletes an earlier one", async (t) => {
  rmSync(CONTROLS_DIR, { recursive: true, force: true });
  const first = controlled("controls-race");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-race"), { "a.txt": "0\n" });
  for (const writer of ["a", "b"]) {
    committed(first.store, writer, repo, { "a.txt": `${writer}1\n` });
    placeIn(await first.acceptance.copy(writer));
  }
  first.acceptance.close();
  // the next room reads both as last used two days ago, past a keep of one
  const at = new Date(Date.now() - 2 * DAY).toISOString();
  writeFileSync(
    join(ROOM_HOME, "controls-race", "controls.json"),
    JSON.stringify(first.slots().map((slot) => ({ ...slot, at }))),
  );
  const { acceptance, store } = controlled("controls-race");
  const hold = holdGit(t, ["worktree", "prune"]);
  const sweep = acceptance.expireControls(new Date(Date.now() - DAY));
  await hold.reached();
  committed(store, "b", repo, { "a.txt": "b2\n" });
  const place = placeIn(await acceptance.copy("b"));
  hold.release();
  const went = await sweep;
  assert.equal(existsSync(place) && textAt(place, "a.txt"), "b2\n", "the control worktree just handed out went");
  assert.equal(went, 1);
});

test("a sweep under way when the room stops ends the deletion it began and begins no other", async (t) => {
  rmSync(CONTROLS_DIR, { recursive: true, force: true });
  const { acceptance, store } = controlled("controls-stop");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-stop"), { "a.txt": "0\n" });
  const places: string[] = [];
  for (const writer of ["a", "b"]) {
    committed(store, writer, repo, { "a.txt": `${writer}1\n` });
    places.push(placeIn(await acceptance.copy(writer)));
  }
  const hold = holdGit(t, ["worktree", "prune"]);
  const sweep = acceptance.expireControls(new Date(Date.now() + DAY));
  await hold.reached();
  acceptance.close();
  hold.release();
  const went = await sweep;
  assert.deepEqual(
    places.map((place) => existsSync(place)),
    [false, true],
    "a deletion began after the stop",
  );
  assert.equal(went, 1);
});

test("a control worktree a project's removal is taking out, or took out, while a sweep runs is deleted and counted once", async (t) => {
  rmSync(CONTROLS_DIR, { recursive: true, force: true });
  const { acceptance, store } = controlled("controls-once");
  const made = async (name: string) => {
    const repo = repoWith(join(ROOM_HOME, "..", `controls-once-${name}`), { "a.txt": "0\n" });
    committed(store, name, repo, { "a.txt": "1\n" });
    return { repo, place: placeIn(await acceptance.copy(name)) };
  };
  // under way: the removal's deletion of the first is held when the sweep comes to it
  const [taken, idle] = [await made("a"), await made("b")];
  const rm = fs.promises.rm;
  let free = () => {};
  const freed = new Promise<void>((done) => (free = done));
  let deleting = () => {};
  const began = new Promise<void>((done) => (deleting = done));
  const removing = t.mock.method(fs.promises, "rm", async (...args: Parameters<typeof rm>) => {
    if (String(args[0]).startsWith(`${dirname(taken.place)}.removing`)) {
      deleting();
      await freed;
    }
    return rm(...args);
  });
  acceptance.retireProject(taken.repo);
  await began;
  const sweep = acceptance.expireControls(new Date(Date.now() + DAY));
  free();
  assert.equal(await sweep, 1, "the sweep counted one the removal was taking out");
  removing.mock.restore();
  assert.deepEqual([existsSync(taken.place), existsSync(idle.place)], [false, false]);

  // done: the removal took out the second while the sweep deleted the first
  const [swept, gone] = [await made("c"), await made("d")];
  const hold = holdGit(t, ["worktree", "prune"]);
  const second = acceptance.expireControls(new Date(Date.now() + DAY));
  await hold.reached();
  acceptance.retireProject(gone.repo);
  await acceptance.drain(10_000);
  assert.equal(existsSync(gone.place), false);
  hold.release();
  assert.equal(await second, 1, "the sweep counted one the removal took out");
  assert.equal(existsSync(swept.place), false);
});

test("the wait for control worktrees being deleted at the room's stop ends at its bound, and a deletion that ends after the room home moved writes nothing in its old place", async (t) => {
  const { acceptance, store, slots } = controlled("controls-drain");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-drain"), { "a.txt": "0\n" });
  committed(store, "writer", repo, { "a.txt": "1\n" });
  placeIn(await acceptance.copy("writer"));
  const rm = fs.promises.rm;
  let release = () => {};
  const hang = new Promise<void>((done) => (release = done));
  let deleting = () => {};
  const began = new Promise<void>((done) => (deleting = done));
  t.mock.method(fs.promises, "rm", async (...args: Parameters<typeof rm>) => {
    deleting();
    await hang;
    return rm(...args);
  });
  const sweep = acceptance.expireControls(new Date(Date.now() + 86_400_000));
  await began;
  acceptance.close();
  // the deletion ends long after the bound
  const late = setTimeout(release, 4000);
  const start = Date.now();
  await acceptance.drain(200);
  assert.ok(Date.now() - start < 2000, `the wait took ${Date.now() - start} ms`);
  clearTimeout(late);
  assert.equal(slots()[0]?.state, "removing", "the control worktree was not marked set aside before the wait ended");
  const moved = `${join(ROOM_HOME, "controls-drain")}.moved`;
  fs.renameSync(join(ROOM_HOME, "controls-drain"), moved);
  release();
  await sweep;
  assert.equal(existsSync(join(ROOM_HOME, "controls-drain")), false, "the deletion wrote its record in the old place");
  rmSync(moved, { recursive: true, force: true });
});

test("no seat starts in an acceptance control worktree, in the room's control folder or beside a repository", () => {
  for (const cwd of [
    join(CONTROLS_DIR, "repo-1a2b3c4d-0a1b2c3d", "tree"),
    join(ROOM_HOME, "..", CONTROLS_BESIDE, "x", "tree", "src"),
  ])
    assert.throws(() => checkPlacement("peer", "claude-peer", cwd), /an acceptance control worktree/, cwd);
  assert.doesNotThrow(() => checkPlacement("peer", "claude-peer", join(ROOM_HOME, "..", "controls-elsewhere")));
});

test("controls.json is read for the entries that are control worktrees in a control folder, and as none where it is not a list", () => {
  const dir = join(ROOM_HOME, "controls-torn");
  mkdirSync(dir, { recursive: true });
  const good = {
    id: "r-1",
    repoKey: "r",
    ownerKey: "w",
    slotDir: join(CONTROLS_DIR, "r-1"),
    commonDir: "/x/.git",
    at: "2026-01-01T00:00:00.000Z",
    state: "active",
    linked: ["node_modules"],
  };
  writeFileSync(
    join(dir, "controls.json"),
    JSON.stringify([
      good,
      null,
      { ...good, id: 1 },
      { ...good, state: "gone" },
      { ...good, linked: "node_modules" },
      { ...good, linked: [1] },
      // a folder in no control folder, which a sweep or the room's removal would delete with what lies beside it
      { ...good, slotDir: join(ROOM_HOME, "..", "r-1") },
      { ...good, slotDir: join(CONTROLS_DIR, "nested", "r-1") },
    ]),
  );
  const beside = { ...good, slotDir: join(ROOM_HOME, "..", CONTROLS_BESIDE, "r-1") };
  assert.deepEqual(readControls(dir), [good]);
  writeFileSync(join(dir, "controls.json"), JSON.stringify([beside]));
  assert.deepEqual(readControls(dir), [beside]);
  writeFileSync(join(dir, "controls.json"), JSON.stringify({ slots: [good] }));
  assert.deepEqual(readControls(dir), []);
});

test(
  "a repository on another volume whose every folder above it, up to its volume's root or its edge, lies in a git worktree has its control worktrees in the room's; a folder git cannot be run in is passed over",
  { skip: process.platform === "win32" && "Windows reads volumes by drive root, not statSync().dev" },
  async (t) => {
    const { acceptance, store, logs } = controlled("controls-walk");
    const repo = repoWith(join(ROOM_HOME, "..", "controls-walk", "inner"), { "a.txt": "0\n" });
    const skipped = dirname(repo);
    const stat = fs.statSync;
    // the room home on a volume of its own, every other folder on one, or the folder of the repositories on one apart
    let edge = false;
    t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) => {
      const found = stat(...args) as fs.Stats;
      const at = String(args[0]);
      if (found) found.dev = at.startsWith(ROOM_HOME) ? 1 : edge && at.startsWith(skipped) ? 3 : 2;
      return found;
    });
    const execFile = childProcess.execFile;
    let answer: "true" | "fail" | null = "true";
    t.mock.method(childProcess, "execFile", (...args: Parameters<typeof execFile>) => {
      const argv = args[1] as readonly string[] | undefined;
      const done = args[args.length - 1] as (error: Error | null, out: string, err: string) => void;
      const cwd = (args[2] as { cwd?: string } | undefined)?.cwd;
      if (argv?.includes("--is-inside-work-tree") && (answer === "true" || cwd === skipped)) {
        if (answer === null) return void process.nextTick(() => done(null, "true\n", ""));
        const failed = answer === "fail" ? Object.assign(new Error("spawn EACCES"), { code: "EACCES" }) : null;
        process.nextTick(() => done(failed, failed ? "" : "true\n", ""));
        return undefined;
      }
      return (execFile as (...all: unknown[]) => unknown)(...args);
    });
    committed(store, "writer", repo, { "a.txt": "1\n" });
    assert.ok(placeIn(await acceptance.copy("writer")).startsWith(CONTROLS_DIR));
    assert.match(logs.join("\n"), /no folder above it on its volume lies outside a git worktree/);
    // the folder above the repositories, on another volume, is not taken however it is probed
    logs.length = 0;
    edge = true;
    answer = null;
    const third = repoWith(join(skipped, "third"), { "a.txt": "0\n" });
    committed(store, "third", third, { "a.txt": "1\n" });
    const walked = placeIn(await acceptance.copy("third"));
    assert.ok(walked.startsWith(CONTROLS_DIR), walked);
    assert.match(logs.join("\n"), /no folder above it on its volume lies outside a git worktree/);
    edge = false;
    answer = "fail";
    const other = repoWith(join(ROOM_HOME, "..", "controls-walk", "second"), { "a.txt": "0\n" });
    committed(store, "second", other, { "a.txt": "1\n" });
    const container = join(dirname(skipped), CONTROLS_BESIDE);
    t.after(() => rmSync(container, { recursive: true, force: true }));
    assert.equal(dirname(dirname(placeIn(await acceptance.copy("second")))), container);
  },
);

test("a project taken out of the room sets its repository's control worktrees aside at once, but one in use, and deletes them one at a time", async (t) => {
  const { acceptance, store, slots } = controlled("controls-project");
  const repo = repoWith(join(ROOM_HOME, "..", "controls-project"), { "a.txt": "0\n" });
  const trees = ["a", "b"].map((name) => {
    const tree = join(ROOM_HOME, "..", `controls-project-${name}`);
    rmSync(tree, { recursive: true, force: true });
    git(repo, "worktree", "add", "-q", "-b", name, tree);
    committed(store, name, tree, { "a.txt": `${name}\n` });
    return tree;
  });
  const [ofA, ofB] = [placeIn(await acceptance.copy("a")), placeIn(await acceptance.copy("b"))];
  const elsewhere = repoWith(join(ROOM_HOME, "..", "controls-project-other"), { "a.txt": "0\n" });
  committed(store, "other", elsewhere, { "a.txt": "1\n" });
  const ofOther = placeIn(await acceptance.copy("other"));
  const hold = holdGit(t, ["checkout"]);
  committed(store, "a", trees[0], { "a.txt": "a2\n" });
  const inUse = acceptance.copy("a");
  await hold.reached();
  assert.equal(acceptance.retireProject(repo), 1);
  assert.equal(existsSync(ofB), false, "the idle control worktree was not set aside at once");
  hold.release();
  assert.equal(placeIn(await inUse), ofA);
  assert.equal(textAt(ofA, "a.txt"), "a2\n");
  await acceptance.drain(10_000);

  committed(store, "b", trees[1], { "a.txt": "b2\n" });
  await acceptance.copy("b");
  const rm = fs.promises.rm;
  let running = 0;
  let most = 0;
  t.mock.method(fs.promises, "rm", async (...args: Parameters<typeof rm>) => {
    most = Math.max(most, (running += 1));
    await new Promise((done) => setTimeout(done, 50));
    return rm(...args).finally(() => (running -= 1));
  });
  assert.equal(acceptance.retireProject(repo), 2);
  await acceptance.drain(10_000);
  assert.equal(most, 1, "two deletions ran at once");
  assert.deepEqual(
    slots().map((slot) => slot.slotDir),
    [dirname(ofOther)],
  );
  assert.equal(existsSync(ofOther), true, "another repository's control worktree went");
});

test("a control worktree whose git link went is made anew, never moving the checkout of a repository that holds it", async (t) => {
  const base = dirname(ROOM_HOME);
  // the room home inside the project's own checkout, as in a home kept under git
  rmSync(join(base, ".git"), { recursive: true, force: true });
  t.after(() => rmSync(join(base, ".git"), { recursive: true, force: true }));
  writeFileSync(join(base, ".gitignore"), "*\n!a.txt\n!.gitignore\n");
  writeFileSync(join(base, "a.txt"), "0\n");
  git(base, "init", "-q", "-b", "main");
  git(base, "add", "a.txt", ".gitignore");
  git(base, "commit", "-qm", "start");
  const { acceptance, store } = controlled("controls-inside");
  store.noteStart("writer", base, git(base, "rev-parse", "HEAD"));
  const turn = (text: string) => {
    writeFileSync(join(base, "a.txt"), text);
    git(base, "commit", "-qam", text);
    store.noteTurnEnd("writer", git(base, "rev-parse", "HEAD"), true);
  };
  turn("1\n");
  const first = placeIn(await acceptance.copy("writer"));
  rmSync(join(first, ".git"));
  turn("2\n");
  const second = placeIn(await acceptance.copy("writer"));
  assert.equal(textAt(second, "a.txt"), "2\n");
  assert.equal(git(base, "symbolic-ref", "HEAD"), "refs/heads/main", "the project's checkout was moved off its branch");
});
