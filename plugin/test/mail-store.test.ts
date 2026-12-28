import signals from "../shared/signals.json";
import { shipSql } from "./support/room";
import fs, { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import config from "../shared/mail.json";
import { readSettled } from "../server/coordination/archive";
import { MailStore, type NewMessage } from "../server/coordination/store";
import { StoreError, storeStats } from "../server/sqlite";
import { removedAtExit } from "./support/exit";
import { pagesWritten, plansOf, statementsRun } from "./support/plans";

const base = mkdtempSync(join(tmpdir(), "seatwork-mail-store-"));
removedAtExit(base);

shipSql();

const NOW = "2026-10-14T01:00:00.000Z";
let folders = 0;
/** A store of its own, with a clock that moves a second at every reading. */
function fresh(): { store: MailStore; dir: string } {
  const dir = join(base, `store-${(folders += 1)}`);
  let tick = Date.parse("2026-10-14T00:00:00Z");
  return { store: new MailStore(dir, 2000, () => new Date((tick += 1000))), dir };
}

const WORDS = new Set([...signals.signals, ...signals.room, ...signals.notices].map((row) => row.name));

const mail = (sender: string, subject: string, extra: Partial<NewMessage> = {}): NewMessage => ({
  sender,
  senderRole: "peer",
  signal: WORDS.has(subject.split(":")[0]) ? subject.split(":")[0] : "",
  subject,
  body: "the offset index is rebuilt on every append",
  needs: "nothing",
  fingerprint: `${sender}|${subject}`,
  ...extra,
});

test("a message is stored once with a line per recipient, and a thread of its own when it joins none", () => {
  const { store } = fresh();
  const first = store.insert(mail("lead", "rebase"), [
    { seat: "p1", kind: "to", priority: "action" },
    { seat: "p2", kind: "cc", priority: "fyi", quiet: true },
  ]);
  assert.equal(first.thread, `m${first.id}`);
  assert.deepEqual(
    store.deliveries(first.id).map((d) => [d.seat, d.kind, d.state, d.quiet]),
    [
      ["p1", "to", "queued", false],
      ["p2", "cc", "queued", true],
    ],
  );
  const reply = store.insert(mail("p1", "NOTED: rebased", { thread: first.thread, replyTo: first.id }), [
    { seat: "lead", kind: "to", priority: "fyi" },
  ]);
  assert.deepEqual(
    store.thread(first.thread, null, 10, "p1", NOW).map((m) => m.id),
    [first.id, reply.id],
  );
  assert.equal(store.count(), 2);
});

test("what waits for a seat is handed out oldest first, and a settled delivery waits no longer", () => {
  const { store } = fresh();
  const a = store.insert(mail("lead", "use the v2 format"), [{ seat: "p1", kind: "to", priority: "blocking" }]);
  const b = store.insert(mail("lead", "main moved"), [{ seat: "p1", kind: "to", priority: "fyi" }]);
  assert.deepEqual(
    store.queued("p1").map((m) => m.id),
    [a.id, b.id],
  );
  assert.deepEqual([...store.waiting(NOW)], [["p1", { count: 2, since: a.at }]]);
  store.mark("p1", [a.id], "sending");
  assert.equal(store.queued("p1")[0].state, "sending");
  store.mark("p1", [a.id, b.id], "delivered", "idle");
  assert.deepEqual(store.queued("p1"), []);
  const [done] = store.deliveries(a.id);
  assert.equal(done.state, "delivered");
  assert.equal(done.how, "idle");
  assert.ok(done.deliveredAt);
});

test("a report kept for its sender's turn end goes out once, to the Owner the seat has by then", () => {
  const { store } = fresh();
  const report = store.insert(mail("p1", "CANDIDATE: store", { needs: "reply" }), [
    { seat: "lead", kind: "to", priority: "action", state: "kept" },
  ]);
  assert.deepEqual(store.queued("lead"), []);
  assert.equal(store.kept("p1")[0].id, report.id);
  assert.deepEqual(store.posted("2026-01-01"), []);
  store.mark("lead", [report.id], "withdrawn");
  store.revise(report.id, { body: "the offset index\n\n[room] a line of the room's" });
  store.revive(report.id, "lead-2");
  assert.deepEqual(
    store.queued("lead-2").map((m) => [m.id, m.body]),
    [[report.id, "the offset index\n\n[room] a line of the room's"]],
  );
  assert.deepEqual(
    store.posted("2026-01-01").map((line) => [line.from, line.to, line.subject]),
    [["p1", "lead-2", "CANDIDATE: store"]],
  );
});

test("an ask is owed until its answer; the first answer stands", () => {
  const { store } = fresh();
  const ask = store.insert(mail("p1", "DECISION_NEEDED: which format?", { needs: "decision" }), [
    { seat: "lead", kind: "to", priority: "action" },
  ]);
  assert.deepEqual(store.owedBy("lead"), [], "not owed before it arrived");
  store.mark("lead", [ask.id], "delivered", "idle");
  assert.deepEqual(
    store.owedBy("lead").map((m) => m.id),
    [ask.id],
  );
  assert.deepEqual(
    store.owedTo("p1").map((m) => m.id),
    [ask.id],
  );
  assert.equal(store.openAsks("p1", "lead", null, 1, [])[0]?.id, ask.id);
  assert.deepEqual(store.openAsks("p1", "lead", "another-thread", 1, []), []);
  const answer = store.insert(mail("lead", "v2"), [{ seat: "p1", kind: "to", priority: "blocking" }]);
  assert.equal(store.answer(ask.id, answer.id), true);
  assert.equal(store.answer(ask.id, answer.id + 1), false);
  assert.equal(store.get(ask.id)?.answeredBy, answer.id);
  assert.deepEqual(store.owedBy("lead"), []);
  assert.deepEqual(store.owedTo("p1"), []);
});

test("a retry of the same text is found by its print, and a key by the text it was first used for", () => {
  const { store } = fresh();
  const first = store.insert(mail("p1", "NOTED: half way", { fingerprint: "print-1", key: "k1" }), [
    { seat: "lead", kind: "to", priority: "fyi" },
  ]);
  assert.equal(store.duplicate("p1", "print-1", "2026-10-13T00:00:00Z")?.id, first.id);
  assert.equal(store.duplicate("p1", "print-1", "2027-01-01T00:00:00Z"), null, "outside the window");
  assert.equal(store.duplicate("p2", "print-1", "2026-10-13T00:00:00Z"), null, "another sender");
  assert.deepEqual(store.byKey("p1", "k1", "2026-10-13T00:00:00Z")?.fingerprint, "print-1");
  assert.equal(store.byKey("p1", "k2", "2026-10-13T00:00:00Z"), null);
});

test("a reader sees the mail it wrote or got, and the mail of the seats it is handed", () => {
  const { store } = fresh();
  const mine = store.insert(mail("p1", "CANDIDATE: offset index"), [{ seat: "lead", kind: "to", priority: "action" }]);
  const other = store.insert(mail("p2", "CANDIDATE: tax table", { body: "the offset of the tax table" }), [
    { seat: "lead-b", kind: "to", priority: "action" },
  ]);
  assert.equal(store.seen(mine.id, ["p1"]), true);
  assert.equal(store.seen(mine.id, ["lead"]), true);
  assert.equal(store.seen(other.id, ["p1", "lead"]), false);
  assert.deepEqual(
    store.search("offset", ["p1"], { limit: 10 }, "p1", NOW).map((hit) => hit.id),
    [mine.id],
  );
  assert.deepEqual(
    store
      .search("offset", null, { limit: 10 }, "p1", NOW)
      .map((hit) => hit.id)
      .sort(),
    [mine.id, other.id],
  );
  assert.deepEqual(
    store.search("tax tab", null, { limit: 10, signal: "CANDIDATE" }, "p1", NOW).map((hit) => hit.id),
    [other.id],
    "the last word may be the start of one",
  );
  assert.deepEqual(store.search('"*) OR 1', null, { limit: 10 }, "p1", NOW), [], "odd input is no query");
  assert.match(store.search("offset", ["p1"], { limit: 1 }, "p1", NOW)[0].snippet, /\[offset\]/);
});

test("mail that waits for a replaced seat waits for its successor; what it already got stays its own", () => {
  const { store } = fresh();
  const read = store.insert(mail("lead", "one"), [{ seat: "old", kind: "to", priority: "action" }]);
  store.mark("old", [read.id], "delivered", "idle");
  const waiting = store.insert(mail("lead", "two"), [{ seat: "old", kind: "to", priority: "action" }]);
  assert.equal(store.readdress("old", "new"), 1);
  assert.deepEqual(
    store.queued("new").map((m) => m.id),
    [waiting.id],
  );
  assert.equal(store.deliveries(read.id)[0].seat, "old");
});

test("pruning drops finished mail and its posted line older than the line, and keeps what still waits or is owed, with its posted lines", () => {
  const { store } = fresh();
  const done = store.insert(mail("lead", "ACCEPT: store"), [{ seat: "p1", kind: "to", priority: "action" }]);
  store.revise(done.id, { file: "/tmp/a.md" });
  store.mark("p1", [done.id], "delivered", "idle");
  const waiting = store.insert(mail("lead", "still queued"), [{ seat: "p1", kind: "to", priority: "fyi" }]);
  const owed = store.insert(mail("p1", "DECISION_NEEDED: open", { needs: "reply" }), [
    { seat: "lead", kind: "to", priority: "action" },
  ]);
  store.mark("lead", [owed.id], "delivered", "idle");
  const pruned = store.prune("2027-01-01T00:00:00Z", new Set());
  assert.deepEqual(
    pruned,
    {
      messages: 1,
      files: [{ id: done.id, at: done.at, signal: done.signal }],
      threads: [`m${done.id}`],
      ids: new Set([done.id]),
    },
    "what a mail's file is comes from the mail, never from a path kept in the store",
  );
  assert.equal(store.get(done.id), null);
  assert.ok(store.get(waiting.id) && store.get(owed.id));
  assert.deepEqual(
    store.posted("2026-01-01").map((line) => line.id),
    [String(waiting.id), String(owed.id)],
  );
  assert.deepEqual(
    store
      .search("offset", null, { limit: 10 }, "p1", NOW)
      .map((hit) => hit.id)
      .sort(),
    [waiting.id, owed.id],
  );
});

test("pruning keeps the old events a kept mail or a seat the room holds still reads: each one's line of predecessors, the adoptions within those lines, and a kept mail's passing; the rest go", () => {
  const { store } = fresh();
  // the newest record of whom a seat replaced is the one read
  store.readdress("stale", "a3");
  store.readdress("a1", "a2");
  store.readdress("a2", "a3");
  store.readdress("x1", "x2");
  store.note("adopted", "c", { adopter: "a3", previous: "a1" });
  store.note("adopted", "c", { adopter: "a3", previous: "x1" });
  store.note("adopted", "x2", { adopter: "x3", previous: "a1" });
  const ask = store.insert(mail("lead", "DECISION_NEEDED: which unit", { needs: "reply" }), [
    { seat: "q1", kind: "to", priority: "action" },
  ]);
  store.mark("q1", [ask.id], "delivered", "idle");
  store.readdress("q1", "q2");
  const queued = store.insert(mail("lead", "still queued"), [{ seat: "p1", kind: "to", priority: "action" }]);
  store.passOn([queued.id], "p1", "p2");
  const done = store.insert(mail("lead", "done"), [{ seat: "p3", kind: "to", priority: "action" }]);
  store.passOn([done.id], "p3", "p4");
  store.mark("p4", [done.id], "delivered", "idle");
  // a cycle in the record ends the walk
  store.readdress("y1", "y2");
  store.readdress("y2", "y1");
  store.prune("2027-01-01T00:00:00Z", new Set(["a3", "c", "y1"]));
  assert.deepEqual(store.replaced("a3"), ["a2", "a1"], "a held seat's line of predecessors went");
  assert.deepEqual(store.replaced("q2"), ["q1"], "the line of a seat a kept mail went to went");
  assert.deepEqual(store.replaced("x2"), [], "the line of a seat nothing holds stayed");
  assert.equal(store.adoptedFrom("c", "a1"), true, "an adoption within a held line went");
  assert.equal(store.adoptedFrom("c", "x1"), false, "an adoption from a seat of no held line stayed");
  assert.equal(store.adoptedFrom("x2", "a1"), false, "an adoption of a seat of no held line stayed");
  assert.equal(store.passedFrom(queued.id, "p1"), "p2", "the passing of a kept mail went");
  assert.equal(store.get(done.id), null);
  const events = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db
    .prepare("SELECT kind, seat FROM events ORDER BY seq")
    .all()
    .map((row) => `${row.kind} ${row.seat}`);
  assert.deepEqual(
    events,
    [
      "readdressed a2",
      "readdressed a3",
      "adopted c",
      "posted q1",
      "delivered-idle q1",
      "readdressed q2",
      "posted p1",
      "passed p2",
      "readdressed y2",
      "readdressed y1",
    ],
    "an event nothing reads stayed, or one read went",
  );
});

test("a damaged database is set aside, kept beside the new one, and a new one started", () => {
  const { store, dir } = fresh();
  store.insert(mail("lead", "one"), [{ seat: "p1", kind: "to", priority: "fyi" }]);
  store.close();
  writeFileSync(join(dir, "mail.db"), "not a database at all");
  const again = new MailStore(dir, 2000);
  assert.equal(again.startedOver, true);
  assert.equal(again.count(), 0);
  assert.equal(readdirSync(dir).filter((name) => name.startsWith("mail.db.damaged-")).length, 1);
  again.close();
});

test("a store that finds its wake-ups damaged as it opens tells it and holds the file no more, and the next opening sets it aside and starts a new one", () => {
  const { store, dir } = fresh();
  store.insert(mail("lead", "one"), [{ seat: "p1", kind: "to", priority: "fyi" }]);
  store.close();
  const file = join(dir, "mail.db");
  const db = new DatabaseSync(file, { readOnly: true });
  const size = Number(db.prepare("PRAGMA page_size").get()!.page_size);
  const root = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'wakeups_by_due'").get()!.rootpage);
  db.close();
  writeFileSync(file, readFileSync(file).fill(0, (root - 1) * size, root * size));
  const damaged = readFileSync(file);
  assert.throws(
    () => new MailStore(dir, 2000),
    (error: unknown) => (error as { errcode?: number }).errcode === 11,
  );
  assert.deepEqual(
    storeStats().filter((one) => one.file === file),
    [],
    "the store that failed to open still holds its file",
  );
  const again = new MailStore(dir, 2000);
  assert.equal(again.startedOver, true);
  assert.equal(again.count(), 0);
  const aside = readdirSync(dir).filter((name) => /^mail\.db\.damaged-.*Z$/.test(name));
  assert.equal(aside.length, 1);
  assert.ok(readFileSync(join(dir, aside[0])).equals(damaged), "the damaged file was not kept as it was");
  again.close();
});

test("every query the store runs is served by an index, but the rare whole-store ones named here with their reason", () => {
  const { store } = fresh();
  const ask = store.insert(mail("p1", "DECISION_NEEDED: which unit", { needs: "reply" }), [
    { seat: "lead", kind: "to", priority: "action" },
    { seat: "p2", kind: "cc", priority: "fyi", quiet: true },
  ]);
  const answer = store.insert(mail("lead", "seconds", { thread: ask.thread, replyTo: ask.id }), [
    { seat: "p1", kind: "to", priority: "action" },
  ]);
  store.answer(ask.id, answer.id);
  store.queued("lead");
  store.waiting(NOW);
  store.owedBy("lead");
  store.owedTo("p1");
  store.duplicate("p1", "p1|DECISION_NEEDED: which unit", "2026");
  store.byKey("p1", "k", "2026");
  store.thread(ask.thread, ["lead"], 10, "lead", NOW);
  store.sent("p1", 10);
  store.received("lead", 10, NOW, { signal: "DECISION_NEEDED" });
  store.search("unit", ["lead"], { limit: 5 }, "lead", NOW);
  store.posted("2026");
  store.openAsks("p1", "lead", null, 5, []);
  store.kept();
  store.after(0, 5);
  store.keepTaken();
  store.seen(ask.id, ["lead"]);
  store.mark("lead", [ask.id], "delivered", "idle");
  store.refusals("2026");
  store.expire("2026");
  // on request or by GC, never in a seat's turn: room stats, a successor's threads, the count, the prune
  const rare = [
    "SELECT at, answered_at FROM messages",
    "SELECT m.thread, max(m.id)",
    "SELECT count(*) AS n FROM messages",
  ];
  store.replies("2026");
  store.threadsOf("lead", 5);
  store.prune("2026", new Set(["lead"]));
  const scans = plansOf(store)
    .filter(({ plan }) => /\bSCAN (messages|deliveries|events|m|d)\b(?! USING)/.test(plan))
    .filter(({ sql }) => !rare.some((known) => sql.replace(/\s+/g, " ").includes(known)));
  assert.deepEqual(scans, []);
});

test("mail sent only to be read and never read is withdrawn as expired once it is old; an ask, or mail that starts a turn, never is", () => {
  const { store } = fresh();
  const notice = store.insert(mail("lead", "main moved"), [{ seat: "p1", kind: "cc", priority: "fyi", quiet: true }]);
  const ask = store.insert(mail("lead", "DECISION_NEEDED: which unit", { needs: "reply" }), [
    { seat: "p1", kind: "to", priority: "fyi", quiet: true },
  ]);
  const loud = store.insert(mail("lead", "rebase"), [{ seat: "p1", kind: "to", priority: "action" }]);
  assert.equal(store.expire("2026-10-14T00:00:00Z"), 0);
  assert.equal(store.expire("2026-10-15T00:00:00Z"), 1);
  assert.deepEqual(
    store.queued("p1").map((m) => m.id),
    [ask.id, loud.id],
  );
  assert.deepEqual(
    store.deliveries(notice.id).map((d) => [d.state, d.how]),
    [["withdrawn", "expired"]],
  );
});

test("how asks are answered and what the tools refused are read from the store", () => {
  const { store } = fresh();
  const asked = store.insert(mail("p1", "DECISION_NEEDED: which unit", { needs: "decision" }), [
    { seat: "lead", kind: "to", priority: "action" },
  ]);
  store.insert(mail("p1", "DECISION_NEEDED: which rounding", { needs: "reply" }), [
    { seat: "lead", kind: "to", priority: "action" },
  ]);
  const answer = store.insert(mail("lead", "seconds"), [{ seat: "p1", kind: "to", priority: "action" }]);
  store.answer(asked.id, answer.id);
  for (const code of ["SIGNAL_OFF_ROUTE", "ROUTE_REFUSED", "SIGNAL_OFF_ROUTE"]) store.note("refused", "p1", { code });

  const replies = store.replies("2026-10-14T00:00:00Z");
  assert.equal(replies.open, 1);
  assert.equal(replies.minutes.length, 1);
  assert.ok(replies.minutes[0] > 0);
  assert.deepEqual(
    [...store.refusals("2026-10-14T00:00:00Z")],
    [
      ["SIGNAL_OFF_ROUTE", 2],
      ["ROUTE_REFUSED", 1],
    ],
  );
});

test("a mail written while another process writes the store is refused as one to try again", () => {
  const { store, dir } = fresh();
  store.close();
  const slow = new MailStore(dir, 50);
  const other = new DatabaseSync(join(dir, "mail.db"));
  other.exec("BEGIN IMMEDIATE");
  assert.throws(
    () => slow.insert(mail("lead", "one"), [{ seat: "p1", kind: "to", priority: "fyi" }]),
    (error: unknown) => error instanceof StoreError && error.code === "DATABASE_LOCKED",
  );
  other.exec("COMMIT");
  other.close();
  assert.equal(slow.insert(mail("lead", "one"), [{ seat: "p1", kind: "to", priority: "fyi" }]).subject, "one");
  slow.close();
});

test("deleting a message looks no child table over: every foreign key column leads an index", () => {
  const { store, dir } = fresh();
  store.close();
  const db = new DatabaseSync(join(dir, "mail.db"), { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  const unindexed: string[] = [];
  for (const { name } of tables) {
    const keys = db.prepare(`PRAGMA foreign_key_list(${name})`).all() as { from: string }[];
    const leads = (db.prepare(`PRAGMA index_list(${name})`).all() as { name: string }[]).map(
      (index) => (db.prepare(`PRAGMA index_info(${index.name})`).all() as { seqno: number; name: string }[])[0].name,
    );
    for (const key of keys) if (!leads.includes(key.from)) unindexed.push(`${name}.${key.from}`);
  }
  db.close();
  assert.deepEqual(unindexed, []);
});

test("the mails after a place are the ones that went out: a report kept for its turn end holds back what follows it, a replaced draft is no mail", () => {
  const { store } = fresh();
  const to = [{ seat: "lead", kind: "to" as const, priority: "action" as const }];
  const first = store.insert(mail("p2", "one"), [{ seat: "p1", kind: "cc", priority: "fyi" }, ...to]);
  const draft = store.insert(mail("p1", "CANDIDATE: first try"), [{ ...to[0], state: "kept" }]);
  const third = store.insert(mail("p2", "three"), to);
  const ids = (found: { id: number }[]) => found.map((one) => one.id);
  assert.deepEqual(ids(store.after(0, 10)), [first.id], "nothing is read past a report that is still kept");
  assert.deepEqual(store.after(0, 10)[0].to, ["lead", "p1"], "each mail comes with its recipients");

  store.mark("lead", [draft.id], "replaced", "draft");
  const final = store.insert(mail("p1", "CANDIDATE: store"), [{ ...to[0], state: "kept" }]);
  assert.deepEqual(ids(store.after(0, 10)), [first.id, third.id], "a replaced draft is skipped, the new one holds");
  store.mark("lead", [final.id], "withdrawn", "taken");
  assert.deepEqual(ids(store.after(0, 10)), [first.id, third.id], "a report taken to go out is still not mail");

  store.revive(final.id);
  assert.deepEqual(ids(store.after(0, 10)), [first.id, third.id, final.id]);
  assert.deepEqual(ids(store.after(third.id, 10)), [final.id], "a reader that keeps its place reads each once");
  assert.deepEqual(ids(store.after(0, 2)), [first.id, third.id], "at most `limit`");
});

test("a reader reads a page of mail with its recipients in as many statements whatever the page holds", () => {
  const { store } = fresh();
  for (let i = 0; i < 20; i += 1)
    store.insert(mail("p1", `${i}`), [
      { seat: "lead", kind: "to", priority: "fyi" },
      { seat: "p2", kind: "cc", priority: "fyi" },
    ]);
  let page: { to: string[] }[] = [];
  const many = statementsRun(store, () => (page = store.after(0, 20)));
  assert.equal(page.length, 20);
  assert.ok(page.every((one) => one.to.join() === "lead,p2"));
  assert.equal(
    many,
    statementsRun(store, () => store.after(0, 1)),
  );
});

test("a search reads only its first words: the words past them do not narrow it", () => {
  const { store } = fresh();
  const hit = store.insert(mail("p1", "offset"), [{ seat: "lead", kind: "to", priority: "fyi" }]);
  const query = `${"offset ".repeat(config.searchWords)}${"nothing-like-it ".repeat(500)}`;
  assert.deepEqual(
    store.search(query, null, { limit: 5 }, "p1", NOW).map((found) => found.id),
    [hit.id],
  );
});

test("the notices of a seat that went unread are withdrawn in one write per seat, not one per notice", () => {
  const { store } = fresh();
  const notices = 60;
  for (let i = 0; i < notices; i += 1)
    store.insert(mail("lead", "main moved"), [{ seat: `p${i % 2}`, kind: "cc", priority: "fyi", quiet: true }]);
  let gone = 0;
  const pages = pagesWritten(store.stat().file, () => (gone = store.expire("2027-01-01T00:00:00Z")));
  assert.equal(gone, notices);
  assert.ok(pages < notices, `${pages} pages were written for ${notices} notices`);
});

test("the deliveries one write settles reach the journal in one append", () => {
  const { store, dir } = fresh();
  const ids = [1, 2, 3, 4, 5].map(
    (i) => store.insert(mail("lead", `${i}`), [{ seat: "p1", kind: "to", priority: "fyi" }]).id,
  );
  const append = fs.appendFileSync;
  let appends = 0;
  fs.appendFileSync = ((...args: Parameters<typeof append>) => ((appends += 1), append(...args))) as typeof append;
  try {
    store.mark("p1", ids, "delivered", "idle");
  } finally {
    fs.appendFileSync = append;
  }
  assert.equal(appends, 1);
  assert.equal(readSettled(dir).states.size, 5);
});

test("a subject longer than the store keeps is cut in its search and in the record of what was posted too", () => {
  const { store } = fresh();
  const subject = `${"word ".repeat(100)}beyond`;
  store.insert(mail("p1", subject), [{ seat: "lead", kind: "to", priority: "fyi" }]);
  assert.equal(store.posted("2026")[0].subject.length, config.subjectChars);
  assert.deepEqual(store.search("beyond", null, { limit: 5 }, "p1", NOW), [], "the cut part is not searched");
});

test("what waits for a seat and what it owes are counted, with the age of the oldest, as the lists they stand for read them", () => {
  const { store } = fresh();
  const to = (seat: string) => [{ seat, kind: "to" as const, priority: "action" as const }];
  assert.equal(store.waitingFor("lead", NOW), undefined);
  assert.equal(store.owedCount("lead"), undefined);

  const first = store.insert(mail("p1", "DECISION_NEEDED: which unit", { needs: "reply" }), to("lead"));
  const second = store.insert(mail("p2", "DECISION_NEEDED: which rounding", { needs: "decision" }), to("lead"));
  const info = store.insert(mail("p1", "moved"), to("lead"));
  // a copy, an ask from the room, an answered ask and an ask for another seat are not owed to the lead
  store.insert(mail("p1", "DECISION_NEEDED: copy", { needs: "reply" }), [
    { seat: "lead", kind: "cc", priority: "fyi" },
  ]);
  store.insert(mail("room", "DECISION_NEEDED: notice", { needs: "reply", senderRole: "system" }), to("lead"));
  const closed = store.insert(mail("p3", "DECISION_NEEDED: closed", { needs: "reply" }), to("lead"));
  store.insert(mail("p3", "DECISION_NEEDED: another seat", { needs: "reply" }), to("p9"));
  store.answer(closed.id, info.id);

  // nothing is delivered yet: all of it waits and none of it is owed
  const waiting = store.queued("lead");
  assert.equal(waiting.length, 6);
  assert.deepEqual(store.waitingFor("lead", NOW), { count: 6, since: waiting[0].at, later: 0, due: null });
  assert.equal(store.owedCount("lead"), undefined);

  store.mark("lead", [first.id, second.id, closed.id], "delivered", "idle");
  store.mark("lead", [info.id], "sending");
  store.mark("lead", [second.id], "read", "inbox");
  assert.deepEqual(store.waitingFor("lead", NOW), { count: 3, since: store.queued("lead")[0].at, later: 0, due: null });
  const owed = store.owedBy("lead");
  assert.equal(owed.length, 2);
  assert.deepEqual(store.owedCount("lead"), { count: 2, since: owed[0].at });
  assert.equal(store.waitingFor("p9", NOW)?.count, 1);
  assert.equal(store.owedCount("p9"), undefined);

  store.answer(first.id, closed.id);
  assert.deepEqual(store.owedCount("lead"), { count: 1, since: store.get(second.id)!.at });
});

test("a seat's owed asks are counted from the open asks of the project, not from every mail the seat has read", () => {
  const { store } = fresh();
  for (let i = 0; i < 30; i += 1) {
    const read = store.insert(mail("p1", `item ${i}`, { fingerprint: `f${i}` }), [
      { seat: "lead", kind: "to", priority: "fyi" },
    ]);
    store.mark("lead", [read.id], "read", "inbox");
  }
  store.insert(mail("p1", "DECISION_NEEDED: which unit", { needs: "reply" }), [
    { seat: "lead", kind: "to", priority: "action" },
  ]);
  store.waitingFor("lead", NOW);
  store.owedCount("lead");
  store.owedBy("lead");
  assert.equal(store.backlog(), 1);
  const planOf = (needle: string) =>
    plansOf(store)
      .filter(({ sql }) => sql.includes(needle))
      .map(({ plan }) => plan)
      .join(" | ");
  for (const needle of ["min(m.at) AS since FROM messages m", "AND d.state IN ('delivered', 'read') ORDER BY m.id"]) {
    assert.match(planOf(needle), /SCAN m USING INDEX messages_owed/);
    assert.doesNotMatch(planOf(needle), /deliveries_by_seat/);
  }
  assert.match(
    planOf("FROM deliveries INDEXED BY deliveries_by_state WHERE state IN"),
    /USING COVERING INDEX deliveries_by_state/,
  );
  assert.match(
    planOf("AS later, min(CASE WHEN d.held_until"),
    /SEARCH d USING INDEX deliveries_by_state \(state=\? AND seat=\?\)/,
  );
});
